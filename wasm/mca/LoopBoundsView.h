//===--------------------- LoopBoundsView.h ---------------------*- C++ -*-===//
//
// Part of the LLVM Project, under the Apache License v2.0 with LLVM Exceptions.
// See https://llvm.org/LICENSE.txt for license information.
// SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception
//
//===----------------------------------------------------------------------===//
/// \file
///
/// This file defines class LoopBoundsView (JSON only). It prints the inputs
/// that a throughput bound of the loop needs and that no other view prints:
///  - every register dependency between two instructions of the loop, with the
///    latency of the write, that latency minus the ReadAdvance, and the
///    iteration distance (0 or 1). The rules are those of RegisterFile: a read
///    waits for each write of a part of the register, and a partial write waits
///    for the last write of the register that it is renamed with.
///  - every resource use of an instruction, with the units that can serve it.
///    Units have the flat index of the TargetInfo "Resources" array.
///
//===----------------------------------------------------------------------===//

#ifndef LLVM_TOOLS_LLVM_MCA_LOOPBOUNDSVIEW_H
#define LLVM_TOOLS_LLVM_MCA_LOOPBOUNDSVIEW_H

#include "llvm/ADT/DenseMap.h"
#include "llvm/MC/MCRegisterInfo.h"
#include "llvm/MC/MCSubtargetInfo.h"
#include "llvm/MCA/HWEventListener.h"
#include "llvm/MCA/View.h"
#include "llvm/Support/JSON.h"

namespace llvm {
namespace mca {

class LoopBoundsView : public View {
  const MCSubtargetInfo &STI;
  const MCRegisterInfo &MRI;
  const unsigned SourceSize;

  struct RegWrite {
    unsigned SourceIndex;
    unsigned ResourceID;
    int Latency;
  };
  // The last write of each register, as in RegisterFile::RegisterMappings.
  DenseMap<unsigned, RegWrite> LastWrite;
  // RegisterRenamingInfo::RenameAs, empty for a model without register files.
  DenseMap<unsigned, MCPhysReg> RenameAs;

  unsigned NextSourceIndex = 0;

  const json::Array Lines;
  json::Array Dependencies;
  json::Array ResourceUses;

  void addDependency(const RegWrite &W, unsigned To, int Advance, MCPhysReg Reg);
  void addResourceUses(unsigned Index, const Instruction &IS);

public:
  LoopBoundsView(const MCSubtargetInfo &STI, const MCRegisterInfo &MRI,
                 unsigned SourceSize, json::Array Lines);

  void onEvent(const HWInstructionEvent &Event) override;
  void printView(raw_ostream &OS) const override {}
  StringRef getNameAsString() const override { return "LoopBoundsView"; }
  json::Value toJSON() const override;
};

} // namespace mca
} // namespace llvm

#endif
