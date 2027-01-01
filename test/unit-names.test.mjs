// Every execution resource in a fixture gets a vendor-style name from
// src/unit-names.json, not the fallback; families with no fixture are skipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { lookup } from '../src/unit-names.js';
import { run } from '../wasm/run.mjs';

const names = JSON.parse(readFileSync(new URL('../src/unit-names.json', import.meta.url), 'utf8'));
const dir = new URL('fixtures/', import.meta.url);
const fixtures = readdirSync(dir)
  .filter((f) => f.endsWith('.json') && f !== 'malformed.json') // malformed.json is invalid on purpose
  .map((f) => [f, JSON.parse(readFileSync(new URL(f, dir), 'utf8'))])
  .filter(([, j]) => Array.isArray(j?.TargetInfo?.Resources));

for (const family of names.meta.families.filter((f) => f !== 'generic')) {
  const cpus = new Set(names.rules.filter((r) => r.family === family).flatMap((r) => r.cpus));
  const mine = fixtures.filter(([, j]) => cpus.has(j.TargetInfo.CPUName));
  test(`${family}: every fixture resource has a vendor name`, { skip: mine.length === 0 && 'no fixture for this family' }, () => {
    for (const [file, j] of mine) {
      for (const r of j.TargetInfo.Resources) {
        const u = lookup(j.TargetInfo.CPUName, r);
        assert.equal(u.fallback, false, `${file}: ${JSON.stringify(r)} fell back to "${u.name}"`);
        assert.ok(u.name && !u.name.includes(r.split('.')[0]), `${file}: ${JSON.stringify(r)} shows its raw name`);
      }
    }
  });
}

// The role of a port is what the model runs there, whatever number the vendor gives the port.
function checkRoles(cpu, nameOf) {
  for (const [asm, role] of [['movq (%rsi), %rax', 'Load'], ['movq %rax, (%rsi)', 'Store'], ['addq %rax, %rbx', 'arithmetic logic unit']]) {
    const { TargetInfo, CodeRegions: [region] } = JSON.parse(run(asm, ['-mtriple=x86_64-unknown-linux-gnu', `-mcpu=${cpu}`, '-iterations=100', '-json']).stdout);
    const used = new Set(region.ResourcePressureView.ResourcePressureInfo.filter((e) => e.InstructionIndex === 0).map((e) => TargetInfo.Resources[e.ResourceIndex]));
    assert.ok(used.size > 1, `${cpu}: ${asm} uses more than one port`);
    const named = TargetInfo.Resources.filter((r) => nameOf(cpu, r).role.includes(role));
    assert.deepEqual(named, TargetInfo.Resources.filter((r) => used.has(r)), `${cpu}: the ports with the role ${role}`);
  }
}
for (const cpu of ['skylake', 'icelake-server', 'alderlake', 'sapphirerapids']) {
  test(`${cpu}: the role of each port is what the model runs there`, () => checkRoles(cpu, lookup));
}
test('the role check fails when two ports change places (planted defect)', () => {
  const swapped = (cpu, r) => lookup(cpu, r.endsWith('10') ? r.replace('10', '11') : r.replace('11', '10'));
  assert.throws(() => checkRoles('alderlake', swapped), /the ports with the role/);
});

test('the fixtures cover the four families the page tests run', () => {
  const cpus = new Set(fixtures.map(([, j]) => j.TargetInfo.CPUName));
  assert.deepEqual([...cpus].sort(), ['cortex-a55', 'neoverse-v2', 'skylake', 'znver4']);
});

test('the sub-label in a display never repeats the title', () => {
  for (const r of names.rules) {
    const m = r.display.match(/^(.*?)\s*\((.*)\)$/);
    if (!m) continue;
    assert.notEqual(m[2].trim().toLowerCase(), m[1].trim().toLowerCase(), `${r.label}: sub-label repeats the title in ${JSON.stringify(r.display)}`);
  }
});

test('the sub-label in a display never names a second unit kind', () => {
  // Bug class: "Vector command queue (vector retire queue)" titled the flow's
  // unit "Vector command queue" while its sub-label described a different unit.
  // Mechanically: when both the title and its parenthesised sub-label carry a
  // queue-like two-word phrase, the adjective before "queue" must match. Other
  // sub-labels that expand the title into prose ("Memory (LSU: load/store
  // unit)", "Divider (in-pipe)") are descriptive and out of scope here.
  for (const r of names.rules) {
    const m = r.display.match(/^(.*?)\s*\((.*)\)$/);
    if (!m) continue;
    const title = m[1].toLowerCase();
    const sub = m[2].toLowerCase();
    const adj = (s) => (s.match(/(\w+)\s+queue\b/) || [])[1];
    if (title.includes('queue') && sub.includes('queue')) {
      assert.equal(adj(sub), adj(title), `${r.label}: title and sub-label name different queue kinds in ${JSON.stringify(r.display)}`);
    }
  }
});

// The generated sub-label shows at most three short role words; more roles
// are "+N" at the end and the full list lives in the rule's tooltip text.
// Splits on both separators so a revert to the old " / "-joined long labels
// fails the count too (mutation check).
test('no generated sub-label shows more than three roles', () => {
  for (const r of names.rules.filter((r) => r.family.startsWith('probe-'))) {
    const m = r.display.match(/\(([^()]*)\)$/);
    if (!m || m[1] === 'unknown') continue;
    const shown = m[1].split(/, | \/ /);
    assert.ok(shown.length <= 3, `${r.label}: ${shown.length} visible roles in ${JSON.stringify(r.display)}`);
    const plus = / \+(\d+)$/.exec(shown[shown.length - 1]);
    if (plus) {
      assert.equal(shown.length, 3, `${r.label}: +N without three shown roles in ${JSON.stringify(r.display)}`);
      const all = r.full.split(' / ');
      assert.equal(all.length, 3 + +plus[1], `${r.label}: +${plus[1]} but full has ${all.length} roles`);
      assert.deepEqual(all.slice(0, 3), [...shown.slice(0, 2), shown[2].replace(/ \+\d+$/, '')], `${r.label}: full does not start with the shown roles`);
    } else {
      assert.equal(r.full, undefined, `${r.label}: a full list with nothing hidden`);
    }
  }
});

