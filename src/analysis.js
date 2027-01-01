// What limits the loop, from the model of llvm-mca. A bound is a number of
// cycles that each iteration needs at least:
//   dispatch  micro-ops / dispatch width, or more when the groups do not fill
//   ports     for a set of units: the work that only this set can do / its size
//   latency   for a dependency cycle: its latencies / its iteration distance
// The steady state cannot be faster than a bound. When it is as slow as a
// bound, that bound is the limit. When it is slower than each one, the limit
// is not determined, and the page shows the candidates.

const TOLERANCE = 0.02; // a bound within 2% of the steady state explains it

// Steady-state cycles per iteration: the distance between retired iterations
// in the second half of the run, so the warm-up and the drain do not count.
// When the distances repeat, the value covers whole periods and is exact.
export function steadyState(retired) {
  const last = retired.length - 1;
  const first = Math.floor(retired.length / 2);
  if (last - first < 4) return null;
  const steps = [];
  for (let i = first; i < last; i++) steps.push(retired[i + 1] - retired[i]);
  for (let p = 1; p <= steps.length / 2; p++) {
    if (steps.every((s, i) => i < p || s === steps[i - p])) {
      return { cycles: (retired[first + p] - retired[first]) / p, period: p, first, last };
    }
  }
  return { cycles: (retired[last] - retired[first]) / (last - first), period: null, first, last };
}

// Dispatch is in order, and an instruction does not start in a cycle that has
// too few slots left for its micro-ops (DispatchStage.cpp). So the groups can
// have holes, and the loop needs more cycles than micro-ops / width.
export function dispatchBound(uops, width) {
  const seen = new Map();
  let free = width;
  let cycle = 0;
  const next = () => {
    cycle++;
    free = width;
  };
  for (let i = 0; !seen.has(free); i++) {
    seen.set(free, { i, cycle });
    for (const u of uops) {
      if (free < Math.min(u, width) || free === 0) next();
      let rest = u;
      while (rest > free) {
        rest -= free;
        next();
      }
      free -= rest;
    }
    if (seen.has(free)) return (cycle - seen.get(free).cycle) / (i + 1 - seen.get(free).i);
  }
}

// The set of units with the most work per unit, where the work counts only
// the uses that no unit outside the set can serve. By Hall's theorem this is
// the smallest number of cycles that any assignment of the uses can reach.
// `uses` are the uses of that set, and `sets` lists each candidate, for roomFor.
export const workOf = (uses) => uses.reduce((s, u) => s + u.cycles, 0);
export function portBound(uses) {
  // the best set is a union of the unit sets that the uses name; sets that
  // share no unit cannot improve each other, so each connected group is alone
  const groups = [];
  const sets = [];
  const held = new Map(); // a reserved use holds its whole group, one use at a time
  for (const u of uses) {
    if (!u.units.length) continue;
    if (u.reserved) {
      const key = u.units.join();
      held.set(key, [...(held.get(key) ?? []), u]);
      continue;
    }
    let units = new Set(u.units);
    const list = [u];
    for (let i = groups.length - 1; i >= 0; i--) {
      if (!groups[i].list.some((g) => g.units.some((x) => units.has(x)))) continue;
      list.push(...groups[i].list);
      units = new Set([...units, ...groups[i].units]);
      groups.splice(i, 1);
    }
    groups.push({ units, list });
  }
  for (const { list } of groups) {
    let unions = new Map();
    for (const u of list) {
      const add = new Map([[u.units.join(), u.units]]);
      // shortcut: past 4096 unions the bound can be too low, no model in the corpus gets there
      if (unions.size < 4096) {
        for (const s of unions.values()) {
          const union = [...new Set([...s, ...u.units])].sort((a, b) => a - b);
          add.set(union.join(), union);
        }
      }
      unions = new Map([...unions, ...add]);
    }
    for (const units of unions.values()) {
      sets.push({ units, slots: units.length, uses: list.filter((u) => u.units.every((x) => units.includes(x))) });
    }
  }
  for (const group of held.values()) sets.push({ units: group[0].units, slots: 1, uses: group });
  let best = { cycles: 0, units: [], uses: [] };
  for (const { units, slots, uses } of sets) {
    const cycles = workOf(uses) / slots;
    if (cycles > best.cycles || (cycles === best.cycles && units.length < best.units.length)) best = { cycles, units, uses };
  }
  return { ...best, sets };
}

