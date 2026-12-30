//===--------------------- IssueEventView.h ---------------------*- C++ -*-===//
//
// Part of the LLVM Project, under the Apache License v2.0 with LLVM Exceptions.
// See https://llvm.org/LICENSE.txt for license information.
// SPDX-License-Identifier: Apache-2.0 WITH LLVM-exception
//
//===----------------------------------------------------------------------===//
/// \file
///
/// This file defines class IssueEventView.
/// IssueEventView records every HWInstructionIssuedEvent (source index,
/// iteration, cycle, and the exact processor resource units used) and
/// serializes them to JSON. Resource units are indexed with the same flat
/// per-unit indexing used by ResourcePressureView and the TargetInfo
/// "Resources" array: groups and zero-unit resources are skipped, and a
/// resource with N>1 units contributes N consecutive indices named
/// "<ResourceName>.<J>".
///
//===----------------------------------------------------------------------===//

#ifndef LLVM_TOOLS_LLVM_MCA_ISSUEEVENTVIEW_H
#define LLVM_TOOLS_LLVM_MCA_ISSUEEVENTVIEW_H

#include "llvm/ADT/DenseMap.h"
#include "llvm/MC/MCSubtargetInfo.h"
#include "llvm/MCA/HWEventListener.h"
#include "llvm/MCA/View.h"
#include "llvm/Support/JSON.h"

namespace llvm {
namespace mca {

class IssueEventView : public View {
  unsigned SourceSize;
  unsigned CurrentCycle = 0;

  // Maps a processor resource ID to the flat index of its first unit,
  // identical to ResourcePressureView::Resource2VecIndex.
  DenseMap<unsigned, unsigned> Resource2VecIndex;
  // Flat per-unit names, identical to the TargetInfo "Resources" array.
  std::vector<std::string> UnitNames;

  struct UnitUse {
    unsigned UnitIndex;
    unsigned CyclesNum;
    unsigned CyclesDen;
  };
  struct IssueRecord {
    unsigned SourceIndex;
    unsigned Iteration;
    unsigned Cycle;
    std::vector<UnitUse> Units;
  };
  std::vector<IssueRecord> Issues;

public:
  IssueEventView(const MCSubtargetInfo &STI, unsigned SourceSize);

  void onCycleEnd() override { ++CurrentCycle; }
  void onEvent(const HWInstructionEvent &Event) override;
  void printView(raw_ostream &OS) const override {}
  StringRef getNameAsString() const override { return "IssueEventView"; }
  json::Value toJSON() const override;
};

} // namespace mca
} // namespace llvm

#endif
