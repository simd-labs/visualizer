import { buildModel, tokenPositionsAt, waitsAt, mnemonicOf, instanceLabel, notIssuedAt, unitBusy } from './model.js';
import { initMca, runMca } from './mca.js';
import { lookup } from './unit-names.js';
import { EXAMPLES, exampleFor } from './examples.js';
import { loadRuntime, resolveKeys, loadRecords, buildAnnotations, coreKeyFor, archOf } from './simdref.js';
import { analyze, limitRows } from './analysis.js';
import { archOfCode, codeChoices, markLoop } from './code.js';
import { FLOW, KIND, SIZES, CH, markW, kindOf, bandName, planFlow, fitFlow } from './flow-plan.js';
import { initLayout } from './layout.js';
import { el, WRONG, modelCheck, renderHeadline, latencyLine, renderBounds, renderCandidates, renderFree, renderInstructions, renderScope, renderCompare, per, codeWord } from './answer.js';

const file = document.getElementById('file');
const err = document.getElementById('error');
const out = document.getElementById('out');
const notice = document.getElementById('notice');
const noticeMore = document.getElementById('notice-more');
const asm = document.getElementById('asm');
const gutter = document.getElementById('asm-gutter');
const asmCaption = document.getElementById('asm-caption');

// Line numbers left of the editor: one number per line, scrolling with the
// textarea. wrap is off, so line k of the numbers sits on line k of the text.
function refreshGutter() {
  const n = asm.value.split('\n').length;
  const cur = gutter.childElementCount;
  if (cur !== n) {
    gutter.textContent = '';
    for (let i = 1; i <= n; i++) {
      const d = document.createElement('div');
      d.textContent = i;
      d.dataset.line = i;
      gutter.appendChild(d);
    }
  }
  gutter.style.width = `calc(${String(gutter.childElementCount).length}ch + 1rem)`;
  gutter.scrollTop = asm.scrollTop;
}
function highlightLine(line) {
  for (const el of gutter.querySelectorAll('.hl')) el.classList.remove('hl');
  if (line != null) gutter.children[line - 1]?.classList.add('hl');
}
// mark the lines that make the limit; an edit makes the marks wrong and removes them
function markLimit(lines) {
  for (const d of gutter.children) d.classList.toggle('is-limit', lines.includes(+d.dataset.line));
}
asm.addEventListener('input', () => {
  textChanged();
  markLimit([]);
});
asm.addEventListener('scroll', () => (gutter.scrollTop = asm.scrollTop));
const cpu = document.getElementById('cpu');
// The select `Code` lists what the text can be. A choice of the user stays while its entry does.
const codeSelect = document.getElementById('code');
const ITERATIONS = 100; // of the first run, which draws the timeline
let choices = [];
let chosen = null;
function textChanged() {
  refreshGutter();
  choices = codeChoices(asm.value);
  if (!choices.some((c) => c.name === chosen)) chosen = null;
  codeSelect.replaceChildren(...choices.map((c) => new Option(c.name)));
  codeSelect.value = chosen ?? choices.find((c) => c.fallback).name;
}
// another program, not an edit: the choice of the last one is not for this one
function newText(text) {
  asm.value = text;
  chosen = null;
  textChanged();
}
const runBtn = document.getElementById('run');
const empty = document.getElementById('empty');
const emptyLabel = document.getElementById('empty-label');
const themeBtn = document.getElementById('theme-toggle');
const alias = document.getElementById('alias');
let shownModel = null;
let noticeBase = ''; // the timeline note's fixed part; renderTimeline appends the visible range
// the default CPU is znver4, so the box starts with the x86 example; the user presses Run
newText(EXAMPLES.x86_64);

// The text below the editor: the results are older than the code, Run changed the CPU, or the box
// has an example without an edit.
let switched = '';
function refreshAsmCaption() {
  const old = !out.hidden && !!shownModel?.fromAsm && asm.value !== shownModel.source;
  const isExample = Object.values(EXAMPLES).includes(asm.value);
  asmCaption.textContent = old
    ? 'The results are for the code before your edit. Press Run.'
    : switched || (isExample ? `Example loop for ${cpu.value || 'the selected CPU'}. Edit it or paste your own.` : '');
  asmCaption.hidden = !asmCaption.textContent;
  asmCaption.classList.toggle('is-note', old || !!switched);
  out.classList.toggle('is-old', old);
}

// Code for another architecture than the CPU: a usual CPU of that architecture takes its place.
const USUAL = { x86_64: ['x86', 'znver4'], aarch64: ['AArch64', 'neoverse-v2'], riscv64: ['RISC-V', 'sifive-p670'] };
function matchCpu() {
  switched = '';
  const arch = archOfCode(asm.value);
  if (!arch || cpu.selectedOptions[0]?.dataset.triple.startsWith(arch)) return;
  const [name, usual] = USUAL[arch];
  cpu.value = usual;
  switched = `The code is ${name}, so the CPU is now ${usual}.`;
}

// In one column the answer is below the editor, and it can be out of the window.
function reveal(e) {
  if (!docked() && e.getBoundingClientRect().bottom > innerHeight) e.scrollIntoView({ block: 'nearest' });
}

// Every load/run claims the generation counter synchronously, before its
// first await; every result, error and finally does nothing when stale.
let loadGen = 0;
let runBusy = false;
let mcaReady = false;
let mcaFailed = false;
let cpusReady = false;
let pendingAsmRun = false;

function showError(e) {
  let text = String(e);
  if (/invalid region end directive/.test(text)) {
    // clang copies '# LLVM-MCA-END' into every return path, so the asm has several
    text += "\nCause: clang copied the '# LLVM-MCA-END' marker into each return path. Keep one END marker, or remove the markers.";
  }
  err.textContent = text;
  err.hidden = false;
  out.hidden = true;
  refreshAsmCaption();
  reveal(err);
  drawAway?.(null);
}

// One label per state, so the button and the "press Run" hint always agree:
// Loading llvm-mca... (with progress), Run, Running..., llvm-mca failed to load.
let loadProgress = 'Loading llvm-mca...';
function refreshRunBtn() {
  // Run stays disabled until the WASM module, the CPU list and a selection
  // all exist, and while a run is in flight.
  runBtn.disabled = runBusy || !mcaReady || !cpusReady || !cpu.selectedOptions[0] || mcaFailed;
  if (mcaFailed) runBtn.textContent = 'llvm-mca failed to load';
  else if (runBusy) runBtn.textContent = 'Running...';
  else if (!mcaReady) runBtn.textContent = loadProgress;
  else runBtn.textContent = 'Run';
  // the card mirrors the button: no "press Run" while Run is disabled
  if (mcaFailed) emptyLabel.textContent = 'llvm-mca failed to load. Drop a .s or llvm-mca JSON file on the page instead.';
  else if (!mcaReady) emptyLabel.textContent = 'Paste assembly or drop a .s file; Run starts once llvm-mca is ready.';
  else emptyLabel.textContent = 'Paste assembly and press Run, or drop a .s or llvm-mca JSON file on the page.';
}
refreshRunBtn(); // the loading state must be right before the first progress tick

// A .s file arrived (drop, pick, or Run click): fill the box and run it,
// queueing the run while the WASM module is still loading. A newer file or
// edit replaces the queued run.
function requestAsm() {
  if (mcaReady) runAsm();
  else if (!mcaFailed) pendingAsmRun = true;
}

// The model plus the vendor-style name of each resource, for the CPU in the file.
// `source` is the asm text a run came from; a JSON drop passes nothing, so
// its labels stay iteration:mnemonic.
function modelOf(json, source) {
  const model = buildModel(json);
  model.cpu = json.TargetInfo.CPUName;
  model.units = model.resources.map((r) => lookup(model.cpu, r));
  // null for an instruction that llvm-mca cannot place, such as one from a macro
  model.lines = source === undefined ? null : json.CodeRegions[0].LoopBoundsView.Lines;
  return model;
}

async function loadText(text) {
  const gen = ++loadGen;
  pendingAsmRun = false;
  try {
    const json = JSON.parse(text);
    const model = modelOf(json);
    model.analysis = analyze(json);
    if (gen !== loadGen) return;
    show(model, json);
  } catch (e) {
    if (gen !== loadGen) return;
    showError(e);
  }
}

function show(model, json) {
  notice.hidden = model.complete;
  noticeMore.hidden = model.complete;
  if (!model.complete) {
    const why = model.fromAsm
      ? 'The answer at the top uses a longer run without a cut.'
      : 'A cut like this comes from a JSON file produced with lower limits.';
    const cap = model.cycleCut
      ? `llvm-mca's cycle cap (default 80) cut the timeline. ${why}`
      : `llvm-mca's iteration cap (default 10) or cycle cap (default 80) cut the timeline. The file does not say which. ${why}`;
    const pass = per(model.analysis);
    const range = model.iters === 0 ? `no ${pass}s` : `${pass}s 0-${model.iters - 1}`;
    noticeBase = `Showing ${range} of ${model.total}. Rows past the box: scroll it.`;
    notice.textContent = noticeBase;
    // the cap details sit collapsed so the chart stays near its heading; a
    // scrollbar-covered chart box keeps the rest of the iteration:mnemonic:line rows reachable
    noticeMore.replaceChildren(
      noticeMore.firstElementChild,
      cap + " The rest are not in the data. Rows past the box's height are still reachable: the chart box has a scrollbar, scroll it for the later iteration:mnemonic:line rows."
    );
  }
  err.hidden = true;
  empty.hidden = true;
  out.hidden = false;
  shownModel = model;
  showWords(model);
  readPalette();
  renderAnswer(model, json);
  // draw after unhiding: the timeline sizes its columns from the box's laid-out width
  renderTimeline(model, document.getElementById('timeline'));
  drawOpen();
  drawAway?.(model, 0);
  renderTables(model);
  renderSimdref(model, json);
  refreshAsmCaption();
  if (model.fromAsm) reveal(document.getElementById('headline'));
}
// the static texts of index.html
function showWords(model) {
  for (const e of document.querySelectorAll('.per')) e.textContent = per(model.analysis);
  for (const e of document.querySelectorAll('.code-word')) e.textContent = codeWord(model.analysis);
  document.getElementById('chain-key').hidden = !model.analysis.limits.some((l) => l.chain?.length);
}

// The CPU flow in a window of its own is this page at `?flow`: it shows the results of the first window.
// The player goes there too, and each cycle comes back for the cursor of the timeline.
let drawAway = null;
window.flowLink = {
  open(win, draw) {
    const move = (to) => {
      drawAway = to;
      stopFlow();
      showFlowPanel();
    };
    move(draw);
    panes.draw();
    if (!out.hidden) draw(shownModel, +document.getElementById('flow-cycle').value);
    win.addEventListener('pagehide', () => {
      move(null);
      panes.draw();
    });
    addEventListener('pagehide', () => win.close());
  },
  cycle: (cycle) => drawAway && setFlowCycle(currentFlowModel, cycle),
  highlightLine,
  loadSource,
};
function firstWindow() {
  try {
    return opener.flowLink;
  } catch {
    return undefined; // closed, or at another site by now
  }
}
function openAlone() {
  document.title = 'CPU flow: simd-labs visualizer';
  firstWindow()?.open(window, (model, cycle) => {
    shownModel = model;
    out.hidden = !model;
    if (!model) return stopFlow();
    showWords(model);
    readPalette();
    drawOpen();
    setFlowCycle(model, cycle);
  });
}

// The kernel on the page and the kept one: { name, cpu, model, analysis, elements }.
let current = null;
let kept = null;

