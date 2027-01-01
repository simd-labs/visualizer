// The answer: cycles per iteration, what limits the loop, the evidence, the
// free capacity, the instruction table, the comparison and the next command.
// The cycles come from src/analysis.js and are values of the model. A text that uses a measured value says so.
import { roomFor, limitRows, nextBound, dispatchBound, portBound, latencyBound, workOf } from './analysis.js';
import { mnemonicOf } from './model.js';
import { kindOf } from './flow-plan.js';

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
// the words for one pass through the code, and for the code
export const per = (a) => (a.block ? 'run' : 'iteration');
export const codeWord = (a) => (a.block ? 'block' : 'loop');
const tag = () => el('span', { className: 'tag', textContent: 'limit' });

// "vfmadd231ps (line 4)"; a dropped JSON file has no source lines
const place = (model, k) => (model.lines?.[k] == null ? `instruction ${k + 1}` : `line ${model.lines[k]}`);
const named = (model, k) => `${mnemonicOf(model.instructions[k])} (${place(model, k)})`;
const nameOf = (bound) => NAMES[bound.kind].toLowerCase();
// "vpermilps (lines 18, 19 and 20)", or a number when the names are too many to read
function who(model, ks) {
  const rows = [...new Set(ks)].sort((x, y) => x - y);
  const byName = Map.groupBy(rows, (k) => mnemonicOf(model.instructions[k]));
  if (byName.size > 3 || rows.length > 12) return `${rows.length} instructions`;
  return list([...byName].map(([name, [first, ...more]]) => (more.length && model.lines?.[first] != null
    ? `${name} (lines ${list([first, ...more].map((k) => model.lines[k]))})`
    : list([first, ...more].map((k) => named(model, k))))));
}
const units = (model, us, last) => list([...new Set(us.map((u) => model.units[u].name))], last);

// LLVM has one register for all flags. inc and dec keep the carry on the CPU, so
// an edge from them to one of these ends a chain of carries that goes on.
const CARRY = ['adc', 'sbb', 'rcl', 'rcr'];
const brokenCarry = (a, model) => a.edges.find((e) => e.register === 'EFLAGS'
  && ['inc', 'dec'].includes(model.instructions[e.from].slice(0, 3)) && CARRY.includes(model.instructions[e.to].slice(0, 3)));

// The cycles of each instruction of a chain, in the order of the chain: the
// latency of its write minus the cycles that it reads the register late. An edge
// has the cycles from issue to issue. Both have the same sum.
const stepCycles = (enter, leave) => leave.write - (enter.write - enter.latency);
const stepsOf = (chain) => chain.map((e, i) => ({ ...e, cycles: stepCycles(chain.at(i - 1), e) }));

