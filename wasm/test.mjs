// Diff WASM llvm-mca JSON output against the committed fixtures for the three
// fixture loops, then re-run one fixture with a swapped -mcpu to prove the
// comparison can actually fail. Then check -issue-events: summing each unit's
// cycles over all issue events must reproduce the ResourcePressureView cells
// (per instruction, plus the per-iteration totals row) at llvm-mca's printed
// precision. Port of the spike's check_issue_events.py to JS.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { run } from './run.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fix = join(root, 'test/fixtures');
const cases = JSON.parse(readFileSync(join(root, 'wasm/fixture-cases.json'), 'utf8'));

let failed = 0;
const fail = msg => { console.log(`FAIL ${msg}`); failed = 1; };

for (const c of cases) {
  const expected = readFileSync(join(fix, c.fixture), 'utf8');
  const { exit, stdout, stderr } = run(readFileSync(join(fix, c.input), 'utf8'), c.args);
  const ok = exit === 0 && stdout === expected;
  if (!ok) failed = 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${c.fixture} exit=${exit}` +
    (ok ? '' : ` stderr=${JSON.stringify(stderr.slice(0, 200))}` +
      ` cmp=${stdout === expected ? 'same' : 'DIFF'}`));
}

// Mutation: same loop, different -mcpu must not match.
const c0 = cases[0];
const wrong = run(readFileSync(join(fix, c0.input), 'utf8'),
  c0.args.map(a => a === c0.swap.from ? c0.swap.to : a));
const mutationCaught = wrong.exit === 0 && wrong.stdout !== readFileSync(join(fix, c0.fixture), 'utf8');
console.log(`${mutationCaught ? 'PASS' : 'FAIL'} mutation ${c0.swap.from} -> ${c0.swap.to}: diff ${mutationCaught ? 'non-empty' : 'empty'}`);
if (!mutationCaught) failed = 1;

// Issue events vs ResourcePressureView, cell by cell.
// env DROP_UNIT=u drops that unit's issue events (mutation: must fail).
const DROP_UNIT = 'DROP_UNIT' in process.env ? Number(process.env.DROP_UNIT) : null;
const round2 = v => Math.round(100 * v) / 100;
for (const c of cases) {
  const iters = Number(c.args.find(a => a.startsWith('-iterations=')).split('=')[1]);
  const source = readFileSync(join(fix, c.input), 'utf8');
  const res = run(source, [...c.args, '-issue-events']);
  if (res.exit !== 0) { fail(`${c.fixture} issue-events run exit=${res.exit}`); continue; }
  const on = JSON.parse(res.stdout);
  let match = 0, mismatch = 0;
  for (const reg of on.CodeRegions) {
    const nInst = reg.Instructions.length;
    const tl = reg.TimelineView.TimelineInfo;
    const nUnits = on.TargetInfo.Resources.length;
    // LLVM 23 pads multi-unit resource names with a control character (unit
    // id within the group, e.g. "Zn4FP45\x01"); WASM events print ".1" instead.
    const norm = n => n.replace(/[\x00-\x1f]/g, ch => String(ch.charCodeAt(0)));
    const resNames = new Set(on.TargetInfo.Resources.map(norm));
    // Every event: indices in range, cycle inside its timeline instance's
    // [issued, executed) window, unit id < nUnits and its name in TargetInfo.
    for (const ev of reg.IssueEventView.IssueEvents) {
      const row = tl[ev.instruction + ev.iteration * nInst];
      if (ev.instruction < 0 || ev.instruction >= nInst ||
          ev.iteration < 0 || ev.iteration >= iters || !row ||
          ev.cycle < row.CycleIssued || ev.cycle >= row.CycleExecuted)
        { mismatch++; console.log(`[${c.fixture}] BAD EVENT ${JSON.stringify(ev)}`.slice(0, 200)); continue; }
      for (const u of ev.units)
        if (u.unit < 0 || u.unit >= nUnits || !resNames.has(norm(u.name))) {
          mismatch++;
          console.log(`[${c.fixture}] BAD UNIT ${JSON.stringify(u)}`);
        }
    }
    // (inst, unit) -> fraction the events hold that unit over all iterations.
    const sums = new Map();
    for (const ev of reg.IssueEventView.IssueEvents)
      for (const u of ev.units) {
        if (u.unit === DROP_UNIT) continue;
        const k = `${ev.instruction},${u.unit}`;
        sums.set(k, (sums.get(k) ?? 0) + u.cycles_num / u.cycles_den);
      }
    // inst -> unit -> usage; inst == nInst is the per-iteration totals row.
    const rpi = new Map();
    for (const cell of reg.ResourcePressureView.ResourcePressureInfo) {
      if (!rpi.has(cell.InstructionIndex)) rpi.set(cell.InstructionIndex, new Map());
      rpi.get(cell.InstructionIndex).set(cell.ResourceIndex, cell.ResourceUsage);
    }
    for (let i = 0; i < nInst; i++) {
      for (const u of rpi.get(i)?.keys() ?? []) {
        const want = round2(rpi.get(i).get(u) * iters);
        const got = sums.get(`${i},${u}`) ?? 0;
        if (Math.abs(got - want) < 1e-9) match++;
        else {
          mismatch++;
          if (mismatch <= 5)
            console.log(`[${c.fixture}] MISMATCH inst=${i} unit=${u}: events=${got} want=${want}`);
        }
      }
    }
    // Totals row per unit column: sum of the column's printed per-inst cells
    // gives llvm-mca's printed total, so comparing event-sums against that
    // one printed number avoids the 1/3 accumulation mismatch.
    for (const [u, totUsage] of rpi.get(nInst) ?? []) {
      const want = round2(totUsage * iters);
      let got = 0;
      for (const [k, v] of sums) if (Number(k.split(',')[1]) === u) got += v;
      if (Math.abs(got - want) < 1e-9) match++;
      else {
        mismatch++;
        if (mismatch <= 5)
          console.log(`[${c.fixture}] TOT MISMATCH unit=${u}: events=${got} want=${want}`);
      }
    }
  }
  const expectedCells = { 'znver4.json': 30, 'skylake.json': 15, 'neoverse-v2.json': 22 }[c.fixture];
  const ok = mismatch === 0 && match === expectedCells;
  if (match !== expectedCells) fail(`${c.fixture} expected ${expectedCells} cells, compared ${match}`);
  if (!ok) failed = 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${c.fixture} issue-events: ${match} cells matched, ${mismatch} mismatched`);
}