function renderAnswer(model, json) {
  const a = model.analysis;
  document.getElementById('headline').replaceChildren(...renderHeadline(a, model));
  document.getElementById('evidence').replaceChildren(renderBounds(a, model), renderFree(a, model), ...(a.complete && !a.limits.length ? [renderCandidates(a, model)] : []), ...(a.path ? [latencyLine(a, model)] : []));
  document.getElementById('instructions').replaceChildren(renderInstructions(a, model));
  const cpuName = json.TargetInfo.CPUName;
  const triple = json.SimulationParameters?.['-mtriple'];
  document.getElementById('scope-body').replaceChildren(...renderScope(a, model, triple && { triple, cpu: cpuName, marked: model.marked }));
  document.getElementById('alias-field').hidden = !model.fromAsm || !a.info.some((e) => e.mayStore) || !a.info.some((e) => e.mayLoad);
  markLimit(model.fromAsm ? [...limitRows(a)].map((k) => model.lines?.[k]) : []);
  // the same instructions keep the count that the user set, new ones do not have it
  const same = [current, kept].find((v) => v?.model.instructions.join() === model.instructions.join());
  const more = model.instructions.length - 1;
  current = { name: `${model.instructions[0].split('\t').join(' ')}${more ? ` and ${more} more` : ''}`, cpu: cpuName, model, analysis: a, elements: same?.elements ?? null };
  refreshCompare();
}

function refreshCompare() {
  document.getElementById('compare').hidden = !kept;
  panes.draw();
  if (!kept) return;
  document.getElementById('compare-body').replaceChildren(
    ...(kept === current ? [el('p', { textContent: 'A is kept. Change the assembly or the CPU, then press Run: the result is B.' })] : renderCompare(kept, current))
  );
}
document.getElementById('keep').addEventListener('click', () => {
  kept = current;
  refreshCompare();
  if (docked()) panes.show('compare');
  else document.getElementById('compare').scrollIntoView({ block: 'nearest' });
});
document.getElementById('unpin').addEventListener('click', () => {
  kept = null;
  refreshCompare();
});

const docked = () => dockQuery.matches;
// The browser keeps the state of each fold that the user changed.
const OPEN_KEY = 'simd-labs-folds';
const flowToggle = document.getElementById('flow-toggle');
const cycleBar = document.getElementById('cycle-bar');
const flowPanel = document.getElementById('flow-panel');
const heatmapFold = document.getElementById('heatmap-fold');
let foldState = {};
try {
  foldState = JSON.parse(localStorage.getItem(OPEN_KEY)) ?? {};
} catch {
  /* storage blocked: each panel starts as index.html says */
}
// The CPU flow and its blocks. A pane has a tab in place of the fold.
const isOpen = (id) => (id === 'flow' && docked()) || (foldState[id] ?? true);
function setOpen(id, on) {
  foldState[id] = on;
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify(foldState));
  } catch {
    /* storage blocked: the choice lasts for this page only */
  }
}
// the flow and the heatmap need their laid-out width, so a closed one is not drawn
function drawOpen() {
  if (!shownModel) return;
  if (isOpen('flow')) renderFlow(shownModel);
  else closeFlow();
  if (heatmapFold.open) renderHeatmap(shownModel, document.getElementById('heatmap'));
  roomDrawn = roomNow();
}
function showFlowPanel() {
  const on = isOpen('flow');
  flowToggle.setAttribute('aria-expanded', String(on));
  cycleBar.classList.toggle('is-closed', !on);
  flowPanel.hidden = !on || !!drawAway;
  cycleBar.hidden = !!drawAway;
}
flowToggle.addEventListener('click', () => {
  setOpen('flow', !isOpen('flow'));
  showFlowPanel();
  drawOpen();
  if (isOpen('flow')) cycleBar.scrollIntoView();
});
const folds = [...document.querySelectorAll('details.fold, details[id$="-fold"]')].map((d) => [d, d.open]);
const isPane = (d) => docked() && d.classList.contains('fold');
// in a pane, the key starts closed, because it takes height from the diagram
const wasOpen = (d, start) => foldState[d.id] ?? (start && !(docked() && d.id === 'flow-legend-fold'));
for (const [d, start] of folds) {
  d.addEventListener('toggle', () => {
    if (isPane(d) || d.open === wasOpen(d, start)) return;
    setOpen(d.id, d.open);
    if (d === heatmapFold && d.open && shownModel) renderHeatmap(shownModel, document.getElementById('heatmap'));
  });
}

async function runAsm() {
  const gen = ++loadGen;
  runBusy = true;
  refreshRunBtn();
  try {
    if (asm.value.trim() === '') throw new Error('Paste assembly or drop a .s file first');
    matchCpu();
    const sel = cpu.selectedOptions[0];
    if (!sel) throw new Error('Pick a CPU first');
    const source = asm.value;
    const code = choices.find((c) => c.name === codeSelect.value);
    const marked = markLoop(source, code);
    const mca = async (n, more = []) => {
      const args = [
        '-mtriple=' + sel.dataset.triple,
        '-mcpu=' + sel.value,
        '-iterations=' + n,
        '-timeline',
        '-json',
        '-issue-events',
        '-loop-bounds',
        ...(alias.checked ? ['-noalias=false'] : []),
        ...(code.block ? ['-independent-iterations'] : []),
        ...more,
      ];
      const r = await runMca(marked, args);
      if (gen !== loadGen) return null;
      if (r.exit !== 0 || r.stdout === '') throw new Error(r.stderr.trim() || `llvm-mca exited with ${r.exit}`);
      return JSON.parse(r.stdout);
    };
    out.hidden = true;
    const json = await mca(ITERATIONS);
    if (!json) return;
    const model = modelOf(json, source);
    model.fromAsm = true;
    model.source = source;
    model.marked = marked !== source;
    const alone = await mca(1, ['-timeline-max-cycles=0']);
    if (!alone) return;
    // the first run draws the timeline; longer ones, with each row, find the steady state
    model.analysis = analyze(json, { ...code, alone });
    while (model.analysis.retry) {
      const n = model.analysis.retry;
      const longer = await mca(n, [`-timeline-max-iterations=${n}`, '-timeline-max-cycles=0', '-dispatch-stats']);
      if (!longer) return;
      model.analysis = analyze(longer, { ...code, alone });
    }
    show(model, json);
  } catch (e) {
    if (gen !== loadGen) return;
    showError(e);
  } finally {
    // only the run still owning the busy state may clear it
    if (gen === loadGen) {
      runBusy = false;
      refreshRunBtn();
    }
  }
}

// Route a file by its full text: a trimmed document starting with '{' is
// llvm-mca -json output (leading whitespace or a BOM is fine), everything
// else is assembly.
async function loadSource(f) {
  const gen = ++loadGen;
  const text = await f.text();
  if (gen !== loadGen) return; // a newer input claimed the generation while we read
  if (text.replace(/^\ufeff/, '').trimStart().startsWith('{')) {
    loadText(text);
    return;
  }
  newText(text);
  refreshAsmCaption();
  requestAsm();
}

file.addEventListener('change', () => file.files[0] && loadSource(file.files[0]));
// a file dropped anywhere on the page loads; text drags (e.g. inside the editor) keep their default
const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
document.addEventListener('dragover', (e) => hasFiles(e) && e.preventDefault());
document.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.files[0] && (flowAlone ? firstWindow() : flowLink)?.loadSource(e.dataTransfer.files[0]);
});
runBtn.addEventListener('click', () => requestAsm());
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !runBtn.disabled) requestAsm();
});
alias.addEventListener('change', () => requestAsm());
codeSelect.addEventListener('change', () => {
  chosen = codeSelect.value;
  requestAsm();
});
// the selected CPU's example; before cpus.json loads, the default znver4's
const selectedExample = () => exampleFor(cpu.selectedOptions[0]?.dataset.triple ?? 'x86_64');
document.getElementById('example').addEventListener('click', () => {
  newText(selectedExample());
  refreshAsmCaption();
  requestAsm();
});
// A CPU change swaps in its architecture's example, unless the box holds the user's own asm.
// An answer for the CPU before it must not stay beside the new name.
cpu.addEventListener('change', () => {
  if (asm.value.trim() === '' || Object.values(EXAMPLES).includes(asm.value)) newText(selectedExample());
  switched = '';
  refreshAsmCaption();
  if (shownModel?.fromAsm) requestAsm();
});
asm.addEventListener('input', () => {
  // an edit replaces any queued run of a file dropped while loading
  pendingAsmRun = false;
  switched = '';
  refreshAsmCaption();
});

