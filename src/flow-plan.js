// The places of the boxes of the CPU flow. All sizes come from the peaks of the run, so no box
// moves while the user steps.
export const FLOW = { W: 700, gap: 24, pad: 6, head: 22, name: 18, tokH: 18, tg: 3, font: 12, title: 14, small: 12, line: 13, band: 18, ug: 6 };
// unit kinds: the band word for units without a role line, and the legend's words
export const KIND = { int: 'integer', branch: 'branch', slow: 'slow (divider)', vec: 'FP/vector', mem: 'memory' };
export const markW = 14; // the space of the mark that folds a block
export const CH = 0.62; // monospace advance per em; shortcut: estimates label widths, measure them if a font is wider

export const kindOf = (unit) => (unit.cluster === 'other' || /div/i.test(unit.name) ? 'slow' : unit.cluster in KIND ? unit.cluster : 'int');

const { gap, pad, head, name: nameH, tokH, tg, font, title, small, line: lineH, band: bandH, ug } = FLOW;
const lineGap = 5; // the least gap between two rows of units: three lines fit, and none lies on a border
const textW = (s, f) => Math.ceil(s.length * CH * f);

// The boxes of a drawing that is W wide. Without `side` the stages go from top to bottom, and each block has
// room for the peak of the run. With `side` they go from left to right: Waiting and Retire are one instruction
// wide, or have the width `side[id]` of the user, and they show what fits in the height `side.h` of the pane.
// Dispatch and a block of units have the height `side[id]` of the user, with `side.cut` only as far as it fits in
// the pane. The other blocks of units fill the height of the pane.
// With `lanes`, a unit has its name on the left of its instructions and no role lines, which needs much less height.
// `order` has the units in the order of the user.
export function planFlow(units, { pile, byUnit, tokW, order = [] }, folded, W, side = null, lanes = false) {
  const step = tokW + tg;
  const colsIn = (w) => Math.max(1, Math.floor((w - 2 * pad + tg) / step));
  const stackH = (rows) => rows * tokH + (rows - 1) * tg;
  const box = (id, x, y, w) => {
    const [cols, hides] = [colsIn(w), id !== 'dispatch' && folded(id)];
    const inside = hides ? (side ? lineH : 0) : stackH(Math.ceil(Math.max(pile[id], 1) / cols));
    return { x, y, w, h: head + inside + pad, cols, folded: hides, shown: pile[id] };
  };
  const sideW = (id) => Math.max(folded(id) ? textW('99 instructions', small) : tokW, markW + textW('Waiting', title), (side[id] ?? 0) - 2 * pad) + 2 * pad;
  const half = (W - gap) / 2;
  const [before, after] = side ? [sideW('waiting'), sideW('retire')] : [half, W];
  const dispatch = box('dispatch', 0, 0, before);
  const waiting = side ? box('waiting', 0, 0, before) : box('waiting', half + gap, 0, half);
  // the least height of a block that shows what fits
  const leastH = (id, b) => (b.folded ? b.h : head + pad + stackH(Math.min(3, pile[id])));
  if (side) {
    dispatch.h = Math.max(dispatch.h, Math.min(side.dispatch ?? 0, side.h - gap - leastH('waiting', waiting)));
    waiting.y = dispatch.h + gap;
  }
  const [execX, execY] = side ? [before + gap, 0] : [0, Math.max(dispatch.h, waiting.h) + gap];
  const execW = side ? W - execX - gap - after : W;
  // execution ports, as in vendor block diagrams: one box per unit with its name and role lines on
  // top, grouped into int, vec and mem bands. Branch is int's last column; dividers and other slow
  // units fold into int as a row of their own, tinted and dashed.
  const cols = units.map((n, u) => {
    const kind = kindOf(n);
    const lines = lanes ? [] : n.role ? n.role.split(' / ') : [KIND[kind]];
    const label = lanes ? textW(n.name, font) + pad : 0; // the space on the left of the instructions
    const inside = lanes ? label + (byUnit.get(u) ?? 0) * step - tg : Math.max(textW(n.name, font), ...lines.map((l) => textW(l, small)), tokW);
    const w = Math.min(execW - 4 * pad, inside + 2 * pad);
    return { u, n, kind, lines, label, w, least: lanes ? label + tokW : inside, cols: colsIn(w - label), band: kind === 'vec' || kind === 'mem' ? kind : 'int' };
  });
  const rowW = (row) => row.reduce((w, c) => w + c.w + ug, -ug);
  const rowsOf = (list, most) => {
    const rows = [[]];
    for (const c of list) {
      const row = rows.at(-1);
      if (row.length && (row.length === most || rowW(row) + ug + c.w > execW - 4 * pad)) rows.push([c]);
      else row.push(c);
    }
    return rows;
  };
  const rank = { int: 0, vec: 0, mem: 0, branch: 1, slow: 2 };
  const foot = lanes ? 1 : pad;
  const places = [];
  const bands = [];
  let y = execY + head;
  for (const band of ['int', 'vec', 'mem']) {
    const list = cols
      .filter((c) => c.band === band)
      .sort((a, b) => order.indexOf(a.u) - order.indexOf(b.u) || rank[a.kind] - rank[b.kind] || (a.n.port != null && b.n.port != null ? a.n.port - b.n.port : 0) || a.n.name.localeCompare(b.n.name, 'en', { numeric: true }));
    if (!list.length) continue;
    const block = { band, y, folded: folded(band), units: list.map((c) => c.u), rows: 0, more: 0 }; // `more`: what each row is higher than its text and its instructions
    bands.push(block);
    y += bandH;
    if (folded(band)) {
      for (const c of list) places[c.u] = { x: execX + 2 * pad, y: y - bandH, w: tokW, h: bandH, c, row: 0, folded: true };
      y += ug;
      continue;
    }
    // as few rows as possible, each with about the same number of units; the first slow unit starts a new row
    const parts = [];
    for (const c of list) {
      if (parts.length && (c.kind !== 'slow' || parts.at(-1).at(-1).kind === 'slow')) parts.at(-1).push(c);
      else parts.push([c]);
    }
    for (const part of parts) {
      const full = rowsOf(part, part.length);
      const even = rowsOf(part, Math.ceil(part.length / full.length));
      for (const row of even.length > full.length ? full : even) {
        // the units of a row fill its width and have one height, with room for the largest pile over the run
        const free = (execW - 4 * pad - rowW(row)) / row.length;
        for (const c of row) {
          c.w += free;
          c.cols = colsIn(c.w - c.label);
        }
        const hdr = lanes ? foot : nameH + Math.max(...row.map((c) => c.lines.length)) * lineH;
        const h = hdr + stackH(Math.max(...row.map((c) => Math.ceil((byUnit.get(c.u) || 1) / c.cols)))) + foot;
        let x = execX + 2 * pad;
        for (const c of row) {
          places[c.u] = { x, y, w: c.w, h, hdr, c, row: block.rows };
          x += c.w + ug;
        }
        block.rows++;
        y += h + (lanes ? lineGap : ug);
      }
    }
    block.h = y - block.y;
  }
  // tokens executing on no unit (no resource use) wait in a strip under the ports
  const noUnit = { x: execX + pad, y, cols: colsIn(execW) };
  if (pile.noUnit) y += stackH(Math.ceil(pile.noUnit / noUnit.cols)) + ug;
  const execute = { x: execX, y: execY, w: execW, h: y - ug + pad - execY };
  const retire = side ? box('retire', W - after, 0, after) : box('retire', 0, execY + execute.h + gap, W);
  const blocks = { dispatch, waiting, execute, retire };
  let H = retire.y + retire.h;
  if (side) {
    const open = bands.filter((b) => b.rows);
    const sized = open.slice(0, -1).filter((b) => side[b.band] > 0); // the last one takes the height that is left
    for (const b of sized) {
      const more = Math.max(0, Math.min(side[b.band] - b.h, side.cut ? side.h - execute.h : Infinity));
      b.more = more / b.rows;
      execute.h += more;
    }
    H = Math.max(execute.h, waiting.y + leastH('waiting', waiting), leastH('retire', retire), side.h);
    const others = open.filter((b) => !sized.includes(b));
    for (const b of others) b.more = (H - execute.h) / others.reduce((n, o) => n + o.rows, 0);
    let down = 0;
    for (const b of bands) {
      b.y += down;
      b.h += b.rows * b.more;
      for (const u of b.units) {
        places[u].y += down + places[u].row * b.more;
        places[u].h += b.more;
      }
      down += b.rows * b.more;
    }
    noUnit.y += down;
    // the blocks beside each other end at one line; a last line has the number of the instructions that do not fit
    for (const [id, b] of Object.entries(blocks)) {
      if (id === 'dispatch' || b.folded) continue;
      b.h = H - b.y;
      const rows = Math.floor((b.h - head - pad + tg) / (tokH + tg));
      if (pile[id] > rows * b.cols) b.shown = (rows - 1) * b.cols;
    }
  }
  // each unit has the width of its text and of an instruction, and each block at the top the width of its heading
  const foldedW = bands.filter((b) => b.folded).map((b) => markW + textW(`${KIND[b.band]}: 99 instructions`, small));
  const wide = execW >= Math.max(...cols.map((c) => c.least), ...foldedW) + 6 * pad && (side || half > Math.max(tokW, textW('Waiting: 99 instructions', title)) + 4 * pad);
  // the rows of units from top to bottom, each with the middle of the gaps beside its units
  const rows = [...Map.groupBy(places, (p) => p.y).values()].sort((a, b) => a[0].y - b[0].y).map((row) => {
    const xs = row[0].folded ? [] : row.map((p) => p.x - ug / 2).sort((a, b) => a - b).slice(1);
    return { y: row[0].y, end: row[0].y + row[0].h, gaps: [execX + pad, ...xs, execX + execW - pad] };
  });
  return { W, H, side, lanes, blocks, units: places, noUnit, bands, rows, wide };
}

