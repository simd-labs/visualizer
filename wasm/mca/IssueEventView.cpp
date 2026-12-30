//===--------------------- IssueEventView.cpp -------------------*- C++ -*-===//
//
// Part of the LLVM Project, under the Apache License v2.0 with LLVM Exceptions.
// See https://llvm.org/LICENSE.txt for license information.
// SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception
//
//===----------------------------------------------------------------------===//

#include "IssueEventView.h"

namespace llvm {
namespace mca {

IssueEventView::IssueEventView(const MCSubtargetInfo &STI, unsigned SourceSize)
    : SourceSize(SourceSize) {
  const MCSchedModel &SM = STI.getSchedModel();
  for (unsigned I = 0, E = SM.getNumProcResourceKinds(); I < E; ++I) {
    const MCProcResourceDesc &PR = *SM.getProcResource(I);
    // Skip groups and invalid resources with zero units.
    if (PR.SubUnitsIdxBegin || !PR.NumUnits)
      continue;
    Resource2VecIndex.try_emplace(I, UnitNames.size());
    for (unsigned J = 0; J < PR.NumUnits; ++J) {
      std::string Name = PR.Name;
      if (PR.NumUnits > 1)
        Name += "." + std::to_string(J);
      UnitNames.push_back(std::move(Name));
    }
  }
}

void IssueEventView::onEvent(const HWInstructionEvent &Event) {
  if (Event.Type != HWInstructionEvent::Issued)
    return;
  const auto &IE = static_cast<const HWInstructionIssuedEvent &>(Event);
  const unsigned SourceIdx = Event.IR.getSourceIndex();
  IssueRecord Rec{SourceIdx % SourceSize, SourceIdx / SourceSize, CurrentCycle,
                  {}};
  for (const ResourceUse &RU : IE.UsedResources) {
    auto It = Resource2VecIndex.find(RU.first.first);
    assert(It != Resource2VecIndex.end() && "issue on a group resource?");
    Rec.Units.push_back(
        {It->second + (unsigned)llvm::countr_zero(RU.first.second),
         RU.second.getNumerator(), RU.second.getDenominator()});
  }
  Issues.push_back(std::move(Rec));
}

json::Value IssueEventView::toJSON() const {
  json::Array Events;
  for (const IssueRecord &Rec : Issues) {
    json::Array Units;
    for (const UnitUse &U : Rec.Units)
      Units.push_back(json::Object({{"unit", U.UnitIndex},
                                    {"name", UnitNames[U.UnitIndex]},
                                    {"cycles_num", U.CyclesNum},
                                    {"cycles_den", U.CyclesDen}}));
    Events.push_back(json::Object({{"instruction", Rec.SourceIndex},
                                   {"iteration", Rec.Iteration},
                                   {"cycle", Rec.Cycle},
                                   {"units", std::move(Units)}}));
  }
  return json::Object({{"IssueEvents", std::move(Events)}});
}

} // namespace mca
} // namespace llvm
