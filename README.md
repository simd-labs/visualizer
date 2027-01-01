# simd-labs visualizer

A static web page that runs llvm-mca on a piece of assembly and shows its
throughput, its latency, what limits it, and where the CPU has free capacity.
Under the answer it draws the pipeline timeline (dispatched, ready, issued,
executed, retired per instruction and iteration). It also draws a JSON file of
llvm-mca.

## Generating input

The page can also analyze assembly directly: paste it, or drop a `.s`
file, pick a CPU from the list (filled from `cpus.json`) and hit Run. llvm-mca
runs as WASM in a Web Worker, so the page stays
responsive; the ~12 MB binary downloads on page load and the Run button shows
progress until it is ready. A click on Run, or Ctrl+Enter, starts the runs. The
first one draws the timeline: it passes `-mtriple <group> -mcpu <cpu>
-iterations=100 -timeline -json -issue-events -loop-bounds`, keeps at most 10
iterations, and the page shows a notice when the cap cuts the output. One run of
`-iterations=1` gives the latency. More runs find the steady state: they add
`-dispatch-stats` and more iterations until it repeats.

### Loop or block

A loop is code with a jump back to a label. A block is code without such a jump. The select
`Code` lists what the page finds in the text, for x86 (AT&T and Intel), AArch64 and RISC-V:

- `Loop, lines 3 to 9`, one entry for each loop. The default is the longest loop with no loop
  in it. The page puts `LLVM-MCA-BEGIN` and `LLVM-MCA-END` comments around a loop that is only
  a part of the text. One pass is an iteration, and it waits for the results of the one before.
- `All lines, as a block`, the default when there is no loop. One pass is a run. The runs are
  independent: the page passes `-independent-iterations`, an option of its own llvm-mca.
- `All lines, as a loop body`, for a body that you pasted without its jump.
- With `LLVM-MCA-BEGIN` comments in the text, the marked lines, as a loop or as a block.

The page opens with an x86 SSE2 example loop for znver4 in the box (src/examples.js);
Run starts it. A change of CPU puts in the example for that CPU's architecture
(AArch64 AdvSIMD, RV64I), unless the box holds the user's own asm. After the first
run, a change of CPU or `Code` runs again. When the registers of the code belong to another
architecture than the CPU, Run changes the CPU and says so. After a run, the editor scrolls
to the lines that limit the code. An edit strikes the cycles through and takes the colors
from the charts until the next Run. A header button switches light and dark mode; the choice
is kept in localStorage, and without one the page follows the system setting.

### The answer

Below the two figures, one sentence says why the code takes this time, with the lines, and
one says what can help, when the limit is known and real. `Details` opens the limits, the
free capacity, the latency path and the check of the model. A wrong value of the model that changes the answer shows without a click.

- `Cycles per iteration` (or per run) is the throughput: the mean distance between retired
  iterations after the warm-up. The headline names the limit and what the code still needs without it.
  If the CPU takes in fewer micro-ops than the model, this number uses the measured width and says so.
- `Cycles from start to end` is the latency of one iteration (or run) alone, from its first issue to its last result.
  For a JSON file it is the first iteration, which shares the units with the next ones.
  The page names the longest path of dependencies inside one iteration, and the cycles that
  dispatch and units add to it.
- For a block that is slower when each run needs the result of the one before, a line gives
  that number and the chain.
- `Without it` is the highest bound when the instructions that fill the units, or the
  dependencies of the chain, are gone. A second equal chain stays.
- `Dependency chain` is the slowest cycle of dependencies: its latency divided by
  the number of iterations that it crosses. The editor, the instruction table and
  the timeline mark this chain.
- `Execution units` is the largest work on a set of units divided by the number of
  units in the set.
- `Dispatch` is the number of cycles to dispatch the micro-ops of one iteration or run.
- A bound is the limit when it is within 2% of the cycles per iteration. At 90% or
  more, the page says "mostly". Below that, it says "not determined". In both cases
  it shows the candidates.
- `Free capacity` is the count of dispatch slots and unit cycles that the code does
  not use. The instruction table shows how many more copies of each line fit.
