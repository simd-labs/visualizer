// The metrics of src/analysis.js, and the check against simdref in src/answer.js,
// on loops whose values are known by hand. Each check runs twice: on the module,
// where it must pass, and on a copy with one planted defect, where it must fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { run } from '../wasm/run.mjs';
import * as analysis from '../src/analysis.js';
import * as answer from '../src/answer.js';
import * as model from '../src/model.js';
import { buildAnnotations } from '../src/simdref.js';

const X = 'x86_64-unknown-linux-gnu';
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a}, expected ${b}`);

const outputs = new Map();
function mca(asm, cpu, args = [], iterations = 400) {
  const key = [asm, cpu, args, iterations].join();
  if (!outputs.has(key)) {
    const triple = cpu.startsWith('neoverse') || cpu.startsWith('cortex') ? 'aarch64-unknown-linux-gnu'
      : cpu.startsWith('sifive') ? 'riscv64-unknown-linux-gnu' : X;
    const r = run(asm, [`-mtriple=${triple}`, `-mcpu=${cpu}`,
      `-iterations=${iterations}`, '-timeline', `-timeline-max-iterations=${iterations}`, '-timeline-max-cycles=0',
      '-json', '-issue-events', '-dispatch-stats', '-loop-bounds', ...args]);
    assert.equal(r.exit, 0, r.stderr);
    outputs.set(key, r.stdout);
  }
  return JSON.parse(outputs.get(key));
}
const loop = (body) => `loop:\n${body}\ndecq %rcx\njne loop\n`;
const repeatRows = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const repeat = (n, f) => repeatRows(n, f).join('\n');
const bound = (a, kind) => a.bounds.find((b) => b.kind === kind);

const oneAccumulator = loop('vfmadd231ps (%rsi), %ymm15, %ymm0');
const fourAccumulators = loop(repeat(4, (i) => `vfmadd231ps ${32 * i}(%rsi), %ymm15, %ymm${i}`));
const memorySum = loop('movss (%rsi), %xmm0\naddss %xmm15, %xmm0\nmovss %xmm0, (%rsi)');
const convert = (zero) => loop(`${zero}\nvcvtsi2sdq %rcx, %xmm0, %xmm0\nvmulsd %xmm0, %xmm0, %xmm1\nvmovsd %xmm1, (%rdi,%rcx,8)`);

// The line of the check against simdref. `rows`: for a mnemonic, with or without its
// form, the cycles per instruction and the latencies as 'start>target=value'.
function checkLine(m, asm, cpu, rows, { kind = 'measured', args, iterations } = {}) {
  const json = mca(asm, cpu, args, iterations);
  const { Instructions: instructions } = json.CodeRegions[0];
  const model = { instructions, lines: instructions.map((_, i) => i + 1), analysis: analysis.analyze(json) };
  const records = Object.fromEntries(Object.entries(rows).map(([mnemonic, [tpLoop, ...pairs]]) => [mnemonic, { measurements: [{
    uarch: 'core', sourceKind: kind, tpLoop, latencyPairs: pairs.map((p) => { const [start, target, ...value] = p.replace('>', '=').split('='); return { start, target, value: value.join('=') }; }),
  }] }]));
  return m.modelCheck(buildAnnotations(model, json, instructions.map((t) => Object.keys(rows).find((key) => key.split(' ')[0] === t.split('\t')[0]) ?? null), records, 'core'), model);
}
const same = (n) => `With the measured values of simdref this limit changes by less than 10% (${n} compared).`;
const NOTHING = 'simdref has no measured value to compare with this limit.';
const other = (values, cycles) => `The model can be wrong here. simdref, a table of measured instructions, has other values: ${values}. With the measured values the loop needs at least ${cycles} cycles.`;

// the page's way: the latency from a run of one iteration
const analyzed = (m, asm, cpu, { args, block = false } = {}) => m.analyze(mca(asm, cpu, args), { block, alone: mca(asm, cpu, args, 1) });

const checks = {
  'latency: one instruction alone takes its latency'(m) {
    for (const [text, cpu] of [['vfmadd231ps %ymm15, %ymm14, %ymm0', 'znver4'], ['vmovups (%rsi), %ymm0', 'skylake'], ['imulq %rax, %rbx', 'alderlake'],
      ['ldr q0, [x0]', 'cortex-a55'], ['fmul v0.4s, v1.4s, v2.4s', 'neoverse-v2']]) {
      const a = analyzed(m, `${text}\n`, cpu, { block: true });
      assert.equal(a.latency, a.info[0].Latency, `${text} on ${cpu}`);
    }
  },
  'latency: a later iteration does not count, also when it takes the divider first'(m) {
    const asm = 'vdivsd %xmm1, %xmm2, %xmm3\nvdivsd %xmm3, %xmm4, %xmm5\n';
    assert.equal(analyzed(m, asm, 'znver4', { block: true }).latency, 26);
    // a dropped file has no run of one iteration
    assert.equal(m.analyze(mca(asm, 'znver4')).latency, 28);
  },
  'latency: unknown when a file does not have the whole first iteration'(m) {
    const json = structuredClone(mca('imulq %rax, %rbx\nimulq %rbx, %rcx\n', 'znver4'));
    json.CodeRegions[0].TimelineView.TimelineInfo.length = 1;
    assert.equal(m.analyze(json).latency, null);
  },
  'longest path: a late read makes a step shorter, and no edge of the next iteration is on it'(m) {
    // 0 writes in 5 cycles and 1 reads 2 late; 2 is alone and slower than 0; the edge of distance 1 is no part
    const info = [{ Latency: 5 }, { Latency: 4 }, { Latency: 6 }];
    const edges = [{ from: 0, to: 1, distance: 0, write: 5, latency: 3 }, { from: 0, to: 2, distance: 1, write: 5, latency: 50 }];
    assert.deepEqual(m.longestPath(info, edges), { cycles: 7, steps: [{ instruction: 0, cycles: 5 }, { instruction: 1, cycles: 2 }] });
  },
  'longest path: three multiplies in a row make the latency'(m) {
    const a = analyzed(m, 'imulq %rax, %rbx\naddq %rsi, %rdi\nimulq %rbx, %rcx\nimulq %rcx, %rdx\n', 'znver4', { block: true });
    assert.deepEqual([a.latency, a.path], [9, { cycles: 9, steps: [0, 2, 3].map((instruction) => ({ instruction, cycles: 3 })) }]);
  },
  'a block has no register edge to the next run, and its memory edges stay'(m) {
    const a = m.analyze(mca(memorySum, 'skylake', ['-noalias=false']), { block: true });
    assert.deepEqual(a.edges.filter((e) => e.distance && e.register !== 'memory'), []);
    assert.ok(a.edges.some((e) => e.distance && e.register === 'memory'), 'no memory edge to the next run');
    assert.equal(bound(m.analyze(mca(oneAccumulator, 'znver4'), { block: true }), 'latency').cycles, 0);
    assert.equal(bound(m.analyze(mca(oneAccumulator, 'znver4')), 'latency').cycles, 4);
  },
  'independent runs: the ports set the throughput of a multiply-add, and the chain of a loop body stays visible'(m) {
    const body = 'vfmadd231ps (%rsi), %ymm15, %ymm0\n';
    const a = analyzed(m, body, 'znver4', { args: ['-independent-iterations'], block: true });
    near(a.cycles, 0.5, 'cycles per run');
    assert.equal(a.latency, 11);
    assert.equal(a.serial.cycles, 4);
    // no chain that is slower than the block: no line
    const shuffles = 'addq $32, %rsi\nvpermps %ymm15, %ymm14, %ymm0\nvpermps %ymm15, %ymm14, %ymm1\nvpermps %ymm15, %ymm14, %ymm2\n';
    assert.equal(analyzed(m, shuffles, 'skylake', { args: ['-independent-iterations'], block: true }).serial, null);
    assert.equal(analyzed(m, body, 'znver4').serial, null);
  },
  'steady state: the warm-up does not count, and a period of 2 gives a half cycle'(m) {
    // 40 iterations of warm-up at 9 cycles, then 3 and 4 cycles in turn
    const retired = [0];
    for (let i = 1; i < 100; i++) retired.push(retired[i - 1] + (i < 40 ? 9 : i % 2 ? 3 : 4));
    const s = m.steadyState(retired);
    near(s.cycles, 3.5, 'cycles');
    assert.equal(s.period, 2);
  },
  'steady state: an odd window of a loop with a period is exact'(m) {
    const retired = [0];
    for (let i = 1; i < 101; i++) retired.push(retired[i - 1] + (i % 3 ? 5 : 6));
    near(m.steadyState(retired).cycles, 16 / 3, 'cycles');
  },
  'dispatch bound counts micro-ops, not instructions'(m) {
    // 3 instructions, 6 micro-ops, width 4
    near(m.dispatchBound([2, 2, 2], 4), 1.5, 'bound');
  },
  'dispatch bound: an instruction does not start in a group that is too small'(m) {
    // width 4: [3] [3] needs 2 groups, 6 micro-ops / 4 would give 1.5
    near(m.dispatchBound([3, 3], 4), 2, 'bound');
    // 9 micro-ops on width 4 take 4 + 4 + 1, and the next group has 3 slots left
    near(m.dispatchBound([9, 3], 4), 3, 'bound');
  },
  'port bound: two uses of one unit and one use of either unit'(m) {
    // unit 0 has 2 cycles of its own; both units have 3 cycles of work, 1.5 each
    const uses = [{ cycles: 2, units: [0] }, { cycles: 1, units: [0, 1] }];
    const { cycles, units } = m.portBound(uses);
    assert.deepEqual({ cycles, units }, { cycles: 2, units: [0] });
  },
  'port bound: the best set is a union that no use names'(m) {
    // 01 and 12 each have 2 cycles on 2 units; together 6 cycles on units 0, 1, 2
    const uses = [{ cycles: 3, units: [0, 1] }, { cycles: 3, units: [1, 2] }];
    const { cycles, units } = m.portBound(uses);
    assert.deepEqual({ cycles, units }, { cycles: 2, units: [0, 1, 2] });
  },
  'port bound: a reserved group serves one use at a time'(m) {
    const uses = [{ cycles: 5, units: [0, 1], reserved: true }, { cycles: 4, units: [0, 1], reserved: true }];
    near(m.portBound(uses).cycles, 9, 'bound');
  },
  'latency bound: the slowest cycle per iteration, not the longest path'(m) {
    // 0 to 1 to 0 has 7 cycles over 2 iterations; 2 to 2 has 4 cycles over 1; 0 to 2 has 50 and is no cycle
    const edges = [
      { from: 0, to: 1, latency: 3, distance: 1 },
      { from: 1, to: 0, latency: 4, distance: 1 },
      { from: 2, to: 2, latency: 4, distance: 1 },
      { from: 0, to: 2, latency: 50, distance: 0 },
    ];
    const b = m.latencyBound(3, edges);
    near(b.cycles, 4, 'bound');
    assert.deepEqual(b.chain.map((e) => e.to), [2]);
    // 0 to 1 in one iteration and back in the next one: 7 cycles over 1 iteration beats 5
    near(m.latencyBound(3, [{ from: 0, to: 1, latency: 3, distance: 0 }, { from: 1, to: 0, latency: 4, distance: 1 }, { from: 2, to: 2, latency: 5, distance: 1 }]).cycles, 7, 'bound');
  },
  'memory order: a load, an add and a store on one address'(m) {
    const info = [{ mayLoad: true, Latency: 5 }, { Latency: 4 }, { mayStore: true, Latency: 1 }];
    const edges = m.memoryEdges(info).map((e) => [e.from, e.to, e.distance, e.latency]);
    assert.deepEqual(edges, [[0, 2, 0, 5], [2, 0, 1, 1], [2, 2, 1, 1]]);
  },
  'one accumulator: the latency chain is the limit, 4 cycles'(m) {
    const a = m.analyze(mca(oneAccumulator, 'skylake'));
    near(a.cycles, 4, 'cycles');
    assert.deepEqual(a.limits.map((l) => l.kind), ['latency']);
    assert.deepEqual(a.limits[0].chain.map((e) => [e.from, e.to, e.register]), [[0, 0, 'YMM0']]);
  },
  'four accumulators: 4 times the work in the same 4 cycles, the ports need 2'(m) {
    const a = m.analyze(mca(fourAccumulators, 'znver4'));
    near(a.cycles, 4, 'cycles');
    near(bound(a, 'ports').cycles, 2, 'port bound');
    assert.deepEqual(a.limits.map((l) => l.kind), ['latency']);
    // 6 slots x 4 cycles - 6 micro-ops
    near(a.freeSlots, 18, 'free slots');
  },
  'five shuffles on one port: 5 cycles, port 5 is full'(m) {
    const json = mca(loop(repeat(5, (i) => `vpermps %ymm15, %ymm14, %ymm${i}`)), 'skylake');
    const a = m.analyze(json);
    near(a.cycles, 5, 'cycles');
    assert.deepEqual(a.limits.map((l) => l.kind), ['ports']);
    const port5 = json.TargetInfo.Resources.indexOf('SKLPort5');
    assert.deepEqual(a.limits[0].units, [port5]);
    near(a.load[port5], 5, 'load of port 5');
  },
  'the divider: two vdivpd ymm on Zen 4 take 5 cycles each'(m) {
    const a = m.analyze(mca(loop('vdivpd %ymm15, %ymm14, %ymm0\nvdivpd %ymm15, %ymm14, %ymm1'), 'znver4'));
    near(a.cycles, 10, 'cycles');
    assert.deepEqual(a.limits.map((l) => l.kind), ['ports']);
  },
  'an instruction with more micro-ops than the width counts one time'(m) {
    // idivl has 66 micro-ops on Skylake: the group of ports 0, 1, 5 and 6 is reserved for 34 cycles
    const a = m.analyze(mca(loop('idivl %r8d'), 'skylake'));
    near(a.uops, 68, 'micro-ops');
    near(bound(a, 'ports').cycles, 34, 'port bound');
  },
  'dispatch: 24 micro-ops on 6 slots take 4 cycles and leave none free'(m) {
    const a = m.analyze(mca(loop(repeat(22, () => 'nop')), 'skylake'));
    near(a.cycles, 4, 'cycles');
    assert.deepEqual(a.limits.map((l) => l.kind), ['dispatch']);
    near(a.freeSlots, 0, 'free slots');
  },
  'a chain through memory shows only when loads can alias stores'(m) {
    near(m.analyze(mca(memorySum, 'skylake')).cycles, 1, 'cycles without alias');
    const a = m.analyze(mca(memorySum, 'skylake', ['-noalias=false']));
    near(a.cycles, 10, 'cycles'); // load 5 + add 4 + store 1
    assert.deepEqual(a.limits.map((l) => l.kind), ['latency']);
    assert.deepEqual(a.limits[0].chain.map((e) => e.from).sort(), [0, 1, 2]);
  },
  'a partial write merges with the last write of the full register'(m) {
    // Zen 4 renames %al and %ax with %rax: the new part waits for the old rest
    for (const [body, cycles] of [
      ['movb %dl, %al\nimulq $3, %rax, %rax', 4], // merge 1 + imul 3
      ['cmpq %rsi, %rdi\nsete %al\naddq %rax, %rax', 2], // merge 1 + add 1
      ['movw (%rsi), %ax\nrorq $7, %rax\naddq $2, %rsi', 5], // load 5, and ror ends before the load does
    ]) {
      const a = m.analyze(mca(loop(body), 'znver4'));
      near(a.cycles, cycles, body);
      assert.deepEqual(a.limits.map((l) => l.kind), ['latency'], body);
      near(a.limits[0].cycles, cycles, body);
    }
    // Skylake renames %al alone: imul 3
    near(bound(m.analyze(mca(loop('movb %dl, %al\nimulq $3, %rax, %rax'), 'skylake')), 'latency').cycles, 3, 'no merge');
  },
  'without the limit: a second equal chain or unit set stays'(m) {
    const next = (body) => {
      const { kind, cycles, second } = m.nextBound(m.analyze(mca(loop(body), 'skylake')));
      return [kind, +cycles.toFixed(6), second];
    };
    const chain = (i) => `mulsd %xmm8, %xmm${i}\naddsd %xmm9, %xmm${i}`;
    assert.deepEqual(next(`${chain(0)}\n${chain(1)}`), ['latency', 8, true]); // 4 + 4, two times
    // 6 shuffles on port 5 are the limit, 5 pdep on port 1 stay
    assert.deepEqual(next(`${repeat(6, (i) => `vshufps $1, %xmm9, %xmm8, %xmm${i}`)}\n${repeat(5, () => 'pdepq %r9, %r8, %r10')}`), ['ports', 5, true]);
    // one accumulator with 6 loads: without the chain the load ports need 3
    assert.deepEqual(next(`vaddps %ymm8, %ymm0, %ymm0\n${repeat(6, (i) => `vmovups (%rsi), %ymm${i + 1}`)}`), ['ports', 3, false]);
  },
  'one bound explains 90% of the cycles: it is mostly the limit'(m) {
    // the divider has 5 + 6 cycles of work, the loop takes 11.34
    const a = m.analyze(mca(loop('vmovups (%rsi), %ymm0\nvdivps %ymm1, %ymm0, %ymm2\nvsqrtps %ymm2, %ymm3\nvaddps %ymm3, %ymm4, %ymm4\nvmulps %ymm3, %ymm5, %ymm6\nvmovups %ymm6, (%rdi)\naddq $32, %rsi\naddq $32, %rdi'), 'skylake'));
    assert.ok(a.settled && a.cycles > 11.3 && a.cycles < 11.4, `cycles ${a.cycles}`);
    assert.deepEqual([a.limits, a.mostly.kind, a.mostly.cycles], [[], 'ports', 11]);
    // 8 of 15.13 cycles are not
    const div = m.analyze(mca(loop('movq (%rsi), %rax\nxorl %edx, %edx\ndivq %r8\naddq %rax, %r9\naddq $8, %rsi'), 'skylake'));
    assert.deepEqual([div.limits, div.mostly], [[], null]);
  },
  'waits: the accumulator waits for its operand, the counter does not'(m) {
    const a = m.analyze(mca(oneAccumulator, 'skylake'));
    assert.ok(a.waits[0].operands > 10, `vfmadd231ps waits ${a.waits[0].operands}`);
    assert.ok(a.waits[0].operands > 10 * a.waits[0].unit);
  },
  'no bound explains the loop: the limit is not determined'(m) {
    // cortex-a55 issues in order: the load latency stalls the loop, and it is on no loop-carried chain
    const a = m.analyze(mca('loop:\nldr q0, [x0]\nfmla v1.4s, v0.4s, v2.4s\nstr q1, [x1]\nsubs x3, x3, #1\nb.ne loop\n', 'cortex-a55'));
    assert.ok(a.settled);
    assert.ok(a.cycles > a.bounds[0].cycles * 1.02);
    assert.deepEqual(a.limits, []);
  },
  'room for more work: 5 more multiply-adds fit next to 3 on two units in 4 cycles'(m) {
    const loopOf = (n) => loop(repeat(n, (i) => `vfmadd231ps %ymm14, %ymm15, %ymm${i}`));
    // ports 0 and 1 have 2 x 4 cycles; the run with 8 keeps 4 cycles, and the run with 9 does not
    const a = m.analyze(mca(loopOf(3), 'skylake'));
    assert.equal(m.roomFor(a, 0), 5);
    near(m.analyze(mca(loopOf(8), 'skylake')).cycles, 4, 'cycles with 8');
    assert.ok(m.analyze(mca(loopOf(9), 'skylake')).cycles > 4);
  },
  'room for more work: the dispatch slots end it before the units do'(m) {
    // 6 slots x 4 cycles - 4 micro-ops: 20 more nops, which use no unit
    const a = m.analyze(mca(loop('vfmadd231ps %ymm14, %ymm15, %ymm0\nnop'), 'skylake'));
    near(a.cycles, 4, 'cycles');
    assert.equal(a.uops, 4);
    assert.equal(m.roomFor(a, 1), 20);
    const nops = (n) => m.analyze(mca(loop(`vfmadd231ps %ymm14, %ymm15, %ymm0\n${repeat(n, () => 'nop')}`), 'skylake')).cycles;
    near(nops(21), 4, 'cycles with 20 more');
    assert.ok(nops(22) > 4);
  },
  'a run without a period needs a long window'(m) {
    // 300 iterations: enough for the reorder buffer, and one late iteration breaks the period
    const json = mca(oneAccumulator, 'skylake', [], 300);
    assert.equal(m.analyze(json).settled, true);
    const n = json.CodeRegions[0].Instructions.length;
    json.CodeRegions[0].TimelineView.TimelineInfo.slice(250 * n).forEach((r) => (r.CycleRetired += 1));
    assert.equal(m.analyze(json).settled, false);
    assert.equal(m.analyze(json).retry, 1200);
  },
  'a short run is not settled and names a longer run'(m) {
    const a = m.analyze(mca(oneAccumulator, 'skylake', [], 20));
    assert.equal(a.settled, false);
    assert.deepEqual(a.limits, []);
    assert.ok(a.retry > 100);
  },
  'an idiom breaks the chain: the limit is in the model only'(m) {
    const a = m.analyze(mca(convert('vxorps %xmm0, %xmm0, %xmm0'), 'alderlake'));
    // xor 1, convert 7
    assert.deepEqual(a.limits.map((l) => l.kind), ['idiom']);
    near(a.limits[0].cycles, 8, 'chain of the model');
    assert.equal(a.limits[0].broken.to, 0);
    assert.equal(a.limits[0].broken.register, 'XMM0');
    near(bound(a, 'latency').cycles, 1, 'chain of the hardware');
    // the model of Skylake breaks it, and a slower real limit hides it
    assert.equal(bound(m.analyze(mca(convert('vxorps %xmm0, %xmm0, %xmm0'), 'skylake')), 'idiom'), undefined);
    const slow = convert(`${repeat(12, (i) => `vpermps %ymm15, %ymm14, %ymm${i + 2}`)}\nvxorps %xmm0, %xmm0, %xmm0`);
    assert.equal(bound(m.analyze(mca(slow, 'alderlake')), 'idiom'), undefined);
  },
  'no idiom: the chain is a real limit'(m) {
    for (const zero of ['vxorps %xmm2, %xmm0, %xmm0', 'vandps %xmm0, %xmm0, %xmm0']) {
      assert.deepEqual(m.analyze(mca(convert(zero), 'alderlake')).limits.map((l) => l.kind), ['latency'], zero);
    }
  },
  'idioms: a mask keeps the dependency, and an unknown CPU has none'(m) {
    const is = (text, cpu = 'alderlake') => m.isIdiom(text, cpu);
    for (const yes of ['xorl\t%eax, %eax', 'subq\t%rcx, %rcx', 'pxor\t%xmm1, %xmm1', 'vpcmpeqd\t%ymm1, %ymm1, %ymm2', 'vpxord\t%zmm3, %zmm3, %zmm4']) assert.ok(is(yes), yes);
    for (const no of ['xorl\t%eax, %ecx', 'andl\t%eax, %eax', 'xorl\t$1, %eax', 'nop', 'vpxord\t%zmm3, %zmm3, %zmm4 {%k1}', 'vpcmpeqd\t%zmm3, %zmm3, %k1', 'vpsubd\t(%rax), %ymm1, %ymm1']) assert.ok(!is(no), no);
    assert.ok(!is('pxor\t%xmm1, %xmm1', 'silvermont'));
  },
  'simdref check: a wrong latency in the chain that limits the loop'(m) {
    const fma = { vfmadd231ps: ['0.50', 'ymm0>ymm0=4', 'ymm1>ymm0=4', 'mem>ymm0=<=9'] };
    assert.equal(checkLine(m, oneAccumulator, 'alderlake', fma),
      other('vfmadd231ps latency in the chain 6, measured 4 (line 1)', '4.00'));
  },
  'simdref check: the register in the address of an lea or a load is an operand'(m) {
    const hash = loop('movzbl (%rsi), %edx\nleaq 7(%rax,%rax,8), %rax\nxorq %rdx, %rax\nincq %rsi');
    assert.equal(checkLine(m, hash, 'skylake', { leaq: ['1.00', 'agen>mm0=3'], xorq: ['0.25', 'mm0>mm0=1', 'mm1>mm0=1'] }), other('leaq latency in the chain 1, measured 3 (line 2)', '4.00'));
    const chase = loop('movq (%rax), %rax');
    assert.equal(checkLine(m, chase, 'znver4', { movq: ['0.33', 'mem>mm0=4'] }), other('movq latency in the chain 5, measured 4 (line 1)', '4.00'));
    // an upper limit is no value
    assert.equal(checkLine(m, chase, 'skylake', { movq: ['0.50', 'mem>mm0=<=2'] }), NOTHING);
  },
  'simdref check: the measured values can make another chain the slowest one'(m) {
    // lea and dec have 1 cycle each in the model
    assert.equal(checkLine(m, loop('leaq 7(%rax,%rax,8), %rax'), 'skylake', { leaq: ['1.00', 'agen>mm0=3'], decq: ['0.25', 'mm0>mm0=1'] }), other('leaq latency in the chain 1, measured 3 (line 1)', '3.00'));
  },
  'simdref check: a step without a measured value has a name'(m) {
    const hash = loop('leaq 7(%rax,%rax,8), %rax\nxorq %rdx, %rax');
    assert.equal(checkLine(m, hash, 'skylake', { xorq: ['0.25', 'mm0>mm0=1', 'mm1>mm0=1'] }), 'simdref has no measured latency for leaq (line 1) in this chain.');
  },
  'simdref check: a form with a mask has the mask as operand 1'(m) {
    const asm = loop('vcmpltps (%rdi), %zmm0, %k1\nvaddps (%rdi), %zmm0, %zmm0{%k1}');
    const rows = { 'vcmpltps (k, k, zmm, m512, i8)': ['1.00', 'mm1>mm0=3', 'zmm2>mm0=4'], 'vaddps (zmm, k, zmm, m512)': ['0.55', 'zmm0>zmm0=4', 'mm1>zmm0=5', 'zmm2>zmm0=4'] };
    assert.equal(checkLine(m, asm, 'skylake-avx512', rows), other('vaddps latency in the chain 11, measured 5 (line 2); vcmpltps latency in the chain 11, measured 4 (line 1)', '9.00'));
  },
  'simdref check: the measured width counts for a dispatch limit'(m) {
    // 22 nops and dec on 4 slots, the jump shares the slot of dec
    const nops = loop(repeat(22, () => 'nop'));
    assert.equal(checkLine(m, nops, 'skylake', {}), other('dispatch width 6, measured 4', '5.75'));
    // the model of Alder Lake has no micro-op for a nop: 22 / 6
    assert.equal(checkLine(m, nops, 'alderlake', { nop: ['0.17'] }), other(`nop cycles per instruction 0, measured 0.17 (${Array.from({ length: 22 }, (_, i) => `line ${i + 1}`).join(', ')})`, '3.67'));
    const adds = repeat(10, (i) => `addq $1, %r${8 + (i % 8)}`);
    assert.equal(checkLine(m, loop(`${adds}\n${repeat(6, () => 'vmovups (%rsi), %ymm0')}\n${repeat(6, (i) => `vpaddd %ymm8, %ymm9, %ymm${i}`)}`), 'alderlake', {}), 'The measured dispatch width of this CPU is the one of the model.');
  },
  'simdref check: a carry that inc or dec keeps can make a longer chain'(m) {
    const adds = (n) => loop(repeat(n, (i) => `adcq $0, %r${8 + i}`));
    const rows = { adcq: ['0.50', 'mm0>mm0=1', 'flags>mm0=1'] };
    assert.equal(checkLine(m, adds(8), 'skylake', rows), '');
    assert.equal(checkLine(m, adds(8).replace('decq', () => 'subq $1,'), 'skylake', rows), same('8 instructions'));
  },
  'simdref check: a call or a return has the cost of its target'(m) {
    assert.equal(checkLine(m, loop('callq f\nretq'), 'skylake', { retq: ['9.73'], callq: ['9.73'] }).includes('9.73'), false);
  },
  'simdref check: the path from the load is not on the chain'(m) {
    assert.equal(checkLine(m, oneAccumulator, 'znver4', { vfmadd231ps: ['0.50', 'ymm0>ymm0=4', 'ymm1>ymm0=4', 'mem>ymm0=13'] }), same('1 instruction'));
  },
  'simdref check: the measured value of a store is a round trip, not its latency'(m) {
    const rows = { movss: ['1.00', 'xmm1>mem=11'], addss: ['0.50', 'xmm0>xmm0=3', 'xmm1>xmm0=3'] };
    assert.equal(checkLine(m, memorySum, 'znver4', rows, { args: ['-noalias=false'] }), 'simdref has no measured latency for movss (line 1, line 3) in this chain.');
    // the unit time of the store stays: Zen 4 needs 2 cycles for 64 bytes
    const copy = loop('vmovups %zmm1, (%rdi)\nvmovups %zmm2, 64(%rdi)');
    assert.equal(checkLine(m, copy, 'znver4', { vmovups: ['2.00', 'zmm1>mem=11'] }),
      other('vmovups cycles per instruction 1, measured 2.00 (line 1, line 2)', '4.00'));
  },
  'simdref check: only the values that cause the change'(m) {
    // the measured chain is the new limit, the measured port time is not
    assert.equal(checkLine(m, loop('leaq 7(%rax,%rax,8), %rax\nincq %rdx'), 'skylake', { leaq: ['1.00', 'agen>mm0=3'] }), other('leaq latency in the chain 1, measured 3 (line 1)', '3.00'));
    // the slow division is the cause, the faster square root on the same port is not
    const asm = loop('vdivpd %ymm15, %ymm14, %ymm0\nvdivpd %ymm15, %ymm14, %ymm1\nvsqrtps %ymm15, %ymm2');
    assert.equal(checkLine(m, asm, 'alderlake', { vdivpd: ['8.00'], vsqrtps: ['0.50'] }),
      other('vdivpd cycles per instruction 1, measured 8.00 (line 1, line 2)', '16.50'));
  },
  'simdref check: the noise of a measured loop is no difference'(m) {
    const asm = loop(repeat(5, (i) => `vpermps %ymm15, %ymm14, %ymm${i}`));
    assert.equal(checkLine(m, asm, 'skylake', { vpermps: ['1.20'] }), same('5 instructions'));
    assert.equal(checkLine(m, asm, 'skylake', { vpermps: ['1.30'] }), other('vpermps cycles per instruction 1, measured 1.30 (line 1, line 2, line 3, line 4, line 5)', '6.50'));
  },
  'simdref check: a change below 10% is not named'(m) {
    const asm = loop(`vpermpd %ymm15, %ymm14, %ymm9\n${repeat(4, (i) => `vpermps %ymm15, %ymm14, %ymm${i}`)}`);
    assert.equal(checkLine(m, asm, 'skylake', { vpermps: ['1.00'], vpermpd: ['1.40'] }), same('5 instructions'));
  },
  'simdref check: the time on the divider is not the time on the port'(m) {
    // port 0: 2 + 8 = 10 cycles. The divider: 2 x 3 in the model, 2 x 4.8 measured
    const asm = loop(`vdivss %xmm15, %xmm14, %xmm0\nvdivss %xmm15, %xmm14, %xmm1\n${repeat(8, () => 'vmovmskps %ymm15, %eax')}`);
    assert.equal(checkLine(m, asm, 'skylake', { vdivss: ['4.80'], vmovmskps: ['1.00'] }), same('8 instructions'));
  },
  'simdref check: a loop of one cycle has no better value'(m) {
    // the core removes the dec (latency 0), but the taken branch takes one cycle
    assert.equal(checkLine(m, loop('vaddps %ymm15, %ymm14, %ymm0'), 'alderlake', { decq: ['0.17', 'mm0>mm0=0'] }, { iterations: 2000 }), same('1 instruction'));
  },
  'simdref check: the measured loop of a jump has the cost of its target'(m) {
    const asm = loop(repeat(5, () => 'jo loop'));
    assert.equal(checkLine(m, asm, 'skylake', { jo: ['7.12'], jne: ['7.12'] }), NOTHING);
  },
  'simdref check: without a measured value the line says only that'(m) {
    const fma = { vfmadd231ps: ['0.50', 'ymm0>ymm0=4'] };
    assert.equal(checkLine(m, oneAccumulator, 'alderlake', fma, { kind: 'modeled' }), NOTHING);
    assert.equal(checkLine(m, oneAccumulator, 'alderlake', {}), NOTHING);
  },

  'waitsAt: an instruction is ready when its last wait ends'(m) {
    const model = m.buildModel(mca(oneAccumulator, 'znver4', [], 10));
    // row 3i is the multiply-add of iteration i, which needs the sum of the iteration before it for its last 4 cycles
    for (let row = 3; row < 30; row += 3) {
      const start = model.rows[row - 3].issued;
      const wait = { from: row - 3, to: row, registers: ['ymm0'], early: true };
      assert.deepEqual([-1, 0, 3, 4].map((c) => m.waitsAt(model, row, start + c)), [[{ ...wait, started: false, left: 5 }], [{ ...wait, started: true, left: 4 }], [{ ...wait, started: true, left: 1 }], []]);
    }
    for (const cpu of ['znver4', 'skylake', 'alderlake', 'btver2']) {
      const model = m.buildModel(mca(memorySum, cpu, [], 10));
      // the store (index 2 of 5) can also wait for an older load, which no register shows
      const waited = [...model.rows.entries()].filter(([i, r]) => r.ready > r.dispatched + 1 && i % 5 !== 2);
      assert.ok(waited.length > 10, cpu);
      for (const [i, { ready }] of waited) assert.deepEqual([-1, 0].map((c) => Math.max(0, ...m.waitsAt(model, i, ready + c).map((w) => w.left))), [1, 0], `${cpu}: ${i}`);
    }
  },
};

// one planted defect for each check: [text in the module, wrong text, the file when it is not analysis.js]
const defects = {
  'latency: one instruction alone takes its latency': ['r.CycleIssued)) : null', 'r.CycleDispatched)) : null'],
  'latency: a later iteration does not count, also when it takes the divider first': ['alone?.CodeRegions', 'null?.CodeRegions'],
  'latency: unknown when a file does not have the whole first iteration': ['first.length === n ?', 'first.length ?'],
  'longest path: a late read makes a step shorter, and no edge of the next iteration is on it': ['d.distance === 0', 'true'],
  'longest path: three multiplies in a row make the latency': ['> at[e.to]) [', '< 0) ['],
  'a block has no register edge to the next run, and its memory edges stay': ["e.distance === 0 || e.register === 'memory'", 'true'],
  'independent runs: the ports set the throughput of a multiply-add, and the chain of a loop body stays visible': ['serial.cycles > cycles * (1 + TOLERANCE)', 'serial.cycles > 0'],
  'steady state: the warm-up does not count, and a period of 2 gives a half cycle': ['Math.floor(retired.length / 2)', '1'],
  'steady state: an odd window of a loop with a period is exact': ['s === steps[i - p]', 'false'],
  'dispatch bound counts micro-ops, not instructions': ['let rest = u;', 'let rest = 1;'],
  'dispatch bound: an instruction does not start in a group that is too small': ['free < Math.min(u, width)', 'free < 0'],
  'port bound: two uses of one unit and one use of either unit': ['u.units.every((x) => units.includes(x))', 'u.units.some((x) => units.includes(x))'],
  'port bound: the best set is a union that no use names': ['unions.size < 4096', 'unions.size < 0'],
  'port bound: a reserved group serves one use at a time': ['if (u.reserved) {', 'if (false) {'],
  'latency bound: the slowest cycle per iteration, not the longest path': ['e.latency - ratio * e.distance', 'e.latency - ratio'],
  'memory order: a load, an add and a store on one address': ['from.mayStore || to.mayStore', 'from.mayStore && to.mayStore'],
  'one accumulator: the latency chain is the limit, 4 cycles': ['/ chain.reduce((s, e) => s + e.distance, 0)', '/ 2'],
  'four accumulators: 4 times the work in the same 4 cycles, the ports need 2': ['s.DispatchWidth * cycles - uops', 's.DispatchWidth * cycles'],
  'five shuffles on one port: 5 cycles, port 5 is full': ['u.cycles_num / u.cycles_den / (to - from)', 'u.cycles_num / u.cycles_den / iterations'],
  'the divider: two vdivpd ymm on Zen 4 take 5 cycles each': ['reduce((s, u) => s + u.cycles, 0)', 'reduce((s) => s + 1, 0)'],
  'an instruction with more micro-ops than the width counts one time': ['s.TotaluOps / s.Iterations', 's.Instructions / s.Iterations'],
  'dispatch: 24 micro-ops on 6 slots take 4 cycles and leave none free': ['dispatchBound(info.map((e) => e.NumMicroOpcodes)', 'dispatchBound(info.map(() => 0)'],
  'a chain through memory shows only when loads can alias stores': ['(alias ? memoryEdges(info) : [])', '[]'],
  'a partial write merges with the last write of the full register': ['...view.Dependencies,', '...view.Dependencies.filter((e) => e.write === e.latency),'],
  'without the limit: a second equal chain or unit set stays': ['a.edges.filter((e) => !inChain(e))', '[]'],
  'one bound explains 90% of the cycles: it is mostly the limit': ['0.9 * cycles', '0.99 * cycles'],
  'waits: the accumulator waits for its operand, the counter does not': ['(ready - r.CycleDispatched)', '(r.CycleIssued - ready)'],
  'no bound explains the loop: the limit is not determined': ['b.cycles >= cycles * (1 - TOLERANCE)', 'b.cycles >= 0'],
  'room for more work: 5 more multiply-adds fit next to 3 on two units in 4 cycles': ['slots * limit - workOf(uses)', 'slots * limit'],
  'room for more work: the dispatch slots end it before the units do': ['if (fits(mid)) low = mid;', 'if (!fits(mid)) low = mid;'],
  'a run without a period needs a long window': ['iterations >= 400', 'true'],
  'a short run is not settled and names a longer run': ['steady !== null && iterations >= needed', 'steady !== null'],
  'an idiom breaks the chain: the limit is in the model only': ['all.filter((e) => !idiom(e))', 'all'],
  'no idiom: the chain is a real limit': ['a === b && ', ''],
  'idioms: a mask keeps the dependency, and an unknown CPU has none': ["!operands.includes('%k')", 'true'],
  'simdref check: a wrong latency in the chain that limits the loop': ['measured ?? mca + 1e-6', 'mca', 'answer.js'],
  'simdref check: the register in the address of an lea or a load is an operand': ["start === 'agen' || start === 'mem' ?", 'false ?', 'answer.js'],
  'simdref check: the measured values can make another chain the slowest one': ['a.edges.flatMap((enter, from) => (', 'a.edges.flatMap((enter, from) => (!chain.chain.includes(enter) ? [] : ', 'answer.js'],
  'simdref check: a step without a measured value has a name': ['return missing || ', 'return ', 'answer.js'],
  'simdref check: a form with a mask has the mask as operand 1': ["form[1] === 'k'", 'false', 'answer.js'],
  'simdref check: the measured width counts for a dispatch limit': ['timed) / a.measuredWidth', 'timed) / a.width', 'answer.js'],
  'simdref check: a carry that inc or dec keeps can make a longer chain': [' || brokenCarry(a, model)) return', ') return', 'answer.js'],
  'simdref check: a call or a return has the cost of its target': ["['j', 'call', 'ret']", "['j']", 'answer.js'],
  'simdref check: the path from the load is not on the chain': ['address.includes(register)', 'true', 'answer.js'],
  'simdref check: the measured value of a store is a round trip, not its latency': [" && p.target !== 'mem'", '', 'answer.js'],
  'simdref check: only the values that cause the change': ['(!grows && top(ports.cycles, before)', '(top(ports.cycles, before)', 'answer.js'],
  'simdref check: the noise of a measured loop is no difference': ['const NOISE = 1.25;', 'const NOISE = 1;', 'answer.js'],
  'simdref check: a change below 10% is not named': ['const MATTERS = 1.1;', 'const MATTERS = 1.02;', 'answer.js'],
  'simdref check: the time on the divider is not the time on the port': ['- mca.rthroughput) < 1e-6', '- mca.rthroughput) < 1e6', 'answer.js'],
  'simdref check: a loop of one cycle has no better value': [': Math.min(before, 1))', ': 0)', 'answer.js'],
  'simdref check: the measured loop of a jump has the cost of its target': ["['j', 'call', 'ret']", "['call', 'ret']", 'answer.js'],
  'simdref check: without a measured value the line says only that': ["ref?.kind !== 'measured'", '!ref', 'answer.js'],
  'waitsAt: an instruction is ready when its last wait ends': ['- e.distance * instructions.length + e.from', '+ e.from', 'model.js'],
};

// The names of the source are not the names that llvm-mca prints, so only the positions tell the lines.
test('each instruction has the line of the source, and one from a macro has none', () => {
  const lines = (asm, cpu = 'znver4') => mca(asm, cpu, [], 3).CodeRegions[0].LoopBoundsView.Lines;
  assert.deepEqual(lines('# c\n.text\nloop:\n  vcvtsi2sdq %rax, %xmm0, %xmm0\n\n  sall %eax # c\n  cmovs %ebx, %ecx\n  jnb loop'), [4, 6, 7, 8]);
  assert.deepEqual(lines('nop; sall %eax\nlock; incl (%rdi)'), [1, 1, 2, 2]);
  assert.deepEqual(lines('nop\n# LLVM-MCA-BEGIN a\nsalq %rax\n# LLVM-MCA-END\nret'), [3]);
  assert.deepEqual(lines('.macro M\nnop\n.endm\nM\ndecq %rcx\n.rept 2\nnop\n.endr\nnop'), [null, 5, null, null, 9]);
  assert.deepEqual(lines('loop:\n  mov x3, x4\n  b.cs loop', 'neoverse-v2'), [2, 3]);
  // The parser makes two instructions from this li, and gives none of them a place.
  assert.deepEqual(lines('li a0, 0x12345678\nadd a1, a0, a1', 'sifive-u74'), [null, null, 2]);
});

const src = new URL('../src/', import.meta.url);

for (const [name, check] of Object.entries(checks)) {
  const [good, bad, file = 'analysis.js'] = defects[name];
  test(name, () => check({ 'answer.js': answer, 'model.js': model }[file] ?? analysis));
  test(`${name} (planted defect)`, async () => {
    const source = readFileSync(new URL(file, src), 'utf8');
    assert.equal(source.split(good).length, 2, `the defect must match one place: ${good}`);
    const broken = await import(`data:text/javascript,${encodeURIComponent(source.replace(good, () => bad).replaceAll("from './", `from '${src}`))}`);
    assert.throws(() => check(broken), 'the check passes on a broken module');
  });
}
