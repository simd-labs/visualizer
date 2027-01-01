// The geometry of the CPU flow: the size of the text in a pane, no two boxes overlap, and each box
// has room for its instructions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FLOW, CH, KIND, markW, planFlow, fitFlow } from '../src/flow-plan.js';

const { head, pad, tokH, tg, font, small } = FLOW;
let seed = 7;
const below = (n) => (seed = (seed * 48271) % 2147483647) % n;
const BLOCKS = ['waiting', 'retire', 'int', 'vec', 'mem'];
function randomRun() {
  const units = Array.from({ length: 1 + below(24) }, (_, i) => ({
    name: ['ALU', 'Load ', 'Divider ', 'FP'][below(4)] + i,
    role: [null, 'store/fma', 'LSU: load/store unit', 'ALU / shift / branch'][below(4)],
    cluster: ['int', 'vec', 'mem', 'branch', 'other', 'new'][below(6)],
    port: below(2) ? i : null,
    fake: !below(9),
  }));
  const byUnit = new Map(units.map((_, u) => [u, u ? below(9) : 1 + below(8)]));
  const pile = { dispatch: 1 + below(8), waiting: 1 + below(60), execute: 1, retire: 1 + below(110), noUnit: below(3) ? 0 : 1 + below(9) };
  const closed = new Set(BLOCKS.filter(() => !below(5)));
  const shuffled = units.map((_, u) => [below(1000), u]).sort((a, b) => a[0] - b[0]).map(([, u]) => u);
  return { units, shape: { pile, byUnit, tokW: 60 + below(110), order: below(2) ? shuffled : undefined }, folded: (id) => closed.has(id) };
}
const inside = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w + 1e-6 && a.y + a.h <= b.y + b.h + 1e-6;
const apart = (a, b) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
const rowsOf = (n, cols) => Math.ceil(n / cols) * (tokH + tg) - tg;

function check(plan, { units, shape, folded }) {
  const all = { x: 0, y: 0, w: plan.W, h: plan.H };
  const blocks = Object.entries(plan.blocks);
  assert.equal(blocks.length, 4);
  for (const [i, [id, b]] of blocks.entries()) {
    assert.ok(inside(b, all), `${id} is in the drawing`);
    for (const [other, c] of blocks.slice(i + 1)) assert.ok(apart(b, c), `${id} and ${other} are apart`);
    if (id === 'execute' || b.folded) continue;
    // all instructions, or as many as fit above a line with the number of the others
    const more = b.shown < shape.pile[id];
    const free = b.h - head - pad - rowsOf(more ? b.shown + b.cols : shape.pile[id], b.cols);
    assert.ok(free >= -1e-6 && (!more || (free < tokH + tg && b.shown >= 2 && id !== 'dispatch')), `${id} has room for ${b.shown} of ${shape.pile[id]}: ${free}`);
  }
  const every = units.map((_, u) => u);
  const idle = plan.order.filter((u) => !shape.byUnit.get(u) && !units[u].fake);
  assert.deepEqual([...plan.order].sort((a, b) => a - b), every, 'the order has each unit');
  assert.deepEqual(every.filter((u) => plan.units[u]), every.filter((u) => shape.byUnit.get(u)), 'each unit with work has a place');
  assert.equal(plan.idle.lines.join(' '), idle.length ? `Not used in these cycles: ${idle.map((u) => units[u].name).join(', ')}.` : '', 'the others are in the text');
  const note = { ...plan.idle, w: Math.max(0, ...plan.idle.lines.map((l) => l.length)) * small * CH, h: plan.idle.lines.length * FLOW.line };
  assert.ok(!idle.length || inside(note, plan.blocks.execute), 'the text is in the execution units');
  const open = plan.units.filter((p) => !p.folded);
  for (const [i, p] of open.entries()) {
    assert.ok(inside(p, plan.blocks.execute), `${p.c.n.name} is in the execution units`);
    const peak = shape.byUnit.get(p.c.u);
    assert.ok(p.h >= p.hdr + rowsOf(peak || 1, p.c.cols) + (p.c.label ? 2 : pad), `${p.c.n.name} has room`);
    if (peak) assert.ok(p.w >= 2 * pad + p.c.label + Math.min(peak, p.c.cols) * (shape.tokW + tg) - tg, `${p.c.n.name} is wide enough`);
    const text = Math.max(p.c.n.name.length * font, ...p.c.lines.map((l) => l.length * small)) * CH;
    assert.ok(p.w >= text + 2 * pad, `${p.c.n.name} has its text inside`);
    if (idle.length) assert.ok(apart(p, note), `${p.c.n.name} and the text are apart`);
    for (const q of open.slice(i + 1)) assert.ok(apart(p, q), `${p.c.n.name} and ${q.c.n.name} are apart`);
  }
  for (const b of plan.bands) if (b.folded) assert.ok(plan.blocks.execute.w >= 2 * pad + `${KIND[b.band]}: 99 instructions`.length * small * CH, `${b.band} has its text inside`);
  assert.deepEqual(plan.bands.map((b) => b.folded), plan.bands.map((b) => folded(b.band)));
  for (const { units: list, folded } of plan.bands) {
    if (shape.order) assert.deepEqual(list, shape.order.filter((u) => list.includes(u)), 'the units have the order of the user');
    const at = list.map((u) => plan.units[u]);
    if (folded) continue;
    for (const [i, p] of at.slice(1).entries()) assert.ok(p.y > at[i].y || (p.y === at[i].y && p.x > at[i].x), 'line by line');
    // the units of a row have one height and fill the width of the block
    const rows = Object.values(Object.groupBy(at, (p) => p.y));
    for (const row of rows) {
      assert.equal(new Set(row.map((p) => p.h)).size, 1, 'one height');
      const free = plan.blocks.execute.w - 4 * pad - (row.at(-1).x + row.at(-1).w - row[0].x);
      assert.ok(Math.abs(free) < 1e-6, `a row leaves ${free}`);
    }
  }
}