// The dependency cycle with the largest latency per iteration. Start from
// ratio 0 and take a cycle that beats the ratio until no cycle does.
export function latencyBound(n, edges) {
  let best = { cycles: 0, chain: [] };
  for (;;) {
    const chain = positiveCycle(n, edges, best.cycles);
    if (!chain) return best;
    const cycles = chain.reduce((s, e) => s + e.latency, 0) / chain.reduce((s, e) => s + e.distance, 0);
    if (!(cycles > best.cycles)) return best; // rounding: the same cycle again
    best = { cycles, chain };
  }
}

// Bellman-Ford on latency - ratio * distance: a cycle with a positive sum, or null.
function positiveCycle(n, edges, ratio) {
  const at = new Array(n).fill(0);
  const via = new Array(n).fill(null);
  let moved = null;
  for (let round = 0; round <= n; round++) {
    moved = null;
    for (const e of edges) {
      const t = at[e.from] + e.latency - ratio * e.distance;
      if (t > at[e.to] + 1e-9) {
        at[e.to] = t;
        via[e.to] = e;
        moved = e.to;
      }
    }
    if (moved === null) return null;
  }
  // a node that still moves after n rounds is reached from a cycle: walk back into it
  let node = moved;
  for (let i = 0; i < n; i++) node = via[node].from;
  const cycle = [];
  let at0 = node;
  do {
    cycle.unshift(via[at0]);
    at0 = via[at0].from;
  } while (at0 !== node);
  return cycle;
}

// The order that llvm-mca keeps between loads and stores with -noalias=false
// (llvm/lib/MCA/HardwareUnits/LSUnit.cpp): a store waits for the loads and the
// store before it, and a load waits for the store before it.
export function memoryEdges(info) {
  const mem = info.map((e, i) => ({ ...e, i })).filter((e) => e.mayLoad || e.mayStore);
  const edges = [];
  mem.forEach((from, k) => {
    for (let step = 1; step <= mem.length; step++) {
      const j = k + step;
      const to = mem[j % mem.length];
      if (from.mayStore || to.mayStore) {
        edges.push({ from: from.i, to: to.i, distance: j < mem.length ? 0 : 1, write: from.Latency, latency: from.Latency, register: 'memory' });
      }
      if (to.mayStore) break; // later accesses wait for this store
    }
  });
  return edges;
}

// x86 instructions that do not wait for a register when both sources are that
// register. uops.info measured it (sameReg in simdref). llvm-mca knows a part
// of them, and none on the Alder Lake, Sapphire Rapids and Lunar Lake models
// (IsZeroIdiomFunction in llvm/lib/Target/X86/X86Sched*.td).
const IDIOMS = new Set(('xorl xorq subl subq xorps xorpd pxor pxord pxorq psubb psubw psubd psubq '
  + 'pcmpgtb pcmpgtw pcmpgtd pcmpgtq pcmpeqb pcmpeqw pcmpeqd pcmpeqq').split(' '));
// CPUs for which uops.info has no such value for a part of the list
const UNKNOWN_IDIOMS = new Set('atom atom_sse4_2 atom_sse4_2_movbe bdver1 bdver2 bdver3 bonnell goldmont goldmont-plus goldmont_plus knl knm mic_avx512 silvermont slm tremont yonah'.split(' '));
export function isIdiom(text, cpu) {
  const [mnemonic, operands = ''] = text.split('\t');
  const [a, b] = operands.split(', ');
  return a === b && a.startsWith('%') && !operands.includes('%k') // a mask keeps old elements or gets the result
    && IDIOMS.has(mnemonic.startsWith('v') ? mnemonic.slice(1) : mnemonic) && !UNKNOWN_IDIOMS.has(cpu);
}

// The longest path through the edges inside one iteration, in cycles from the first issue to the
// last result, and the cycles of each of its instructions. Such an edge goes down the program.
export function longestPath(info, edges) {
  const at = info.map(() => 0);
  const via = info.map(() => null);
  for (const e of edges.filter((d) => d.distance === 0).sort((x, y) => x.to - y.to)) {
    if (at[e.from] + e.latency > at[e.to]) [at[e.to], via[e.to]] = [at[e.from] + e.latency, e];
  }
  const ends = info.map((e, i) => at[i] + e.Latency);
  const cycles = Math.max(...ends);
  const steps = [];
  let leave = null;
  for (let k = ends.indexOf(cycles); k !== undefined; k = leave?.from) {
    // a consumer can read late, so its step is shorter than the latency of its write
    const late = via[k] ? via[k].write - via[k].latency : 0;
    steps.unshift({ instruction: k, cycles: (leave ? leave.write : info[k].Latency) - late });
    leave = via[k];
  }
  return { cycles, steps };
}