// The first group of the list, with product names beside the names of LLVM.
const OFTEN = {
  haswell: 'Intel Haswell', skylake: 'Intel Skylake', 'skylake-avx512': 'Intel Skylake server', 'icelake-server': 'Intel Ice Lake server', alderlake: 'Intel Alder Lake', sapphirerapids: 'Intel Sapphire Rapids',
  znver2: 'AMD Zen 2', znver3: 'AMD Zen 3', znver4: 'AMD Zen 4', znver5: 'AMD Zen 5',
  'cortex-a76': 'Arm Cortex-A76', 'neoverse-n1': 'Arm Neoverse N1', 'neoverse-n2': 'Arm Neoverse N2', 'neoverse-v1': 'Arm Neoverse V1', 'neoverse-v2': 'Arm Neoverse V2',
  'sifive-p670': 'SiFive P670',
};
// The CPU list is static: cpus.json is regenerated by wasm/cpus.mjs from
// llvm-mca's scheduling models.
fetch('cpus.json')
  .then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status} fetching cpus.json`);
    return r.json();
  })
  .then((cpus) => {
    const often = document.createElement('optgroup');
    often.label = 'Often used';
    cpu.append(often);
    for (const [triple, names] of Object.entries(cpus)) {
      const group = document.createElement('optgroup');
      group.label = triple.split('-')[0]; // the architecture: x86_64, aarch64, riscv64
      for (const name of names) {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = OFTEN[name] ? `${name} (${OFTEN[name]})` : name;
        opt.dataset.triple = triple;
        (OFTEN[name] ? often : group).append(opt);
      }
      cpu.append(group);
    }
    cpu.value = 'znver4';
  })
  .catch((e) => showError(e))
  .finally(() => {
    cpusReady = true;
    refreshRunBtn();
    refreshAsmCaption();
  });

if (!flowAlone) initMca({
  onProgress(got, total) {
    const mb = (n) => (n / (1 << 20)).toFixed(1) + ' MB';
    const p = total ? `Loading llvm-mca... ${mb(got)} of ${mb(total)}` : `Loading llvm-mca... ${mb(got)}`;
    loadProgress = p;
    if (!runBusy && !mcaReady) runBtn.textContent = p;
  },
  onReady() {
    mcaReady = true;
    refreshRunBtn();
    if (pendingAsmRun) {
      pendingAsmRun = false;
      runAsm();
    }
  },
  onLoadError(message) {
    mcaFailed = true;
    pendingAsmRun = false;
    refreshRunBtn();
    showError(message);
  },
});

const CELL = 14; // timeline cycle width and row height: holds a 13px label and a 13px bar
// Shrinking a cycle column below the 12px label is unreadable, so the fit
// floors at 12px; a run wider than the box at 12px scrolls inside the box.
const CELL_MIN = 12;
let timelineCell = CELL; // the drawn run's horizontal px per cycle (renderTimeline)
const CELL_H = 13; // heatmap row height: a cell holds its 11px value below the 90px head
const HCELL = 32; // heatmap cell: wide enough to print the pressure value inside
const VGAP = 1; // heatmap vertical gap; horizontal cells are joined
const LEFT = 200; // timeline gutter for the iteration:mnemonic:line row labels
const TOP = 16; // timeline space for cycle labels
const HEAD = 90; // heatmap space for rotated resource names
const FONT = 13; // timeline and heatmap label size
const UNIT_COL = 100; // heatmap gutter for the instr N and total/iter row labels
const SCALE_ROW = 12; // heatmap space above the columns for the pressure scale

// Chart colors live in style.css as custom properties, one set per theme.
// Stage pairs are >= 3:1 except wait-done, which never shares an edge, and
// wait-exec, which also differs by fill pattern (wait and done are hatched
// over the panel color; page.spec.mjs measures the rendered rects).
const STAGES = { wait: '', exec: '', done: '' };
const FLOW_COLORS = {};
const FLOW_VARS = {
  text: '--text', surface: '--surface', block: '--code-bg', edge: '--chart-edge', heat: '--heat',
  token: '--token', tokenEdge: '--token-edge', tokenText: '--token-text', hollow: '--token-hollow', plain: '--token-plain', plainEdge: '--token-plain-edge',
  cursor: '--cursor', halo: '--cursor-halo', muted: '--text-secondary',
  int: '--unit-int', branch: '--unit-branch', slow: '--unit-slow', vec: '--unit-vec', mem: '--unit-mem',
};
function readPalette() {
  const s = getComputedStyle(document.documentElement);
  for (const k in STAGES) STAGES[k] = s.getPropertyValue(`--stage-${k}`).trim();
  for (const [k, v] of Object.entries(FLOW_VARS)) FLOW_COLORS[k] = s.getPropertyValue(v).trim();
}

const legend = document.getElementById('legend');
for (const stage of Object.keys(STAGES)) {
  const swatch = document.createElement('i');
  swatch.className = `swatch-${stage}`; // style.css: color per theme, plus the timeline's hatch on wait and done
  const item = document.createElement('span');
  item.append(swatch, stage);
  legend.append(item);
}
{
  // row labels carry the same format the flow legend defines
  const item = document.createElement('span');
  item.append('rows: ', el('span', { className: 'per', textContent: 'iteration' }), ':mnemonic:line, as in the CPU flow');
  legend.append(item);
}

// The charts follow the size of their panel when it is stable: a long run takes too long for each step of a drag.
let sizeTimer = 0;
const drawSoon = () => {
  clearTimeout(sizeTimer);
  sizeTimer = setTimeout(() => {
    if (!shownModel || out.hidden || roomNow() === roomDrawn) return;
    if (currentFlowModel) pinCycleBar(currentFlowModel);
    repaint();
  }, 100);
};
const sizeWatch = new ResizeObserver(drawSoon);
for (const id of ['timeline-panel', 'heatmap-panel', 'flow']) sizeWatch.observe(document.getElementById(id));

// Redraw the charts, keeping the current cycle: the theme has other colors, or a pane has another size.
function repaint() {
  readPalette();
  const timeline = document.getElementById('timeline');
  renderTimeline(shownModel, timeline, [timeline.scrollLeft, timeline.scrollTop]);
  if (heatmapFold.open) renderHeatmap(shownModel, document.getElementById('heatmap'));
  if (currentFlowModel) redrawFlow();
  roomDrawn = roomNow();
}

const panes = initLayout(() => {
  for (const [d, start] of folds) d.open = isPane(d) || wasOpen(d, start);
  showFlowPanel();
  if (!shownModel) return;
  if (!isOpen('flow')) closeFlow();
  else if (currentFlowModel) pinCycleBar(currentFlowModel);
  else renderFlow(shownModel);
  repaint();
}, () => open('?flow', 'simd-labs-flow', 'popup,width=1200,height=800'));

// Theme: the stored choice, else the system setting. The inline script in
// index.html applies the same rule before first paint.
const THEME_KEY = 'simd-labs-theme';
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function storedTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return t === 'dark' || t === 'light' ? t : null;
  } catch {
    return null; // storage blocked
  }
}
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  themeBtn.setAttribute('aria-pressed', String(theme === 'dark'));
  const next = theme === 'dark' ? 'light' : 'dark';
  themeBtn.setAttribute('aria-label', `Switch to ${next} mode`);
  themeBtn.setAttribute('title', `Switch to ${next} mode`);
  if (shownModel) repaint();
}
const systemTheme = () => (darkQuery.matches ? 'dark' : 'light');
themeBtn.addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* storage blocked: the choice lasts for this page only */
  }
  applyTheme(next);
});
darkQuery.addEventListener('change', () => storedTheme() || applyTheme(systemTheme()));
// from another window
addEventListener('storage', (e) => {
  if (e.key === THEME_KEY) applyTheme(storedTheme() || systemTheme());
  if (e.key !== OPEN_KEY || !(flowAlone || drawAway)) return; // two separate pages keep their own folds
  foldState = JSON.parse(e.newValue) ?? {};
  if (flowAlone && currentFlowModel) redrawFlow();
});
applyTheme(storedTheme() || systemTheme());

function svg(tag, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

// llvm-mca's "Zn4FP45.\x00" names print as "Zn4FP45.0", the text output's form
const label = (name) => name.replace(/[\u0000-\u001f]/g, (c) => c.charCodeAt(0));
// a unit's vendor-style name, and the same with llvm-mca's name for tooltips and tables
const withLabel = (model, iter, instr, rest) => `${model.instructions[instr]} (${instanceLabel(model, iter, instr)})\n${rest}`;
const unitName = (model, u) => model.units[u].name;
const unitRef = (model, u) => `${model.units[u].name} (${label(model.resources[u])})`;
const totalName = (model) => (model.analysis.block ? 'total/run' : 'total/iter');
const rowName = (model, i) => (i === model.instructions.length ? totalName(model) : model.instructions[i]);

// the width and the height that style.css leaves to the chart
function timelineRoom() {
  const host = document.getElementById('timeline');
  const avail = host.clientWidth > 0 ? host.clientWidth : host.closest('.panel').clientWidth - 74; // panel: 16px padding and 1px border each side, and 40px for the wait column; reads 0 while the panel is unshown
  return [avail, parseFloat(getComputedStyle(host).maxHeight)];
}
let roomDrawn = ''; // the room of the charts at the last draw
const roomNow = () => {
  const [heatmap, flow] = ['heatmap', 'flow'].map((id) => document.getElementById(id));
  return [...timelineRoom(), heatmap.clientWidth, flow.clientWidth, docked() && flow.clientHeight].join();
};

function renderTimeline(model, host, scroll = [0, 0]) {
  host.textContent = '';
  const stats = document.getElementById('run-stats');
  stats.hidden = false;
  // short on purpose: it shares the heading's line down to 800px
  stats.textContent = `With the warm-up: ${(model.summary.TotalCycles / model.summary.Iterations).toFixed(2)} c/${model.analysis.block ? 'run' : 'iter'}, IPC ${model.summary.IPC.toFixed(2)}`;
  if (model.rows.length === 0) {
    host.textContent = 'No instruction retired within the cycle cap, so there is no timeline to draw. Raise the cycle limit when producing the JSON.';
    renderBusy(model);
    renderWaitCol(model, 0);
    return;
  }
  const maxCycle = Math.max(...model.rows.map((r) => r.retired));
  // the last axis tick covers the last cycle (the next tick would pass maxCycle)
  const lastTick = Math.ceil(maxCycle / 5) * 5;
  // Fit the run to the box; cell stays between the 12px label's floor and the
  // full 14px column. A run that cannot fit even at the floor keeps a wider
  // slab, so its box gets real overflow to scroll (its old behavior).
  const [avail, cap] = timelineRoom();
  const fit = avail > 0 ? Math.floor((avail - LEFT - 30) / (lastTick + 2)) : CELL;
  let cell = Math.max(CELL_MIN, Math.min(CELL, fit));
  if (fit > CELL_MIN && cell * (lastTick + 2) + LEFT + 30 > avail - 2) cell -= 1; // exact fits leave the right edge flush across scrollbars and platforms
  if (fit < CELL_MIN) cell = CELL + 2; // a slab wider than any box: the run needs real overflow to scroll
  const cellH = Math.max(CELL_MIN, Math.min(CELL, Math.floor((cap - TOP - 4) / model.rows.length)));
  const w = lastTick * cell;
  const h = model.rows.length * cellH;
  // one cell past the last tick: a bar retiring at the cap ends its cell there
  const root = svg('svg', { width: LEFT + w + 2 * cell, height: TOP + h + 4, 'aria-hidden': 'true' });
  // wait and exec cannot each reach 3:1 of luminance on one surface; they
  // also differ by fill pattern: hatches on wait and done, a solid fill on
  // exec, with the hatch painted in the panel's surface color. The defs live
  // in the timeline itself so a JSON drop without issue events (no flow SVG)
  // still shows the cue; the tests scope to the svg's direct rects.
  const defs = svg('defs', {});
  for (const stage of ['wait', 'done']) {
    const p = svg('pattern', { id: `hatch-${stage}`, width: 8, height: 8, patternUnits: 'userSpaceOnUse' });
    p.appendChild(svg('rect', { width: 8, height: 8, fill: STAGES[stage] }));
    p.appendChild(svg('line', { x1: 0, y1: 0, x2: 8, y2: 8, stroke: FLOW_COLORS.surface, 'stroke-width': 2 }));
    defs.appendChild(p);
  }
  root.prepend(defs);

  // the axis's last tick is the ceil of the last retire to a 5, so it cannot
  // fall short of the last bar; the svg is a cell wider still, so nothing
  // touches the box's right edge
  const ticks = [...new Set([...Array(Math.floor(maxCycle / 5) + 1).keys()].map((k) => k * 5).concat(lastTick))].sort((a, b) => a - b);
  for (const c of ticks) {
    const x = LEFT + c * cell;
    root.appendChild(svg('line', { class: 'grid', x1: x, x2: x, y1: TOP, y2: TOP + h, stroke: FLOW_COLORS.edge, 'stroke-opacity': 0.5 }));
    const t = svg('text', { class: 'axis', x, y: 14, 'font-size': 13, 'text-anchor': 'middle' });
    t.textContent = c;
    root.appendChild(t);
  }

  // waiting merges dispatch-to-issue into one hatched span: the cycle count
  // in the right column matches the hatched cells of the same row
  for (const r of model.rows) {
    const y = TOP + (r.iter * model.instructions.length + r.instr) * cellH;
    const spans = [
      [r.dispatched, r.issued, 'wait'],
      [r.issued, r.executed, 'exec'],
      [r.executed, r.retired, 'done'],
    ];
    for (const [a, b, stage] of spans) {
      if (b <= a) continue;
      const fill = stage === 'wait' || stage === 'done' ? `url(#hatch-${stage})` : STAGES[stage];
      const rect = svg('rect', { x: LEFT + a * cell, y: +y.toFixed(3), width: (b - a) * cell, height: cellH - 1, fill });
      rect.appendChild(svg('title', {})).textContent =
        withLabel(model, r.iter, r.instr, `${stage}: cycles ${a}-${b}`);
      root.appendChild(rect);
    }
    const text = svg('text', { class: 'row', x: 4, y: y + cellH - 2, 'font-size': Math.min(FONT, cellH) });
    text.textContent = instanceLabel(model, r.iter, r.instr);
    // hover the row: its source line in the editor's gutter
    text.style.pointerEvents = 'all';
    text.addEventListener('mouseenter', () => highlightLine(model.lines?.[r.instr]));
    text.addEventListener('mouseleave', () => highlightLine(null));
    root.appendChild(text);
  }
  drawChain(model, root, cell, cellH);
  timelineCell = cell;
  host.appendChild(root);
  host.scrollTo(...scroll);
  renderWaitCol(model, cellH);
  renderBusy(model);
  updateScrollCue(host);
  notice.textContent = noticeBase;
  // rows past the box's height need a scroll; the note names the range in view
  if (host.scrollHeight > host.clientHeight + 1 && model.rows.length) {
    const r = host.getBoundingClientRect();
    const instrs = model.instructions.length;
    const ys = [...host.querySelectorAll('svg text.row')].map((t) => t.getBoundingClientRect());
    const firstIdx = ys.findIndex((b) => b.bottom > r.top);
    let lastIdx = ys.length - 1;
    while (lastIdx >= 0 && ys[lastIdx].bottom > r.bottom + 0.5) lastIdx--;
    if (firstIdx >= 0 && lastIdx >= firstIdx) {
      notice.textContent = noticeBase + ` Box shows ${Math.floor(firstIdx / instrs)}-${Math.floor(lastIdx / instrs)}.`;
    }
  }
}

