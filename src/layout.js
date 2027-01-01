// The panes of a wide window, as in Compiler Explorer. A tree of rows and columns has a group of
// tabs at each leaf, and it gives each pane a place in percent of the dock. No pane moves in the
// document, so the editor keeps its focus and its undo history. A narrow window has one column.
import { el } from './answer.js';

const LAYOUT_KEY = 'simd-labs-dock';
const EDGE = 20; // px on each side of the edge of the dock that take a pane along the full side
const LEAST = 120; // px that a splitter leaves to a pane
const PULL = 40; // px that the user pulls the lower edge of a pane up before another pane opens below it
const ALL = [0, 0, 100, 100]; // x, y, width and height in percent of the dock
const SIDES = ['left', 'right', 'above', 'below'];

const group = (size, ...tabs) => ({ size, tabs, active: tabs[0] });
const split = (dir, size, ...kids) => ({ dir, size, kids });
// the first layout: the editor, and one result at a time beside it
const RARE = ['validation-panel', 'heatmap-panel', 'tables-panel']; // closed at first
const start = () => {
  const editor = innerWidth < 1200 ? 26 : 34; // a narrow window needs the width for the CPU flow
  return split('row', 1, group(editor, 'run-form'), group(100 - editor, 'answer', 'compare', 'flow-panel', 'timeline-panel', 'instructions-panel', 'scope', ...RARE));
};

export const groupsOf = (n) => (n.tabs ? [n] : n.kids.flatMap(groupsOf));
const groupOf = (tree, id) => groupsOf(tree).find((g) => g.tabs.includes(id));
// No empty group and no split with one part. A row in a row stays: when a pane leaves its side of
// another one, that one gets its old size back.
function tidy(n) {
  if (n.tabs) return n.tabs.length ? n : null;
  const kids = n.kids.map(tidy).filter(Boolean);
  if (kids.length < 2) return kids.length ? { ...kids[0], size: n.size } : null;
  return { ...n, kids };
}
// Gives the tree with a pane at another place: at one of SIDES of a node, where it gets a group of
// its own, or in the tabs of a group, in front of the tab `before`.
export function movePane(tree, id, node, side, before) {
  const from = groupOf(tree, id);
  from.tabs = from.tabs.filter((t) => t !== id);
  if (from.active === id) from.active = from.tabs[0];
  if (side === 'tabs') {
    node.tabs.splice(before ? node.tabs.indexOf(before) : node.tabs.length, 0, id);
    node.active = id;
    return tidy(tree);
  }
  // the split takes the place of the node
  const old = { ...node, size: node === tree ? 2 : 1 };
  const kids = side === 'left' || side === 'above' ? [group(1, id), old] : [old, group(1, id)];
  const both = split(side === 'left' || side === 'right' ? 'row' : 'col', node.size, ...kids);
  const swap = (n) => (n === node ? both : n.tabs ? n : { ...n, kids: n.kids.map(swap) });
  return tidy(swap(tree));
}
// a stored tree is good when it has each pane one time
export function isLayout(n, ids) {
  const ok = (k) => Number.isFinite(k.size) && k.size > 0 && (k.tabs ? k.tabs.includes(k.active) : ['row', 'col'].includes(k.dir) && k.kids.length > 1 && k.kids.every(ok));
  return ok(n) && groupsOf(n).flatMap((g) => g.tabs).sort().join() === [...ids].sort().join();
}