test('instances, groups and the fallback', () => {
  assert.equal(lookup('neoverse-v2', 'V2UnitL01.\x01').name, 'L1');
  assert.equal(lookup('znver4', 'Zn4FP45.\x00').name, 'FP4');
  assert.equal(lookup('znver4', 'Zn4Load.\x02').name, 'Load 2');
  assert.deepEqual(lookup('znver4', 'Zn4AGU01'), { name: 'AGU0/AGU1', role: '', display: 'AGU0/AGU1', cluster: 'mem', port: null, fallback: false });
  assert.equal(lookup('skylake', 'SKLPort0').display, 'Port 0 (arithmetic logic unit / vector arithmetic logic unit+FMA)');
  // an unknown name is humanized, never shown raw
  assert.deepEqual(lookup('znver4', 'ZN4Store0'), { name: 'Store 0', role: '', display: 'Store 0', cluster: 'mem', port: null, fallback: true });
  assert.equal(lookup('haswell', 'HWPort0').name, 'Port 0');
});

// A generic title ("Port 0", "Unit B", "Pipe A", a bare number) carries no
// information; the generated names keep such titles only when the parenthesised
// role follows. Display "Port 5 (ALU)" is fine, "Port 5" is not. A unit no
// probe touches shows "(unknown)" instead of a role.
const GENERIC_TITLE = [/^Port \d+$/, /^Port \d{2,}$/, /^P \d+$/, /^Unit [A-Z]\d*$/, /^[A-Z]?$/, /^Pipe [A-Z0-9]$/, /^\d+$/, /^.*Unit[A-Z]\d*$/, /^.*Port\d+$/, /^.*Pipe[A-Z0-9]?$/];

test('no display name is generic without a role or an unknown mark', () => {
  for (const r of names.rules) {
    if (r.label === 'fallback') continue;
    const m = r.display.match(/^(.*?)\s*\((.*)\)$/);
    const [title, role] = m ? [m[1], m[2]] : [r.display, ''];
    if (GENERIC_TITLE.some((g) => g.test(title))) {
      assert.ok(role, `${r.label}: ${JSON.stringify(r.display)} is a generic name with no role`);
    }
  }
});

// Bug class: the strip of the vendor prefix ate a part of the word, so SBDivider was "R" and C4GM7ALU0 was "LU 0".
test('a display name has each word of the unit in full', () => {
  const words = ['Divider', 'Multiplier', 'Load', 'Store', 'Branch', 'ALU', 'AGU', 'FPU', 'LSU'];
  const rules = names.rules.flatMap((r) => words.filter((w) => new RegExp(`${w}\\d?\\$$`).test(r.match)).map((w) => [r, w]));
  assert.ok(rules.length > 80, `only ${rules.length} rules end in one of the words`);
  for (const [r, w] of rules) assert.ok(r.display.split(' (')[0].toLowerCase().includes(w.toLowerCase()), `${r.label}: ${JSON.stringify(r.display)} names ${r.match}`);
});

// Every CPU the page offers: run one probe through stock llvm-mca and check
// that each resource in its JSON resolves to a table entry, never the humanize
// fallback. Mutation check: revert one generated rule's display to its raw
// name (no parens) and both this and the generic-title test fail.
// CPUs with the same resource list have the same sched model, so they show the same names.
test('every page CPU has an entry for every unit its probe JSON shows, the same for each CPU of a model and another for each unit', (t) => {
  const models = new Map();
  const cpus = JSON.parse(readFileSync(new URL('../cpus.json', import.meta.url), 'utf8'));
  const MCA = process.env.MCA || 'llvm-mca-23';
  const probe = {
    'x86_64-unknown-linux-gnu': 'addl %ecx, %eax\n',
    'aarch64-unknown-linux-gnu': 'add x0, x0, x0\n',
    'riscv64-unknown-linux-gnu': 'add a0, a0, a1\n',
  };
  for (const [triple, list] of Object.entries(cpus)) {
    for (const cpu of list) {
      const r = spawnSync(MCA, [`--mtriple=${triple}`, `-mcpu=${cpu}`, '-json', '-'], { input: probe[triple], encoding: 'utf8', maxBuffer: 64 << 20 });
      if (r.error?.code === 'ENOENT') return t.skip(`${MCA} not installed`);
      assert.equal(r.status, 0, `${triple}/${cpu}: ${MCA} failed: ${r.stderr?.slice(-200)}`);
      const j = JSON.parse(r.stdout);
      for (const raw of j.TargetInfo.Resources) {
        const u = lookup(cpu, raw);
        assert.equal(u.fallback, false, `${triple}/${cpu}: ${JSON.stringify(raw)} fell back to "${u.name}"`);
      }
      const model = j.TargetInfo.Resources.join('\n');
      const shown = j.TargetInfo.Resources.map((raw) => lookup(cpu, raw).display);
      const own = j.TargetInfo.Resources.map((raw) => lookup(cpu, raw).name);
      assert.deepEqual(own.filter((n, i) => own.indexOf(n) !== i), [], `${triple}/${cpu}: names of two units`);
      const first = models.get(model) ?? models.set(model, { cpu, shown }).get(model);
      assert.deepEqual(shown, first.shown, `${triple}/${cpu}: other names than ${first.cpu}, which has the same units`);
    }
  }
});