// The chain that limits the loop: one step for each result, along its latency
// in the row that makes it and down to the row that uses it.
function drawChain(model, root, cell, cellH) {
  const chain = model.analysis.limits.find((l) => l.chain)?.chain ?? [];
  const n = model.instructions.length;
  const x = (cycle) => LEFT + cycle * cell;
  const y = (row) => TOP + (row + 0.5) * cellH;
  let d = '';
  for (let i = 0; i < model.rows.length; i += n) {
    for (const e of chain) {
      const from = i + e.from;
      const to = i + e.distance * n + e.to;
      if (from >= model.rows.length || to >= model.rows.length) continue;
      const at = model.rows[from].issued;
      d += `M${x(at)} ${y(from)}H${x(at + e.latency)}V${y(to)}H${x(model.rows[to].issued)}`;
    }
  }
  // the halo gives the line an edge on each bar color
  for (const [stroke, width] of [[FLOW_COLORS.surface, 5], [FLOW_COLORS.token, 2]]) {
    if (d) root.appendChild(svg('path', { class: 'chain', d, fill: 'none', stroke, 'stroke-width': width, 'pointer-events': 'none' }));
  }
}

// The wait (cycles) column: one number per row, beside the chart box, so it
// covers no bar; it scrolls vertically with the rows. The longest wait is bold, unless it is 0.
function renderWaitCol(model, cellH) {
  const col = document.getElementById('wait-col');
  const box = document.getElementById('timeline');
  col.textContent = '';
  col.hidden = model.rows.length === 0;
  if (model.rows.length === 0) return;
  col.style.fontSize = `${Math.min(FONT, cellH)}px`;
  const head = document.createElement('div');
  head.className = 'wait-head';
  head.style.top = '0px';
  head.textContent = 'wait';
  col.appendChild(head);
  const longest = Math.max(...model.rows.map((r) => r.issued - r.dispatched));
  model.rows.forEach((r, i) => {
    const d = document.createElement('div');
    d.className = 'wait-val';
    // row i's band in the svg: TOP + i * cellH high cellH, the number centered
    d.style.top = `${TOP + i * cellH}px`;
    d.style.height = `${cellH}px`;
    d.style.lineHeight = `${cellH}px`;
    d.textContent = r.issued - r.dispatched;
    if (longest > 0 && r.issued - r.dispatched === longest) d.style.fontWeight = 'bold';
    col.appendChild(d);
  });
  // keep the column aligned with the rows: translate on the box's scrolls
  const sync = () => (col.style.transform = `translateY(${-box.scrollTop}px)`);
  box.addEventListener('scroll', sync);
  sync();
}

// One busy bar per unit under the timeline: the share of the run the unit
// was busy, from the issue events' pipe-hold cycles over the timeline's
// cycles. No events (a JSON drop from stock llvm-mca): no bars.
function renderBusy(model) {
  const host = document.getElementById('busy');
  host.textContent = '';
  const busy = unitBusy(model);
  host.hidden = !busy;
  if (!busy) return;
  for (const { unit, pct } of busy) {
    const row = document.createElement('div');
    row.className = 'busy-row';
    row.dataset.unit = unit;
    const name = document.createElement('span');
    name.className = 'busy-name';
    name.textContent = unitName(model, unit);
    name.title = `${unitRef(model, unit)}: busy ${pct.toFixed(1)}% of the run's cycles`;
    const track = document.createElement('span');
    track.className = 'busy-track';
    const fill = document.createElement('span');
    fill.className = 'busy-fill';
    fill.style.width = `${Math.min(100, pct)}%`;
    track.appendChild(fill);
    const val = document.createElement('span');
    val.className = 'busy-val';
    val.textContent = `${pct.toFixed(1)}%`;
    row.append(name, track, val);
    host.appendChild(row);
  }
}

// Overlay-scroll systems (Linux/Breeze, macOS) paint no scrollbar thumb at
// rest, so a box wider than its content gets an edge fade and a "scroll"
// hint on its clipped edge. The cue hides at the edge and when nothing
// overflows.
function updateScrollCue(box) {
  const wrap = box.closest('.scroll-wrap');
  if (!wrap) return;
  const refresh = () => {
    const overX = box.scrollWidth > box.clientWidth + 1;
    const overY = box.scrollHeight > box.clientHeight + 1;
    // 16px of slack: with scrollbar-gutter plus a classic 15px bar (Linux),
    // Chromium's max scrollLeft stops that far short of scrollWidth - clientWidth
    wrap.classList.toggle('cue-right', overX && box.scrollLeft + box.clientWidth < box.scrollWidth - 16);
    wrap.classList.toggle('cue-down', overY && box.scrollTop + box.clientHeight < box.scrollHeight - 17);
  };
  if (!box.dataset.cue) {
    box.dataset.cue = '1';
    box.addEventListener('scroll', refresh);
    new ResizeObserver(refresh).observe(box);
  }
  refresh();
}

function renderHeatmap(model, host) {
  host.textContent = '';
  const fmt = (v) => +v.toFixed(2);
  const max = Math.max(...model.matrix.flat());
  const names = model.units.map((n) => n.name);
  // every glyph keeps its set font size; a 0.62em monospace advance sizes the gutters
  const tw = (s) => s.length * 0.62 * 13;
  // the header gutter and the row-label gutter share one rotated-text width
  const head = Math.max(HEAD, ...names.map((n) => tw(n) + 8));
  // a cell prints the pressure value at 12px in a full 32px cell, 11px when
  // narrower boxes shrink cells down to 26px; below that the box scrolls
  // inside itself, never the page (800px, 23 columns).
  const hostW = host.clientWidth || 940;
  const hcell = Math.max(26, Math.min(HCELL, Math.floor((hostW - UNIT_COL - 100) / names.length)));
  const VALFONT = hcell >= HCELL ? 12 : 11;
  const root = svg('svg', {
    width: names.length * hcell + UNIT_COL + 100,
    height: model.matrix.length * CELL + head + SCALE_ROW + FONT + 12, // the last FONT+12 holds the scale line under the grid
    'aria-hidden': 'true',
  });
  const labelRow = head + SCALE_ROW;
  model.matrix.forEach((row, i) => {
    row.forEach((v, j) => {
      if (v === 0) return;
      // floor of 0.7 opacity keeps the palest cell at 3:1 against white
      const opacity = 0.7 + 0.3 * (v / max);
      const rect = svg('rect', {
        x: UNIT_COL + j * hcell,
        y: labelRow + i * CELL,
        width: hcell,
        height: CELL - VGAP,
        fill: FLOW_COLORS.heat,
        opacity,
        'data-cy': `${i},${j}`,
      });
      rect.appendChild(svg('title', {})).textContent = `${rowName(model, i)}, ${unitRef(model, j)}: ${v.toFixed(2)}`;
      root.appendChild(rect);
    });
    const rowText = i === model.instructions.length ? totalName(model) : `instr ${i}`;
    const rowLabel = svg('text', { class: 'rowlabel', x: UNIT_COL - 4, y: labelRow + i * CELL + CELL - 1, 'font-size': FONT, 'text-anchor': 'end' });
    rowLabel.textContent = rowText;
    root.appendChild(rowLabel);
  });
  names.forEach((name, j) => {
    // a central baseline puts the rotated glyphs' middle on the column centre
    const x = UNIT_COL + j * hcell + hcell / 2;
    const c = svg('text', { class: 'col', x, y: labelRow - 4, 'font-size': FONT, 'dominant-baseline': 'central', transform: `rotate(-90 ${x} ${labelRow - 4})` });
    c.textContent = name;
    c.appendChild(svg('title', {})).textContent = unitRef(model, j);
    root.appendChild(c);
  });
  // the pressure scale: a labelled horizontal line under the row labels,
  // below their depth, clear of the grid and of the "total/iter" label
  const rowLabelW = Math.max(totalName(model).length * 0.62 * FONT, 56);
  const scale = svg('text', { class: 'heat-scale', x: rowLabelW + 8, y: labelRow + model.matrix.length * CELL + 14, 'font-size': FONT, fill: FLOW_COLORS.muted });
  scale.textContent = `pressure per ${per(model.analysis)}: 0 to ${fmt(max)}`;
  root.appendChild(scale);
  // a cell prints its value: fmt rounds to 2 decimals, and a value still too
  // wide drops a decimal (the text table under the SVG keeps full precision)
  const px = (s) => Math.ceil(s.length * 0.62 * VALFONT) + 5; // "0.3" fits the narrowest cell
  const numFill = () =>
    document.documentElement.getAttribute('data-theme') === 'dark'
      ? getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
      : '#fff';
  model.matrix.forEach((row, i) => {
    row.forEach((v, j) => {
      if (v === 0) return;
      let s = String(fmt(v));
      for (let d = 1; px(s) > hcell && d <= 2; d++) s = String(+v.toFixed(2 - d));
      const t = svg('text', {
        class: 'heat-val',
        x: UNIT_COL + j * hcell + hcell / 2,
        y: labelRow + i * CELL + (CELL - VGAP) / 2,
        'font-size': VALFONT,
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
        fill: numFill(),
      });
      t.textContent = s;
      root.appendChild(t);
    });
  });
  host.appendChild(root);
  updateScrollCue(host);
}

// Flow diagram, laid out like a CPU block diagram (WikiChip, the vendor
// optimization guides): dispatch and the shared waiting area, one box per
// execution unit, retire. In one column the stages go from top to bottom at full
// text size. A pane shows all of the diagram, so a larger pane has larger text.
let flowCycleMax = 0;
let currentFlowModel = null;
// Maximum token pile per block and per unit over the whole run: the boxes
// are sized from them once per run.
let flowShape = { pile: {}, byUnit: new Map(), tokW: 30 };
let flowLayout = null; // block and unit boxes from drawFlowBlocks, read by setFlowCycle
let flowSpots = new Map(); // the place of each token in the last drawn cycle, by row
const GLIDE = { duration: 300, easing: 'ease-in-out' };
const stillPage = matchMedia('(prefers-reduced-motion: reduce)');

// Draws the boxes again at the current cycle. After a fold, `motion` moves the tokens and the panels below.
function redrawFlow(motion = null) {
  const host = document.getElementById('flow');
  const before = host.clientHeight;
  drawFlowBlocks(currentFlowModel);
  setFlowCycle(currentFlowModel, +document.getElementById('flow-cycle').value, motion);
  if (!motion || stillPage.matches) return;
  host.animate([{ height: `${before}px`, overflow: 'clip' }, { height: `${host.clientHeight}px`, overflow: 'clip' }], motion);
}