// -independent-iterations: no register dependency goes from one iteration to
// the next one. Its absence from the runs above is the byte-identical check.
const X86 = ['-mtriple=x86_64-pc-linux-gnu', '-mcpu=znver4'];
const V2 = ['-mtriple=aarch64-unknown-linux-gnu', '-mcpu=neoverse-v2'];
const A55 = ['-mtriple=aarch64-unknown-linux-gnu', '-mcpu=cortex-a55'];
const P670 = ['-mtriple=riscv64-unknown-linux-gnu', '-mcpu=sifive-p670'];
const SKL = ['-mtriple=x86_64-pc-linux-gnu', '-mcpu=skylake'];
const INDEP = '-independent-iterations';
const region = (source, args) => {
  const r = run(source, [...args, '-json']);
  if (r.exit !== 0) throw new Error(`llvm-mca ${args.join(' ')}: ${r.stderr.slice(0, 300)}`);
  return JSON.parse(r.stdout).CodeRegions[0];
};
// Steady-state cycles for each iteration: the second hundred iterations.
const steady = (source, args) => {
  const [a, b] = [100, 200].map(n => region(source, [...args, `-iterations=${n}`]).SummaryView.TotalCycles);
  return (b - a) / 100;
};
const lines = insts => insts.join('\n') + '\n';
const check = (name, ok, got) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} independent: ${name}: ${got}`);
  if (!ok) failed = 1;
};

// Code that waits for its own last run: a chain without the option, llvm-mca's
// own reciprocal throughput with it, or the given number of cycles.
for (const [cpu, inst, cycles] of [
  [X86, 'addps %xmm0, %xmm2'],
  [V2, 'fadd v2.4s, v2.4s, v0.4s'],
  [P670, 'fadd.s fa2, fa2, fa0'],
  [A55, 'fadd v2.4s, v2.4s, v0.4s'],
  [SKL, 'adcq %rbx, %rax'],                  // flag chain
  [X86, 'cvtsi2ss %ebx, %xmm1'],             // merges into xmm1
  [X86, 'movss %xmm0, %xmm1'],               // partial write
  // An eliminated move leaves an alias for the next iteration.
  [X86, 'movaps %xmm2, %xmm0\naddps %xmm3, %xmm2\nmovaps %xmm5, %xmm2\naddps %xmm0, %xmm5'],
  // ld2 reads and writes a pair of registers, and fadd writes only one of them.
  [V2, 'fadd v0.4s, v0.4s, v2.4s\nld2 { v0.s, v1.s }[1], [x2]', 1],
]) {
  const source = lines([inst]);
  const want = cycles ?? region(source, cpu).SummaryView.BlockRThroughput;
  const plain = steady(source, cpu), indep = steady(source, [...cpu, INDEP]);
  check(`${inst.replaceAll('\n', '; ')} ${cpu[1]}`, plain >= 1.5 * want && Math.abs(indep - want) <= 0.02,
    `${plain} -> ${indep} cycles (throughput ${want})`);
}

// An 8-bit write merges into its full register. Its latency is one cycle, so it
// never makes a chain by itself: look at its wait for a slow write of rax.
for (const inst of ['sete %al', 'movb $1, %al']) {
  const src = lines([inst, 'imulq $3, %rbx, %rax']);
  const [plain, indep] = [[], [INDEP]].map(x => region(src, [...X86, ...x, '-timeline', '-iterations=8'])
    .TimelineView.TimelineInfo.filter((r, i) => i % 2 === 0 && r.CycleReady > r.CycleDispatched).length);
  check(`${inst} after the last write of rax`, plain === 7 && indep === 0, `waits in ${plain} -> ${indep} of 8 iterations`);
}

// A chain inside one iteration stays: each link starts after the one before it,
// in every iteration.
for (const [cpu, chain] of [
  [X86, ['addps %xmm0, %xmm2', 'addps %xmm2, %xmm3', 'addps %xmm3, %xmm4']],
  [V2, ['fadd v2.4s, v2.4s, v0.4s', 'fadd v3.4s, v3.4s, v2.4s', 'fadd v4.4s, v4.4s, v3.4s']],
  [P670, ['fadd.s fa2, fa2, fa0', 'fadd.s fa3, fa3, fa2', 'fadd.s fa4, fa4, fa3']],
  [A55, ['fadd v2.4s, v2.4s, v0.4s', 'fadd v3.4s, v3.4s, v2.4s', 'fadd v4.4s, v4.4s, v3.4s']],
]) {
  const reg = region(lines(chain), [...cpu, INDEP, '-timeline', '-iterations=10', '-timeline-max-cycles=0']);
  const tl = reg.TimelineView.TimelineInfo;
  const latency = reg.InstructionInfoView.InstructionList[0].Latency;
  const bad = tl.filter((r, i) => i % 3 && r.CycleIssued < tl[i - 1].CycleIssued + latency).length;
  check(`chain in one iteration ${cpu[1]}`, tl.length === 30 && bad === 0,
    `${bad} of 20 links issue before their input`);
}

// An eliminated move makes xmm1 an alias of xmm0. The alias must not reach into
// the next iteration, where the read of xmm1 comes after a new write of xmm0.
{
  const src = lines(['sqrtps %xmm4, %xmm0', 'addps %xmm1, %xmm2', 'movaps %xmm0, %xmm1']);
  const reg = region(src, [...X86, INDEP, '-timeline', '-iterations=8']);
  const tl = reg.TimelineView.TimelineInfo;
  const waits = tl.filter((r, i) => i % 3 === 1 && r.CycleReady > r.CycleDispatched).length;
  const eliminated = tl.filter((r, i) => i % 3 === 2 && r.CycleExecuted === r.CycleDispatched).length;
  check('alias of an eliminated move', waits === 0 && eliminated > 0,
    `${waits} reads of xmm1 wait, ${eliminated} moves eliminated`);
}

// btver2 eliminates only moves of a known zero. The zero that xmm1 gets at the
// end of an iteration is not known in the next one.
{
  const src = lines(['movaps %xmm1, %xmm2', 'xorps %xmm1, %xmm1']);
  const [plain, indep] = [[], [INDEP]].map(x => region(src, ['-mtriple=x86_64-pc-linux-gnu', '-mcpu=btver2', ...x,
    '-timeline', '-iterations=8']).TimelineView.TimelineInfo.filter((r, i) => i % 2 === 0 && r.CycleExecuted === r.CycleDispatched).length);
  check('known zero', plain === 7 && indep === 0, `${plain} -> ${indep} of 8 moves eliminated`);
}

// Memory order is not a register dependency: it stays.
{
  const src = lines(['addq %rax, (%rdi)']);
  const alias = steady(src, [...X86, INDEP, '-noalias=false']), free = steady(src, [...X86, INDEP]);
  check('store to load stays with -noalias=false', alias > 2 * free, `${alias} cycles, ${free} without alias`);
}

// Reference without the option: `copies` copies of the block with renamed
// registers, enough of them that each chain from one pass to the next is
// shorter than a pass. {0} and {1} are the registers that a copy writes.
const renamed = (block, pools, copies) => lines(Array.from({ length: copies }, (_, c) =>
  block.map(inst => pools.reduce((s, pool, k) => s.replaceAll(`{${k}}`, pool[c]), inst))).flat());
const seq = (prefix, from, n, suffix = '') => Array.from({ length: n }, (_, i) => `${prefix}${from + i}${suffix}`);
const XMM = [seq('%xmm', 0, 7), seq('%xmm', 7, 7)];
const R64 = [['%rax', '%rbx', '%rcx', '%rdx', '%rsi', '%rbp'], ['%r8', '%r9', '%r10', '%r11', '%r12', '%r13']];
const VREG = [seq('v', 0, 12, '.4s'), seq('v', 12, 12, '.4s')];
const XREG = [seq('x', 0, 9), seq('x', 9, 9)];
const FREG = [seq('ft', 0, 8), seq('fa', 0, 8)];
const fpA64 = ['fmul {0}, v30.4s, v31.4s', 'fadd {1}, {1}, {0}', 'fadd {0}, {0}, {1}'];
const intA64 = ['ldr {0}, [x20]', 'mul {1}, {1}, {0}', 'add {1}, {1}, {0}'];
// In order, a chain inside the block hides the one between iterations, unless
// the block starts with the accumulator and ends before its latency.
const fpA55 = ['fadd {1}, {1}, v30.4s', 'fmul {0}, v30.4s, v31.4s', 'add x20, x20, #16'];
const intA55 = ['mul {1}, {1}, x21', 'ldr {0}, [x20]', 'add x22, x22, #1'];
for (const [cpu, pools, block] of [
  [X86, XMM, ['movaps %xmm14, {0}', 'mulps %xmm15, {0}', 'addps {0}, {1}']],
  [X86, XMM, ['cvtsi2ss %r15d, {0}', 'mulss %xmm15, {0}', 'addss {0}, {1}']],
  [X86, R64, ['imulq %r15, {0}', 'addq %r14, {0}', 'addq {0}, {1}']],
  [X86, R64, ['imulq %r15, {1}', 'addq (%rdi), {0}', 'adcq $0, {1}']],
  [V2, VREG, fpA64],
  [V2, XREG, intA64],
  [A55, VREG, fpA55],
  [A55, XREG, intA55],
  [P670, FREG, ['fmul.s {0}, fs0, fs1', 'fadd.s {1}, {1}, {0}', 'fadd.s {0}, {0}, {1}']],
]) {
  const copies = pools[0].length;
  const source = renamed(block, pools, 1);
  const ref = steady(renamed(block, pools, copies), cpu) / copies;
  const plain = steady(source, cpu), indep = steady(source, [...cpu, INDEP]);
  check(`${block[0]}; ... ${cpu[1]} against ${copies} renamed copies`,
    Math.abs(indep - ref) <= 0.02 * ref && plain > 1.1 * ref,
    `plain ${plain}, option ${indep}, reference ${+ref.toFixed(3)}`);

  // LoopBoundsView describes the loop, so the option must not change it.
  const bounds = [[], [INDEP]].map(x => JSON.stringify(region(source, [...cpu, '-loop-bounds', ...x]).LoopBoundsView));
  check(`Dependencies ${cpu[1]}`, bounds[0] === bounds[1] && bounds[0].includes('"distance":1'),
    bounds[0] === bounds[1] ? 'same' : 'DIFF');
}

if (failed) fail('see MISMATCH or FAIL lines above');
process.exit(failed);
