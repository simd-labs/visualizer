// The tree of the panes: random moves keep each pane one time and put it where the drop says.
import test from 'node:test';
import assert from 'node:assert/strict';
import { groupsOf, isLayout, movePane } from '../src/layout.js';

const ids = [...'abcdefgh'];
const first = () => ({ dir: 'row', size: 1, kids: [{ size: 1, tabs: ['a'], active: 'a' }, { dir: 'col', size: 3, kids: [{ size: 2, tabs: ['b', 'c', 'd'], active: 'c' }, { size: 5, tabs: ['e', 'f', 'g', 'h'], active: 'e' }] }] });
// node: [x, y, right, bottom] in a square of 1
function places(n, box = [0, 0, 1, 1], all = new Map()) {
  all.set(n, box);
  const sum = n.kids?.reduce((s, k) => s + k.size, 0);
  let at = 0;
  for (const k of n.kids ?? []) {
    const own = [...box];
    const i = n.dir === 'row' ? 0 : 1;
    own[i] = box[i] + ((box[i + 2] - box[i]) * at) / sum;
    own[i + 2] = box[i] + ((box[i + 2] - box[i]) * (at + k.size)) / sum;
    places(k, own, all);
    at += k.size;
  }
  return all;
}
// pane: its box
const placesOf = (tree) => Object.fromEntries([...places(tree)].flatMap(([n, box]) => (n.tabs ?? []).map((t) => [t, box])));
const near = (a, b, what) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-9, `${what}: ${a} is not ${b}`));

test('4000 random moves: each pane stays, a new group takes its side of the old place, and the way back restores it', () => {
  let seed = 7;
  const pick = (list) => list[(seed = (seed * 48271) % 2147483647) % list.length];
  let tree = first();
  const seen = { left: 0, right: 0, above: 0, below: 0, tabs: 0 };
  for (let i = 0; i < 4000; i++) {
    const id = pick(ids);
    const from = groupsOf(tree).find((g) => g.tabs.includes(id));
    const side = pick(Object.keys(seen));
    const node = pick(side === 'tabs' ? groupsOf(tree) : [...places(tree).keys()]);
    if (node === from && from.tabs.length === 1) continue;
    const others = from.tabs.length > 1; // then no other pane gets more room
    const [old, was] = [places(tree).get(node), placesOf(tree)];
    const stay = groupsOf(node).flatMap((g) => g.tabs).filter((t) => t !== id);
    const part = node === tree ? 1 / 3 : 1 / 2; // a third of the window, or half of a pane
    const before = side === 'tabs' ? pick([undefined, ...node.tabs.filter((t) => t !== id)]) : undefined;
    tree = movePane(tree, id, node, side, before);
    assert.ok(isLayout(tree, ids), JSON.stringify(tree));
    const now = places(tree);
    const group = groupsOf(tree).find((g) => g.tabs.includes(id));
    assert.equal(group.active, id);
    seen[side]++;
    if (side === 'tabs') {
      assert.equal(group.tabs[group.tabs.indexOf(id) + 1], before);
      continue;
    }
    assert.deepEqual(group.tabs, [id]);
    if (!others) continue;
    // the new group and the rest fill the old place, and the new group is at its side
    const rest = groupsOf(tree).filter((g) => stay.includes(g.tabs[0])).map((g) => now.get(g));
    const bounds = [0, 1, 2, 3].map((k) => Math[k < 2 ? 'min' : 'max'](...rest.map((b) => b[k])));
    const [own, k] = [now.get(group), side === 'left' || side === 'right' ? 0 : 1];
    const [low, high] = side === 'left' || side === 'above' ? [own, bounds] : [bounds, own];
    assert.ok(Math.abs(low[k + 2] - high[k]) < 1e-9, `${side}: ${own} and ${bounds}`);
    near([Math.min(own[0], bounds[0]), Math.min(own[1], bounds[1]), Math.max(own[2], bounds[2]), Math.max(own[3], bounds[3])], old, side);
    near([(own[k + 2] - own[k]) / (old[k + 2] - old[k])], [part], 'share');
    // back in its tabs, each pane has the place that it had before
    const back = structuredClone(tree);
    const home = groupsOf(back).find((g) => g.tabs.includes(from.tabs[0]));
    const after = placesOf(movePane(back, id, home, 'tabs'));
    for (const [t, box] of Object.entries(was)) near(after[t], box, `${t} after ${side} and back`);
  }
  for (const [side, n] of Object.entries(seen)) assert.ok(n > 300, `${side}: ${n} moves`);
});

test('a stored tree with a fault is no layout', () => {
  assert.equal(isLayout(first(), ids), true);
  const faults = {
    'a pane two times': (t) => t.kids[0].tabs.push('b'),
    'a pane is missing': (t) => t.kids[1].kids[0].tabs.pop(),
    'an unknown pane': (t) => (t.kids[0].tabs[0] = t.kids[0].active = 'x'),
    'no active tab': (t) => (t.kids[0].active = 'b'),
    'size 0': (t) => (t.kids[0].size = 0),
    'a size that is text': (t) => (t.kids[0].size = '1'),
    'no size': (t) => delete t.kids[1].size,
    'an unknown direction': (t) => (t.dir = 'x'),
    'a split with one part': (t) => (t.kids = [t.kids[1], { dir: 'row', size: 1, kids: [t.kids[0]] }]),
  };
  for (const [name, fault] of Object.entries(faults)) {
    const t = first();
    fault(t);
    assert.equal(isLayout(t, ids), false, name);
  }
});