// A click or a key on the heading of a block folds the block to that heading.
function onFlowFold(e) {
  const id = e.target.closest('.flow-fold')?.dataset.fold;
  if (!id || (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ')) return;
  e.preventDefault();
  setOpen(`flow-${id}`, !isOpen(`flow-${id}`));
  redrawFlow(GLIDE);
  // the new heading takes the focus of the old one
  if (e.type === 'keydown') document.querySelector(`#flow [data-fold="${id}"]`).focus();
}
for (const type of ['click', 'keydown']) document.getElementById('flow').addEventListener(type, onFlowFold);

// The user drags the border of a block, or a unit to the place of another unit of its block. The arrow keys do
// the same, for a unit together with Shift. A double click on a border gives the first size again. The
// listeners are on the pane, because each step makes a new drawing.
const sizeKey = (id) => `flow-${id}-${SIZES[id]}`;
{
  const host = document.getElementById('flow');
  const sizeOf = (e) => e.target.closest('.flow-size')?.dataset.size;
  const blockAt = (id) => flowLayout.blocks[id] ?? flowLayout.bands.find((b) => b.band === id);
  const resize = (id, px) => {
    // the blocks above keep their height, or the border would not stay at the pointer
    const above = px ? flowLayout.bands.slice(0, Math.max(0, flowLayout.bands.indexOf(blockAt(id)))) : [];
    for (const b of above) if (b.rows) setOpen(sizeKey(b.band), b.h * flowLayout.scale);
    setOpen(sizeKey(id), px);
    redrawFlow();
  };
  const unitAt = (e) => document.elementsFromPoint(e.clientX, e.clientY).map((x) => x.closest('.flow-unit')?.dataset.unit).find(Boolean);
  const blockOf = (u) => flowLayout.bands.find((b) => b.units.includes(+u)).units;
  const move = (u, to) => {
    const next = flowLayout.bands.flatMap((b) => b.units);
    const at = next.indexOf(+to);
    next.splice(next.indexOf(+u), 1);
    next.splice(at, 0, +u);
    const { cpu, resources } = currentFlowModel;
    setOpen('flow-order', { ...foldState['flow-order'], [cpu]: next.map((i) => resources[i]) });
    flowPick.kept = null; // a drag can start at an instruction
    redrawFlow();
  };
  const mark = (u) => host.querySelector(`.flow-unit[data-unit="${u}"]`).classList.add('is-held');
  let held = null;
  let unit = null;
  let over = null; // the unit under the pointer: one step for each unit that the pointer comes to
  host.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    const row = e.target.closest('.flow-token')?.dataset.row;
    keepCard(row === undefined || +row === flowPick.kept ? null : +row); // a second click closes the card
    held = sizeOf(e);
    unit = over = held ? undefined : unitAt(e);
    if (!held && !unit) return;
    host.setPointerCapture(e.pointerId);
    host.style.cursor = !held ? 'grabbing' : SIZES[held] === 'width' ? 'col-resize' : 'row-resize';
    if (unit) mark(unit);
  });
  host.addEventListener('lostpointercapture', () => {
    host.style.cursor = '';
    host.querySelector('.is-held')?.classList.remove('is-held');
  });
  host.addEventListener('pointermove', (e) => {
    if (!host.hasPointerCapture(e.pointerId)) return;
    if (held) {
      const box = host.firstChild.getBoundingClientRect();
      const { scale, blocks } = flowLayout;
      const half = held in blocks ? FLOW.gap / 2 : -FLOW.ug / 2; // the height of a block of units has the gap below it
      const px = { waiting: e.clientX - box.left, retire: box.right - e.clientX }[held] ?? e.clientY - box.top - blockAt(held).y * scale;
      return resize(held, Math.max(1, px - half * scale)); // 0 is the automatic size
    }
    const now = unitAt(e);
    if (now === over) return;
    over = now;
    if (!now || now === unit || !blockOf(unit).includes(+now)) return;
    move(unit, now);
    mark(unit);
    over = unitAt(e); // the move can bring another unit there
  });
  host.addEventListener('dblclick', () => held && resize(held, 0));
  host.addEventListener('keydown', (e) => {
    const [id, u] = [sizeOf(e), e.target.closest('.flow-place')?.dataset.place];
    const high = SIZES[id] === 'height';
    const step = { [high ? 'ArrowUp' : 'ArrowLeft']: -20, [high ? 'ArrowDown' : 'ArrowRight']: 20 }[e.key];
    if (!step || !(id || u)) return;
    e.preventDefault();
    if (id) {
      resize(id, blockAt(id)[high ? 'h' : 'w'] * flowLayout.scale + (id === 'retire' ? -step : step));
      return host.querySelector(`[data-size="${id}"]`).focus();
    }
    const all = blockOf(u);
    const next = all[all.indexOf(+u) + Math.sign(step)] ?? u;
    if (e.shiftKey) move(u, next);
    host.querySelector(`[data-place="${e.shiftKey ? u : next}"]`).focus();
  });
}
document.getElementById('layout-reset').addEventListener('click', () => {
  for (const id in SIZES) setOpen(sizeKey(id), 0);
  setOpen('flow-order', {});
  roomDrawn = ''; // the drawing is out of date also when the size stays
  drawSoon();
});

// Mirror of the status text setFlowCycle writes; walking the run with this
// finds the tallest line #flow-status must hold (see pinCycleBar).
function statusText(model, cycle, tokens) {
  const counts = { dispatch: 0, waiting: 0, execute: 0, retire: 0 };
  // waiting and ready are both dispatched but not yet issued: one count
  for (const t of tokens) counts[t.stage === 'ready' ? 'waiting' : t.stage]++;
  const busy = [...new Set(tokens.flatMap((t) => t.units))].sort((a, b) => a - b).map((u) => unitName(model, u));
  return `Cycle ${cycle}.${limitText(model, cycle, tokens)} ${counts.dispatch} dispatched, ${counts.waiting} waiting, ${counts.execute} running, ${counts.retire} done. `
    + `Units busy: ${busy.length} of ${model.resources.length}${busy.length ? ` (${busy.join(', ')})` : ''}.`;
}

// the oldest wait of the chain that limits the code, in the cycles in which the result is on its way
function limitText(model, cycle, tokens) {
  const chain = model.analysis.limits.find((l) => l.chain)?.chain ?? [];
  const instr = (row) => model.rows[row].instr;
  const w = waitsIn(model, cycle, tokens).sort((a, b) => a.to - b.to).find((w) => w.started && chain.some((e) => e.to === instr(w.to) && e.from === instr(w.from)));
  return w ? ` The ${model.analysis.block ? 'code' : 'loop'} cannot go faster here: ${rowLabel(model, w.to)} waits ${waitText(model, w)}.` : '';
}

// Wrapped height #flow-status needs at this width for the run's longest
// status, measured once so the cycle bar keeps a fixed height while stepping.
function pinCycleBar(model) {
  const statusEl = document.getElementById('flow-status');
  cycleBar.style.minHeight = ''; // clear the old pin so the height is live
  let max = 0;
  for (let c = 0; c <= model.cycleIndex.maxCycle; c++) {
    statusEl.textContent = statusText(model, c, tokenPositionsAt(model, c));
    // pin the whole bar: fractional line-layout lets scrollHeight tick up by
    // 1px between cycles even when every child box stays the same
    max = Math.max(max, Math.ceil(cycleBar.getBoundingClientRect().height));
  }
  statusEl.textContent = '';
  cycleBar.style.minHeight = `${max}px`;
}

// The unit that shows an instruction from its issue until its result is ready: the one that it holds longest,
// for a move, load or store among the memory units, for any other instruction among those that calculate.
function mainUnit(model, t) {
  const name = mnemonicOf(model.instructions[t.instr]);
  const moves = name.includes('mov') || name.startsWith('ld') || name.startsWith('st');
  const fit = t.held.filter((h) => (kindOf(model.units[h.unit]) === 'mem') === moves);
  return (fit.length ? fit : t.held).reduce((a, b) => (a && a.hold > b.hold ? a : b), null)?.unit;
}

function maxOccupancy(model) {
  const pile = { dispatch: 1, waiting: 1, execute: 1, retire: 1, noUnit: 0 };
  const byUnit = new Map();
  const { maxCycle } = model.cycleIndex;
  const len = Math.max(...model.rows.map((r) => instanceLabel(model, r.iter, r.instr).length));
  const tokW = Math.ceil(len * CH * FLOW.font) + 8;
  for (let c = 0; c <= maxCycle; c++) {
    const counts = { dispatch: 0, waiting: 0, execute: 0, retire: 0, noUnit: 0 };
    const unitCounts = {};
    for (const t of tokenPositionsAt(model, c)) {
      // dispatched but not yet issued: waiting and ready share one area
      counts[t.stage === 'ready' ? 'waiting' : t.stage]++;
      const main = mainUnit(model, t);
      if (main !== undefined) for (const u of new Set([...t.units, main])) unitCounts[u] = (unitCounts[u] || 0) + 1;
      else if (t.stage === 'execute') counts.noUnit++;
    }
    for (const k in counts) pile[k] = Math.max(pile[k], counts[k]);
    for (const u in unitCounts) byUnit.set(+u, Math.max(byUnit.get(+u) || 1, unitCounts[u]));
  }
  return { pile, byUnit, tokW };
}

// Tearing down an old diagram clears the model and every handler before
// anything else can draw or fire.
function closeFlow() {
  stopFlow();
  currentFlowModel = null;
  flowSpots = new Map();
  flowPick.kept = null;
  showCard();
  document.getElementById('flow-cycle').oninput = null;
  document.getElementById('flow-play').onclick = null;
  document.getElementById('flow-step').onclick = null;
  document.getElementById('flow-list').textContent = '';
  cycleBar.style.minHeight = '';
  for (const line of document.querySelectorAll('#timeline line.flow-cur, #timeline line.flow-halo')) line.remove();
}

function renderFlow(model) {
  const slider = document.getElementById('flow-cycle');
  const sliderValue = document.getElementById('flow-cycle-value');
  const status = document.getElementById('flow-status');
  const notice = document.getElementById('flow-notice');
  const play = document.getElementById('flow-play');
  const step = document.getElementById('flow-step');
  closeFlow();
  if (model.events === null) {
    notice.hidden = false;
    notice.textContent =
      'This JSON has no issue events, so the flow diagram needs a run from assembly (the llvm-mca of this page adds -issue-events).';
    document.getElementById('flow').textContent = '';
    slider.disabled = true;
    play.disabled = true;
    step.disabled = true;
    status.textContent = 'No issue events.';
    status.style.minHeight = '';
    sliderValue.textContent = '';
    return;
  }
  notice.hidden = true;
  slider.disabled = false;
  play.disabled = false;
  step.disabled = false;
  flowCycleMax = model.cycleIndex.maxCycle;
  slider.max = flowCycleMax;
  slider.value = 0;
  sliderValue.textContent = `cycle 0 of ${flowCycleMax}`;
  flowShape = maxOccupancy(model);
  currentFlowModel = model;
  // Pin the cycle bar to the tallest status of the run, so status wraps in a
  // fixed height and the panels below never move while stepping. The bar comes
  // first, because it takes height from the pane of the diagram.
  pinCycleBar(model);
  drawFlowBlocks(model);
  slider.oninput = () => setFlowCycle(model, +slider.value); // assigned, not added: each run would stack a listener on the old model
  play.onclick = toggleFlowPlay;
  step.onclick = () => {
    stopFlow();
    setFlowCycle(model, Math.min(flowCycleMax, +slider.value + 1), GLIDE);
  };
  setFlowCycle(model, 0);
}