// The points of line `k` of a cycle, from unit `u` to the instruction at `to`: { x, y } and its `unit`, or `gapX`
// beside Waiting. A line runs in the gaps between the rows and between the units, so it goes behind no other unit.
export function routeOf({ units, rows }, tokW, u, to, k) {
  const off = [0, 1.5, -1.5][k % 3]; // up to three lines beside each other in a gap
  const a = units[u];
  const start = (x) => Math.max(a.x + 8, Math.min(a.x + a.w - 8, x));
  const i = rows.findIndex((r) => r.y === a.y);
  const lane = (c) => (c < rows.length ? rows[c].y - lineGap / 2 - off : rows.at(-1).end + lineGap / 2 + off); // above row c
  if (to.gapX) {
    const [x, y, gate] = [a.x + 8 + 2 * off, to.y + tokH / 2, to.gapX + off];
    return [[x, a.y], [x, lane(i)], [gate, lane(i)], [gate, y], [Math.min(to.x + tokW, to.gapX - gap / 2), y]]; // a folded block can be narrower than an instruction
  }
  const b = units[to.unit];
  const j = b ? rows.findIndex((r) => r.y === b.y) : to.y < a.y ? -1 : rows.length;
  const up = j <= i;
  const [first, last] = up ? [i, j < i ? j + 1 : i] : [i + 1, j]; // the first and the last lane
  const beside = b && !b.folded && !b.c.label; // into the left side of the instruction, else into its top or bottom
  const x2 = beside ? to.x : to.x + tokW / 2;
  const y2 = beside ? to.y + tokH / 2 : j < i ? to.y + tokH : to.y;
  const gate = beside ? Math.max(...rows[j].gaps.filter((x) => x < b.x)) + off : x2;
  // through the gap of each row on the way that adds the shortest way
  let x = start(gate);
  const xs = [];
  for (let c = first; c !== last; c += up ? -1 : 1) {
    const way = (g) => Math.abs(g - x) + Math.abs(g - gate);
    x = rows[up ? c - 1 : c].gaps.map((g) => g + off).reduce((m, g) => (way(g) < way(m) ? g : m));
    xs.push(x);
  }
  xs.push(gate);
  const points = [[start(xs[0]), up ? a.y : a.y + a.h]];
  for (const [n, x] of xs.entries()) {
    const y = lane(first + (up ? -n : n));
    points.push([points.at(-1)[0], y], [x, y]);
  }
  points.push([gate, y2]);
  if (beside) points.push([x2, y2]);
  return points;
}

