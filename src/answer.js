// The answer: cycles per iteration, what limits the loop, the evidence, the
// free capacity, the instruction table, the comparison and the next command.
// All cycles come from src/analysis.js, so all of them are values of the model.
import { roomFor, limitRows } from './analysis.js';
import { mnemonicOf } from './model.js';

export function el(tag, props = {}, ...children) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

const NAMES = { latency: 'Dependency chain', idiom: 'Dependency chain in the model only', ports: 'Execution units', dispatch: 'Dispatch' };
const num = (x) => x.toFixed(2);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const count = (x) => String(+x.toFixed(2));
const list = (words, last = 'and') => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} ${last} ${words.at(-1)}`);
const table = (className, head) => {
  const t = el('table', { className });
  if (head) t.append(el('tr', {}, ...head.map((textContent) => el('th', { scope: 'col', textContent }))));
  return t;
};
const tag = () => el('span', { className: 'tag', textContent: 'limit' });

// "vfmadd231ps (line 4)"; a dropped JSON file has no source lines
const place = (model, k) => (model.lines?.[k] == null ? `instruction ${k + 1}` : `line ${model.lines[k]}`);
const named = (model, k) => `${mnemonicOf(model.instructions[k])} (${place(model, k)})`;
const units = (model, us, last) => list([...new Set(us.map((u) => model.units[u].name))], last);

function evidence(bound, a, model) {
  if (bound.kind === 'dispatch') {
    const text = `${plural(+a.uops.toFixed(2), 'micro-op')}, ${a.width} slots each cycle.`;
    return bound.cycles > bound.count + 1e-9
      ? `${text} Full groups would need ${num(bound.count)}, but an instruction does not start in a group that is too small for it.`
      : text;
  }
  if (!bound.cycles) return bound.kind === 'latency' ? 'No result goes from one iteration to the next.' : 'No unit has work.';
  if (bound.kind === 'ports') {
    const work = plural(+(bound.cycles * bound.units.length).toFixed(2), 'cycle');
    return bound.units.length === 1 ? `${units(model, bound.units)} has ${work} of work.` : `${units(model, bound.units)} share ${work} of work.`;
  }
  const steps = bound.chain.map((e) => `${named(model, e.from)} ${plural(e.latency, 'cycle')}`);
  const iterations = bound.chain.reduce((s, e) => s + e.distance, 0);
  const via = [...new Set(bound.chain.map((e) => e.register))].join(', ');
  return `${steps.join(', then ')}, then ${iterations === 1 ? 'the next iteration' : `${iterations} iterations later`}. Through ${via}.`;
}

const STALLS = {
  RAT: 'the physical registers were used up',
  RCU: 'the reorder buffer was full',
  SCHEDQ: 'a scheduler buffer was full',
  LQ: 'the load queue was full',
  SQ: 'the store queue was full',
  GROUP: 'a dispatch group had a restriction',
  USH: 'a unit without a buffer was busy',
};

const limitText = (a) => (!a.complete ? 'unknown' : list(a.limits.map((l) => NAMES[l.kind].toLowerCase())) || 'not determined');

export function renderHeadline(a, model) {
  const many = a.limits.length > 1;
  const next = a.bounds.find((b) => !a.limits.includes(b) && b.cycles > 0);
  const p = el('p', { className: 'limit' }, many ? 'Limits: ' : 'Limit: ', el('strong', { textContent: limitText(a) }), '. ');
  if (!a.complete) {
    p.append('This file has no dependencies and no unit sets. Run the assembly on this page to get them.');
  } else if (!a.settled) {
    p.append(`The loop still changes after ${a.iterations} iterations.`);
  } else if (!a.limits.length) {
    p.append(`The highest bound (${NAMES[a.bounds[0].kind].toLowerCase()}) explains ${num(a.bounds[0].cycles)} of ${num(a.cycles)} cycles.`);
  } else if (a.limits[0].kind === 'idiom') {
    const { to, register } = a.limits[0].broken;
    p.append(`This limit is not real: the hardware breaks the chain at ${named(model, to)}, because the result is the same for each value of ${register}.`);
    if (next) p.append(` The next bound is ${num(next.cycles)} cycles (${NAMES[next.kind].toLowerCase()}).`);
    p.append(' The cycles and the free capacity on this page are too high.');
  } else {
    p.append(next
      ? `Without ${many ? 'these limits' : 'it'} the loop still needs ${num(next.cycles)} cycles (${NAMES[next.kind].toLowerCase()}): at most ${num(a.cycles / next.cycles)} times faster.`
      : 'The model has no other bound for this loop.');
  }
  return [el('p', { className: 'cycles' }, el('strong', { textContent: num(a.cycles) }), ' cycles per iteration in the model'), p];
}

const bar = (share) => {
  const b = el('span', { className: 'bar' });
  b.style.width = `${Math.min(100, 100 * share)}%`;
  return el('td', { className: 'bar-cell' }, b);
};

export function renderBounds(a, model) {
  const t = table('bounds');
  t.append(el('caption', { textContent: 'The loop needs at least this many cycles per iteration' }));
  const max = Math.max(a.cycles, ...a.bounds.map((b) => b.cycles));
  const row = (kind, name, cycles, isLimit, why) => {
    const tr = el('tr', { className: isLimit ? 'is-limit' : '' },
      el('th', { scope: 'row' }, name, ...(isLimit ? [' ', tag()] : [])),
      el('td', { textContent: num(cycles) }),
      bar(cycles / max),
      el('td', { className: 'why', textContent: why }));
    tr.dataset.kind = kind;
    t.append(tr);
  };
  for (const b of a.bounds) row(b.kind, NAMES[b.kind], b.cycles, a.limits.includes(b), evidence(b, a, model));
  const span = a.steady && `iterations ${a.steady.first} to ${a.steady.last}`;
  row('loop', 'This loop', a.cycles, false, !a.steady
    ? 'All cycles / all iterations, the warm-up is included.'
    : !a.settled || !a.complete
      ? `Mean of ${span}, the warm-up can be a part of it.`
      : `Mean of ${span}, after the warm-up.${a.steady.period === null ? ' They do not repeat exactly.' : ''}`);
  return t;
}

// what else to look at when no bound explains the loop
export function renderCandidates(a, model) {
  const items = [];
  const stalls = Object.entries(a.stalls ?? {}).filter(([k, v]) => v > 0 && STALLS[k]).sort((x, y) => y[1] - x[1]);
  if (a.reorderBuffer === 0) items.push('This CPU issues in program order: an instruction also waits for each one before it.');
  if (stalls.length) items.push(`Dispatch stopped most often because ${STALLS[stalls[0][0]]} (${plural(stalls[0][1], 'time')} in ${a.totalCycles} cycles).`);
  const wait = a.waits.map((w, k) => [w?.unit ?? 0, k]).sort((x, y) => y[0] - x[0])[0];
  if (wait[0] > 0) items.push(`${named(model, wait[1])} waits ${num(wait[0])} cycles for a unit, the longest such wait.`);
  items.push(`Two bounds can add up: ${list(a.bounds.map((b) => `${NAMES[b.kind].toLowerCase()} ${num(b.cycles)}`))}.`);
  return el('div', {}, el('h3', { textContent: 'Candidates' }), el('ul', { className: 'candidates' }, ...items.map((textContent) => el('li', { textContent }))));
}

export function renderFree(a, model) {
  const t = table('free');
  t.append(el('caption', { textContent: 'Free capacity in one iteration (the bar shows the used part)' }));
  const row = (name, used, of) => t.append(el('tr', {}, el('th', { scope: 'row', textContent: name }), el('td', { textContent: `${count(of - used)} of ${count(of)} free` }), bar(used / of)));
  row('Dispatch slots', a.uops, a.width * a.cycles);
  const note = (textContent) => t.append(el('tr', {}, el('td', { colSpan: 3, className: 'why', textContent })));
  if (!a.load || !a.complete) {
    note('Execution units: unknown');
    return t;
  }
  const sets = new Map(a.uses.filter((u) => u.units.length).map((u) => [u.units.join(), u.units]));
  const seen = new Set();
  const rows = [];
  // the narrow sets first, so a unit counts one time, in its most specific set
  for (const us of [...sets.values()].sort((x, y) => x.length - y.length)) {
    const own = us.filter((u) => !seen.has(u));
    own.forEach((u) => seen.add(u));
    if (own.length) rows.push([units(model, own), own.reduce((s, u) => s + a.load[u], 0), own.length * a.cycles]);
  }
  for (const r of rows.sort((x, y) => y[1] / y[2] - x[1] / x[2])) row(...r);
  const unused = a.load.map((_, u) => u).filter((u) => !seen.has(u));
  if (unused.length) note(`Not used: ${units(model, unused)}`);
  return t;
}

export function renderInstructions(a, model) {
  const chainLimit = a.limits.find((l) => l.chain);
  const chain = new Map(((chainLimit ?? a.bounds.find((b) => b.kind === 'latency'))?.chain ?? []).map((e) => [e.from, e]));
  const limit = limitRows(a);
  const t = table('instructions', ['Line', 'Instruction', 'Slowest chain', 'Micro-ops', 'Latency', 'Units', 'Waits for operands', 'Waits for a unit', 'Copies that still fit']);
  t.prepend(el('caption', { textContent: 'Waits are mean cycles between dispatch and issue, after the warm-up. Copies: how many more independent ones fit in each iteration at the same speed.' }));
  model.instructions.forEach((text, k) => {
    const link = chain.get(k);
    const room = a.complete ? roomFor(a, k) : null;
    const own = a.uses.filter((u) => u.instruction === k && u.units.length);
    const full = own.some((u) => a.limits.some((l) => l.kind === 'ports' && u.units.every((x) => l.units.includes(x))));
    const wait = (kind) => el('td', { textContent: a.waits[k] ? num(a.waits[k][kind]) : 'unknown' });
    t.append(el('tr', { className: limit.has(k) ? 'is-limit' : '' },
      el('td', { textContent: model.lines?.[k] ?? k + 1 }),
      el('td', { className: 'asm', textContent: text.split('\t').join(' ') }),
      el('td', { className: 'why' }, ...(link ? [`${plural(link.latency, 'cycle')}, ${link.register} `, ...(chainLimit ? [tag()] : [])] : [a.complete ? '' : 'unknown'])),
      el('td', { textContent: a.info[k]?.NumMicroOpcodes ?? 'unknown' }),
      el('td', { textContent: a.info[k]?.Latency ?? 'unknown' }),
      el('td', { className: 'why' }, a.complete ? own.map((u) => `${u.cycles === 1 ? '' : `${count(u.cycles)} cycles on `}${units(model, u.units, u.reserved ? 'and' : 'or')}`).join('; ') || 'none' : 'unknown', ...(full ? [' ', tag()] : [])),
      wait('operands'),
      wait('unit'),
      el('td', { textContent: room === null ? 'unknown' : room === Infinity ? 'any number' : room })));
  });
  return t;
}

const BRANCHES = new Set('cbz cbnz tbz tbnz beq bne blt bge bltu bgeu beqz bnez blez bgez bltz bgtz bgt ble bgtu bleu'.split(' '));
const JUMPS = new Set(['j', 'jal', 'jalr', 'jr', 'jmp', 'jmpq']);
const isBranch = (m) => BRANCHES.has(m) || m.startsWith('b.') || (m.startsWith('j') && !JUMPS.has(m));
// conditional branches before the last instruction, which closes the loop
const innerBranches = (model) => model.instructions.slice(0, -1).filter((text) => isBranch(mnemonicOf(text))).length;

// The answer is as good as the instruction table of the model: name each
// instruction where a measured value of simdref differs.
export function modelCheck(ann, model) {
  const off = new Map(); // the difference, and the lines that have it
  const add = (k, what, mca, ref) => {
    const text = `${mnemonicOf(model.instructions[k])} ${what} ${mca}, measured ${ref}`;
    off.set(text, [...(off.get(text) ?? []), place(model, k)]);
  };
  let checked = 0;
  ann.rows.forEach((r, k) => {
    // the measured loop of a branch has the cost of its target, the model does not
    if (r.ref?.kind !== 'measured' || isBranch(mnemonicOf(r.instruction))) return;
    if (r.diff.latency === null && r.diff.rthroughput === null) return;
    checked++;
    if (Math.abs(r.diff.latency) > 1) add(k, 'latency', r.mca.latency, r.ref.latency);
    if (Math.abs(r.diff.rthroughput) > 1) add(k, 'cycles per instruction', r.mca.rthroughput, r.ref.rthroughput);
  });
  // a chain of one instruction: its latency from the register to itself. It matters
  // only when the value of the model or the other one is as slow as the loop.
  const chain = model.analysis.bounds.find((b) => b.kind === 'latency')?.chain ?? [];
  if (chain.length === 1) {
    const { from, latency, distance } = chain[0];
    const ref = ann.rows[from].ref;
    const pair = ref?.kind === 'measured' && ref.latencyPairs.find((p) => p.start === p.target);
    const slowest = Math.max(latency, Number(pair?.value)) / distance;
    if (pair && Number(pair.value) !== latency && slowest >= 0.98 * model.analysis.cycles) add(from, 'latency in the chain', latency, pair.value);
  }
  return off.size
    ? `Check these values of the model first, simdref has other measured values: ${[...off].map(([text, at]) => `${text} (${at.join(', ')})`).join('; ')}.`
    : `simdref has a measured value for ${checked} of ${ann.rows.length} instructions, and none is more than 1 cycle away from the model.`;
}

// a command with a button that copies it
function command(text) {
  const b = el('button', { className: 'btn', type: 'button', textContent: 'Copy' });
  b.addEventListener('click', () => {
    const done = (word) => () => (b.textContent = word);
    if (!navigator.clipboard) done('Select the text to copy it')();
    else navigator.clipboard.writeText(text).then(done('Copied'), done('Select the text to copy it'));
  });
  return el('div', { className: 'command' }, el('code', { textContent: text }), b);
}

export function renderScope(a, model, target) {
  const inner = innerBranches(model);
  const loads = a.info.some((e) => e.mayLoad);
  const facts = [
    'llvm-mca models dispatch, register renaming, the reorder buffer, the scheduler buffers, the load and store queues, the units and retirement.',
    'It does not model fetch, decode, the micro-op cache, branch prediction or the caches. Each load takes the latency of a hit in the first cache.',
  ];
  if (inner) {
    facts.push(`This loop has ${inner} inner ${inner === 1 ? 'branch' : 'branches'}. The model runs each line in order and never mispredicts.` +
      (a.mispredictPenalty ? ` Its table gives ${a.mispredictPenalty} cycles for a mispredicted branch. They are not in the value above.` : ''));
  }
  if (loads && a.info.some((e) => e.mayStore)) {
    facts.push(a.alias
      ? 'Loads wait for each earlier store here. The model has no store-to-load forwarding, so a chain through memory can be far from the machine.'
      : 'Loads do not wait for earlier stores here. When a load reads what a store wrote one iteration before, the loop can be slower.');
  }
  facts.push('With more cycles than the model, look at the misses, then at fetch and decode. With no misses, or with fewer cycles, a latency or a unit in the model can be wrong for this CPU.');
  const box = [el('p', { textContent: `Measure the loop on the machine. The model expects ${num(a.cycles)} cycles:u and ${model.instructions.length} instructions:u for each iteration:` })];
  box.push(command(`perf stat -e cycles:u,instructions:u,branches:u,branch-misses:u${loads ? ',L1-dcache-load-misses:u' : ''} ./benchmark`));
  if (target) {
    box.push(el('p', { textContent: 'The same model on the command line:' }));
    box.push(command(`llvm-mca -mtriple=${target.triple} -mcpu=${target.cpu} -iterations=${Math.max(a.iterations, 1000)}${a.alias ? ' -noalias=false' : ''} -bottleneck-analysis -dispatch-stats loop.s`));
  }
  return [el('ul', {}, ...facts.map((textContent) => el('li', { textContent }))), el('div', {}, ...box)];
}

// A and B are { name, cpu, model, analysis, elements }; the elements inputs write back into them.
export function renderCompare(A, B) {
  const verdict = el('p', { className: 'verdict' });
  const branch = el('p', {});
  const t = table('compare', ['', 'A', 'B']);
  const row = (name, f) => {
    const cells = [A, B].map((v) => el('td', {}, f(v)));
    t.append(el('tr', {}, el('th', { scope: 'row', textContent: name }), ...cells));
    return cells;
  };
  const boundOf = (v, kind) => v.analysis.bounds.find((b) => b.kind === kind);
  row('Code', (v) => v.name);
  row('CPU', (v) => v.cpu);
  row('Cycles per iteration', (v) => num(v.analysis.cycles));
  row('Limit', (v) => limitText(v.analysis));
  for (const kind of ['latency', 'ports', 'dispatch']) row(`${NAMES[kind]}, at least`, (v) => (boundOf(v, kind) ? num(boundOf(v, kind).cycles) : 'unknown'));
  row('Free dispatch slots', (v) => `${count(v.analysis.freeSlots)} of ${count(v.analysis.freeSlots + v.analysis.uops)}`);
  row('Elements per iteration', (v) => {
    const input = el('input', { type: 'number', min: 1, value: v.elements, ariaLabel: `Elements per iteration of ${v === A ? 'A' : 'B'}` });
    input.addEventListener('input', () => {
      if (!(input.valueAsNumber > 0)) return;
      v.elements = input.valueAsNumber;
      update();
    });
    return input;
  });
  const each = row('Cycles per element', () => '');

  function update() {
    const [ca, cb] = [A, B].map((v) => v.analysis.cycles / v.elements);
    each[0].textContent = ca.toFixed(3);
    each[1].textContent = cb.toFixed(3);
    const what = A.elements === 1 && B.elements === 1 ? 'iteration' : 'element';
    const [fast, slow] = ca < cb ? ['A', 'B'] : ['B', 'A'];
    const ratio = Math.max(ca, cb) / Math.min(ca, cb);
    verdict.textContent = ratio < 1.02
      ? `A and B take the same number of cycles for each ${what}.`
      : `${fast} ${A.cpu === B.cpu ? 'is faster' : 'needs fewer cycles'}: ${slow} needs ${num(ratio)} times the cycles of ${fast} for each ${what}.`;
    if (what === 'iteration') verdict.textContent += ' Set the elements per iteration when the two do not do the same work.';
    for (const v of [A, B]) if (v.analysis.limits[0]?.kind === 'idiom') verdict.textContent += ` The hardware does not have the limit of ${v === A ? 'A' : 'B'}.`;
    if (A.cpu !== B.cpu) verdict.textContent += ' The two CPUs can run at different frequencies.';
    branch.textContent = breakEven();
  }

  // the rate of mispredicted branches at which the version with the branch loses its lead
  function breakEven() {
    const [ia, ib] = [A, B].map((v) => innerBranches(v.model) / v.elements);
    if (ia === ib) return '';
    const [x, o] = ia > ib ? [A, B] : [B, A];
    const name = x === A ? 'A' : 'B';
    const penalty = x.analysis.mispredictPenalty;
    if (!penalty) return `${name} has more inner branches. The cost of a mispredicted one is unknown.`;
    const lead = (o.analysis.cycles * x.elements) / o.elements - x.analysis.cycles;
    const start = `${name} has more inner branches, and the model never mispredicts. At ${penalty} cycles for each mispredicted branch (from the table of the model), `;
    if (lead <= 0) return `${start}each one adds to the cycles of ${name}.`;
    return `${start}${name} loses its lead of ${num(lead)} cycles when more than ${count((100 * lead) / penalty)}% of its iterations mispredict. Measure branch-misses:u to decide.`;
  }

  update();
  return [verdict, el('div', { className: 'scroll' }, t), branch];
}