// The whole diagram except the tokens, drawn once per run (and on a theme
// change). flow-plan.js has the places. A folded block keeps only its heading.
function drawFlowBlocks(model) {
  const host = document.getElementById('flow');
  const { scrollLeft, scrollTop } = host;
  host.textContent = '';
  const folded = (id) => !isOpen(`flow-${id}`);
  // the legend names each kind's units, so the colors read without the SVG
  for (const el of document.querySelectorAll('#flow-legend .flow-kind')) el.remove();
  for (const kind of Object.keys(KIND)) {
    const names = model.units.filter((n) => kindOf(n) === kind).map((n) => n.name);
    if (!names.length) continue;
    const item = document.createElement('span');
    item.className = 'flow-kind';
    const sw = document.createElement('i');
    sw.className = `swatch-${kind}`;
    item.append(sw, `${bandName(model.units, kind)}: ${names.join(', ')}`);
    document.getElementById('flow-legend').append(item);
  }

  flowShape.order = (foldState['flow-order']?.[model.cpu] ?? []).map((name) => model.resources.indexOf(name));
  flowLayout = docked()
    ? fitFlow(model.units, flowShape, folded, host.clientWidth - 2, host.clientHeight, Object.fromEntries(Object.keys(SIZES).map((id) => [id, foldState[sizeKey(id)]]))) // less the padding
    : planFlow(model.units, flowShape, folded, Math.max(FLOW.W, host.clientWidth - 1)); // 1px under the width: the viewBox is W + 1 wide and must not downscale
  const { W, H, side, scale, blocks, units, bands } = flowLayout;
  const { pad, head, name: nameH, tokH, tg: tgap, font, title, small, line: lineH, band: bandH } = FLOW;
  const root = svg('svg', { width: W + 1, height: H + 1, viewBox: `-0.5 -0.5 ${W + 1} ${H + 1}`, preserveAspectRatio: 'xMidYMin' });
  const [width, height] = [(W + 1) * scale, (H + 1) * scale];
  if (scale && (width > host.clientWidth || height > host.clientHeight)) Object.assign(root.style, { minWidth: `${width}px`, minHeight: `${height}px` }); // the pane scrolls
  // the list under the timeline has the same content as text; only the headings that fold are controls
  const art = svg('g', { 'aria-hidden': 'true' });
  const heads = svg('g', {});
  root.append(art, heads);
  // the mark of a heading that folds, and the area to click
  const mark = (id, name, x, y, w, h) => {
    const g = svg('g', { class: 'flow-fold', 'data-fold': id, role: 'button', tabindex: 0, 'aria-expanded': String(!folded(id)), 'aria-label': name });
    g.appendChild(svg('rect', { x, y, width: w, height: h, rx: 3, fill: 'transparent' }));
    g.appendChild(svg('path', { d: folded(id) ? 'M0,-4 L6,0 L0,4 z' : 'M-1,-3 L7,-3 L3,3 z', transform: `translate(${x + 3},${y + h / 2})`, fill: FLOW_COLORS.muted }));
    heads.appendChild(g);
  };
  const defs = svg('defs', {});
  const marker = svg('marker', { id: 'flow-arrow', viewBox: '0 0 8 22', refX: 0, refY: 11, markerWidth: 8, markerHeight: 22, markerUnits: 'userSpaceOnUse', orient: 'auto' });
  marker.appendChild(svg('path', { d: 'M0,0 L8,11 L0,22 z', fill: FLOW_COLORS.edge }));
  defs.appendChild(marker);
  // the floor plan of a chip: the textures of the units, and the rows of the queues
  const texture = (id, width, height, d, color = FLOW_COLORS[id], opacity = 0.1) => {
    const p = svg('pattern', { id: `flow-${id}`, width, height, patternUnits: 'userSpaceOnUse' });
    p.appendChild(svg('path', { d, fill: 'none', stroke: color, 'stroke-opacity': opacity }));
    defs.appendChild(p);
  };
  texture('rows', 24, tokH + tgap, `M0,${tokH + tgap / 2} H24`, FLOW_COLORS.edge, 0.28);
  for (const kind of ['int', 'branch', 'slow']) texture(kind, 6, 6, 'M3,0 V6');
  texture('vec', 8, 8, 'M0,8 L8,0 M0,0 L8,8');
  texture('mem', 9, 6, 'M0,.5 H9 M.5,0 V6');
  art.appendChild(defs);
  art.appendChild(svg('rect', { width: W, height: H, rx: 6, fill: FLOW_COLORS.block, stroke: FLOW_COLORS.edge }));
  // a bus of three lines; the head is at the end of the last one, in the middle
  const arrow = (x1, y1, x2, y2) => {
    const d = [-6, 6, 0].map((o) => (x1 === x2 ? `M${x1 + o},${y1} V${y2 - 8}` : `M${x1},${y1 + o} H${x2 - 8}`)).join(' ');
    art.appendChild(svg('path', { d, fill: 'none', stroke: FLOW_COLORS.edge, 'stroke-width': 2, 'marker-end': 'url(#flow-arrow)' }));
  };
  const { dispatch, waiting, execute, retire } = blocks;
  for (const [a, b, by] of [[dispatch, execute, dispatch], [waiting, execute, waiting], [execute, retire, retire]]) {
    if (side) arrow(a.x + a.w + 2, by.y + by.h / 2, b.x - 2, by.y + by.h / 2);
    else arrow(by.x + by.w / 2, a.y + a.h + 2, by.x + by.w / 2, b.y - 2);
  }

  const names = { dispatch: 'Dispatch', waiting: 'Waiting (dispatched, not yet issued)', execute: 'Execution units', retire: 'Retire' };
  for (const cls of ['dispatch', 'waiting', 'execute', 'retire']) {
    const b = blocks[cls];
    const g = svg('g', { class: 'flow-block', 'data-block': cls });
    g.appendChild(svg('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: 3, fill: FLOW_COLORS.surface, stroke: FLOW_COLORS.edge }));
    const folds = cls === 'waiting' || cls === 'retire';
    if (folds && !b.folded) g.appendChild(svg('path', { d: `M0,0 H${b.w} V${b.h - head} H0 z`, transform: `translate(${b.x},${b.y + head})`, fill: 'url(#flow-rows)' }));
    const heading = scale && cls === 'waiting' ? 'Waiting' : names[cls];
    const t = svg('text', { x: b.x + pad + (folds ? markW : 0), y: b.y + 17, 'font-size': title, 'font-weight': 600 });
    t.textContent = heading;
    g.appendChild(t);
    if (folds) {
      mark(cls, names[cls], b.x + pad - 2, b.y + 2, b.w - 2 * pad, head);
      if (b.folded) Object.assign(t.dataset, { count: cls, name: heading });
    }
    if (cls === 'execute') {
      for (const bd of bands) {
        const t = svg('text', { class: 'flow-band', x: execute.x + 2 * pad + markW, y: bd.y + 10, 'font-size': small, 'font-weight': 600, fill: FLOW_COLORS[bd.band] });
        const name = bandName(model.units, bd.band);
        t.textContent = name;
        g.appendChild(t);
        mark(bd.band, name, execute.x + 2 * pad - 2, bd.y - 2, execute.w - 4 * pad, bandH);
        if (bd.folded) Object.assign(t.dataset, { count: bd.band, name });
      }
      model.resources.forEach((name, u) => {
        const { x, y: uy, w, h, c } = units[u];
        if (units[u].folded) return;
        const ugr = svg('g', { class: 'flow-unit', 'data-unit': u, 'data-kind': c.kind, transform: `translate(${x},${uy})` });
        const rect = { width: w, height: h, rx: 3, fill: FLOW_COLORS[c.kind], stroke: FLOW_COLORS[c.kind], 'stroke-width': 1.2 };
        if (c.kind === 'slow') rect['stroke-dasharray'] = '4 3';
        ugr.appendChild(svg('rect', rect));
        ugr.appendChild(svg('path', { d: `M0,0 H${w} V${h} H0 z`, fill: `url(#flow-${c.kind})` }));
        ugr.appendChild(svg('text', { x: pad, y: 15, 'font-size': font, 'font-weight': 600 })).textContent = c.n.name;
        c.lines.forEach((l, i) => {
          ugr.appendChild(svg('text', { class: 'role', x: pad, y: nameH + i * lineH + 9, 'font-size': small, fill: FLOW_COLORS.muted })).textContent = l;
        });
        // the tooltip lists every role; the box's sub-label caps at three
        ugr.appendChild(svg('title', {})).textContent = `${c.n.full ? `${c.n.name} (${c.n.full})` : c.n.display}\n${label(name)}`;
        g.appendChild(ugr);
      });
    }
    art.appendChild(g);
  }
  // a border between two blocks: the area to drag, and a grip in the middle of (x, y)
  const border = (id, name, size, area, x, y) => {
    const high = SIZES[id] === 'height';
    const g = svg('g', { class: 'flow-size', 'data-size': id, role: 'separator', tabindex: 0, 'aria-orientation': high ? 'horizontal' : 'vertical', 'aria-label': `${high ? 'Height' : 'Width'} of ${name}`, 'aria-valuenow': Math.round(size * 100) });
    g.appendChild(svg('rect', { ...area, rx: 3, fill: 'transparent' }));
    const [width, height] = high ? [40, 3] : [3, 40];
    g.appendChild(svg('rect', { class: 'grip', x: x - width / 2, y: y - height / 2, width, height, rx: 1.5 }));
    heads.appendChild(g);
  };
  if (side && !flowLayout.scrolls) {
    const { gap, ug } = FLOW;
    const between = dispatch.h + gap / 2;
    for (const [id, x] of [['waiting', execute.x], ['retire', retire.x]]) {
      if (!blocks[id].folded) border(id, names[id], blocks[id].w / W, { x: x - gap, y: 0, width: gap, height: H }, x - gap / 2, between);
    }
    border('dispatch', names.dispatch, dispatch.h / H, { x: 0, y: dispatch.h, width: dispatch.w, height: gap }, dispatch.w / 2, between);
    for (const b of bands.filter((b) => b.rows).slice(0, -1)) {
      const end = b.y + b.h - ug / 2;
      border(b.band, bandName(model.units, b.band), b.h / H, { x: execute.x + 2 * pad, y: end - ug / 2 - 1, width: execute.w - 4 * pad, height: ug }, execute.x + execute.w / 2, end);
    }
  }
  // the units for the keyboard: a list for each block, with one stop of the Tab key
  for (const b of bands) {
    if (b.folded) continue;
    const list = svg('g', { role: 'listbox', 'aria-label': `${bandName(model.units, b.band)} units`, 'aria-orientation': 'horizontal' });
    for (const [i, u] of b.units.entries()) {
      const { x, y, w, h, c } = units[u];
      list.appendChild(svg('rect', { class: 'flow-place', 'data-place': u, role: 'option', tabindex: i ? -1 : 0, 'aria-label': c.n.name, 'aria-keyshortcuts': 'Shift+ArrowLeft Shift+ArrowRight', x, y, width: w, height: h, rx: 3, fill: 'none' }));
    }
    heads.appendChild(list);
  }
  const tg = svg('g', { class: 'flow-tokens' });
  art.appendChild(tg);
  host.appendChild(root);
  host.scroll(scrollLeft, scrollTop);
}

// A multi-resource instruction gets one token, drawn on its first held unit that is not for memory,
// with data-units naming every held unit; each other held unit gets a hollow
// marker with the same label. The text list below the diagram carries the
// same set (with names), so nothing is only in the SVG. With `motion` (the
// timing of an animation) each token moves from its place in the last drawn cycle.
function setFlowCycle(model, cycle, motion = null) {
  if (!currentFlowModel) return; // a no-events load tore the diagram down
  if (stillPage.matches) motion = null;
  const before = flowSpots;
  flowSpots = new Map();
  const slider = document.getElementById('flow-cycle');
  slider.value = cycle;
  document.getElementById('flow-cycle-value').textContent = `cycle ${cycle} of ${flowCycleMax}`;
  // highlight the same column in the timeline (a line, so the timeline's rect
  // count is unchanged)
  for (const el of document.querySelectorAll('#timeline line.flow-cur, #timeline line.flow-halo')) el.remove();
  const tl = document.querySelector('#timeline svg');
  if (tl?.lastChild) {
    const x = LEFT + cycle * timelineCell - timelineCell / 2;
    const y1 = TOP - 2;
    const y2 = +tl.querySelector('text:last-of-type').getAttribute('y') + CELL;
    // the cursor is close in luminance to some bars; the halo (page-contrast color) gives it an edge there
    tl.appendChild(svg('line', { class: 'flow-halo', x1: x, x2: x, y1, y2, stroke: FLOW_COLORS.halo, 'stroke-width': 4 }));
    tl.appendChild(svg('line', { class: 'flow-cur', x1: x, x2: x, y1, y2, stroke: FLOW_COLORS.cursor, 'stroke-width': 2 }));
    // every move keeps the cursor in view: center it in the chart box when it
    // would leave the visible span; stacked, also scroll the box so the sticky
    // cycle bar never covers the cursor row
    const box = tl.parentElement;
    const unstick = () => {
      const rowTop = tl.getBoundingClientRect().top;
      const barBottom = document.querySelector('.cycle-bar').getBoundingClientRect().bottom;
      // scrollTo of both axes is asynchronous: queue the cover fix so the
      // cursor's own scroll is not cancelled mid-animation
      if (rowTop < barBottom) box.scrollTop = Math.min(box.scrollTop + barBottom - rowTop, box.scrollHeight - box.clientHeight);
    };
    const away = x < box.scrollLeft || x > box.scrollLeft + box.clientWidth;
    if (away) box.scrollLeft = x - box.clientWidth / 2;
    if (!docked()) away ? requestAnimationFrame(unstick) : unstick(); // docked, the bar is below the panes
  }
  const tg = document.querySelector('#flow svg .flow-tokens');
  tg.textContent = ''; // only tokens change per cycle; the boxes stay as drawFlowBlocks placed them
  const { pad, head, tokH, tg: tgap, font } = FLOW;
  const tokW = flowShape.tokW;
  const step = tokW + tgap;
  const { side, blocks, units, noUnit } = flowLayout;
  // token slot k in a box of c columns: row-major, left to right, top to bottom
  const slot = (x0, y0, cols, k) => [x0 + (k % cols) * step, y0 + Math.floor(k / cols) * (tokH + tgap)];
  const unitSlot = (u, k) => slot(units[u].x + pad + units[u].c.label, units[u].y + units[u].hdr, units[u].c.cols, k);
  const tokens = tokenPositionsAt(model, cycle).sort((a, b) => a.row - b.row); // the oldest is the first to retire
  const onUnitCount = {};
  const counts = { dispatch: 0, waiting: 0, execute: 0, retire: 0 };
  const blockOf = (t) => (t.stage === 'ready' ? 'waiting' : t.stage); // both are not yet issued: one shared area, one count
  // the number of tokens that a block shows: all, or as many as leave a line for the number of the others
  const room = {};
  for (const [id, b] of Object.entries(blocks)) {
    const n = tokens.filter((t) => blockOf(t) === id).length;
    room[id] = n > b.shown + b.cols ? b.shown : n;
  }
  const more = { waiting: [], retire: [] }; // the others
  let noUnitCount = 0;
  const red = limitRows(model.analysis); // the same lines as in the editor
  const hidden = {}; // the number of tokens in each folded block
  for (const t of tokens) {
    const block = blockOf(t);
    const main = mainUnit(model, t);
    // it left the unit, but its result is not ready: drawn dashed and dimmed
    const inLatency = main !== undefined && !t.units.includes(main);
    const n = counts[block]++;
    const [color, edge] = red.has(t.instr) ? [FLOW_COLORS.token, FLOW_COLORS.tokenEdge] : [FLOW_COLORS.plain, FLOW_COLORS.plainEdge];
    let x, y;
    let fold = null; // the folded block that hides the token
    let over = false; // no room for the token in its block
    if (block === 'execute') {
      if (main !== undefined) {
        const k = onUnitCount[main] || 0;
        onUnitCount[main] = k + 1;
        if (units[main].folded) {
          fold = units[main].c.band;
          ({ x, y } = units[main]);
        } else {
          [x, y] = unitSlot(main, k);
        }
      } else {
        const k = noUnitCount++;
        x = noUnit.x + (k % noUnit.cols) * step;
        y = noUnit.y + Math.floor(k / noUnit.cols) * (tokH + tgap);
      }
    } else {
      const b = blocks[block];
      if (b.folded) {
        fold = block;
        ({ x, y } = b);
      } else {
        x = b.x + pad + (n % b.cols) * step;
        y = b.y + head + Math.floor(Math.min(n, room[block]) / b.cols) * (tokH + tgap);
        over = n >= room[block];
      }
    }
    // each other unit that it holds gets a hollow marker with the same label, so a shared hold never looks like an empty unit
    for (const u of t.units.filter((u) => u !== main)) {
      const k = onUnitCount[u] || 0;
      onUnitCount[u] = k + 1;
      if (units[u].folded) continue;
      const [mx, my] = unitSlot(u, k);
      const mg = svg('g', { class: 'flow-marker', 'data-row': t.row, 'data-instr': t.instr, 'data-iter': t.iter });
      mg.appendChild(svg('rect', { x: mx + 1, y: my + 1, width: tokW - 2, height: tokH - 2, rx: 3, fill: FLOW_COLORS.hollow, stroke: color, 'stroke-width': 2 }));
      const mt = svg('text', { x: mx + tokW / 2, y: my + tokH / 2, 'font-size': font, 'text-anchor': 'middle', 'dominant-baseline': 'central', fill: FLOW_COLORS.text });
      mt.textContent = instanceLabel(model, t.iter, t.instr);
      mg.appendChild(mt);
      mg.appendChild(svg('title', {})).textContent = withLabel(model, t.iter, t.instr, `on ${t.units.map((x) => unitRef(model, x)).join(', ')}`);
      tg.appendChild(mg);
    }
    if (fold) {
      hidden[fold] = (hidden[fold] ?? 0) + 1;
      flowSpots.set(t.row, { x, y, g: null });
      continue;
    }
    if (over) {
      more[block].push(instanceLabel(model, t.iter, t.instr));
      flowSpots.set(t.row, { x: blocks[block].x + pad, y, g: null });
      continue;
    }
    const g = svg('g', {
      class: 'flow-token',
      'data-row': t.row,
      'data-instr': t.instr,
      'data-iter': t.iter,
      'data-block': block,
      'data-units': t.units.join(' '),
    });
    if (inLatency) g.setAttribute('data-latency', '1');
    const quiet = inLatency || block === 'retire'; // the work is over
    const rectAttrs = { x, y, width: tokW, height: tokH, rx: 3, fill: quiet ? FLOW_COLORS.hollow : color, stroke: edge };
    // hollow and dashed, so it differs in shape from a solid active token; at 60% opacity the outline stays 3:1 on the unit box
    if (inLatency) Object.assign(rectAttrs, { 'stroke-dasharray': '2 2', 'stroke-opacity': 0.6 });
    g.appendChild(svg('rect', rectAttrs));
    const lt = svg('text', { x: x + tokW / 2, y: y + tokH / 2, 'font-size': font, 'text-anchor': 'middle', 'dominant-baseline': 'central', fill: quiet ? FLOW_COLORS.text : FLOW_COLORS.tokenText });
    lt.textContent = instanceLabel(model, t.iter, t.instr);
    g.appendChild(lt);
    if (t.progress) {
      const [over, total] = t.progress;
      const dash = (n) => `${n / total} 1`;
      const line = svg('path', { class: 'flow-progress', d: `M${x + 2},${y + tokH - 2.5}h${tokW - 4}`, pathLength: 1, 'stroke-dasharray': dash(over), stroke: inLatency ? color : FLOW_COLORS.tokenText, 'stroke-width': 2.5 });
      g.appendChild(line);
      if (motion) line.animate([{ strokeDasharray: dash(over - 1) }, { strokeDasharray: dash(over) }], motion);
    }
    // hover: the token's source line in the editor's gutter
    const link = flowAlone ? firstWindow() : flowLink;
    g.addEventListener('mouseenter', () => (link?.highlightLine(model.lines?.[t.instr]), showCard((flowPick.at = t.row))));
    g.addEventListener('mouseleave', () => (link?.highlightLine(null), showCard((flowPick.at = null))));
    tg.appendChild(g);
    flowSpots.set(t.row, { x, y, g });
    if (motion) {
      const from = before.get(t.row) ?? { x, y, g: null };
      g.animate([{ transform: `translate(${from.x - x}px, ${from.y - y}px)`, opacity: from.g ? 1 : 0 }, { transform: 'none', opacity: 1 }], motion).onfinish = () => t.row === (flowPick.at ?? flowPick.kept) && showCard(); // beside its last place
    }
  }
  // a token that retired, or that goes into a folded block, fades out
  for (const [row, from] of motion ? before : []) {
    const now = flowSpots.get(row);
    if (!from.g || now?.g) continue;
    const to = now ?? from;
    from.g.setAttribute('class', 'flow-gone');
    tg.appendChild(from.g);
    from.g.animate([{ transform: 'none', opacity: 1 }, { transform: `translate(${to.x - from.x}px, ${to.y - from.y}px)`, opacity: 0 }], motion).onfinish = () => from.g.remove();
  }
  for (const g of document.querySelectorAll('#flow .flow-unit')) g.classList.toggle('is-on', g.dataset.unit in onUnitCount);
  for (const t of document.querySelectorAll('#flow [data-count]')) {
    const second = side && blocks[t.dataset.count]; // a narrow block has the number in a second line
    const n = svg('tspan', second ? { x: second.x + pad, dy: FLOW.line + 2, 'font-size': FLOW.small, 'font-weight': 400 } : {});
    n.textContent = ` ${hidden[t.dataset.count] ?? 0} instructions`;
    t.replaceChildren(`${t.dataset.name}:`, n);
  }
  for (const [id, labels] of Object.entries(more)) {
    if (!labels.length) continue;
    const b = blocks[id];
    const [ox, oy] = slot(b.x + pad, b.y + head, b.cols, room[id]);
    const g = svg('g', {});
    g.appendChild(svg('title', {})).textContent = labels.join('\n');
    g.appendChild(svg('text', { class: 'flow-overflow', 'data-block': id, 'data-n': labels.length, x: ox, y: oy + tokH - 4, 'font-size': font, 'font-weight': 600, fill: FLOW_COLORS.text })).textContent = `+${labels.length} more`;
    tg.appendChild(g);
  }
  flowNow = { cycle, tokens, waits: waitsIn(model, cycle, tokens) };
  if (!flowSpots.has(flowPick.kept)) flowPick.kept = null;
  flowPick.at = null;
  showCard();
  document.getElementById('flow-status').textContent = statusText(model, cycle, tokens);
  // the SVG is aria-hidden; this list is the text equivalent, one line per token
  const ul = document.createElement('ul');
  for (const t of tokens) {
    const li = document.createElement('li');
    const state =
      t.units.length > 0
        ? `executing on ${t.units.map((u) => unitRef(model, u)).join(', ')}`
        : t.held.length > 0
          ? `executing (latency), left ${unitRef(model, mainUnit(model, t))}`
          : t.stage;
    const notes = t.progress ? [`cycle ${t.progress[0]} of ${t.progress[1]}`] : [];
    li.textContent = `${t.stage}: ${instanceLabel(model, t.iter, t.instr)} ${model.instructions[t.instr]} — ${[`${[state, ...notes].join(', ')}.`, ...waitLines(model, t.row)].join(' ')}`;
    ul.appendChild(li);
  }
  const host = document.getElementById('flow-list');
  host.textContent = '';
  host.appendChild(ul);
  if (flowAlone) firstWindow()?.cycle(cycle);
}

// The card says in words what the instruction under the pointer does, what it waits for and which ones wait for it.
let flowNow = { cycle: 0, tokens: [], waits: [] };
const flowPick = { at: null, kept: null }; // the row under the pointer, and the one that a click keeps
const cycles = (n) => `${n} ${n === 1 ? 'cycle' : 'cycles'}`;
const rowLabel = (model, row) => instanceLabel(model, model.rows[row].iter, model.rows[row].instr);
const waitsIn = (model, cycle, tokens) => tokens.filter((t) => t.stage !== 'execute' && t.stage !== 'retire').flatMap((t) => waitsAt(model, t.row, cycle));
const list = new Intl.ListFormat('en-GB'); // a, b and c
const waitText = (model, w) => `for ${list.format(w.registers)} from ${rowLabel(model, w.from)}, ${w.started ? `and can start in ${cycles(w.left)}` : 'which has not started'}`;
function tokenText(model, t) {
  if (t.stage === 'execute') {
    const place = t.units.length ? `Runs on ${t.units.map((u) => unitName(model, u)).join(', ')}.` : 'Left its unit, and its result is not ready yet.';
    return [place, `Done in ${cycles(model.rows[t.row].executed - flowNow.cycle)}.`];
  }
  if (flowNow.waits.some((w) => w.to === t.row)) return []; // waitLines has the reason
  return [{ dispatch: 'Comes into the core in this cycle.', waiting: 'Waits for an older instruction, but not for a register.', ready: 'Has all its inputs, and waits for a free unit.', retire: 'Is done, and leaves in program order.' }[t.stage]];
}
function waitLines(model, row) {
  const inputs = flowNow.waits.filter((w) => w.to === row).map((w) => `Waits ${waitText(model, w)}${w.started && w.early ? `, because it reads ${list.format(w.registers)} later than its other inputs` : ''}.`);
  const users = Map.groupBy(flowNow.waits.filter((w) => w.from === row), (w) => list.format(w.registers));
  return [...inputs, ...[...users].map(([registers, waits]) => {
    const names = waits.slice(0, 4).map((w) => rowLabel(model, w.to));
    if (waits.length > 4) names.push(`${waits.length - 4} more`);
    return `${list.format(names)} ${names.length > 1 ? 'wait' : 'waits'} for ${registers} from it.`;
  })];
}
const flowCard = document.getElementById('flow-card');
addEventListener('scroll', () => flowPick.kept !== null && showCard(), true);
const keepCard = (row) => showCard(Object.assign(flowPick, { at: null, kept: row })); // a touch leaves the pointer on its token
addEventListener('keydown', (e) => e.key === 'Escape' && keepCard(null));
function showCard() {
  const host = document.getElementById('flow');
  const pick = flowPick.at ?? flowPick.kept;
  const own = flowSpots.get(pick)?.g; // none in a folded block or behind `+3 more`
  const box = own?.getBoundingClientRect();
  // a kept instruction can scroll out of view
  flowCard.hidden = !own || (flowPick.at === null && !host.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)));
  const named = new Set(flowCard.hidden ? [] : [pick, ...flowNow.waits.flatMap((w) => (w.from === pick ? [w.to] : w.to === pick ? [w.from] : []))]);
  for (const g of host.querySelectorAll('.flow-tokens > g')) g.classList.toggle('is-picked', named.has(+g.dataset.row));
  if (flowCard.hidden) return;
  const model = currentFlowModel;
  const t = flowNow.tokens.find((t) => t.row === pick);
  const lines = [...tokenText(model, t), ...waitLines(model, pick)];
  flowCard.replaceChildren(el('b', { textContent: rowLabel(model, pick) }), el('code', { textContent: model.instructions[t.instr] }), ...lines.map((textContent) => el('p', { textContent })));
  // beside the instruction, where the card covers the fewest of the ones that it names
  const { width, height } = flowCard.getBoundingClientRect();
  const seen = [own, ...host.querySelectorAll('.is-picked')].map((g) => g.getBoundingClientRect());
  const fit = (v, size, room) => Math.max(8, Math.min(v, room - size - 8));
  const places = [[box.right + 10, box.top - 8], [box.right + 10, box.bottom - height + 8], [box.left, box.bottom + 8], [box.left, box.top - height - 8], [box.left - width - 10, box.top - 8]].map(([x, y]) => [fit(x, width, innerWidth), fit(y, height, innerHeight)]);
  const covers = ([x, y]) => seen.filter((r) => r.right > x && r.left < x + width && r.bottom > y && r.top < y + height).length;
  const [x, y] = places.reduce((a, b) => (covers(b) < covers(a) ? b : a));
  Object.assign(flowCard.style, { left: `${x}px`, top: `${y}px` });
}