// The order of the units that gives short lines for the results of the run. It starts with `usual`, the plan with the
// usual order. The two units of a block whose exchange makes the lines the shortest change places, while that saves
// 1/20 of the first length or more and makes the drawing no higher. So most units stay where the user knows them.
// `links` has the results: `n` from a unit to a unit, or to Waiting if `to` is undefined.
export function orderUnits(units, shape, usual) {
  const length = (p) => {
    const { waiting } = p.blocks;
    let sum = 0;
    for (const { from, to, n } of shape.links) {
      const b = p.units[to];
      const spot = b
        ? { x: b.x + pad + b.c.label, y: b.y + b.hdr, unit: to }
        : { x: waiting.x + pad, y: waiting.y + head, gapX: p.side && waiting.x + waiting.w + gap / 2 };
      const line = routeOf(p, shape.tokW, from, spot, 0);
      for (const [i, [x, y]] of line.slice(1).entries()) sum += n * (Math.abs(x - line[i][0]) + Math.abs(y - line[i][1]));
    }
    return sum;
  };
  const row = (u) => usual.units[u].c.band + (usual.units[u].c.kind === 'slow'); // the dividers stay in rows of their own
  const linked = new Set(shape.links.flatMap((l) => [l.from, l.to]));
  let order = usual.bands.flatMap((b) => b.units);
  let best = length(usual);
  const least = best / 20;
  for (;;) {
    let next;
    for (const [i, a] of order.entries()) {
      for (const [j, b] of order.entries()) {
        if (j <= i || row(a) !== row(b) || !(linked.has(a) || linked.has(b))) continue;
        const swapped = order.with(i, b).with(j, a);
        const p = planFlow(units, { ...shape, order: swapped }, () => false, usual.W, usual.side, usual.lanes);
        const c = p.H > usual.H + 1e-6 ? Infinity : length(p);
        if (c < (next?.c ?? best - least)) next = { c, order: swapped };
      }
    }
    if (!next) return order;
    ({ c: best, order } = next);
  }
}