// onMode runs when the window changes between panes and one column, onWindow opens the window of the CPU flow
export function initLayout(onMode, onWindow) {
  const get = (id) => document.getElementById(id);
  const dock = get('dock');
  const bars = get('dock-bars');
  const mark = el('div', { className: 'drop-mark', hidden: true });
  const panes = new Map([...document.querySelectorAll('[data-pane]')].map((p) => [p.id, p]));
  const nameOf = (id) => panes.get(id).dataset.pane;
  let tree = start();
  let closed = new Set(RARE);
  let full = null; // the pane that has the full dock
  try {
    const kept = JSON.parse(localStorage.getItem(LAYOUT_KEY));
    if (isLayout(kept.tree, panes.keys())) [tree, closed] = [kept.tree, new Set(kept.closed)];
  } catch {
    /* nothing kept, or no layout: the panes start in their first places */
  }
  if (flowAlone) [tree, closed] = [group(1, 'flow-panel'), new Set()];
  function save() {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify({ tree, closed: [...closed] }));
    } catch {
      /* storage blocked: the layout lasts for this page only */
    }
  }

  const tabsOf = (g) => g.tabs.filter((id) => !closed.has(id) && !panes.get(id).hidden);
  const activeOf = (g) => (g && tabsOf(g).includes(g.active) ? g.active : g && tabsOf(g)[0]);
  const live = (n) => (n.tabs ? tabsOf(n).length > 0 : n.kids.some(live));

  let boxes = new Map(); // node: its place
  let tabBars = new Map(); // group: its frame with the tab bar, in front of its pane for the Tab key
  let splitters = new Map(); // node: the splitter before it
  let edges = new Map(); // group: its lower edge at the end of the dock, if it has another tab
  const setBox = (e, box) => ['--x', '--y', '--w', '--h'].forEach((k, i) => e.style.setProperty(k, box[i]));
  // made one time for each draw, because a splitter that moves must stay in the document
  function part(map, n, make) {
    if (!map.has(n)) map.set(n, make());
    return map.get(n);
  }
  function place(n, box) {
    boxes.set(n, box);
    if (n.tabs) {
      const frame = part(tabBars, n, () => tabBar(n));
      if (!frame.isConnected) panes.get(activeOf(n)).before(frame);
      setBox(frame, box);
      for (const id of tabsOf(n)) setBox(panes.get(id), box);
      if (full || tabsOf(n).length < 2 || box[1] + box[3] < 99.9) return; // a pane above another one has a splitter there
      const bar = part(edges, n, () => edge(n));
      if (!bar.isConnected) bars.append(bar);
      setBox(bar, [box[0], box[1] + box[3], box[2], 0]);
      return;
    }
    const kids = n.kids.filter(live);
    const sum = kids.reduce((s, k) => s + k.size, 0);
    const [x, y, w, h] = box;
    let at = 0;
    kids.forEach((k, i) => {
      const share = k.size / sum;
      const own = n.dir === 'row' ? [x + w * at, y, w * share, h] : [x, y + h * at, w, h * share];
      at += share;
      place(k, own);
      if (!i) return;
      const bar = part(splitters, k, () => splitter(kids[i - 1], k, n.dir));
      if (!bar.isConnected) bars.append(bar);
      setBox(bar, own);
    });
  }

  // `next` is the pane whose tab gets the focus when the control that had it goes away
  function draw(next) {
    const had = document.activeElement;
    boxes = new Map();
    for (const frame of tabBars.values()) frame.remove();
    tabBars = new Map();
    splitters = new Map();
    edges = new Map();
    bars.replaceChildren(mark);
    if (full && !tabsOf(groupOf(tree, full)).includes(full)) full = null;
    if (full) place(groupOf(tree, full), ALL);
    else if (live(tree)) place(tree, ALL);
    const shown = [...boxes.keys()].filter((n) => n.tabs).map(activeOf);
    for (const [id, p] of panes) {
      p.classList.toggle('is-off', !shown.includes(id));
      const box = get(`shown-${id}`);
      box.checked = !closed.has(id);
      box.parentElement.hidden = p.hidden;
    }
    if (!had.isConnected || had.closest('.is-off')) ((!had.isConnected && get(had.id)) || get(`tab-${next}`) || get('layout-toggle')).focus();
  }
  function changed(next) {
    draw(next);
    save();
  }
  function show(id) {
    closed.delete(id);
    groupOf(tree, id).active = id;
    if (full) full = id;
    changed(id);
  }
  function close(id) {
    closed.add(id);
    changed(activeOf(groupOf(tree, id)));
  }
  function move(id, ...to) {
    tree = movePane(tree, id, ...to);
    changed(id);
  }

  function splitter(a, b, dir) {
    const row = dir === 'row';
    const bar = el('div', { className: `splitter is-${dir}`, role: 'separator', tabIndex: 0, ariaOrientation: row ? 'vertical' : 'horizontal', ariaLabel: `Size of ${groupsOf(a).filter(live).map((g) => nameOf(activeOf(g))).join(', ')}` });
    const now = () => a.size / (a.size + b.size);
    const span = () => {
      const r = bars.getBoundingClientRect();
      const [p, q] = [boxes.get(a), boxes.get(b)];
      return row ? [r.x + (r.width * p[0]) / 100, (r.width * (p[2] + q[2])) / 100] : [r.y + (r.height * p[1]) / 100, (r.height * (p[3] + q[3])) / 100];
    };
    const most = () => 1 - Math.min(0.5, LEAST / span()[1]);
    const to = (share) => {
      const sum = a.size + b.size;
      a.size = sum * Math.max(1 - most(), Math.min(most(), share));
      b.size = sum - a.size;
      bar.ariaValueNow = Math.round(now() * 100);
      place(tree, ALL);
      save();
    };
    bar.ariaValueNow = Math.round(now() * 100);
    // The player comes and goes with the CPU flow and moves the lower edge, so the pointer can be below that
    // edge when this drag starts. It must be above the edge first, or the pane would open and close again.
    let above = false;
    const joins = !row && a.tabs && b.tabs;
    const isAbove = (e) => e.clientY < span()[0] + span()[1] - PULL / 2;
    bar.ongotpointercapture = (e) => (above = isAbove(e));
    bar.onpointerdown = (e) => !e.button && bar.setPointerCapture(e.pointerId);
    bar.onpointermove = (e) => {
      if (!bar.hasPointerCapture(e.pointerId)) return;
      if (joins) {
        if (above && !isAbove(e)) return join(a, b)?.setPointerCapture(e.pointerId);
        above = isAbove(e);
      }
      const [from, length] = span();
      to(((row ? e.clientX : e.clientY) - from) / length);
    };
    bar.onkeydown = (e) => {
      const step = { [row ? 'ArrowLeft' : 'ArrowUp']: -0.03, [row ? 'ArrowRight' : 'ArrowDown']: 0.03 }[e.key];
      if (!step) return;
      e.preventDefault();
      if (joins && step > 0 && now() > most() - 1e-9) return join(a, b)?.focus();
      to(now() + step);
    };
    return bar;
  }

  // The lower edge of a group: a drag up opens the next tab below it. A drag down to the edge puts it back.
  function edge(g) {
    const [on, ids] = [activeOf(g), tabsOf(g)];
    const next = ids[(ids.indexOf(on) + 1) % ids.length];
    const bar = el('div', { className: 'splitter is-col is-edge', role: 'separator', tabIndex: 0, ariaOrientation: 'horizontal', ariaValueNow: 100, ariaLabel: `Open ${nameOf(next)} below ${nameOf(on)}` });
    const open = () => {
      move(next, g, 'below');
      return splitters.get(groupOf(tree, next));
    };
    let lowest; // of the pointer in this drag
    bar.ongotpointercapture = (e) => (lowest = e.clientY);
    bar.onpointerdown = (e) => !e.button && bar.setPointerCapture(e.pointerId);
    bar.onpointermove = (e) => {
      if (!bar.hasPointerCapture(e.pointerId)) return;
      lowest = Math.max(lowest, e.clientY);
      if (e.clientY > lowest - PULL) return;
      const splitter = open();
      splitter.setPointerCapture(e.pointerId);
      splitter.onpointermove(e);
    };
    bar.onkeydown = (e) => {
      if (e.key !== 'ArrowUp') return;
      e.preventDefault();
      open().focus();
    };
    return bar;
  }
  // the tabs of `b` go into `a`, in the order of the page
  function join(a, b) {
    const on = activeOf(a);
    const at = [...panes.keys()];
    for (const id of [...b.tabs]) tree = movePane(tree, id, a, 'tabs', a.tabs.find((t) => at.indexOf(t) > at.indexOf(id)));
    show(on);
    return edges.get(groupOf(tree, on));
  }

  function tabBar(g) {
    const on = activeOf(g);
    const ids = tabsOf(g);
    const tabs = ids.map((id, i) => {
      const tab = el('button', { id: `tab-${id}`, className: 'tab', type: 'button', role: 'tab', title: nameOf(id), ariaSelected: String(id === on), tabIndex: id === on ? 0 : -1, onclick: () => show(id), onpointerdown: (e) => drag(e, id) }, nameOf(id));
      tab.setAttribute('aria-controls', id);
      tab.onkeydown = (e) => {
        const next = ids.at((i + ({ ArrowLeft: -1, ArrowRight: 1 }[e.key] ?? 0)) % ids.length);
        if (next === id) return;
        show(next);
        get(`tab-${next}`).focus();
      };
      return tab;
    });
    // moves without a drag, for the keyboard and for one tap
    const item = (text, ...to) => el('button', { type: 'button', onclick: () => move(on, ...to) }, text);
    const menu = el('div', { popover: 'auto', className: 'menu', ariaLabel: `Move ${nameOf(on)}` },
      ...(ids.length > 1 ? SIDES.map((s) => item(`Split: ${s}`, g, s)) : []),
      ...groupsOf(tree).filter((o) => o !== g && live(o)).map((o) => item(`Into the tabs of ${nameOf(activeOf(o))}`, o, 'tabs')),
      ...SIDES.map((s) => item(`Full side: ${s}`, tree, s)));
    menu.firstChild.autofocus = true;
    const button = (what, text, name, onclick) => el('button', { id: `${what}-${on}`, className: 'pane-btn', type: 'button', title: name, ariaLabel: `${name}: ${nameOf(on)}`, onclick }, text);
    const opener = button('move', '\u22EF', 'Move');
    opener.popoverTargetElement = menu;
    return el('div', { className: 'pane-frame' }, el('div', { className: 'pane-bar' },
      el('div', { className: 'tabs', role: 'tablist' }, ...tabs),
      ...(full ? [] : [opener, menu]),
      ...(on === 'flow-panel' ? [button('window', '\u2197', 'New window', onWindow)] : []),
      button('full', full ? '\u2750' : '\u2610', full ? 'Restore' : 'Maximize', () => {
        full = full ? null : on;
        draw();
      }),
      button('close', '\u2715', 'Close', () => close(on))));
  }

  // the place for a pane that the user drops at a point of the window, or null
  function target(id, px, py) {
    const r = bars.getBoundingClientRect();
    const near = (x, y, w, h) => [['left', x], ['right', w - x], ['above', y], ['below', h - y]].reduce((a, b) => (b[1] < a[1] ? b : a));
    const cut = ([x, y, w, h], side, share) => ({ left: [x, y, w * share, h], right: [x + w * (1 - share), y, w * share, h], above: [x, y, w, h * share], below: [x, y + h * (1 - share), w, h * share] })[side];
    const [edge, far] = near(px - r.x, py - r.y, r.width, r.height);
    if (far < -EDGE) return null;
    const [x, y] = [((px - r.x) / r.width) * 100, ((py - r.y) / r.height) * 100];
    const [node, box] = [...boxes].find(([n, b]) => n.tabs && x >= b[0] && x <= b[0] + b[2] && y >= b[1] && y <= b[1] + b[3]) ?? [];
    const onTabs = node && py < tabBars.get(node).firstChild.getBoundingClientRect().bottom;
    if (!node || (far < EDGE && !onTabs)) return { node: tree, side: edge, box: cut(ALL, edge, 1 / 3) };
    const own = node.tabs.includes(id);
    if (onTabs) {
      const before = tabsOf(node).find((t) => {
        const b = get(`tab-${t}`).getBoundingClientRect();
        return px < b.x + b.width / 2;
      });
      return before === id ? null : { node, side: 'tabs', before, box };
    }
    const [side, share] = near((x - box[0]) / box[2], (y - box[1]) / box[3], 1, 1);
    if (own && (share > 0.3 || tabsOf(node).length === 1)) return null;
    return share > 0.3 ? { node, side: 'tabs', box } : { node, side, box: cut(box, side, 0.5) };
  }
  function drag(down, id) {
    if (down.button || full) return;
    const stop = new AbortController();
    const on = (type, f) => document.addEventListener(type, f, { signal: stop.signal });
    const at = (e) => (document.body.classList.contains('is-dragging') ? target(id, e.clientX, e.clientY) : null);
    const end = () => {
      stop.abort();
      mark.hidden = true;
      document.body.classList.remove('is-dragging');
    };
    down.target.setPointerCapture(down.pointerId);
    on('pointermove', (e) => {
      if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) > 6) document.body.classList.add('is-dragging');
      const drop = at(e);
      mark.hidden = !drop;
      if (drop) setBox(mark, drop.box);
    });
    on('pointerup', (e) => {
      const drop = at(e);
      end();
      if (drop) move(id, drop.node, drop.side, drop.before);
    });
    on('pointercancel', end);
    on('keydown', (e) => e.key === 'Escape' && end());
  }

  get('layout-menu').prepend(...[...panes.keys()].map((id) => el('label', {}, el('input', { type: 'checkbox', id: `shown-${id}`, onchange: (e) => (e.target.checked ? show(id) : close(id)) }), ` ${nameOf(id)}`)));
  get('layout-reset').onclick = () => {
    [tree, closed, full] = [start(), new Set(RARE), null];
    draw();
    try {
      localStorage.removeItem(LAYOUT_KEY);
    } catch {
      /* storage blocked: nothing is kept */
    }
  };

  const out = get('out');
  const [notice, footer] = ['.local-notice', 'footer'].map((s) => document.querySelector(s));
  function setMode() {
    const on = dockQuery.matches;
    document.documentElement.classList.toggle('docked', on);
    for (const p of panes.values()) {
      if (on) Object.assign(p, { role: 'tabpanel', tabIndex: 0 });
      else ['role', 'tabindex'].forEach((a) => p.removeAttribute(a));
    }
    const above = [get('error'), get('empty')];
    if (on) {
      dock.before(...above);
      dock.after(get('cycle-bar'), footer);
      footer.prepend(notice);
    } else {
      out.before(...above);
      out.after(footer);
      document.body.prepend(notice);
      get('flow-panel').before(get('cycle-bar'));
    }
    onMode(on);
  }
  dockQuery.addEventListener('change', setMode);
  draw();
  setMode();
  return { draw, show };
}