let flowTimer = null;
const speed = document.getElementById('flow-speed');
const speedOut = document.getElementById('flow-speed-value');
function stopFlow() {
  if (flowTimer) clearInterval(flowTimer);
  flowTimer = null;
  const b = document.getElementById('flow-play');
  if (b) b.textContent = 'Play';
}
function startFlowTimer() {
  flowTimer = setInterval(() => {
    const next = +document.getElementById('flow-cycle').value + 1;
    if (next > flowCycleMax) return stopFlow();
    // the motion ends before the next cycle comes
    setFlowCycle(currentFlowModel, next, { ...GLIDE, duration: Math.min(GLIDE.duration, 800 / +speed.value) });
  }, 1000 / +speed.value);
}
function toggleFlowPlay() {
  const b = document.getElementById('flow-play');
  if (flowTimer) return stopFlow();
  b.textContent = 'Pause';
  const slider = document.getElementById('flow-cycle');
  if (+slider.value >= flowCycleMax) slider.value = 0;
  startFlowTimer();
}
speed.addEventListener('input', () => {
  speedOut.textContent = `${speed.value} cycles/s`;
  speed.setAttribute('aria-valuetext', `${speed.value} cycles per second`);
  if (flowTimer) {
    // a new rate applies now, not after the old interval's next tick
    clearInterval(flowTimer);
    startFlowTimer();
  }
});