// Waiting and Retire are one instruction wide, or they have the width of the user up to one part of the pane.
// The result is that part.
function partOf({ scale, blocks }, { shape, folded }, w, sizes) {
  const part = [0.3, 0.25, 0.2, 0.15, 0.1, 0].find((part) =>
    ['waiting', 'retire'].every((id) => {
      const text = markW + Math.ceil(7 * CH * FLOW.title);
      const least = 2 * pad + Math.max(folded(id) ? Math.ceil(15 * CH * small) : shape.tokW, text);
      return Math.abs(blocks[id].w - Math.max(least, Math.min(sizes[id] ?? 0, part * w) / scale)) < 1e-6;
    })
  );
  assert.notEqual(part, undefined, `the widths are ${blocks.waiting.w} and ${blocks.retire.w}`);
  return part;
}

// In a pane without a scroll bar the blocks of units fill the height. A block that is not the last open one has the
// height of the user, if that is enough for its instructions and if the pane has room for it. Gives the number of
// the blocks with that height and the number of the cut ones.
function heightsOf({ scale, blocks, bands, idle, H }, { shape, folded }, h, sizes) {
  assert.ok(Math.abs((H + 1) * scale - h) < 1e-3, 'the drawing fills the pane');
  const open = bands.filter((b) => !b.folded);
  const end = blocks.execute.y + blocks.execute.h;
  assert.ok(Math.abs(end - H) < 1e-6);
  const last = idle.lines.length ? idle.y + idle.lines.length * FLOW.line : open.at(-1) === bands.at(-1) && !shape.pile.noUnit ? open.at(-1)?.y + open.at(-1)?.h - FLOW.ug : null;
  if (open.length && last !== null) assert.ok(Math.abs(end - last - pad) < 1e-6, 'no empty space at the end');
  const seen = { own: 0, cut: 0 };
  const count = (got, want, least) => (Math.abs(got - Math.max(want, least)) < 1e-6 ? want > least && seen.own++ : (assert.ok(got < want && scale < 1.02, `${got} for ${want} at ${scale}`), seen.cut++));
  const natural = (b) => b.h - b.rows * b.more;
  for (const b of open.slice(0, -1)) if (sizes[b.band]) count(b.h, sizes[b.band] / scale, natural(b));
  const { dispatch, waiting } = blocks;
  const room = H - FLOW.gap - (folded('waiting') ? waiting.h : head + pad + rowsOf(Math.min(3, shape.pile.waiting), 1));
  const text = head + pad + rowsOf(shape.pile.dispatch, dispatch.cols);
  if (sizes.dispatch) assert.ok(Math.abs(dispatch.h - Math.max(text, Math.min(sizes.dispatch / scale, room))) < 1e-3, `dispatch ${dispatch.h}`);
  return seen;
}