function evidence(bound, a, model) {
  if (bound.kind === 'dispatch') {
    const text = `${plural(+a.uops.toFixed(2), 'micro-op')}, ${a.width} slots each cycle.`;
    if (!a.measuredWidth || a.measuredWidth === a.width || !a.info.length) return text;
    if (a.measuredWidth > a.width) return `${text} The CPU has ${a.measuredWidth} (measured with nop): this bound can be too high, and the free capacity too low.`;
    const slots = slotsOf(a, model);
    return `${text} The CPU has ${a.measuredWidth} (measured with nop), and ${plural(slots, 'instruction')} ${slots === 1 ? 'takes' : 'take'} one or more each: at least ${num(slots / a.measuredWidth)} cycles. The free capacity can be too high.`;
  }
  if (bound.kind === 'ports') {
    if (!bound.cycles) return 'No unit has work.';
    const work = plural(+(bound.cycles * bound.units.length).toFixed(2), 'cycle');
    return bound.units.length === 1 ? `${units(model, bound.units)} has ${work} of work.` : `${units(model, bound.units)} share ${work} of work.`;
  }
  const steps = stepsOf(bound.chain).map((e) => `${named(model, e.from)} ${plural(e.cycles, 'cycle')}`);
  const distance = bound.chain.reduce((s, e) => s + e.distance, 0);
  const via = [...new Set(bound.chain.map((e) => e.register))].join(', ');
  const text = bound.cycles
    ? `${steps.join(', then ')}, then ${distance === 1 ? `the next ${per(a)}` : `${distance} ${per(a)}s later`}. Through ${via}.`
    : `No result goes from one ${per(a)} to the next.`;
  const carry = brokenCarry(a, model);
  return carry
    ? `${text} ${named(model, carry.from)} keeps the carry flag on the CPU, but not in the model: the carry chain to ${named(model, carry.to)} can be longer than this bound.`
    : text;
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

// Why the code takes its cycles, in one or two sentences with the lines.
function whyText(bound, a, model) {
  const pass = per(a);
  const time = a.limits.includes(bound) ? 'all the time' : 'most of the time';
  if (bound.kind === 'dispatch') {
    const gaps = bound.cycles * a.width > a.uops + 1e-6 ? ' An instruction with more than one micro-op does not always fit in the rest of a cycle.' : '';
    const real = a.measuredWidth && a.measuredWidth !== a.width ? ` The real CPU takes in ${a.measuredWidth} (measured).` : '';
    return `The CPU ${real && 'in the model '}takes in at most ${a.width} micro-ops in each cycle, and one ${pass} has ${count(a.uops)}.${gaps}${real}`;
  }
  if (bound.kind === 'ports') {
    const one = bound.units.length === 1;
    const rows = bound.uses.map((u) => u.instruction);
    return `${units(model, bound.units)} ${one ? 'is' : 'are'} busy ${time}: in each ${pass}, ${who(model, rows)} ${new Set(rows).size === 1 ? 'keeps' : 'keep'} ${one ? 'it' : 'each of them'} busy for ${num(bound.cycles)} cycles.`;
  }
  const steps = stepsOf(bound.chain);
  const distance = bound.chain.reduce((s, e) => s + e.distance, 0);
  const before = distance === 1 ? `the ${pass} before` : `${distance} ${pass}s before`;
  const registers = [...new Set(bound.chain.map((e) => e.register.toLowerCase()))];
  if (steps.length === 1) return `${named(model, steps[0].from)} waits for its own result from ${before}: ${plural(steps[0].cycles, 'cycle')}, through ${registers[0]}.`;
  return `Each ${pass} waits for a result from ${before}: ${short(steps.map((e) => `${named(model, e.from)} ${plural(e.cycles, 'cycle')}`)).join(', then ')}.`;
}

// What the user can change. Only the user knows what the code is for, so each text says when it holds.
function helpText(bound, a, model) {
  const unroll = 'unroll the loop, so that its counter and its jump run one time for more elements';
  if (bound.kind === 'dispatch') return `Use fewer instructions for the same work: use wider vectors${a.block ? '' : `, or ${unroll}`}.`;
  if (bound.kind === 'ports') {
    const like = (...parts) => bound.uses.filter((u) => parts.some((part) => mnemonicOf(model.instructions[u.instruction]).includes(part)));
    const most = (...parts) => 2 * workOf(like(...parts)) >= workOf(bound.uses);
    if (most('div') && !most('fdiv', 'divs', 'divp')) return 'Divide less often. For a constant divisor, a compiler uses a multiplication in place of this instruction.';
    if (most('div')) return 'Divide less often. If the divisor stays the same, calculate 1 / divisor one time before the loop, and multiply by it (rounding can change).';
    // the AMD vector units for loads and stores have no kind of their own: the moves from and to memory show them
    const memory = bound.units.every((u) => kindOf(model.units[u]) === 'mem')
      || (like('mov').length && bound.uses.every((u) => a.info[u.instruction].mayLoad || a.info[u.instruction].mayStore));
    if (memory) return 'Use fewer loads and stores: keep a value in a register when the code uses it again, or move more bytes with each one (wider vectors).';
    if (most('perm', 'shuf', 'unpck')) return 'Use fewer shuffles: a blend runs on more units, and a load that also copies elements (vbroadcastss, vmovsldup, vmovshdup) does not need a shuffle unit.';
    return 'Use fewer of these instructions, or others that can also run on a free unit.';
  }
  if (bound.chain.some((e) => e.register === 'memory')) return `Keep the value in a register from one ${per(a)} to the next, so that it does not go through memory.`;
  // with fewer independent results the chain stays the limit; the copies share one counter and one jump, so more can help
  const copies = Math.ceil(bound.cycles / Math.max(...a.bounds.filter((b) => b.kind === 'ports' || b.kind === 'dispatch').map((b) => b.cycles)) - 1e-9);
  if (copies < 2) return `${unroll[0].toUpperCase()}${unroll.slice(1)}.`;
  return `If this adds up a total (a sum, a product, a minimum), unroll the loop at least ${copies} times, give each copy its own total, and combine the totals after the loop (rounding can change). If not, use fewer or faster instructions in this chain.`;
}

// what the code still needs without its limits, also on a CPU with fewer slots than the model
function nextOf(a, model) {
  const next = nextBound(a);
  const cycles = a.measuredWidth && !a.limits.some((l) => l.kind === 'dispatch') ? measuredDispatch(a, model) : 0;
  return cycles > next.cycles ? { kind: 'dispatch', cycles, name: `dispatch at the measured width of ${a.measuredWidth}` } : next;
}
// another chain or unit set takes as long as the one that limits the code
const equal = (a, next) => next.second && next.cycles >= a.cycles - 1e-6;

// the answer in words: why, and what can help
function plainWords(a, model) {
  if (!a.complete || inModelOnly(a)) return [];
  const bounds = a.mostly ? [a.mostly] : a.limits;
  if (!bounds.length) return a.settled ? [el('p', { className: 'why-text', textContent: 'No single limit explains these cycles. The candidates are in the details.' })] : [];
  // of two equal limits, the one that is harder to remove
  const next = nextOf(a, model);
  const tie = !equal(a, next) ? '' : next.kind === 'latency' ? ' Another dependency chain takes as long.' : ' Other execution units are as busy.';
  const first = ['dispatch', 'ports', 'latency'].map((kind) => bounds.find((b) => b.kind === kind)).find(Boolean);
  return [
    el('p', { className: 'why-text' }, bounds.map((b) => whyText(b, a, model)).join(' ') + tie),
    el('p', { className: 'help-text' }, el('b', { textContent: 'What can help: ' }), `${bounds.length > 1 || tie ? 'These limits must go together, one alone gives nothing. ' : ''}${helpText(first, a, model)}`),
  ];
}

const limitText = (a) => (!a.complete ? 'unknown' : a.mostly ? `mostly ${nameOf(a.mostly)}` : list(a.limits.map(nameOf)) || 'not determined');
// the file of a stock llvm-mca has few iterations: 10 in its timeline, or less
const warmUp = (a) => (!a.steady ? 'with the warm-up' : a.complete ? '' : 'the warm-up can be a part of it');
const inModelOnly = (a) => (a.limits[0] ?? a.mostly)?.kind === 'idiom';

// a long path shows its first two and its last two steps
const short = (steps) => (steps.length > 5 ? [...steps.slice(0, 2), `${steps.length - 4} more instructions`, ...steps.slice(-2)] : steps);

export function latencyLine(a, model) {
  const steps = a.path.steps.map((s) => `${named(model, s.instruction)} ${plural(s.cycles, 'cycle')}`);
  const more = a.latency - a.path.cycles;
  return el('p', { className: 'path' }, `Latency: the longest path takes ${plural(a.path.cycles, 'cycle')}, ${short(steps).join(', then ')}.`
    + (more >= 0 ? ` Dispatch and units add ${more ? plural(more, 'cycle') : 'no cycles'}.` : ''));
}

// a loop body that was pasted without its jump looks like a block
function serialLine(a, model) {
  const { chain, cycles } = a.serial;
  const names = short(chain.map((e) => named(model, e.from)));
  return el('p', { className: 'serial' }, `If each run needs the result of the run before it, as in a loop: at least ${num(cycles)} cycles per run, through ${names.join(', then ')}.`);
}

const figure = (value, words, className = '') => el('p', { className: `cycles ${className}` }, el('strong', { textContent: value }), words);

export function renderHeadline(a, model) {
  const many = a.limits.length > 1;
  const p = el('p', { className: 'limit' }, many ? 'Limits: ' : 'Limit: ', el('strong', { textContent: limitText(a) }), '. ');
  if (!a.complete) {
    p.append('This file has no dependencies and no unit sets. Run the assembly on this page to get them.');
  } else if (!a.limits.length) {
    if (a.settled || a.mostly) p.append(`The highest bound (${nameOf(a.bounds[0])}) is ${num(a.bounds[0].cycles)} cycles, the ${codeWord(a)} takes ${num(a.cycles)}. `);
    if (!a.settled) p.append(`${a.iterations} ${per(a)}s are too few for the steady state${a.retry ? '' : ', and a longer run has more than 40000 rows'}. `);
  }
  if (inModelOnly(a)) {
    const { to, register } = a.bounds[0].broken;
    const next = nextOf(a, model);
    p.append(a.measuredCpu ? 'This limit is not real: the hardware breaks' : 'This limit is very likely not real: the CPUs with a measured value break',
      ` the chain at ${named(model, to)}, because the result is the same for each value of ${register}.`);
    if (next.cycles) p.append(` The next bound is ${num(next.cycles)} cycles (${next.name ?? nameOf(next)}).`);
    p.append(' The cycles and the free capacity on this page are too high.');
  } else if (a.limits.length) {
    const next = nextOf(a, model);
    const what = next.second ? { latency: 'another dependency chain', ports: 'other execution units' }[next.kind] : next.name ?? nameOf(next);
    const gain = num(a.cycles / next.cycles);
    if (!next.cycles) p.append(`The model has no other bound for this ${codeWord(a)}.`);
    else if (!equal(a, next)) p.append(`Without ${many ? 'these limits' : 'it'} the ${codeWord(a)} still needs ${num(next.cycles)} cycles (${what}): ${gain > 1 ? `at most ${gain} times` : 'not'} faster.`);
  }
  const which = a.alone ? `one ${per(a)} alone` : `the first ${per(a)}`;
  const figures = el('div', { className: 'figures' },
    figure(num(a.cycles), ` cycles per ${per(a)} in the model${warmUp(a) && `, ${warmUp(a)}`}`),
    figure(a.latency ?? 'unknown', a.latency === null ? ` latency of ${which}` : ` ${a.latency === 1 ? 'cycle' : 'cycles'} from start to end of ${which} (latency)`, a.block ? '' : 'is-second'));
  return [figures, ...plainWords(a, model), p, ...(a.serial ? [serialLine(a, model)] : [])];
}

const bar = (share) => {
  const b = el('span', { className: 'bar' });
  b.style.width = `${Math.min(100, 100 * share)}%`;
  return el('td', { className: 'bar-cell' }, b);
};

export function renderBounds(a, model) {
  const t = table('bounds');
  t.append(el('caption', { textContent: `The ${codeWord(a)} needs at least this many cycles per ${per(a)}` }));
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
  const span = a.steady && `${per(a)}s ${a.steady.first} to ${a.steady.last}`;
  row('loop', `This ${codeWord(a)}`, a.cycles, false, !a.steady
    ? `All cycles / all ${per(a)}s, the warm-up is included.`
    : !a.settled || !a.complete
      ? `Mean of ${span}, the warm-up can be a part of it.`
      : `Mean of ${span}, after the warm-up.${a.steady.period === null ? ' They do not repeat exactly.' : ''} ${num(model.instructions.length / a.cycles)} instructions in each cycle (IPC).`);
  return t;
}

// what else to look at when no bound explains the loop
export function renderCandidates(a, model) {
  const items = [];
  const stalls = Object.entries(a.stalls ?? {}).filter(([k, v]) => v > 0 && STALLS[k]).sort((x, y) => y[1] - x[1]);
  if (a.reorderBuffer === 0) items.push('This CPU issues in program order: an instruction also waits for each one before it.');
  // an in-order CPU has no renaming, and llvm-mca reports a wait for a register as RAT
  const why = (stall) => (stall === 'RAT' && a.reorderBuffer === 0 ? 'an instruction waited for a result' : STALLS[stall]);
  if (stalls.length) items.push(`Dispatch stopped most often because ${why(stalls[0][0])} (${plural(stalls[0][1], 'time')} in ${a.totalCycles} cycles).`);
  const wait = a.waits.map((w, k) => [w?.unit ?? 0, k]).sort((x, y) => y[0] - x[0])[0];
  if (wait[0] > 0) items.push(`${named(model, wait[1])} waits ${num(wait[0])} cycles for a unit, the longest such wait.`);
  items.push(`Two bounds can add up: ${list(a.bounds.map((b) => `${nameOf(b)} ${num(b.cycles)}`))}.`);
  return el('div', {}, el('h3', { textContent: 'Candidates' }), el('ul', { className: 'candidates' }, ...items.map((textContent) => el('li', { textContent }))));
}

export function renderFree(a, model) {
  const t = table('free');
  t.append(el('caption', { textContent: `Free capacity in one ${per(a)} (the bar shows the used part)` }));
  const row = (name, used, of) => t.append(el('tr', {}, el('th', { scope: 'row', textContent: name }), el('td', { textContent: `${count(Math.max(0, of - used))} of ${count(of)} free` }), bar(used / of)));
  row('Dispatch slots', a.uops, a.uops + a.freeSlots);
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
  const unused = a.load.map((_, u) => u).filter((u) => !seen.has(u) && !model.units[u].fake);
  if (unused.length) note(`Not used: ${units(model, unused)}`);
  return t;
}

// ann: the measured values of simdref, when they are there
export function renderInstructions(a, model, ann = null) {
  const measured = ann && a.complete ? portBound(measuredUses(ann, model)).sets : undefined;
  const chainLimit = a.limits.find((l) => l.chain);
  const chain = new Map(stepsOf((chainLimit ?? a.bounds.find((b) => b.kind === 'latency'))?.chain ?? []).map((e) => [e.from, e]));
  const limit = limitRows(a);
  const t = table('instructions', ['Line', 'Instruction', 'Slowest chain', 'Micro-ops', 'Latency', 'Units', 'Waits for operands', 'Waits for a unit', 'Copies that still fit']);
  t.prepend(el('caption', { textContent: `Waits are mean cycles between dispatch and issue, after the warm-up. Copies: how many more independent ones fit in each ${per(a)} at the same speed.` }));
  model.instructions.forEach((text, k) => {
    const link = chain.get(k);
    const [room, real] = a.complete ? [roomFor(a, k), roomFor(a, k, measured)].map((n) => (n === Infinity ? 'any number' : n)) : ['unknown', 'unknown'];
    const own = a.uses.filter((u) => u.instruction === k && u.units.length);
    const full = own.some((u) => a.limits.some((l) => l.uses?.includes(u)));
    const wait = (kind) => el('td', { textContent: a.waits[k] ? num(a.waits[k][kind]) : 'unknown' });
    t.append(el('tr', { className: limit.has(k) ? 'is-limit' : '' },
      el('td', { textContent: (model.lines ? model.lines[k] : k + 1) ?? '' }),
      el('td', { className: 'asm', textContent: text.split('\t').join(' ') }),
      el('td', { className: 'why' }, ...(link ? [`${plural(link.cycles, 'cycle')}, ${link.register} `, ...(chainLimit ? [tag()] : [])] : [a.complete ? '' : 'unknown'])),
      el('td', { textContent: a.info[k]?.NumMicroOpcodes ?? 'unknown' }),
      el('td', { textContent: a.info[k]?.Latency ?? 'unknown' }),
      el('td', { className: 'why' }, a.complete ? own.map((u) => `${u.cycles === 1 ? '' : `${count(u.cycles)} cycles on `}${units(model, u.units, u.reserved ? 'and' : 'or')}`).join('; ') || 'none' : 'unknown', ...(full ? [' ', tag()] : [])),
      wait('operands'),
      wait('unit'),
      el('td', { textContent: real === room ? room : `${real} with measured values, ${room} in the model` })));
  });
  return t;
}

const NOISE = 1.25; // the measured throughputs differ by up to 20% from the port count for an instruction with a right model
const MATTERS = 1.1; // a smaller change of the answer is no reason to look at the values
const BRANCHES = new Set('cbz cbnz tbz tbnz beq bne blt bge bltu bgeu beqz bnez blez bgez bltz bgtz bgt ble bgtu bleu'.split(' '));
const JUMPS = new Set(['j', 'jal', 'jalr', 'jr', 'jmp', 'jmpq', 'b', 'br']);
const isBranch = (m) => BRANCHES.has(m) || m.startsWith('b.') || (m.startsWith('j') && !JUMPS.has(m));
// The dispatch bound with the measured width: each instruction takes a slot, only a jump can share the one before it.
const slotsOf = (a, model, timed = () => false) => model.instructions.filter((text, k) => !isBranch(mnemonicOf(text)) && (a.info[k]?.NumMicroOpcodes || timed(k))).length;
const measuredDispatch = (a, model, timed) => Math.max(slotsOf(a, model, timed) / a.measuredWidth, dispatchBound(a.info.map((e) => e.NumMicroOpcodes), Math.max(a.width, a.measuredWidth)));
// conditional branches; in a loop only the ones before the last branch, which closes it
function innerBranches(model) {
  const names = model.instructions.map(mnemonicOf);
  const end = model.analysis.block ? names.length : names.findLastIndex((m) => isBranch(m) || JUMPS.has(m));
  return names.slice(0, end).filter(isBranch).length;
}

// The measured latency from register `into` to register `out` of one
// instruction, or null. A store has none: its measured value is a round trip
// through memory. simdref numbers the operands in the Intel order, and calls the
// address `agen` or `mem`.
function measuredLatency({ ref, key, instruction }, into, out) {
  if (ref?.kind !== 'measured') return null;
  const operands = (instruction.split('\t')[1] ?? '').split(', ').reverse();
  const [target, mask = ''] = operands[0].split(' {'); // "%zmm0 {%k1} {z}"
  const form = key.slice(key.indexOf('(') + 1).split(', ');
  // "vaddps (zmm, k, zmm, zmm)": operand 1 is the mask, also for a line without one
  if (form[1] === 'k' && form.length > operands.length) operands.splice(0, 1, target, mask.slice(0, -1));
  else if (mask) return null;
  const address = operands.find((o) => o.endsWith(')'))?.split('(')[1].slice(0, -1).split(',') ?? [];
  const register = `%${into.toLowerCase()}`;
  const enters = (start) => (start === 'agen' || start === 'mem' ? address.includes(register) : operands[start.at(-1)] === register);
  const pairs = ref.latencyPairs.filter((p) => (into === 'EFLAGS' ? p.start === 'flags' : enters(p.start))
    && (out === 'EFLAGS' ? p.target === 'flags' : p.target !== 'flags' && p.target !== 'mem'));
  const value = Math.max(...pairs.map((p) => Number(p.value))); // NaN for an upper limit such as '<=5'
  return new Set(pairs.map((p) => p.target)).size === 1 && Number.isFinite(value) ? value : null;
}

// The resource uses with the measured cycles per instruction in place of the ones of the model.
function measuredUses(ann, model) {
  return model.analysis.uses.map((u) => {
    const { ref, mca } = ann.rows[u.instruction];
    // comparable when these units set the throughput; the measured loop of a jump, a call or a return has the cost of its target
    const known = ref?.kind === 'measured' && Number(ref.rthroughput) > 0 && !['j', 'call', 'ret'].some((m) => model.instructions[u.instruction].startsWith(m))
      && Math.abs(u.cycles / u.units.length - mca.rthroughput) < 1e-6;
    const ratio = known ? ref.rthroughput / mca.rthroughput : 1;
    const differs = ratio > NOISE || ratio < 1 / NOISE;
    return { ...u, known, differs, mca: mca.rthroughput, measured: ref?.rthroughput, cycles: differs ? u.cycles * ratio : u.cycles };
  });
}

// "movss (line 1, line 3)": each text once, with its lines in order
function grouped(entries, model) {
  const at = new Map();
  for (const [text, k] of entries) at.set(text, (at.get(text) ?? new Set()).add(k));
  return [...at].map(([text, ks]) => `${text} (${[...ks].sort((x, y) => x - y).map((k) => place(model, k)).join(', ')})`);
}

// The answer is as good as the instruction table of the model. Put the measured
// values of simdref into the dependencies, the unit sets and the dispatch width,
// compute the bounds again, and name the values that change the slowest one. No
// other difference changes the answer.
export const WRONG = 'The model can be wrong here.';
export function modelCheck(ann, model) {
  const a = model.analysis;
  const of = (kind) => a.bounds.find((b) => b.kind === kind);
  const [chain, ports, dispatch] = [of('latency'), of('ports'), of('dispatch')];
  if (!ports) return '';
  const name = (k) => mnemonicOf(model.instructions[k]);

  // One step of a chain: an instruction, from the edge that enters it to the
  // edge that leaves it.
  const step = (enter, leave) => {
    const k = leave.from;
    const mca = stepCycles(enter, leave);
    const measured = measuredLatency(ann.rows[k], enter.register, leave.register);
    // of two equal chains take the one with an unknown step, because it can be slower
    return { k, mca, measured, distance: leave.distance, latency: measured ?? mca + 1e-6 };
  };
  const leaving = Map.groupBy(a.edges.keys(), (i) => a.edges[i].from);
  const steps = a.edges.flatMap((enter, from) => (leaving.get(enter.to) ?? []).map((to) => ({ ...step(enter, a.edges[to]), from, to })));
  const newChain = latencyBound(a.edges.length, steps);
  const uses = measuredUses(ann, model);
  const newPorts = portBound(uses);
  const timed = (k) => ann.rows[k].ref?.kind === 'measured' && ann.rows[k].ref.rthroughput > 0;
  const newDispatch = a.measuredWidth ? measuredDispatch(a, model, timed) : dispatch.cycles;
  const before = Math.max(chain.cycles, ports.cycles, dispatch.cycles);
  // a loop has one taken branch, and that is one cycle: no correction goes below it
  const after = Math.max(newChain.cycles, newPorts.cycles, newDispatch, a.block ? 0 : Math.min(before, 1));
  const top = (x, y) => x >= 0.98 * y;

  const loop = inModelOnly(a) ? before : a.cycles;
  const changes = top(Math.max(before, after), loop) && Math.max(before, after) / Math.min(before, after) >= MATTERS;
  // the new slowest bounds make a larger value, the old ones a smaller value
  const [grows, shrinks] = [changes && after > before, changes && after < before];
  const newSteps = top(newChain.cycles, after) ? newChain.chain : [];
  const onChain = [
    ...(!grows && top(chain.cycles, before) ? chain.chain.map((e, i) => step(chain.chain.at(i - 1), e)) : []),
    ...(shrinks ? [] : newSteps),
  ];
  const sets = [...(!grows && top(ports.cycles, before) ? [ports.units] : []), ...(!shrinks && top(newPorts.cycles, after) ? [newPorts.units] : [])];
  const onUnits = uses.filter((u) => u.units.length && sets.some((s) => u.units.every((x) => s.includes(x))));
  const compared = new Set([...onChain.filter((e) => e.measured !== null).map((e) => e.k), ...onUnits.filter((u) => u.known).map((u) => u.instruction)]).size;
  const unknown = grouped((changes ? newSteps : onChain).filter((e) => e.measured === null).map((e) => [name(e.k), e.k]), model);
  const missing = unknown.length ? `simdref has no measured latency for ${list(unknown)} in this chain.` : '';

  if (!changes) {
    if (!a.limits.length || inModelOnly(a) || brokenCarry(a, model)) return '';
    if (compared) return missing || `With the measured values of simdref this limit changes by less than 10% (${plural(compared, 'instruction')} compared).`;
    if (!a.limits.includes(dispatch)) return 'simdref has no measured value to compare with this limit.';
    if (!a.measuredWidth) return 'simdref has no measured dispatch width for this CPU.';
    return a.measuredWidth === a.width ? 'The measured dispatch width of this CPU is the one of the model.' : '';
  }
  const causes = (measured, mca) => (measured > mca) === grows; // the other ones go against the change
  const off = [];
  const dispatchChanges = grows ? top(newDispatch, after) : top(dispatch.cycles, before);
  if (dispatchChanges && a.measuredWidth && a.measuredWidth !== a.width && causes(a.width, a.measuredWidth)) off.push(`dispatch width ${a.width}, measured ${a.measuredWidth}`);
  off.push(...grouped([
    ...model.instructions.flatMap((_, k) => (dispatchChanges && !a.info[k].NumMicroOpcodes && timed(k) ? [[`${name(k)} cycles per instruction 0, measured ${ann.rows[k].ref.rthroughput}`, k]] : [])),
    ...onUnits.filter((u) => u.differs && causes(u.measured, u.mca)).map((u) => [`${name(u.instruction)} cycles per instruction ${count(u.mca)}, measured ${u.measured}`, u.instruction]),
    ...onChain.filter((e) => e.measured !== null && e.measured !== e.mca && causes(e.measured, e.mca)).map((e) => [`${name(e.k)} latency in the chain ${e.mca}, measured ${e.measured}`, e.k]),
  ], model));
  return `${WRONG} simdref, a table of measured instructions, has other values: ${off.join('; ')}. With the measured values the ${codeWord(a)} needs at least ${num(after)} cycles.${missing && ` ${missing}`}`;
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
    facts.push(`This ${codeWord(a)} has ${inner} ${a.block ? '' : 'inner '}${inner === 1 ? 'branch' : 'branches'}. The model runs each line one time, so the lines on both sides of ${a.block ? 'a' : 'an inner'} branch count, and it never mispredicts.` +
      (a.mispredictPenalty ? ` Its table gives ${a.mispredictPenalty} cycles for a mispredicted branch. They are not in the value above.` : ''));
  }
  if (loads && a.info.some((e) => e.mayStore)) {
    facts.push(a.alias
      ? 'Loads wait for each earlier store here. The model has no store-to-load forwarding, so a chain through memory can be far from the machine.'
      : `Loads do not wait for earlier stores here. When a load reads what a store wrote one ${per(a)} before, the ${codeWord(a)} can be slower.`);
  }
  facts.push('With more cycles than the model, look at the misses, then at fetch and decode. With no misses, or with fewer cycles, a latency or a unit in the model can be wrong for this CPU.');
  const measure = a.block ? 'Measure the block on the machine, in a loop that gives each run independent inputs.' : 'Measure the loop on the machine.';
  const box = [el('p', { textContent: `${measure} The model expects ${num(a.cycles)} cycles:u${warmUp(a) && ` (${warmUp(a)})`} and ${model.instructions.length} instructions:u for each ${per(a)}:` })];
  box.push(command(`perf stat -e cycles:u,instructions:u,branches:u,branch-misses:u${loads ? ',L1-dcache-load-misses:u' : ''} ./benchmark`));
  if (target) {
    box.push(el('p', { textContent: a.block
      ? 'Stock llvm-mca has no option for independent runs (this page adds -independent-iterations to it). The command below lets each run wait for the one before, as a loop does:'
      : `The same model on the command line${target.marked ? ', with LLVM-MCA-BEGIN and LLVM-MCA-END comments around the loop' : ''}:` }));
    box.push(command(`llvm-mca -mtriple=${target.triple} -mcpu=${target.cpu} -iterations=${Math.max(a.iterations, 1000)}${a.alias ? ' -noalias=false' : ''} -bottleneck-analysis -dispatch-stats ${codeWord(a)}.s`));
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
  // a loop beside a block has both words
  const both = (word) => [...new Set([A, B].map((v) => word(v.analysis)))].join(' or ');
  row(`Elements per ${both(per)}`, (v) => {
    const input = el('input', { type: 'number', min: 1, value: v.elements ?? '', ariaLabel: `Elements per ${per(v.analysis)} of ${v === A ? 'A' : 'B'}` });
    input.addEventListener('input', () => {
      v.elements = input.valueAsNumber > 0 ? input.valueAsNumber : null;
      update();
    });
    return input;
  });
  row(`Cycles per ${both(per)}`, (v) => num(v.analysis.cycles));
  const each = row('Cycles per element', () => '');
  row(`Latency of one ${both(per)}`, (v) => v.analysis.latency ?? 'unknown');
  row('Limit', (v) => limitText(v.analysis));
  if (A.analysis.alias !== B.analysis.alias) row('Loads wait for each earlier store', (v) => (v.analysis.alias ? 'yes' : 'no'));
  for (const kind of ['latency', 'ports', 'dispatch']) row(`${NAMES[kind]}, at least`, (v) => (boundOf(v, kind) ? num(boundOf(v, kind).cycles) : 'unknown'));
  row('Free dispatch slots', (v) => `${count(v.analysis.freeSlots)} of ${count(v.analysis.freeSlots + v.analysis.uops)}`);

  // one iteration of the same code does the same work on each CPU, for other code only the user knows it
  const sameCode = A.model.instructions.join() === B.model.instructions.join();
  function update() {
    const known = A.elements && B.elements;
    const [ca, cb] = [A, B].map((v) => v.analysis.cycles / (known ? v.elements : 1));
    [ca, cb].forEach((c, i) => (each[i].textContent = known ? c.toFixed(3) : 'unknown'));
    branch.textContent = '';
    if (!known && !sameCode) {
      verdict.textContent = `Which one is faster? How many elements (numbers of the input) does one ${both(per)} do? Type it for A and for B.`;
      return;
    }
    const what = !known || (A.elements === 1 && B.elements === 1) ? both(per) : 'element';
    const [fast, slow] = ca < cb ? ['A', 'B'] : ['B', 'A'];
    const ratio = Math.max(ca, cb) / Math.min(ca, cb);
    verdict.textContent = ratio < 1.02
      ? `A and B take the same number of cycles for each ${what}.`
      : `${fast} ${A.cpu === B.cpu ? 'is faster' : 'needs fewer cycles'}: ${slow} needs ${num(ratio)} times the cycles of ${fast} for each ${what}.`;
    for (const v of [A, B]) if (inModelOnly(v.analysis)) verdict.textContent += ` The hardware ${v.analysis.measuredCpu ? 'does not' : 'very likely does not'} have the limit of ${v === A ? 'A' : 'B'}.`;
    if (A.cpu !== B.cpu) verdict.textContent += ' The two CPUs can run at different frequencies.';
    branch.textContent = breakEven();
  }

  // the rate of mispredicted branches at which the version with the branch loses its lead
  function breakEven() {
    const [ia, ib] = [A, B].map((v) => innerBranches(v.model) / (v.elements ?? 1));
    if (ia === ib) return '';
    const [x, o] = ia > ib ? [A, B] : [B, A];
    const name = x === A ? 'A' : 'B';
    const penalty = x.analysis.mispredictPenalty;
    if (!penalty) return `${name} has more inner branches. The cost of a mispredicted one is unknown.`;
    const lead = (o.analysis.cycles * (x.elements ?? 1)) / (o.elements ?? 1) - x.analysis.cycles;
    const start = `${name} has more inner branches, and the model never mispredicts. At ${penalty} cycles for each mispredicted branch (from the table of the model), `;
    if (lead <= 0) return `${start}each one adds to the cycles of ${name}.`;
    const inner = innerBranches(x.model);
    if (lead >= inner * penalty) return `${start}${name} keeps its lead of ${num(lead)} cycles, even when each inner branch mispredicts.`;
    const rate = lead > penalty ? `it has more than ${count(lead / penalty)} mispredicted branches in each ${per(x.analysis)}` : `more than ${count((100 * lead) / penalty)}% of its ${per(x.analysis)}s mispredict`;
    return `${start}${name} loses its lead of ${num(lead)} cycles when ${rate}. Measure branch-misses:u to decide.`;
  }

  update();
  return [verdict, el('div', { className: 'scroll' }, t), branch];
}
