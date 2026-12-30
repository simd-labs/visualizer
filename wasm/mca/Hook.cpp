// Adds the options of the page to an unmodified llvm-mca. LLVM calls a
// mca::CustomBehaviour for each region: it can add views, and a view gets the events
// of the simulation.
#include "IssueEventView.h"
#include "LoopBoundsView.h"
#include "llvm/MC/MCInst.h"
#include "llvm/MC/TargetRegistry.h"
#include "llvm/MCA/CustomBehaviour.h"
#include "llvm/MCA/HardwareUnits/RegisterFile.h"
#include "llvm/MCA/Stages/DispatchStage.h"
#include "llvm/MCA/Stages/InOrderIssueStage.h"
#include "llvm/MCA/Stages/RetireStage.h"
#include "llvm/Support/CommandLine.h"
#include "llvm/Support/MemoryBuffer.h"

namespace llvm {
Target &getTheX86_32Target();
Target &getTheX86_64Target();
Target &getTheAArch64leTarget();
Target &getTheRISCV32Target();
Target &getTheRISCV64Target();
} // namespace llvm

using namespace llvm;

static cl::opt<bool> IssueEvents("issue-events", cl::init(false),
    cl::desc("Record the issue events with the units used (JSON only)"));
static cl::opt<bool> LoopBounds("loop-bounds", cl::init(false),
    cl::desc("Print the register dependencies and the resource uses (JSON only)"));
static cl::opt<bool> Independent("independent-iterations", cl::init(false),
    cl::desc("No register dependency between two iterations"));

namespace {
mca::RegisterFile *Registers; // of the pipeline that runs

struct SharedRegisterFile : mca::RegisterFile {
  SharedRegisterFile(const MCSchedModel &SM, const MCRegisterInfo &MRI, unsigned Size)
      : RegisterFile(SM, MRI, Size) {
    Registers = this;
  }
};
} // namespace

// LLVM gives no access to the register file. Compile the source that makes it, unmodified,
// with the class above. The linker takes these functions before those of the library.
// Each header that names RegisterFile must be included before the macro.
#define RegisterFile SharedRegisterFile
#include "lib/MCA/Context.cpp"
#undef RegisterFile

namespace {
// After each iteration, makes the register file forget the writes, the aliases and the
// known zeros.
class IterationCut : public mca::View {
  const mca::SourceMgr &Code;

public:
  IterationCut(const mca::SourceMgr &Code) : Code(Code) {}

  void onEvent(const mca::HWInstructionEvent &Event) override {
    if (Event.Type != mca::HWInstructionEvent::Dispatched ||
        (Event.IR.getSourceIndex() + 1) % Code.size() != 0)
      return;
    SmallVector<unsigned, 4> Count(Registers->getNumRegisterFiles());
    for (const std::unique_ptr<mca::Instruction> &I : Code.getInstructions())
      for (const mca::WriteState &Def : I->getDefs()) {
        // This write starts, ends and retires now, and has no index. The register then
        // looks as if nothing wrote it.
        static const mca::WriteDescriptor NoLatency{};
        mca::WriteState Write(NoLatency, Def.getRegisterID(), /*clearsSuperRegs=*/true);
        Registers->addRegisterWrite(mca::WriteRef(~0U, &Write), Count);
        Write.onInstructionIssued(~0U);
        Registers->removeRegisterWrite(Write, Count);
      }
  }
  void printView(raw_ostream &) const override {}
  StringRef getNameAsString() const override { return "IterationCut"; }
  bool isSerializable() const override { return false; }
};

class Hook : public mca::CustomBehaviour {
  std::unique_ptr<MCRegisterInfo> MRI;

public:
  Hook(const MCSubtargetInfo &STI, const mca::SourceMgr &SM, const MCInstrInfo &MCII)
      : CustomBehaviour(STI, SM, MCII) {
    std::string Error;
    const Triple &TT = STI.getTargetTriple();
    MRI.reset(TargetRegistry::lookupTarget(TT, Error)->createMCRegInfo(TT));
  }

  // The line of each instruction in the input file. The body of a macro is in a buffer
  // of its own, and an added part of a pseudo instruction has no place: these have none.
  static json::Array linesOf(ArrayRef<MCInst> Insts) {
    const cl::Option *Input = cl::SubCommand::getTopLevel().PositionalOpts.front();
    const auto File = MemoryBuffer::getFile(static_cast<const cl::opt<std::string> *>(Input)->getValue());
    const StringRef Text = File ? (*File)->getBuffer() : "";
    const char *Start = nullptr; // of the input file in the memory of the parser
    size_t Pos = 0;              // of the last instruction, on this line
    unsigned Line = 1;
    json::Array Lines;
    for (const MCInst &I : Insts) {
      const char *Loc = I.getLoc().getPointer();
      if (!Start || Loc < Start + Pos || Loc >= Start + Text.size()) {
        if (!Loc || !Text.ends_with(Loc)) { // the parser ends each buffer with a zero byte
          Lines.push_back(nullptr);
          continue;
        }
        Start = Loc + strlen(Loc) - Text.size();
        Pos = 0;
        Line = 1;
      }
      Line += Text.slice(Pos, Loc - Start).count('\n');
      Pos = Loc - Start;
      Lines.push_back(Line);
    }
    return Lines;
  }

  std::vector<std::unique_ptr<mca::View>>
  getEndViews(MCInstPrinter &, ArrayRef<MCInst> Insts) override {
    std::vector<std::unique_ptr<mca::View>> Views;
    if (Independent)
      Views.push_back(std::make_unique<IterationCut>(SrcMgr));
    if (IssueEvents)
      Views.push_back(std::make_unique<mca::IssueEventView>(STI, Insts.size()));
    if (LoopBounds)
      Views.push_back(std::make_unique<mca::LoopBoundsView>(STI, *MRI, Insts.size(), linesOf(Insts)));
    return Views;
  }
};

static mca::CustomBehaviour *make(const MCSubtargetInfo &S, const mca::SourceMgr &M, const MCInstrInfo &I) {
  return new Hook(S, M, I);
}
static const bool Registered = [] {
  for (Target *T : {&getTheX86_32Target(), &getTheX86_64Target(), &getTheAArch64leTarget(),
                    &getTheRISCV32Target(), &getTheRISCV64Target()})
    TargetRegistry::RegisterCustomBehaviour(*T, make);
  return true;
}();
} // namespace