// The same numbers as text, for keyboard and screen reader users.
function table(host, head, body) {
  host.textContent = '';
  const t = document.createElement('table');
  const addRow = (cells, header, firstIsRowHeader) => {
    const tr = t.insertRow();
    cells.forEach((text, i) => {
      const cell = document.createElement(i === 0 && firstIsRowHeader ? 'th' : header);
      if (cell.tagName === 'TH') cell.scope = firstIsRowHeader && i === 0 ? 'row' : 'col';
      cell.textContent = text;
      tr.append(cell);
    });
  };
  addRow(head, 'th', false);
  body.forEach((cells) => addRow(cells, 'td', true));
  host.append(t);
}

function renderTables(model) {
  table(
    document.getElementById('timeline-table'),
    [model.analysis.block ? 'Run' : 'Iteration', 'Instr', 'Asm', 'Dispatched', 'Ready', 'Issued', 'Executed', 'Retired'],
    model.rows.map((r) => [r.iter, r.instr, model.instructions[r.instr], r.dispatched, r.ready, r.issued, r.executed, r.retired])
  );
  table(
    document.getElementById('heatmap-table'),
    ['Instruction', ...model.resources.map((_r, u) => unitRef(model, u))],
    model.matrix.map((row, i) => [rowName(model, i), ...row.map((v) => v.toFixed(2))])
  );
}

// A table value: the platform's own form, or "unknown" when absent.
function showVal(v) {
  return v === null || v === undefined || v === '' || v === '-' ? 'unknown' : String(v);
}

// A difference cell: llvm-mca minus simdref, rounded for display.
function diffVal(d) {
  return d === null ? 'unknown' : String(Math.round(d * 1000) / 1000);
}

// The validation view: llvm-mca's latency, throughput and uops beside the
// simdref value and the difference, plus the loop summary. undefined is
// the loading state, null means the data is unavailable.
function renderValidation(ann) {
  const summary = document.getElementById('validation-summary');
  const host = document.getElementById('validation-table');
  if (ann === undefined) {
    summary.textContent = 'Loading simdref rows…';
    host.textContent = '';
    return;
  }
  if (ann === null) {
    summary.textContent = 'simdref data unavailable';
    host.textContent = '';
    return;
  }
  const s = ann.summary;
  const word = (n) => (n === 1 ? 'line' : 'lines');
  summary.textContent =
    `${s.within1} ${word(s.within1)} within 1 cycle, ${s.noMeasured} ${word(s.noMeasured)} with no measured row, ` +
    `of ${s.total} instruction lines. Differences are llvm-mca minus simdref, a table of measured instructions.`;
  table(
    host,
    [
      'Instruction',
      'llvm-mca latency',
      'simdref latency',
      'Δ latency',
      'llvm-mca throughput',
      'simdref throughput',
      'Δ throughput',
      'llvm-mca uops',
      'simdref uops',
      'Δ uops',
      'ports',
      'source',
      'kind',
    ],
    ann.rows.map((r) => [
      r.instruction,
      showVal(r.mca.latency),
      r.ref ? showVal(r.ref.latency) : 'unknown',
      diffVal(r.diff.latency),
      showVal(r.mca.rthroughput),
      r.ref ? showVal(r.ref.rthroughput) : 'unknown',
      diffVal(r.diff.rthroughput),
      showVal(r.mca.uops),
      r.ref ? showVal(r.ref.uops) : 'unknown',
      diffVal(r.diff.uops),
      r.ref ? showVal(r.ref.ports) : 'unknown',
      r.ref ? showVal(r.ref.source) : 'unknown',
      r.ref ? r.ref.kind : 'unknown',
    ])
  );
}

// Resolve the simdref rows for the run, then fill the
// validation view. A lookup failure shows "simdref data unavailable" and
// the page keeps working.
let simdrefGen = 0;
function renderSimdref(model, json) {
  const gen = ++simdrefGen;
  const check = document.getElementById('model-check');
  renderValidation(undefined);
  // only a warning is a part of the short answer
  const say = (text) => {
    check.textContent = text;
    const fold = document.getElementById('evidence-fold');
    if (text.startsWith(WRONG)) fold.before(check);
    else fold.append(check);
  };
  say('Checking the instruction values against simdref.');
  (async () => {
    const rt = await loadRuntime();
    if (gen !== simdrefGen) return;
    if (!rt.ok) throw new Error(rt.reason);
    const coreKey = coreKeyFor(rt.cores, json?.TargetInfo?.CPUName);
    const triple = json?.SimulationParameters?.['-mtriple'] ?? cpu.selectedOptions[0]?.dataset.triple;
    const keys = await resolveKeys(model.instructions, archOf(triple));
    if (!keys) throw new Error('simdref lookup failed');
    const records = await loadRecords(rt.data, keys);
    if (gen !== simdrefGen) return;
    const ann = buildAnnotations(model, json, keys, records, coreKey);
    renderValidation(ann);
    say(modelCheck(ann, model));
    document.getElementById('instructions').replaceChildren(renderInstructions(model.analysis, model, ann));
  })().catch(() => {
    if (gen !== simdrefGen) return;
    renderValidation(null);
    say('The check of the instruction values is not possible: simdref data unavailable.');
  });
}

if (flowAlone) openAlone();