- `Compare with a change` keeps the result as A. The next run becomes B. For
  other code, type the elements that one iteration of A and of B does: only then the page
  says which one is faster.
- The last section lists what the model leaves out and gives a `perf stat` command.

The instruction table counts the cycles that each line waits for its operands and
for a free unit. All values come from the model. The page puts the measured latencies,
throughputs and dispatch width of simdref into the bounds and computes them again. It
names a value only when the result changes by 10% or more. A chain through a zero idiom
such as `vxorps %xmm0, %xmm0, %xmm0` can be in the model only: then the page says that
the hardware does not have this limit.

### Layout

In a window of 1000 x 480 px or more, each part of the page is a pane with its own scroll.
The page starts with the assembly beside one result, and the other results are tabs:

- Drag the bar between two panes to set their sizes. The CPU flow shows all of its diagram,
  with larger text in a larger pane. It scrolls only if the text would get smaller than 10 px.
- Pull the lower edge of a pane up, and its next tab opens below it. Push the bar back down
  to the edge, and the two panes are one again.
- Drag a tab to a side of a pane to split it, to the middle to add a tab, or to the edge
  of the window to get the full side. `Escape` stops the drag.
- `⋯` moves the pane without a drag. The last two buttons maximize and close it.
- `↗` on the CPU flow opens it in a window of its own, together with the player. The two
  windows show the same run and the same cycle. The pane comes back when that window closes.
- `Panes` opens and closes each pane. The heatmap, the comparison with simdref and the data
  tables start closed. `Reset the layout` brings back the first layout.

The arrow keys move a bar or change the tab that has the focus. The browser keeps the
layout. A smaller window has one column.

### CPU flow

The waiting, retire, integer, FP/vector and memory blocks of the diagram fold. A folded
block shows the number of its instructions. In one column, each panel folds to its
heading too, and the comparison with simdref, the heatmap and the "Data tables" start
closed. The browser keeps each fold.

The CPU flow diagram shows the dispatch, scheduler-waiting,
scheduler-ready, execution-unit and retire blocks, with one box for each unit
from the CPU's scheduling model that has work in the run. A text below the boxes names the
other units. The diagram opens at the cycle that dispatches the middle iteration. Issue
events from the `-issue-events` option of our llvm-mca (`wasm/mca`) place each instruction
token on its exact busy unit. The layout follows the usual CPU block diagram,
with one box per execution port between the queues and retire. Each kind of unit has
its color, and a unit that has an instruction has a stronger tint. Red tokens are the
instructions of the limit. A token stays on the unit that does its work until the result is
ready: an instruction that loads and calculates is on the unit that calculates, and a hollow
mark shows each other unit that it uses in the cycle. In a pane the
diagram takes the order and the size that fit. There, the waiting and retire blocks are
one instruction wide, and `+3 more` is the number of the instructions that do not fit.
The blocks of units fill the height of the pane. Drag the border of a block, or press an
arrow key on it, to change its width or its height. A double click gives the first size
again. Drag a unit to give it another place in its block, or press `Shift` and an
arrow key on it. The units of this CPU then keep your order until `Reset the layout`.
The key starts closed, and a small pane shows the name of each unit without its roles.
In one column the stages go from top to bottom. A cycle slider with play and step
buttons (and a 1 to 30 cycles/s speed slider for play) moves
the tokens cycle by cycle, highlights the same column in the timeline, and
updates an aria-live line with the cycle and busy units. Dropped JSON without
issue events shows a notice instead of the diagram.

A line on each executing token shows the part of its latency that is over. Point at a
token to read in a card where it runs or what it waits for, the number of cycles that
are left, and which instructions wait for it. The tokens that the card names keep their
color. A click keeps the card on that token in the next cycles. A second click or
`Escape` closes it. While the chain that limits the loop waits for a result, the text
below the slider names the two instructions. An instruction with a memory operand can
start before the result is complete, because its load starts first. With the reduced
motion setting of the system, the tokens change place without motion.

