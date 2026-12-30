//===--------------------- LoopBoundsView.cpp -------------------*- C++ -*-===//
//
// Part of the LLVM Project, under the Apache License v2.0 with LLVM Exceptions.
// See https://llvm.org/LICENSE.txt for license information.
// SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception
//
//===----------------------------------------------------------------------===//

#include "LoopBoundsView.h"
#include "llvm/MCA/Support.h"

namespace llvm {
namespace mca {

LoopBoundsView::LoopBoundsView(const MCSubtargetInfo &STI,
                               const MCRegisterInfo &MRI, unsigned SourceSize,
                               json::Array Lines)
    : STI(STI), MRI(MRI), SourceSize(SourceSize), Lines(std::move(Lines)) {
  const MCSchedModel &SM = STI.getSchedModel();
  if (!SM.hasExtraProcessorInfo())
    return;
  const MCExtraProcessorInfo &Info = SM.getExtraProcessorInfo();
  for (unsigned I = 1; I < Info.NumRegisterFiles; ++I) {
    const MCRegisterFileDesc &RF = Info.RegisterFiles[I];
    for (unsigned J = 0; J < RF.NumRegisterCostEntries; ++J) {
      const MCRegisterCostEntry &RCE =
          Info.RegisterCostTable[RF.RegisterCostEntryIdx + J];
      for (MCPhysReg Reg : MRI.getRegClass(RCE.RegisterClassID)) {
        RenameAs[Reg] = Reg;
        for (MCPhysReg Sub : MRI.subregs(Reg))
          RenameAs.try_emplace(Sub, Reg);
      }
    }
  }
}

void LoopBoundsView::addDependency(const RegWrite &W, unsigned To, int Advance,
                                   MCPhysReg Reg) {
  Dependencies.push_back(
      json::Object({{"from", W.SourceIndex % SourceSize},
                    {"to", To % SourceSize},
                    {"distance", W.SourceIndex < SourceSize ? 1 : 0},
                    {"write", W.Latency},
                    {"latency", std::max(0, W.Latency - Advance)},
                    {"register", MRI.getName(Reg)}}));
}

void LoopBoundsView::addResourceUses(unsigned Index, const Instruction &IS) {
  const MCSchedModel &SM = STI.getSchedModel();
  const unsigned NumKinds = SM.getNumProcResourceKinds();
  SmallVector<uint64_t, 32> Masks(NumKinds);
  computeProcResourceMasks(SM, Masks);
  for (const std::pair<uint64_t, ResourceUsage> &RU : IS.getDesc().Resources) {
    if (!RU.second.size())
      continue;
    json::Array Units;
    for (unsigned I = 0, Flat = 0; I < NumKinds; ++I) {
      const MCProcResourceDesc &PR = *SM.getProcResource(I);
      if (PR.SubUnitsIdxBegin || !PR.NumUnits)
        continue;
      if (Masks[I] & RU.first)
        for (unsigned J = 0; J < PR.NumUnits; ++J)
          Units.push_back(Flat + J);
      Flat += PR.NumUnits;
    }
    ResourceUses.push_back(
        json::Object({{"instruction", Index},
                      {"cycles", RU.second.size()},
                      {"reserved", RU.second.isReserved()},
                      {"units", std::move(Units)}}));
  }
}

void LoopBoundsView::onEvent(const HWInstructionEvent &Event) {
  if (Event.Type != HWInstructionEvent::Dispatched)
    return;
  const unsigned IID = Event.IR.getSourceIndex();
  // Dispatch is in program order. Iteration 1 sees every write that a read in
  // the steady state can see, so the first two iterations are enough.
  // An instruction with more micro-ops than the dispatch width sends one event
  // for each cycle: only the first one counts.
  if (IID >= 2 * SourceSize || IID < NextSourceIndex)
    return;
  NextSourceIndex = IID + 1;
  const Instruction &IS = *Event.IR.getInstruction();
  if (IID < SourceSize)
    addResourceUses(IID, IS);

  if (IID >= SourceSize) {
    const MCSchedModel &SM = STI.getSchedModel();
    for (const ReadState &RS : IS.getUses()) {
      if (RS.isIndependentFromDef() || !RS.getRegisterID())
        continue;
      const ReadDescriptor &RD = RS.getDescriptor();
      const MCSchedClassDesc *SC = SM.getSchedClassDesc(RD.SchedClassID);
      SmallVector<unsigned, 4> Seen;
      for (MCPhysReg Reg : MRI.subregs_inclusive(RS.getRegisterID())) {
        auto It = LastWrite.find(Reg);
        if (It == LastWrite.end() ||
            is_contained(Seen, It->second.SourceIndex))
          continue;
        const RegWrite &W = It->second;
        Seen.push_back(W.SourceIndex);
        addDependency(W, IID,
                      STI.getReadAdvanceCycles(SC, RD.UseIndex, W.ResourceID),
                      RS.getRegisterID());
      }
    }
  }

  for (const WriteState &WS : IS.getDefs()) {
    MCPhysReg Reg = WS.getRegisterID();
    if (!Reg)
      continue;
    if (MCPhysReg Full = RenameAs.lookup(Reg); Full && Full != Reg) {
      // The register file keeps Reg inside Full. A write that does not clear
      // the rest of Full merges with the last write of Full, and it can start
      // when that one ends before it (WriteState::isReady).
      auto It = LastWrite.find(Full);
      if (IID >= SourceSize && !WS.clearsSuperRegisters() &&
          It != LastWrite.end() && It->second.SourceIndex != IID)
        addDependency(It->second, IID,
                      std::max(0, int(WS.getLatency()) - 1), Full);
      Reg = Full;
    }
    const int Latency = WS.isEliminated() ? 0 : WS.getLatency();
    const RegWrite W{IID, WS.getWriteResourceID(), Latency};
    // Keep the slowest of two writes of one instruction to a register.
    auto It = LastWrite.find(Reg);
    if (It != LastWrite.end() && It->second.SourceIndex == IID &&
        It->second.Latency > W.Latency)
      continue;
    for (MCPhysReg Sub : MRI.subregs_inclusive(Reg))
      LastWrite[Sub] = W;
    if (WS.clearsSuperRegisters())
      for (MCPhysReg Super : MRI.superregs(Reg))
        LastWrite[Super] = W;
  }
}

json::Value LoopBoundsView::toJSON() const {
  const MCSchedModel &SM = STI.getSchedModel();
  return json::Object({{"Lines", json::Array(Lines)},
                       {"Dependencies", json::Array(Dependencies)},
                       {"ResourceUses", json::Array(ResourceUses)},
                       {"MispredictPenalty", SM.MispredictPenalty},
                       {"ReorderBufferSize", SM.MicroOpBufferSize}});
}

} // namespace mca
} // namespace llvm