// The width that dispatch has on the CPU: nop instructions per cycle, from the
// throughput that uops.info measured (simdref 0.0.21, 2026-12-27). null: a nop
// does not measure it, because it needs a unit (core2, nehalem, westmere), two
// share a slot (znver4), or the decoder is slower than dispatch (the others).
const MEASURED_WIDTH = new Map(Object.entries({
  bonnell: 2, sandybridge: 4, ivybridge: 4, haswell: 4, broadwell: 4,
  skylake: 4, skx: 4, 'skylake-avx512': 4, skylake_avx512: 4, cascadelake: 4, cannonlake: 4,
  'icelake-client': 5, icelake_client: 5, tigerlake: 5, rocketlake: 5, gracemont: 5,
  alderlake: 6, meteorlake: 6, sapphirerapids: 6, emeraldrapids: 6, znver3: 6, arrowlake: 8, znver5: 8,
  core2: null, nehalem: null, westmere: null, znver4: null, znver2: null, goldmont: null, 'goldmont-plus': null, tremont: null,
}));

// `block`: the runs are independent, so no register result goes from one run to the next.
// `alone` is a run of one iteration. Without it, iteration 0 of `json` gives the latency, and there
// a later iteration can take a unit first.
export function analyze(json, { block = false, alone = null } = {}) {
  const alias = json.SimulationParameters?.['-noalias'] === false;
  const region = json.CodeRegions[0];
  const s = region.SummaryView;
  const n = region.Instructions.length;
  const info = region.InstructionInfoView?.InstructionList ?? [];
  const view = region.LoopBoundsView ?? null; // only our llvm-mca prints it
  const rows = region.TimelineView.TimelineInfo;
  const uops = s.TotaluOps / s.Iterations;
  const iterations = Math.floor(rows.length / n);

  const retired = [];
  for (let i = 0; i < iterations; i++) retired.push(rows[i * n + n - 1].CycleRetired);
  const steady = steadyState(retired);
  // the reorder buffer must be full before the window opens, else it still shows the warm-up
  const needed = view ? Math.ceil((2 * view.ReorderBufferSize) / Math.max(uops, 1)) + 32 : 0;
  const cycles = steady ? steady.cycles : s.TotalCycles / s.Iterations;

  const cpu = json.TargetInfo.CPUName;
  const bounds = [{ kind: 'dispatch', cycles: info.length ? dispatchBound(info.map((e) => e.NumMicroOpcodes), s.DispatchWidth) : uops / s.DispatchWidth }];
  const model = view ? [...view.Dependencies, ...(alias ? memoryEdges(info) : [])] : [];
  const all = block ? model.filter((e) => e.distance === 0 || e.register === 'memory') : model;
  const idiom = (e) => isIdiom(region.Instructions[e.to], cpu);
  const edges = all.filter((e) => !idiom(e));
  if (view) {
    bounds.push({ kind: 'ports', ...portBound(view.ResourceUses) });
    bounds.push({ kind: 'latency', ...latencyBound(n, edges) });
    // a chain through an idiom is in the model only: a bound of its own when it hides the others
    const inModel = latencyBound(n, all);
    if (inModel.cycles * (1 - TOLERANCE) > Math.max(...bounds.map((b) => b.cycles))) {
      bounds.push({ kind: 'idiom', ...inModel, broken: inModel.chain.find((e) => idiom(e)) });
    }
  }
  bounds.sort((a, b) => b.cycles - a.cycles);
  // no loop is faster than a bound: when the window shows that, it still has the warm-up
  const settled = steady !== null && iterations >= needed && bounds[0].cycles <= cycles * (1 + TOLERANCE / 4)
    && (steady.period !== null || iterations >= 400); // without a period the mean needs a long window
  // the next run to make when this one is too short; 0 when it is not needed or too large
  const more = Math.max(needed, 4 * iterations);
  const retry = !settled && view && more * n <= 40000 ? more : 0;
  const limits = settled && view ? bounds.filter((b) => b.cycles > 0 && b.cycles >= cycles * (1 - TOLERANCE)) : [];
  // no limit, but one bound explains 90% of the cycles or more; the row limit can stop the run that would settle it
  const mostly = view && !limits.length && !retry && iterations >= needed
    && bounds[0].cycles >= 0.9 * cycles && bounds[0].cycles <= cycles * (1 + TOLERANCE) ? bounds[0] : null;

  // mean load of each unit and mean waits of each instruction in the same window
  const from = steady ? steady.first : 0;
  const to = steady ? steady.last : iterations;
  const events = region.IssueEventView?.IssueEvents ?? null;
  const load = events && to > from ? new Array(json.TargetInfo.Resources.length).fill(0) : null;
  for (const e of load ? events : []) {
    if (e.iteration < from || e.iteration >= to) continue;
    for (const u of e.units) load[u.unit] += u.cycles_num / u.cycles_den / (to - from);
  }
  const waits = region.Instructions.map((_, k) => {
    if (to === from) return null; // no whole iteration in the file
    let operands = 0;
    let unit = 0;
    for (let i = from; i < to; i++) {
      const r = rows[i * n + k];
      const ready = Math.max(r.CycleReady, r.CycleDispatched);
      operands += (ready - r.CycleDispatched) / (to - from);
      unit += (r.CycleIssued - ready) / (to - from);
    }
    return { operands, unit };
  });

  // one iteration alone: from its first issue to its last result
  const first = (alone?.CodeRegions[0].TimelineView.TimelineInfo ?? rows).slice(0, n);
  const latency = first.length === n ? Math.max(...first.map((r) => r.CycleExecuted)) - Math.min(...first.map((r) => r.CycleIssued)) : null;
  // the chain that the runs of a block make when each one needs the result of the one before
  const serial = block && view ? latencyBound(n, model.filter((e) => !idiom(e))) : null;

  return {
    block,
    latency,
    alone: alone !== null,
    path: view && info.length ? longestPath(info, all) : null,
    serial: serial && serial.cycles > cycles * (1 + TOLERANCE) ? serial : null,
    cycles,
    steady,
    settled,
    retry,
    iterations,
    uops,
    width: s.DispatchWidth,
    measuredWidth: MEASURED_WIDTH.get(cpu) ?? null,
    measuredCpu: MEASURED_WIDTH.has(cpu),
    freeSlots: Math.max(0, s.DispatchWidth * cycles - uops),
    bounds,
    limits,
    mostly,
    edges,
    load,
    waits,
    stalls: region.DispatchStatistics ?? null,
    totalCycles: s.TotalCycles,
    reorderBuffer: view ? view.ReorderBufferSize : null,
    mispredictPenalty: view ? view.MispredictPenalty : null,
    complete: view !== null,
    alias,
    info,
    uses: view ? view.ResourceUses : [],
  };
}