Execution units appear under vendor-style names (`Port 0`, `ALU0`, `FP1`,
`S0`, `V2`, `L0`) in integer, FP/vector and memory bands, with dividers as
dashed "slow" units in the integer band. The names come from
`src/unit-names.json`, which maps llvm-mca resource names (`Zn4ALU0`,
`V2UnitS0`) to the port and pipe names in the Intel Optimization Reference
Manual, the AMD Software Optimization Guides and the Arm Software
Optimization Guides. `src/unit-names.js` looks them up. A resource that no
rule names is shown with its model prefix dropped and its camelCase split.
Tooltips and the data tables keep llvm-mca's own name next to the vendor
name. The file holds facts (unit names and port numbers) and short cited
quotes only, no copied text or images. Each rule's `source` field records
its URL.

### JSON by hand

To generate the same JSON by hand (fixtures are pinned to LLVM 23, because
the browser WASM build of llvm-mca tracks llvmorg-23.1.4 and the tests
compare its output against these fixtures):

```
llvm-mca-23 -mcpu=znver4 -timeline -iterations=3 -json loop.s > out.json
llvm-mca-23 --mtriple=aarch64-unknown-linux-gnu -mcpu=neoverse-v2 \
    -timeline -iterations=3 -json loop_a64.s > out.json
```

`-timeline-max-iterations` defaults to 10, so with higher `-iterations`
values the JSON timeline keeps only the first 10 iterations. `-timeline-max-cycles`
defaults to 80: llvm-mca keeps the rows before the first instruction that has not
retired by that cycle. The cycle cap can leave a partial last iteration, or no rows
at all. The page draws what the file contains, shows a partial last iteration as is,
and shows a notice that names the cap that cut it. Raise the limits on the llvm-mca
command line, and use `-timeline-max-cycles=0` for no cycle limit.

## Running

Serve the directory with any static server and open index.html:

```
python3 -m http.server
```

## Building the WASM

Run `bash wasm/build.sh` to build the WASM tools into `wasm/dist/`.
The build makes llvm-mca and llvm-mc 23.1.4 (X86, AArch64, RISCV) with
Emscripten 6.0.12, and the XED decoder. The output is: llvm-mca.js,
llvm-mca.wasm, llvm-mc.js, llvm-mc.wasm, xedform.cjs, xedform.wasm,
LLVM's LICENSE.TXT and XED's XED-LICENSE.
The LLVM sources stay unmodified. `wasm/mca` builds the stock `llvm-mca` files together
with three JSON-only options of its own. `-issue-events` prints the units of each issue.
`-loop-bounds` prints the source line of each instruction, the dependencies, the unit
sets of each use, the mispredict penalty and the reorder buffer size.
`-independent-iterations` removes the register dependencies between iterations. The
options use the `CustomBehaviour` hook that LLVM has for its targets.
Source and build trees default to `~/.cache/visualizer-wasm`; set `WORK` to
put them elsewhere, and `NATIVE_TOOL_DIR` if llvm-tblgen is not in
`/usr/lib/llvm-23/bin`. `wasm/test.mjs` diffs the module's JSON against the
fixtures; `wasm/cpus.mjs` regenerates `cpus.json`, the list of CPUs with a
real scheduling model.

The Pages CI (`.github/workflows/pages.yml`) builds the WASM from a cached
`WORK` on every push, runs all the tests against it, and deploys the page
with `wasm/dist/` to GitHub Pages.

## Tests

```
sh test/gen-fixtures.sh              # regenerate test/fixtures/*
node --test test/corpus.test.mjs     # compiled-kernel corpus (test/corpus/asm, no compiler needed); sh test/gen-corpus.sh regenerates it with clang++-23
npm test                             # node tests + playwright tests
```

The node tests check every JSON timeline row against llvm-mca's text
timeline output. `test/analysis.test.mjs` checks each bound on loops with a known
answer, and `test/perf.spec.mjs` does the tasks of a performance engineer on the
page. Each check also runs on a copy with one planted defect and must fail there.
The other playwright tests drop or pick each fixture, then check
the rendered rows, cycles, tooltips, heatmap cells and table views against the JSON.

## Credit

Data model and timelines come from llvm-mca, part of the LLVM project
(https://llvm.org, Apache-2.0 with LLVM exceptions).