test('200 random runs: a pane has the largest text that shows all of the diagram, and scrolls only if the text would get too small', () => {
  const seen = { roles: 0, names: 0, scroll: 0 };
  const parts = {};
  const tall = { own: 0, cut: 0 };
  for (let i = 0; i < 200; i++) {
    const run = randomRun();
    const [w, h] = [900 + below(1100), 120 + below(1000)];
    const plan = fitFlow(run.units, run.shape, run.folded, w, h);
    check(plan, run);
    if (plan.side) partOf(plan, run, w, {});
    // the widths of the user change neither the arrangement nor what a scroll bar hides
    const sizes = { waiting: 60 + below(500), retire: 60 + below(500) };
    const own = fitFlow(run.units, run.shape, run.folded, w, h, sizes);
    check(own, run);
    assert.deepEqual([!!own.side, own.scrolls, (own.H + 1) * own.scale <= h], [!!plan.side, plan.scrolls, (plan.H + 1) * plan.scale <= h], `run ${i}: ${JSON.stringify(sizes)}`);
    if (own.side && !own.scrolls) parts[partOf(own, run, w, sizes)] = true;
    // and the heights of the user do not change them either
    const heights = { dispatch: below(400), int: below(400), vec: below(400) };
    const high = fitFlow(run.units, run.shape, run.folded, w, h, heights);
    check(high, run);
    assert.deepEqual([!!high.side, high.scrolls, high.units.map((p) => p.c.label > 0)], [!!plan.side, plan.scrolls, plan.units.map((p) => p.c.label > 0)], `run ${i}: ${JSON.stringify(heights)}`);
    if (plan.side && !plan.scrolls) {
      heightsOf(plan, run, h, {});
      const seen = heightsOf(high, run, h, heights);
      for (const k in seen) tall[k] += seen[k];
    }
    const fits = (plan.H + 1) * plan.scale <= h;
    const lanes = plan.units[0].c.label > 0;
    seen[!fits ? 'scroll' : lanes ? 'names' : 'roles']++;
    assert.ok((plan.W + 1) * plan.scale <= w + 1e-6, `run ${i} is not wider than ${w}`);
    assert.ok(fits ? plan.scale >= (lanes ? 0.85 : 1) && plan.scale <= 1.25 : plan.scale === 1, `run ${i}: ${plan.scale}`);
    // no plan that is better fits: with the roles, or with larger text
    const next = fits ? plan.scale / 0.98 : 0.86;
    for (const [scale, l] of [...(lanes ? [[1, false]] : []), ...(next < 1.26 ? [[next, lanes]] : [])]) {
      for (const side of [{ h: h / scale - 1 }, null]) {
        const p = planFlow(run.units, run.shape, run.folded, w / scale - 1, side, l);
        assert.ok((p.H + 1) * scale > h || !p.wide, `run ${i}: a better plan, ${side ? 'side by side' : 'top to bottom'}`);
      }
    }
  }
  assert.ok(Math.min(...Object.values(seen)) > 10, `each kind of plan: ${JSON.stringify(seen)}`);
  assert.ok(Math.min(...Object.values(tall)) > 10, `heights with and without a cut: ${JSON.stringify(tall)}`);
  assert.ok(parts[0.3] && Object.keys(parts).length > 2, `widths with and without a cut: ${Object.keys(parts)}`);
});

test('the rows of a block have about the same number of units, and the first divider starts a new row', () => {
  const unit = (name) => ({ name, role: null, cluster: 'int', port: null });
  const names = [...Array.from({ length: 7 }, (_, i) => `ALU${i}`), 'Divider 0', 'Divider 1'];
  const shape = { pile: { dispatch: 1, waiting: 1, execute: 1, retire: 1, noUnit: 0 }, byUnit: new Map(names.map((_, u) => [u, 1])), tokW: 90 };
  const plan = planFlow(names.map(unit), shape, () => false, 700); // six of these units fit in a row
  const rows = Object.values(Object.groupBy(plan.units, (p) => p.y)).map((row) => row.length);
  assert.deepEqual(rows, [4, 3, 2]);
});

test('a code that uses no unit has all of them in the text', () => {
  const run = randomRun();
  run.shape.byUnit = new Map();
  for (const plan of [planFlow(run.units, run.shape, run.folded, FLOW.W), fitFlow(run.units, run.shape, run.folded, 1000, 700)]) {
    check(plan, run);
    assert.deepEqual(plan.bands, []);
  }
});

test('a pane that is narrow or has no size has text of 10 px or more', () => {
  for (let i = 0; i < 50; i++) {
    const run = randomRun();
    for (const [w, h] of [[0, 0], [5, 900], [300, 400], [430, 870], [600, 900], [900, 5]]) {
      const plan = fitFlow(run.units, run.shape, run.folded, w, h);
      check(plan, run);
      assert.ok(plan.scale === 0.85 || (plan.scale > 0.85 && plan.scale <= 1.25 && (plan.W + 1) * plan.scale <= w + 1e-6), `${w} x ${h}`);
    }
  }
});

test('300 random runs: one column has the stages from top to bottom at full text size', () => {
  for (let i = 0; i < 300; i++) {
    const run = randomRun();
    const plan = planFlow(run.units, run.shape, run.folded, FLOW.W + below(1200));
    check(plan, run);
    const { dispatch, waiting, execute, retire } = plan.blocks;
    assert.equal(plan.scale, undefined);
    assert.ok(dispatch.y + dispatch.h < execute.y && waiting.y + waiting.h < execute.y && execute.y + execute.h < retire.y, 'top to bottom');
  }
});