// The instructions that make the limit: the chain, and the uses that only the
// full units can serve. Dispatch counts each instruction, so it marks none.
export function limitRows(a) {
  const rows = new Set();
  for (const l of a.limits) {
    for (const e of l.chain ?? []) rows.add(e.from);
    for (const u of l.uses ?? []) rows.add(u.instruction);
  }
  return rows;
}

// What the loop still needs without its limits: the dispatch bound, the port
// bound without the instructions that fill the units, and the latency bound
// without the steps of the chain. A second equal chain or unit set stays.
export function nextBound(a) {
  const limit = (kind) => a.limits.find((l) => l.kind === kind);
  const bound = (kind) => a.bounds.find((b) => b.kind === kind);
  const rest = limit('dispatch') ? [] : [bound('dispatch')];
  const full = limit('ports') && new Set(limit('ports').uses.map((u) => u.instruction));
  const chain = limit('latency')?.chain;
  rest.push(full ? { kind: 'ports', ...portBound(a.uses.filter((u) => !full.has(u.instruction))) } : bound('ports'));
  // two reads of one register by one instruction are one step
  const inChain = (e) => chain.some((c) => c.from === e.from && c.to === e.to && c.register === e.register);
  rest.push(chain ? { kind: 'latency', ...latencyBound(a.waits.length, a.edges.filter((e) => !inChain(e))) } : bound('latency'));
  const next = rest.reduce((x, y) => (y.cycles > x.cycles ? y : x));
  return { ...next, second: Boolean(limit(next.kind)) };
}

// How many more independent copies of instruction k the steady state has room
// for: the dispatch and the port bound with the copies must stay below it.
// Infinity for an instruction that takes no slot and no unit. `sets` can hold
// measured cycles instead of the ones of the model.
export function roomFor(a, k, sets = a.bounds.find((b) => b.kind === 'ports').sets) {
  const uops = a.info.map((e) => e.NumMicroOpcodes);
  const limit = a.cycles + 1e-9;
  // a copy has the unit sets of its original, so the candidates of the port bound stay the same
  let room = Infinity;
  for (const { slots, uses } of sets) {
    const own = workOf(uses.filter((u) => u.instruction === k));
    if (own) room = Math.min(room, Math.max(0, Math.floor((slots * limit - workOf(uses)) / own)));
  }
  if (!uops[k]) return room;
  // one more copy never lowers the dispatch bound, so a bisection finds the last one that fits
  const fits = (n) => n <= room && dispatchBound([...uops, ...new Array(n).fill(uops[k])], a.width) <= limit;
  let high = 1;
  while (fits(high)) high *= 2;
  let low = Math.floor(high / 2);
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return low;
}
