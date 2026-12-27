// The metrics of src/analysis.js on loops whose values are known by hand.
// Each check runs twice: on the module, where it must pass, and on a copy of
// the module with one planted defect, where it must fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { run } from '../wasm/run.mjs';
import * as analysis from '../src/analysis.js';

const X = 'x86_64-unknown-linux-gnu';
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a}, expected ${b}`);

const outputs = new Map();
function mca(asm, cpu, args = [], iterations = 400) {
  const key = [asm, cpu, args, iterations].join();
  if (!outputs.has(key)) {
    const r = run(asm, [`-mtriple=${cpu.startsWith('neoverse') || cpu.startsWith('cortex') ? 'aarch64-unknown-linux-gnu' : X}`, `-mcpu=${cpu}`,
      `-iterations=${iterations}`, '-timeline', `-timeline-max-iterations=${iterations}`, '-timeline-max-cycles=0',
      '-json', '-issue-events', '-dispatch-stats', '-loop-bounds', ...args]);
    assert.equal(r.exit, 0, r.stderr);
    outputs.set(key, r.stdout);
  }
  return JSON.parse(outputs.get(key));
}
const loop = (body) => `loop:\n${body}\ndecq %rcx\njne loop\n`;
const repeat = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n');
const bound = (a, kind) => a.bounds.find((b) => b.kind === kind);

const oneAccumulator = loop('vfmadd231ps (%rsi), %ymm15, %ymm0');
const fourAccumulators = loop(repeat(4, (i) => `vfmadd231ps ${32 * i}(%rsi), %ymm15, %ymm${i}`));
const memorySum = loop('movss (%rsi), %xmm0\naddss %xmm15, %xmm0\nmovss %xmm0, (%rsi)');
const convert = (zero) => loop(`${zero}\nvcvtsi2sdq %rcx, %xmm0, %xmm0\nvmulsd %xmm0, %xmm0, %xmm1\nvmovsd %xmm1, (%rdi,%rcx,8)`);

const checks = {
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
};

// one planted defect for each check: [text in src/analysis.js, wrong text]
const defects = {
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
  'a chain through memory shows only when loads can alias stores': ['alias ? [', 'false ? ['],
  'waits: the accumulator waits for its operand, the counter does not': ['(ready - r.CycleDispatched)', '(r.CycleIssued - ready)'],
  'no bound explains the loop: the limit is not determined': ['b.cycles >= cycles * (1 - TOLERANCE)', 'b.cycles >= 0'],
  'room for more work: 5 more multiply-adds fit next to 3 on two units in 4 cycles': ['slots * limit - workOf(uses)', 'slots * limit'],
  'room for more work: the dispatch slots end it before the units do': ['if (fits(mid)) low = mid;', 'if (!fits(mid)) low = mid;'],
  'a run without a period needs a long window': ['iterations >= 400', 'true'],
  'a short run is not settled and names a longer run': ['iterations >= needed', 'true'],
  'an idiom breaks the chain: the limit is in the model only': ['edges.filter((e) => !idiom(e))', 'edges'],
  'no idiom: the chain is a real limit': ['a === b && ', ''],
  'idioms: a mask keeps the dependency, and an unknown CPU has none': ["!operands.includes('%k')", 'true'],
};

const source = readFileSync(new URL('../src/analysis.js', import.meta.url), 'utf8');

for (const [name, check] of Object.entries(checks)) {
  test(name, () => check(analysis));
  test(`${name} (planted defect)`, async () => {
    const [good, bad] = defects[name];
    assert.equal(source.split(good).length, 2, `the defect must match one place: ${good}`);
    const broken = await import(`data:text/javascript,${encodeURIComponent(source.replace(good, () => bad))}`);
    assert.throws(() => check(broken), 'the check passes on a broken module');
  });
}