// The order of the units in a pane of one size, where `lay(folded, order)` makes the plan. A fold or another size of a
// block does not move the units. Only where the text would get smaller, the units have their usual order: undefined.
export function paneOrder(units, shape, folded, lay) {
  const plan = lay(() => false);
  const order = (shape.orders[[plan.W, plan.H, plan.lanes, !plan.side]] ??= orderUnits(units, shape, plan));
  const [usual, own] = [lay(folded), lay(folded, order)];
  return own.scale < usual.scale || (own.scrolls && !usual.scrolls) ? undefined : order;
}

// what the user can change in a pane: the width of a block, or the height of a block that has another one below it
export const SIZES = { waiting: 'width', retire: 'width', dispatch: 'height', int: 'height', vec: 'height' };
const LARGEST = 1.25; // the text is at most 15 px
const SMALLEST = 0.85; // and at least 10 px, if this shows all of the drawing
const BAR = 16; // the width of a scroll bar
// The plan for a pane of w x h px: the largest text that shows all of the drawing. The units have their roles
// if that fits at the size of the text in one column. In a pane that is too low for all of the drawing, the
// text has that size, or less in a narrow pane, and the drawing scrolls. `sizes` has the widths and heights in px
// that the user gave (SIZES). They make the text smaller, and they are cut where it would get too small, or where
// the drawing gets another arrangement or a scroll bar.
export function fitFlow(units, shape, folded, w, h, sizes = {}) {
  const plans = (W, lanes, sides) => sides.map((side) => planFlow(units, shape, folded, W, side, lanes)).filter((p) => p.wide);
  const fit = (own, most) => {
    for (const lanes of [false, true]) {
      const least = lanes ? SMALLEST : 1;
      for (let scale = LARGEST; scale >= least; scale *= 0.98) {
        const side = { h: h / scale - 1 - 1e-6, cut: scale * 0.98 < least }; // the view box has half a line width on each side
        for (const id in own) side[id] = (SIZES[id] === 'width' ? Math.min(own[id], most) : own[id]) / scale || 0;
        const plan = plans(w / scale - 1, lanes, own ? [side] : [side, null]).find((p) => (p.H + 1) * scale <= h);
        if (plan) return { ...plan, scale };
      }
    }
  };
  const first = fit();
  for (const part of first?.side && Object.values(sizes).some((v) => v > 0) ? [0.3, 0.25, 0.2, 0.15, 0.1, 0] : []) {
    const plan = fit(sizes, part * w);
    if (plan) return plan;
  }
  if (first) return first;
  const room = Math.max(w - BAR, 0);
  let lowest;
  for (let W = room - 1; !lowest; W += 20) [lowest] = plans(W, true, [{ h: 0 }, null]).sort((a, b) => a.H - b.H);
  return { ...lowest, scrolls: true, scale: Math.min(1, Math.max(SMALLEST, room / (lowest.W + 1))) };
}
