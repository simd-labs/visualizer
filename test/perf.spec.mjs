// The tasks of a performance engineer, each from a new visit to the end
// state. Each task runs twice: on the page, where it must pass, and on a copy
// of the page with one planted defect, where it must fail.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { SIMDREF_ORIGIN } from '../src/simdref.js';

test.use({ storageState: { cookies: [], origins: [] }, viewport: { width: 1366, height: 768 } });

const oneAccumulator = `# 1 accumulator: 8 floats per iteration
loop:
  vmovups (%rsi,%rax,4), %ymm1
  vfmadd231ps (%rdi,%rax,4), %ymm1, %ymm0
  addq $8, %rax
  cmpq %rdx, %rax
  jne loop`;
const fourAccumulators = `# 4 accumulators: 32 floats per iteration
loop:
${[0, 1, 2, 3].map((i) => `  vmovups ${32 * i}(%rsi,%rax,4), %ymm${4 + i}`).join('\n')}
${[0, 1, 2, 3].map((i) => `  vfmadd231ps ${32 * i}(%rdi,%rax,4), %ymm${4 + i}, %ymm${i}`).join('\n')}
  addq $32, %rax
  cmpq %rdx, %rax
  jne loop`;
const withBranch = 'loop:\n  movl (%rdi,%rax,4), %ecx\n  testl %ecx, %ecx\n  jle skip\n  addl %ecx, %edx\nskip:\n  addq $1, %rax\n  cmpq %rsi, %rax\n  jne loop';
const withoutBranch = 'loop:\n  movl (%rdi,%rax,4), %ecx\n  imull %ecx, %edx\n  addq $1, %rax\n  cmpq %rsi, %rax\n  jne loop';
const shuffles = `loop:\n${[0, 1, 2, 3, 4].map((i) => `  vpermps %ymm15, %ymm14, %ymm${i}`).join('\n')}\n  decq %rcx\n  jne loop`;
const memorySum = 'loop:\n  movss (%rsi), %xmm0\n  addss %xmm15, %xmm0\n  movss %xmm0, (%rsi)\n  decq %rcx\n  jne loop';

const zeroIdiom = 'loop:\n  vxorps %xmm0, %xmm0, %xmm0\n  vcvtsi2sd %rax, %xmm0, %xmm0\n  vmulsd %xmm0, %xmm0, %xmm1\n  vmovsd %xmm1, (%rdi,%rax,8)\n  incq %rax\n  cmpq %rdx, %rax\n  jne loop';

// The modules of the simdref site with two measured rows, because the live site is not under test.
const measured = (tpLoop, latencyPairs) => ({ measurements: [{ uarch: 'ADL-P', sourceKind: 'measured', tpLoop, latencyPairs }] });
const rows = { 'x86:vfmadd231ps': measured('0.50', ['ymm0', 'ymm1'].map((start) => ({ start, target: 'ymm0', value: '4' }))), 'x86:vdivps': measured('5.00', []) };
const simdrefSite = {
  'data.js': `export const schemaCheck = () => null;
    export const fetchJson = async (name) => (name === 'cores.json' ? { 'ADL-P': { aliases: ['alderlake'] } } : {});
    export const loadEncodingsShard = async () => [];
    export const chunkPrefix = (name) => name;
    export const loadChunk = async () => (${JSON.stringify(rows)});`,
  'lines.js': "export const splitAsmLines = (text) => text.split('\\n');",
  'identity.js': `onmessage = ({ data: { type, seq, text } }) => postMessage(type === 'init' ? { type: 'ready' } : {
    type: 'result', seq, results: text.split('\\n').flatMap((line, i) => (line.startsWith('vfmadd231ps') || line.startsWith('vdivps') ? { n: i + 1, status: 'row', key: 'x86:' + line.split('\\t')[0] } : [])) });`,
};

async function openSimdref(page) {
  for (const [name, body] of Object.entries(simdrefSite)) {
    await page.route(`${SIMDREF_ORIGIN}/${name}`, (route) => route.fulfill({ contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body }));
  }
}

const ran = (page) => page.waitForFunction(() => document.querySelector('#run').textContent === 'Run' && !document.querySelector('#out').hidden);
async function run(page, asm, cpu = 'znver4') {
  await expect(page.locator('#run')).toBeEnabled({ timeout: 60000 });
  await page.locator('#cpu').selectOption(cpu);
  await page.locator('#asm').fill(asm);
  await page.locator('#run').click();
  await ran(page);
}
// brings the pane of an element to the front, and opens the details of the answer when the element is there
async function front(page, sel) {
  const at = page.locator(sel).first();
  const id = await at.evaluate((e) => e.closest('[data-pane]').id);
  await page.locator(`#tab-${id}`).click();
  if (await at.evaluate((e) => e.parentElement.closest('#evidence-fold:not([open])') === null)) return;
  await page.locator('#evidence-fold > summary').click();
  await expect(at).toBeVisible(); // the content comes one frame after the click
}
// the player comes with the CPU flow and takes some height, so the charts are drawn again
async function flowInFront(page) {
  await page.locator('#flow svg').evaluate((e) => (e.dataset.old = 1));
  await front(page, '#flow');
  await expect(page.locator('#flow svg[data-old]')).toHaveCount(0);
}
async function press(page, sel) {
  await front(page, sel);
  await page.locator(sel).click();
}
// the user says that one iteration of A and one of B do the same work
async function sameWork(page) {
  for (const v of ['A', 'B']) await page.getByLabel(`Elements per iteration of ${v}`).fill('1');
}
async function text(page, sel) {
  await front(page, sel);
  return (await page.locator(sel).innerText()).split('\n').join(' ');
}
async function cells(page, sel) {
  await front(page, sel);
  return page.locator(sel).evaluate((t) => [...t.rows].map((r) => [...r.cells].map((c) => c.innerText.trim())));
}
// the row of a table whose first cell starts with a name
const row = async (page, sel, name) => (await cells(page, sel)).find((r) => r[0].startsWith(name)) ?? [];
const atCycle = (page, cycle) => page.locator('#flow-cycle').fill(String(cycle));
// the place of each token on the page, by its label
const tokens = (page) => page.locator('.flow-token').evaluateAll((l) => Object.fromEntries(l.map((g) => { const r = g.querySelector('rect').getBoundingClientRect(); return [g.querySelector('text').textContent, [r.x, r.y]]; })));
// holds each animation of the flow at a time, or ends it
const freeze = (page, time) => page.evaluate((t) => { for (const a of document.querySelector('#flow').getAnimations({ subtree: true })) { if (t === 'end') a.finish(); else { a.pause(); a.currentTime = t; } } }, time);
const place = (page, sel) => page.locator(sel).evaluate((e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, w: r.width, h: r.height }; });
// drags the tab of a pane to a point of the window
async function dragTab(page, id, x, y, end = () => page.mouse.up()) {
  await page.locator(`#tab-${id}`).hover();
  await page.mouse.down();
  await page.mouse.move(x, y, { steps: 4 });
  await end();
}
// the panes in view and their places
const inView = (page) => page.locator('[data-pane]').evaluateAll((l) => Object.fromEntries(l.filter((e) => e.checkVisibility({ visibilityProperty: true })).map((e) => { const r = e.getBoundingClientRect(); return [e.id, [r.x, r.y, r.right, r.bottom].map(Math.round)]; })));
const order = (page) => page.locator('#out > :not(.pane-frame)').evaluateAll((l) => l.map((e) => e.id));
const usual = ['compare', 'answer', 'cycle-bar', 'flow-panel', 'instructions-panel', 'timeline-panel', 'scope', 'validation-panel', 'heatmap-panel', 'tables-panel'];
const onScreen = (page, sel) => page.locator(sel).evaluate((e) => { const r = e.getBoundingClientRect(); const p = (e.closest('.docked [data-pane]') ?? document.documentElement).getBoundingClientRect(); return r.top >= Math.max(0, p.top) && r.bottom <= Math.min(innerHeight, p.bottom); });

const tasks = {
  async 'T1 what limits the loop, by how much, and why'(page) {
    await run(page, oneAccumulator);
    const head = await text(page, '#headline');
    expect(head).toContain('4.00 cycles per iteration in the model');
    expect(head).toContain('Limit: dependency chain. Without it the loop still needs 1.00 cycles (execution units): at most 4.00 times faster.');
    expect(await cells(page, '.bounds')).toEqual([
      ['Dependency chain limit', '4.00', '', 'vfmadd231ps (line 4) 4 cycles, then the next iteration. Through YMM0.'],
      ['Execution units', '1.00', '', 'FP4 and FP5 share 2 cycles of work.'],
      ['Dispatch', '0.83', '', '5 micro-ops, 6 slots each cycle.'],
      ['This loop', '4.00', '', expect.stringContaining('after the warm-up')],
    ]);
    // the cause and the repair in words, and the tables only after a click
    expect(head).toContain('vfmadd231ps (line 4) waits for its own result from the iteration before: 4 cycles, through ymm0. What can help: If this adds up a total (a sum, a product, a minimum), unroll the loop at least 4 times,'.replace('. What', '.  What'));
    // no scroll
    for (const sel of ['#headline', '.bounds']) expect(await onScreen(page, sel), `${sel} on the first screen`).toBe(true);
    expect(await page.evaluate(() => scrollY)).toBe(0);
  },

  async 'T2 the chain: in the editor, in the table and in the timeline'(page) {
    await run(page, oneAccumulator);
    expect(await page.locator('#asm-gutter .is-limit').allTextContents()).toEqual(['4']);
    const rows = await cells(page, '.instructions');
    expect(rows.filter((r) => r[2]).map((r) => [r[0], r[2]])).toEqual([['Line', 'Slowest chain'], ['4', '4 cycles, YMM0 limit']]);
    await front(page, '#chain-key');
    await expect(page.locator('#chain-key')).toBeVisible();
    // each step goes from the issue of a multiply-add, 4 cycles right, down to the next one at its issue
    const m = await page.evaluate(() => {
      const table = [...document.querySelectorAll('#timeline-table tr')].slice(1).map((r) => [...r.cells].map((c) => c.textContent));
      const grid = [...document.querySelectorAll('#timeline line.grid')].map((l) => +l.getAttribute('x1'));
      const labels = [...document.querySelectorAll('#timeline text.row')].map((t) => t.textContent);
      return { d: document.querySelector('#timeline path.chain').getAttribute('d'), cell: (grid[1] - grid[0]) / 5, left: grid[0], labels,
        issued: table.filter((r) => r[2].startsWith('vfmadd231ps')).map((r) => +r[5]) };
    });
    const steps = m.d.split('M').slice(1).map((s) => s.split('H').join(' ').split('V').join(' ').split(' ').map(Number));
    expect(steps.length).toBe(m.issued.length - 1);
    steps.forEach(([x, y, right, down, end], i) => {
      expect((x - m.left) / m.cell).toBeCloseTo(m.issued[i], 6);
      expect((right - m.left) / m.cell).toBeCloseTo(m.issued[i] + 4, 6);
      expect((end - m.left) / m.cell).toBeCloseTo(m.issued[i + 1], 6);
      expect(down, 'the step ends in a lower row').toBeGreaterThan(y);
    });
  },

  async 'the answer says in words why, and what can help'(page) {
    const words = async (asm, cpu) => {
      await run(page, asm, cpu);
      return page.locator('#headline :is(.why-text, .help-text)').allInnerTexts();
    };
    expect(await words(shuffles, 'skylake')).toEqual([
      'Port 5 is busy all the time: in each iteration, vpermps (lines 2, 3, 4, 5 and 6) keep it busy for 5.00 cycles.',
      expect.stringMatching(/^What can help: Use fewer shuffles/)]);
    expect(await words('loop:\n  vdivps %ymm1, %ymm0, %ymm2\n  decq %rcx\n  jne loop', 'skylake')).toEqual([
      expect.stringContaining('vdivps (line 2) keeps it busy for 5.00 cycles.'),
      expect.stringMatching(/^What can help: Divide less often/)]);
    // znver4 loads with two of its vector units
    expect(await words(`loop:\n${[0, 1, 2, 3, 4, 5].map((i) => `  vmovups ${32 * i}(%rsi), %ymm${i}`).join('\n')}\n  decq %rcx\n  jne loop`)).toEqual([
      'FP4 and FP5 are busy all the time: in each iteration, vmovups (lines 2, 3, 4, 5, 6 and 7) keep each of them busy for 3.00 cycles.',
      expect.stringMatching(/^What can help: Use fewer loads and stores/)]);
    expect(await words(`loop:\n${'  nop\n'.repeat(22)}  decq %rcx\n  jne loop`, 'skylake')).toEqual([
      'The CPU in the model takes in at most 6 micro-ops in each cycle, and one iteration has 24. The real CPU takes in 4 (measured).',
      expect.stringMatching(/^What can help: Use fewer instructions for the same work/)]);
    // two limits: the units, which are harder to change than the chain, give the advice
    const both = await words(fourAccumulators);
    expect(both[0]).toMatch(/^FP4 and FP5 are busy all the time: .* waits for its own result from the iteration before: 4 cycles, through ymm\d\. Another dependency chain takes as long\.$/);
    expect(both[1]).toMatch(/^What can help: These limits must go together, one alone gives nothing\. Use fewer loads and stores/);
    expect(await text(page, '#headline .limit')).toBe('Limits: execution units and dependency chain.');
  },

  async 'the advice holds for most of the work on the units, and names a measured width'(page) {
    const help = async (body) => {
      await run(page, `loop:\n${body.map((line) => `  ${line}\n`).join('')}  decq %rsi\n  jne loop`, 'skylake');
      return (await text(page, '#headline .help-text')).replace('What can help: ', '');
    };
    const many = (n, op) => Array.from({ length: n }, (_, i) => `${op} %ymm15, %ymm14, %ymm${i}`);
    // one division or one shuffle between many other instructions is not the reason
    expect(await help([...many(12, 'vmulps'), 'vdivps %ymm15, %ymm14, %ymm12'])).toMatch(/^Use fewer of these instructions/);
    expect(await help([...many(10, 'vpaddd'), 'vpshufd $1, %ymm15, %ymm12'])).toMatch(/^Use fewer of these instructions/);
    // an integer has no useful 1 / divisor, and a square root has no divisor
    expect(await help(['movl %edi, %eax', 'divb %cl'])).toMatch(/^Divide less often\. For a constant divisor/);
    expect(await help(['vsqrtps %ymm15, %ymm0'])).toMatch(/^Use fewer of these instructions/);
    await run(page, shuffles.replace('loop:\n', `loop:\n${'  nop\n'.repeat(10)}`), 'skylake');
    expect(await text(page, '#headline .limit')).toContain('still needs 4.00 cycles (dispatch at the measured width of 4)');
  },

  async 'T3 the unused capacity, and the work that is free'(page) {
    await run(page, oneAccumulator);
    // 6 slots x 4 cycles - 5 micro-ops, 2 units x 4 cycles - 1 multiply-add
    expect((await row(page, '.free', 'Dispatch slots'))[1]).toBe('19 of 24 free');
    expect((await row(page, '.free', 'FP0 and FP1'))[1]).toBe('7 of 8 free');
    // FP4 and FP5 have 8 - 2 cycles left, so 6 more loads fit
    expect((await row(page, '.instructions', '3')).at(-1)).toBe('6');
    expect(await onScreen(page, '.free')).toBe(true);
    // 6 more loads keep 4 cycles; with 7 more, 9 loads on 2 units need 4.5
    const more = (n) => oneAccumulator.replace('  addq', () => `${Array.from({ length: n }, (_, i) => `  vmovups ${64 * i}(%rsi), %ymm${i + 2}\n`).join('')}  addq`);
    await run(page, more(6));
    expect(await text(page, '#headline')).toContain('4.00 cycles per iteration');
    await run(page, more(7));
    expect(await text(page, '#headline')).toContain('4.50 cycles per iteration');
  },

  async 'T4 1 or 4 accumulators: which is faster for each element, and why'(page) {
    await run(page, oneAccumulator);
    await press(page, '#keep');
    await run(page, fourAccumulators);
    // both loops take 4 cycles, but the page does not say that they are equal
    expect(await text(page, '#compare .verdict')).toBe('Which one is faster? How many elements (numbers of the input) does one iteration do? Type it for A and for B.');
    await page.getByLabel('Elements per iteration of A').fill('8');
    expect(await text(page, '#compare .verdict')).toContain('Type it for A and for B.');
    await page.getByLabel('Elements per iteration of B').fill('32');
    expect(await text(page, '#compare .verdict')).toBe('B is faster: A needs 4.00 times the cycles of B for each element.');
    expect(await row(page, '.compare', 'Cycles per element')).toEqual(['Cycles per element', '0.500', '0.125']);
    expect(await row(page, '.compare', 'Limit')).toEqual(['Limit', 'dependency chain', 'execution units and dependency chain']);
    expect(await onScreen(page, '#compare .verdict')).toBe(true);
    await page.locator('#unpin').click();
    await expect(page.locator('#compare')).toBeHidden();
  },

  async 'T5 a branch or no branch: the rate of mispredicted branches that decides'(page) {
    await run(page, withBranch, 'alderlake');
    expect(await text(page, '#scope-body')).toContain('This loop has 1 inner branch. The model runs each line one time, so the lines on both sides of an inner branch count, and it never mispredicts. Its table gives 14 cycles');
    await press(page, '#keep');
    await run(page, withoutBranch, 'alderlake');
    await sameWork(page);
    // the multiply chain needs 3 cycles, the branch version 1: a lead of 2 cycles, 2 / 14 = 14.29%
    expect(await text(page, '#compare .verdict')).toContain('A is faster: B needs 3.00 times the cycles of A for each iteration.');
    expect(await text(page, '#compare-body')).toContain('A loses its lead of 2.00 cycles when more than 14.29% of its iterations mispredict.');
  },

  async 'T6 the same loop on two CPUs'(page) {
    await run(page, oneAccumulator, 'znver4');
    await press(page, '#keep');
    await page.locator('#cpu').selectOption('alderlake');
    await page.locator('#run').click();
    await ran(page);
    expect(await row(page, '.compare', 'CPU')).toEqual(['CPU', 'znver4', 'alderlake']);
    expect(await text(page, '#compare .verdict')).toContain('A needs fewer cycles: B needs 1.50 times the cycles of A for each iteration.');
    expect(await text(page, '#compare .verdict')).toContain('The two CPUs can run at different frequencies.');
  },

  async 'T7 what the model leaves out, and the command that measures it'(page) {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await run(page, oneAccumulator);
    const scope = await text(page, '#scope');
    expect(scope).toContain('does not model fetch, decode, the micro-op cache, branch prediction or the caches');
    expect(scope).toContain('The model expects 4.00 cycles:u and 5 instructions:u for each iteration');
    await page.locator('#scope .command .btn').first().click();
    await expect(page.locator('#scope .command .btn').first()).toHaveText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('perf stat -e cycles:u,instructions:u,branches:u,branch-misses:u,L1-dcache-load-misses:u ./benchmark');
    expect(await page.locator('#scope code').last().innerText()).toBe('llvm-mca -mtriple=x86_64-unknown-linux-gnu -mcpu=znver4 -iterations=1000 -bottleneck-analysis -dispatch-stats loop.s');
  },

  async 'T8 where each instruction waits: for operands or for a unit'(page) {
    const waits = async () => (await cells(page, '.instructions')).slice(1).map((r) => [Number(r[6]), Number(r[7])]);
    await run(page, oneAccumulator, 'skylake');
    const chain = (await waits())[1];
    expect(chain[0], 'the multiply-add waits for its accumulator').toBeGreaterThan(10);
    expect(chain[1]).toBeLessThan(1);
    // five shuffles for one port: no operand is late, each one waits for port 5
    await run(page, shuffles, 'skylake');
    for (const [operands, unit] of (await waits()).slice(0, 5)) {
      expect(operands).toBe(0);
      expect(unit).toBeGreaterThan(10);
    }
    expect(await page.locator('#asm-gutter .is-limit').allTextContents()).toEqual(['2', '3', '4', '5', '6']);
  },

  async 'no bound explains the loop: the page says so and shows the candidates'(page) {
    await run(page, withBranch);
    expect(await text(page, '#headline')).toContain('1.33 cycles per iteration in the model');
    expect(await text(page, '#headline')).toContain('Limit: mostly execution units. The highest bound (execution units) is 1.20 cycles, the loop takes 1.33.');
    expect(await text(page, '#evidence')).toContain('Candidates');
    await expect(page.locator('.is-limit, .tag')).toHaveCount(0);
    await expect(page.locator('#chain-key')).toBeHidden();
    await expect(page.locator('#flow-status')).not.toContainText('cannot go faster');
  },

  async 'one bound explains 90% of the cycles: mostly, and the row limit is the reason for a short run'(page) {
    // the divider has 5 + 6 cycles of work
    await run(page, 'loop:\n  vmovups (%rsi), %ymm0\n  vdivps %ymm1, %ymm0, %ymm2\n  vsqrtps %ymm2, %ymm3\n  vaddps %ymm3, %ymm4, %ymm4\n  vmulps %ymm3, %ymm5, %ymm6\n  vmovups %ymm6, (%rdi)\n  addq $32, %rsi\n  addq $32, %rdi\n  cmpq %rsi, %rdx\n  jne loop', 'skylake');
    expect(await text(page, '#headline')).toContain('Limit: mostly execution units. The highest bound (execution units) is 11.00 cycles, the loop takes 11.34.');
    // 242 instructions: 40 shuffles and 40 multiplies of 2 cycles on two units
    const body = Array.from({ length: 40 }, (_, i) => `  vmovups ${32 * i}(%rsi), %ymm${i % 6}\n  vshufps $${i}, %ymm${i % 6}, %ymm7, %ymm8\n  vpaddd %ymm8, %ymm${(i + 1) % 6}, %ymm9\n  vpmulld %ymm9, %ymm10, %ymm11\n  vpslld $3, %ymm11, %ymm12\n  vpor %ymm12, %ymm13, %ymm13`).join('\n');
    await run(page, `loop:\n${body}\n  decq %rcx\n  jne loop`, 'skylake');
    expect(await text(page, '#headline')).toContain('Limit: mostly execution units.');
    expect(await text(page, '#headline')).toContain('iterations are too few for the steady state, and a longer run has more than 40000 rows.');
  },

  async 'a CPU without renaming has no physical registers that can be used up'(page) {
    await run(page, '.L1:\n  ldr q0, [x0], #16\n  ldr q1, [x1], #16\n  fmla v2.4s, v0.4s, v1.4s\n  subs x2, x2, #1\n  b.ne .L1', 'cortex-a55');
    expect(await text(page, '.candidates')).toContain('Dispatch stopped most often because an instruction waited for a result (');
  },

  async 'the dispatch row shows the width that a nop measured'(page) {
    const nops = `loop:\n${'  nop\n'.repeat(22)}  decq %rcx\n  jne loop`;
    await run(page, nops, 'skylake');
    expect(await cells(page, '.bounds')).toContainEqual(['Dispatch limit', '4.00', '', '24 micro-ops, 6 slots each cycle. The CPU has 4 (measured with nop), and 23 instructions take one or more each: at least 5.75 cycles. The free capacity can be too high.']);
    // also the next bound after another limit has these slots
    await run(page, shuffles, 'skylake');
    expect(await text(page, '#headline .limit')).toBe('Limit: execution units. Without it the loop still needs 1.50 cycles (dispatch at the measured width of 4): at most 3.33 times faster.');
    // both have 6
    await run(page, nops, 'alderlake');
    expect((await row(page, '.bounds', 'Dispatch')).at(-1)).toBe('1 micro-op, 6 slots each cycle.');
  },

  async 'the chain row names the carry that dec keeps'(page) {
    const adds = (count) => `loop:\n${Array.from({ length: 8 }, (_, i) => `  adcq $0, %r${8 + i}\n`).join('')}  ${count}\n  jne loop`;
    await run(page, adds('decq %rcx'), 'skylake');
    expect((await row(page, '.bounds', 'Dependency chain')).at(-1)).toContain('decq (line 10) keeps the carry flag on the CPU, but not in the model: the carry chain to adcq (line 2) can be longer than this bound.');
    await run(page, adds('subq $1, %rcx'), 'skylake');
    expect((await row(page, '.bounds', 'Dependency chain')).at(-1)).not.toContain('carry');
  },

  async 'the cycles of a chain belong to the instruction that needs them'(page) {
    // the multiply waits for the load and the add, the add reads xmm0 when its load is done
    await run(page, 'loop:\n  addss (%rdi), %xmm0\n  mulss %xmm1, %xmm0\n  decq %rcx\n  jne loop', 'skylake');
    expect((await row(page, '.bounds', 'Dependency chain')).at(-1)).toContain('mulss (line 3) 4 cycles');
    expect((await row(page, '.instructions', '3'))[2]).toBe('4 cycles, XMM0 limit');
  },

  async 'the lines of code from gcc, which has other names than llvm-mca'(page) {
    await run(page, 'loop:\n  salq $2, %rax\n  cmovs %rbx, %rax\n  decq %rcx\n  jnz loop', 'skylake');
    expect(await page.locator('#asm-gutter .is-limit').allTextContents()).toEqual(['2', '3']);
    expect((await cells(page, '.instructions')).slice(1).map((r) => r[0])).toEqual(['2', '3', '4', '5']);
    // the first instruction comes from a macro
    await run(page, '.macro M\nsalq $2, %rax\n.endm\nloop:\n  M\n  decq %rcx\n  jnz loop', 'skylake');
    expect((await cells(page, '.instructions')).slice(1).map((r) => r[0])).toEqual(['', '6', '7']);
  },

  async 'the free capacity: no value below 0, and each name one time'(page) {
    // 5 uses on 4 ports: the mean load of port 5 is 1.3 of 1.25 cycles in this window
    await run(page, 'loop:\n  xorl %eax, %eax\n  popcntq (%rsi), %rax\n  addq %rax, %rdx\n  addq $8, %rsi\n  decq %rcx\n  jne loop', 'skylake');
    expect((await cells(page, '.free')).filter((r) => r[1]?.startsWith('-'))).toEqual([]);
    await run(page, 'loop:\n  vdivps %zmm1, %zmm2, %zmm3\n  decq %rcx\n  jne loop', 'skylake-avx512');
    const free = await cells(page, '.free');
    expect(free.map((r) => r[0])).toContain('FP divider');
    expect(free.at(-1)[0]).toBe('Not used: Integer divider, Port 2, Port 3, Port 4 and Port 7');
  },

  async 'the copies that fit use the measured cycles of an instruction'(page) {
    await openSimdref(page);
    await run(page, `loop:\n${'  vmulss %xmm1, %xmm0, %xmm0\n'.repeat(3)}  vdivps %ymm9, %ymm8, %ymm12\n  decq %rcx\n  jne loop`, 'alderlake');
    // 12 cycles: the model has 1 cycle for each vdivps, uops.info measured 5
    await expect(page.locator('#model-check')).not.toHaveText('Checking the instruction values against simdref.');
    expect((await row(page, '.instructions', '5')).at(-1)).toBe('1 with measured values, 11 in the model');
  },

  async 'the elements belong to one text, a new text starts without them'(page) {
    await run(page, oneAccumulator);
    await press(page, '#keep');
    await run(page, fourAccumulators);
    await page.getByLabel('Elements per iteration of B').fill('4');
    await run(page, oneAccumulator);
    await expect(page.getByLabel('Elements per iteration of B')).toHaveValue('');
    expect(await text(page, '#compare .verdict')).toContain('A and B take the same number of cycles for each iteration.');
  },

  async 'the comparison shows the code and the memory order of A and B'(page) {
    await run(page, memorySum, 'skylake');
    await press(page, '#keep');
    await press(page, '#alias-field');
    await ran(page);
    expect(await row(page, '.compare', 'Code')).toEqual(['Code', 'movss (%rsi), %xmm0 and 4 more', 'movss (%rsi), %xmm0 and 4 more']);
    expect(await row(page, '.compare', 'Loads wait')).toEqual(['Loads wait for each earlier store', 'no', 'yes']);
  },

  async 'inner branches: a lead that they cannot use up, and the last branch closes the loop'(page) {
    await run(page, `${withBranch}\n  ret`, 'alderlake');
    expect(await text(page, '#scope-body')).not.toContain('This loop has 2 inner branches.');
    await run(page, withBranch, 'alderlake');
    await press(page, '#keep');
    // 4 dependent divisions: the lead is more than the 14 cycles of a mispredicted branch
    await run(page, `loop:\n${'  vdivss %xmm1, %xmm0, %xmm0\n'.repeat(4)}  decq %rcx\n  jne loop`, 'alderlake');
    await sameWork(page);
    expect(await text(page, '#compare-body')).toContain('A keeps its lead of 43.00 cycles, even when each inner branch mispredicts.');
  },

  async 'a chain through memory needs the option, and the page offers it'(page) {
    await run(page, memorySum, 'skylake');
    expect(await text(page, '#headline')).toContain('1.00 cycles');
    expect(await text(page, '#scope-body')).toContain('Loads do not wait for earlier stores here.');
    await press(page, '#alias-field');
    await ran(page);
    // load 5 + add 4 + store 1
    expect(await text(page, '#headline')).toContain('10.00 cycles');
    expect(await text(page, '#headline')).toContain('Limit: dependency chain.');
    await front(page, '#scope');
    expect(await page.locator('#scope code').last().innerText()).toContain(' -noalias=false ');
  },

  async 'a chain that an idiom breaks is no limit of the hardware'(page) {
    await run(page, zeroIdiom, 'alderlake');
    const head = await text(page, '#headline');
    expect(head).toContain('8.00 cycles per iteration in the model');
    expect(head).toContain('Limit: dependency chain in the model only. This limit is not real: the hardware breaks the chain at vxorps (line 2), because the result is the same for each value of XMM0. The next bound is 1.50 cycles (dispatch). The cycles and the free capacity on this page are too high.');
    expect((await cells(page, '.bounds'))[0]).toEqual(['Dependency chain in the model only limit', '8.00', '', 'vxorps (line 2) 1 cycle, then vcvtsi2sd (line 3) 7 cycles, then the next iteration. Through XMM0.']);
    // uops.info has no Raptor Lake
    await press(page, '#keep');
    await run(page, zeroIdiom, 'raptorlake');
    expect(await text(page, '#headline')).toContain('This limit is very likely not real: the CPUs with a measured value break the chain at vxorps (line 2), because the result is the same for each value of XMM0.');
    expect(await text(page, '#compare .verdict')).toContain('The hardware very likely does not have the limit of B.');
    // the model of Skylake knows the idiom
    await run(page, zeroIdiom, 'skylake');
    expect(await text(page, '#headline')).not.toContain('not real');
    expect(await text(page, '#compare .verdict')).toContain('The hardware does not have the limit of A.');
  },

  async 'the check against simdref names a wrong latency in the chain'(page) {
    await openSimdref(page);
    await run(page, oneAccumulator, 'alderlake');
    const check = page.locator('#model-check');
    await expect(check).not.toHaveText('Checking the instruction values against simdref.', { timeout: 60000 });
    expect(await check.innerText()).toBe('The model can be wrong here. simdref, a table of measured instructions, has other values: vfmadd231ps latency in the chain 6, measured 4 (line 4). With the measured values the loop needs at least 4.00 cycles.');
  },

  async 'a step moves each token from its place in the last cycle'(page) {
    await run(page, oneAccumulator);
    await flowInFront(page);
    await atCycle(page, 1);
    const before = await tokens(page);
    await page.locator('#flow-step').click();
    await freeze(page, 0);
    const start = await tokens(page);
    await freeze(page, 'end');
    const end = await tokens(page);
    const stay = Object.keys(before).filter((name) => name in end);
    expect(stay.filter((name) => before[name].join() !== end[name].join()).length, 'tokens that change place').toBeGreaterThan(3);
    for (const name of stay) for (const k of [0, 1]) expect(start[name][k], name).toBeCloseTo(before[name][k], 0);
  },

  async 'the slider and a system with reduced motion draw a cycle without motion'(page) {
    await run(page, oneAccumulator);
    await flowInFront(page);
    const moving = () => page.evaluate(() => document.querySelector('#flow').getAnimations({ subtree: true }).length);
    await atCycle(page, 3);
    expect(await moving()).toBe(0);
    await page.locator('#flow-step').click();
    expect(await moving()).toBeGreaterThan(0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await atCycle(page, 3);
    await page.locator('#flow-step').click();
    expect(await moving()).toBe(0);
  },

  async 'a token shows the part of its latency that is over'(page) {
    await run(page, oneAccumulator);
    // a load of 7 cycles and a multiply-add of 4
    expect((await row(page, '.instructions', '4'))[4]).toBe('11');
    await flowInFront(page);
    const seen = [];
    for (let cycle = 0; cycle < 25; cycle++) {
      await atCycle(page, cycle);
      const part = await page.locator('.flow-token[data-iter="0"][data-instr="1"] .flow-progress').evaluateAll((l) => l.map((e) => parseFloat(getComputedStyle(e).strokeDasharray)));
      const note = (await page.locator('#flow-list li').allTextContents()).filter((t) => t.startsWith('execute: 0:vfmadd231ps:4 '));
      if (part.length || note.length) seen.push([...part, note.join().match(/cycle \d+ of \d+/)?.[0]]);
    }
    expect(seen.map(([, note]) => note)).toEqual(Array.from({ length: 11 }, (_, i) => `cycle ${i + 1} of 11`));
    seen.forEach(([part], i) => expect(part).toBeCloseTo((i + 1) / 11, 3));
  },

  async 'the card says what an instruction waits for, and the line below the slider names the chain'(page) {
    await run(page, oneAccumulator);
    await flowInFront(page);
    const wait = (cycles) => `aits for ymm0 from 0:vfmadd231ps:4, and can start in ${cycles}`;
    const token = page.locator('.flow-token[data-iter="1"][data-instr="1"]');
    const card = page.locator('#flow-card');
    await atCycle(page, 2);
    await expect(page.locator('#flow-status')).toContainText(`The loop cannot go faster here: 1:vfmadd231ps:4 w${wait('4 cycles')}.`);
    await expect(page.locator('#flow-list li', { hasText: ' 1:vfmadd231ps:4 vf' })).toContainText(`W${wait('4 cycles')}, because it reads ymm0 later than its other inputs.`);
    await expect(card).toBeHidden();
    await token.hover();
    await expect(card.locator('b')).toHaveText('1:vfmadd231ps:4');
    expect(await card.locator('p').allTextContents()).toEqual([`W${wait('4 cycles')}, because it reads ymm0 later than its other inputs.`, 'Waits for ymm1 from 1:vmovups:3, and can start in 1 cycle, because it reads ymm1 later than its other inputs.', '2:vfmadd231ps:4 waits for ymm0 from it.']);
    // the instructions that the card names keep their color, and the card covers none of them
    const [bright, covered] = await page.evaluate(() => {
      const bright = [...document.querySelectorAll('.flow-token')].filter((g) => getComputedStyle(g).opacity === '1');
      const c = document.getElementById('flow-card').getBoundingClientRect();
      const over = (r) => r.right > c.x && r.x < c.right && r.bottom > c.y && r.y < c.bottom;
      return [bright.map((g) => g.textContent).sort(), bright.filter((g) => over(g.getBoundingClientRect())).length];
    });
    expect(bright).toEqual(['0:vfmadd231ps:4', '1:vfmadd231ps:4', '1:vmovups:3', '2:vfmadd231ps:4']);
    expect(covered).toBe(0);
    await page.mouse.move(5, 5);
    await expect(card).toBeHidden();
    // a click keeps the card, and it goes along with its instruction
    await token.click();
    await page.mouse.move(5, 5);
    await page.locator('#flow-step').click();
    await expect(card.locator('p').first()).toHaveText(`W${wait('3 cycles')}, because it reads ymm0 later than its other inputs.`);
    await expect(card).toBeVisible();
    // the card comes beside the last place of the instruction, also when the motion ends late
    await atCycle(page, 5);
    await page.locator('#flow-step').click();
    const [moved, right] = await page.evaluate(async () => {
      const place = () => { const { x, y } = document.getElementById('flow-card').getBoundingClientRect(); return [x, y]; };
      const motions = document.querySelector('#flow').getAnimations({ subtree: true });
      for (const a of motions) a.playbackRate = 0.5;
      await Promise.all(motions.map((a) => a.finished));
      await new Promise(requestAnimationFrame);
      const moved = place();
      dispatchEvent(new Event('scroll')); // the page measures again
      return [moved, place()];
    });
    expect(moved).toEqual(right);
    expect(await card.locator('p').allTextContents()).toEqual(['Runs on FP5, Memory 2, Load 2, FP0.', 'Done in 11 cycles.', '2:vfmadd231ps:4 waits for ymm0 from it.']);
    // it closes with a second click and with Escape, also under the pointer, with a click beside the instructions and with a new run
    const close = [() => token.click(), () => token.hover().then(() => page.keyboard.press('Escape')), () => page.locator('#flow').click({ position: { x: 3, y: 3 } }), () => run(page, oneAccumulator)];
    await atCycle(page, 3); // in Waiting, where a click starts no drag
    for (const [i, act] of close.entries()) {
      if (i) await token.click();
      await page.mouse.move(5, 5);
      await expect(card, `close ${i}`).toBeVisible();
      await act();
      await expect(card, `close ${i}`).toBeHidden();
    }
    // the card is not above another tab, and it goes away with an instruction that scrolls out of view
    await front(page, '#flow');
    await atCycle(page, 6);
    await token.click();
    await front(page, '#timeline');
    await expect(card).toBeHidden();
    await page.setViewportSize({ width: 990, height: 768 });
    await expect(async () => { // the page changes to one column and draws the token again
      await token.evaluate((e) => e.scrollIntoView({ block: 'center' }));
      await expect(card).toBeVisible({ timeout: 200 });
    }).toPass();
    await page.locator('footer').scrollIntoViewIfNeeded();
    await expect(card).toBeHidden();
  },

  async 'an edit marks the results as old, and the same text again removes the mark'(page) {
    const mark = page.getByText('The results are for the code before your edit. Press Run.');
    await run(page, oneAccumulator);
    await expect(mark).toBeHidden();
    await page.locator('#asm').fill(fourAccumulators);
    await expect(mark).toBeVisible();
    await expect(page.locator('#headline .cycles strong').first()).toHaveCSS('text-decoration-line', 'line-through');
    await page.locator('#asm').fill(oneAccumulator);
    await expect(mark).toBeHidden();
    await expect(page.locator('#headline .cycles strong').first()).toHaveCSS('text-decoration-line', 'none');
  },

  async 'in one column a long code leaves room, and Run brings the answer into the window'(page) {
    await page.setViewportSize({ width: 390, height: 844 });
    await run(page, oneAccumulator + '\n  nop'.repeat(80));
    await expect(page.locator('#headline')).toBeInViewport({ ratio: 0.99 }); // a scroll ends at a full pixel
    expect((await place(page, '#asm')).h).toBeLessThanOrEqual(422);
  },

  async 'after a run the editor shows the line that limits the code'(page) {
    const nops = '  nop\n'.repeat(80);
    await run(page, `${nops}${oneAccumulator}\n${nops}`, 'skylake');
    const mark = page.locator('#asm-gutter .is-limit');
    await expect(mark).toHaveText('84');
    await expect(mark).toBeInViewport({ ratio: 0.99 });
    await front(page, '#flow'); // the player takes some height
    await expect(mark).toBeInViewport({ ratio: 0.99 });
    // the text does not move when the line is in view
    const top = () => page.locator('#asm').evaluate((e) => e.scrollTop);
    await page.locator('#asm').evaluate((e) => (e.scrollTop += 30));
    const before = await top();
    await page.locator('#run').click();
    await ran(page);
    expect(await top()).toBe(before);
  },

  async 'the CPU flow opens with work in each stage, and only names the units without work'(page) {
    await run(page, oneAccumulator, 'skylake');
    await front(page, '#flow');
    const names = (sel) => page.locator(sel).evaluateAll((l) => [...new Set(l.map((g) => g.dataset.block ?? g.querySelector('text').textContent))].sort());
    expect(await names('.flow-token')).toEqual(['dispatch', 'execute', 'retire', 'waiting']);
    expect(await names('.flow-unit')).toEqual(['Port 0', 'Port 1', 'Port 2', 'Port 3', 'Port 5', 'Port 6']);
    const idle = 'Not used in these cycles: FP divider, Integer divider, Port 4, Port 7.';
    expect((await page.locator('.flow-idle').allTextContents()).join(' ')).toBe(idle);
    await expect(page.locator('#flow-list p')).toHaveText(idle);
    await page.locator('#flow-cycle').press('Home');
    await expect(page.locator('#flow-status')).toContainText('Cycle 0. 5 dispatched');
    // a port that LLVM has only for its tables
    await run(page, oneAccumulator, 'sapphirerapids');
    await expect(page.locator('#flow-status')).toContainText(' of 12 (');
    await expect(page.locator('#flow-list')).not.toContainText('nvalid');
    await page.setViewportSize({ width: 390, height: 844 });
    await run(page, shuffles, 'skylake');
    expect(await page.locator('#timeline').evaluate((e) => [e.scrollWidth > e.clientWidth, e.scrollLeft])).toEqual([true, 0]);
  },

  async 'code for another architecture than the CPU changes the CPU, and the page says so'(page) {
    await run(page, 'loop:\n  fmla v0.4s, v1.4s, v2.4s\n  subs x2, x2, #4\n  b.ne loop', 'skylake');
    await expect(page.locator('#cpu')).toHaveValue('neoverse-v2');
    await expect(page.getByText('The code is AArch64, so the CPU is now neoverse-v2.')).toBeVisible();
    await page.locator('#cpu').selectOption('cortex-a76');
    await ran(page);
    await expect(page.locator('#cpu')).toHaveValue('cortex-a76');
    await expect(page.locator('#asm-caption')).toBeHidden();
    // x5 is a register of AArch64 and of RISC-V: an address tells which, and without one the CPU of the user stays
    await run(page, 'loop:\n  lw x6, 0(x5)\n  addi x5, x5, 4\n  bne x5, x7, loop');
    await expect(page.getByText('The code is RISC-V, so the CPU is now sifive-p670.')).toBeVisible();
    await run(page, 'loop:\n  addi x5, x5, 4\n  bne x5, x7, loop', 'sifive-p670');
    await expect(page.locator('#cpu')).toHaveValue('sifive-p670');
    await expect(page.locator('#asm-caption')).toBeHidden();
    // the note belongs to one run, a file has none
    await run(page, oneAccumulator, 'sifive-p670');
    await expect(page.getByText('The code is x86, so the CPU is now znver4.')).toBeVisible();
    await page.locator('#file').setInputFiles('test/fixtures/skylake.issue.json');
    await expect(page.locator('.flow-unit').first()).toContainText('SKL');
    await expect(page.getByText('The code is x86,')).toBeHidden();
  },

  async 'the timeline: the wait column covers no bar, and the line of the cycle is not the red of the limit'(page) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await run(page, oneAccumulator, 'skylake');
    await front(page, '#timeline');
    const [chart, waits] = [await place(page, '#timeline'), await place(page, '#wait-col')];
    expect(waits.w).toBeGreaterThan(20);
    expect(chart.right).toBeLessThanOrEqual(waits.x);
    const color = (sel) => page.locator(sel).last().evaluate((e) => getComputedStyle(e).stroke);
    expect(await color('#timeline path.chain')).not.toBe(await color('#timeline .flow-cur'));
  },

  async 'the CPU flow: only the instructions of the limit are red'(page) {
    await run(page, oneAccumulator);
    await flowInFront(page);
    await atCycle(page, 2);
    const names = await page.locator('.flow-token').evaluateAll((l) => {
      const red = getComputedStyle(document.documentElement).getPropertyValue('--token').trim();
      return Object.entries(Object.groupBy(l.filter((g) => !g.dataset.latency), (g) => String(g.querySelector('rect').getAttribute('fill') === red))).map(([k, of]) => [k, [...new Set(of.map((g) => g.textContent.split(':')[1]))].sort()]);
    });
    expect(Object.fromEntries(names)).toEqual({ true: ['vfmadd231ps'], false: ['addq', 'cmpq', 'jne', 'vmovups'] });
  },

  async 'the CPU flow: an instruction that loads and calculates stays on the unit that calculates'(page) {
    await run(page, oneAccumulator);
    await flowInFront(page);
    for (const [cpu, other] of [['znver4', /^FP/], ['skylake', /^Port [015]$/]]) {
      if (cpu !== 'znver4') await run(page, oneAccumulator, cpu);
      const units = [];
      for (let cycle = 0; cycle < 30; cycle++) {
        await atCycle(page, cycle);
        units.push(...(await page.locator('.flow-token[data-block="execute"][data-iter="1"][data-instr="1"]').evaluateAll((l) => l.map((g) => {
          const t = g.querySelector('rect').getBoundingClientRect();
          const box = [...document.querySelectorAll('.flow-unit')].find((u) => { const r = u.querySelector('rect').getBoundingClientRect(); return t.x > r.x && t.right < r.right && t.y > r.y && t.bottom < r.bottom; });
          return box.querySelector('text').textContent;
        }))));
      }
      expect(units.length, 'the cycles of its latency').toBeGreaterThan(8);
      expect(new Set(units).size, units.join()).toBe(1);
      expect(units[0]).toMatch(other);
    }
  },

  async 'a block of the CPU flow folds to its name and the number of its instructions'(page) {
    await page.setViewportSize({ width: 990, height: 768 }); // one column, where the diagram has its own height
    await run(page, oneAccumulator);
    await atCycle(page, 8);
    const all = await page.locator('.flow-token').count();
    for (const id of ['waiting', 'int', 'vec', 'mem', 'retire']) {
      const head = page.locator(`#flow [data-fold="${id}"]`);
      const height = () => page.locator('#flow svg').evaluate((e) => e.getBoundingClientRect().height);
      const open = await height();
      await head.focus();
      await page.keyboard.press('Enter');
      await expect(head).toBeFocused();
      await expect(head).toHaveAttribute('aria-expanded', 'false');
      const shown = await page.locator('.flow-token').count();
      await expect(page.locator(`#flow [data-count="${id}"]`)).toHaveText(new RegExp(`: ${all - shown} instructions$`));
      if (id !== 'waiting') expect(await height(), id).toBeLessThan(open);
      await head.click();
      await expect(head).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('.flow-token')).toHaveCount(all);
    }
  },
};

const wide = { width: 1600, height: 900 };
// stores a layout with more panes in view than the first one has
async function arrange(page, size = wide) {
  const group = (share, ...tabs) => ({ size: share, tabs, active: tabs[0] });
  const results = { dir: 'col', size: 33, kids: [group(60, 'answer', 'compare', 'instructions-panel', 'scope'), group(40, 'timeline-panel', 'heatmap-panel', 'validation-panel', 'tables-panel')] };
  const tree = { dir: 'row', size: 1, kids: [group(20, 'run-form'), results, group(47, 'flow-panel')] };
  await page.setViewportSize(size);
  await page.evaluate((v) => localStorage.setItem('simd-labs-dock', v), JSON.stringify({ tree, closed: [] }));
  await page.reload();
}
Object.assign(tasks, {
  async 'panes: a new visit has the editor and one result, and the player comes with the CPU flow and the timeline'(page) {
    const tabs = () => page.locator('.tab').allTextContents();
    const first = ['Assembly', 'Result', 'CPU flow', 'Timeline', 'Instructions', 'Not in the model'];
    expect(await tabs()).toEqual(first);
    await expect(page.locator('#cycle-bar')).toBeHidden();
    await run(page, oneAccumulator);
    expect(Object.keys(await inView(page))).toEqual(['run-form', 'answer']);
    for (const [id, player] of [['flow-panel', true], ['instructions-panel', false], ['timeline-panel', true], ['answer', false]]) {
      await page.locator(`#tab-${id}`).click();
      expect(Object.keys(await inView(page))).toEqual(['run-form', id]);
      await expect(page.locator('#cycle-bar')).toBeVisible({ visible: player });
    }
    // a pane that the user opens stays open
    await page.locator('#layout-toggle').click();
    await page.getByRole('checkbox', { name: 'Resource pressure' }).click();
    await page.reload();
    expect(await tabs()).toEqual([...first, 'Resource pressure']);
  },

  async 'panes: the editor and each other pane scroll alone, and the page does not'(page) {
    await arrange(page, { width: 1366, height: 768 });
    await run(page, `loop:\n${'  addq $1, %rax\n'.repeat(70)}  jne loop`);
    const tops = () => page.evaluate(() => ['asm', 'asm-gutter', 'answer', 'flow-panel'].map((id) => document.getElementById(id).scrollTop).concat(scrollY));
    await page.locator('#asm').evaluate((e) => (e.scrollTop = 0)); // the caret is in the last line
    const wheel = async (sel) => {
      const r = await place(page, sel);
      await page.mouse.move(r.x + r.w / 2, r.y + r.h / 2);
      await page.mouse.wheel(0, 90);
    };
    await expect.poll(tops).toEqual([0, 0, 0, 0, 0]);
    await wheel('#run-form');
    await expect.poll(tops).toEqual([90, 90, 0, 0, 0]);
    await wheel('#flow-panel'); // it shows all of its diagram
    await wheel('#answer');
    await expect.poll(tops).toEqual([90, 90, 90, 0, 0]);
    expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBe(0);
    for (const sel of ['#run', '#flow-play']) expect(await onScreen(page, sel), sel).toBe(true);
  },

  async 'panes: in a narrow window the first layout gives the CPU flow the width that it needs'(page) {
    await page.setViewportSize({ width: 1000, height: 768 });
    await page.reload();
    await run(page, `loop:\n  vmovups (%rdi,%rax,4), %ymm1\n  vmovups (%rsi,%rax,4), %ymm0\n  vpermilps $177, %ymm1, %ymm3\n  vpermilps $160, %ymm0, %ymm2\n  vpermilps $245, %ymm0, %ymm0
  vmulps %ymm3, %ymm0, %ymm0\n  vfmaddsub132ps %ymm2, %ymm0, %ymm1\n  vmovups %ymm1, (%rdx,%rax,4)\n  addq $8, %rax\n  cmpq %rcx, %rax\n  jb loop`);
    await front(page, '#flow');
    await expect(page.locator('.flow-token').first()).toBeVisible();
    await expect.poll(() => page.locator('#flow').evaluate((e) => e.scrollHeight - e.clientHeight)).toBe(0);
    // with a narrow font the diagram also fits in less
    expect(await page.locator('#flow-panel').evaluate((e) => e.clientWidth / innerWidth)).toBeGreaterThan(0.7);
  },

  async 'panes: the CPU flow shows all of its diagram, and the text follows the size of the pane'(page) {
    await arrange(page);
    await run(page, oneAccumulator);
    await atCycle(page, 14);
    // the size of the text, the width that the diagram does not use, and what is out of the pane
    // `x`: drag the border of the pane there first, in one step with the measurement, so no new drawing comes between
    const flow = (x) => page.evaluate((x) => {
      if (x) [...document.querySelectorAll('.splitter.is-row')].at(-1).dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: x }));
      const [panel, root] = ['#flow-panel', '#flow svg'].map((s) => document.querySelector(s));
      const pane = panel.getBoundingClientRect();
      const out = [...root.querySelectorAll('.flow-block, .flow-unit, .flow-token')].filter((g) => { const r = g.getBoundingClientRect(); return r.x < pane.x || r.y < pane.y || r.right > pane.right || r.bottom > pane.bottom; });
      const scale = root.getScreenCTM().a;
      const box = root.parentNode;
      return { text: 12 * scale, free: Math.floor(Math.abs(root.clientWidth - scale * root.viewBox.baseVal.width)), out: out.length, scroll: [panel, box].flatMap((e) => [e.scrollWidth - e.clientWidth, e.scrollHeight - e.clientHeight]) };
    }, x);
    const whole = { text: expect.any(Number), free: 0, out: 0, scroll: [0, 0, 0, 0] };
    const first = await flow();
    expect(first).toEqual(whole);
    const bar = page.locator('.splitter.is-row').last();
    const resize = async (change) => { // to the end of the new drawing
      await page.locator('#flow svg').evaluate((e) => (e.id = 'old-flow'));
      await change();
      await expect(page.locator('#old-flow')).toHaveCount(0);
    };
    const drag = (x, scrolled = false) => resize(async () => {
      await bar.hover();
      await page.mouse.down();
      if (!scrolled) expect(await flow(x), 'in the drag').toMatchObject({ out: 0, scroll: [0, 0, 0, 0] });
      await page.mouse.move(x, 400, { steps: 3 });
      await page.mouse.up();
    });
    await drag(500);
    await expect.poll(flow).toEqual(whole); // a slow drag has more than one new drawing
    // in a pane that is too low, the text keeps its size, and the diagram scrolls below the tabs and above the key
    await resize(() => page.setViewportSize({ width: 1100, height: 490 }));
    expect(await flow()).toMatchObject({ text: expect.closeTo(12, 1), scroll: [0, 0, 0, expect.any(Number)] });
    expect((await flow()).scroll[3]).toBeGreaterThan(50);
    await page.locator('#flow').evaluate((e) => (e.scrollTop = 20));
    await page.locator('#theme-toggle').click();
    expect(await page.locator('#flow').evaluate((e) => e.scrollTop), 'a new drawing keeps the place').toBe(20);
    for (let cycle = 5; cycle < 30; cycle++) {
      await atCycle(page, cycle);
      // the stronger tint shows the units that have an instruction
      const wrong = await page.locator('.flow-unit').evaluateAll((units) => {
        const drawn = [...document.querySelectorAll('.flow-token > rect, .flow-marker > rect')].map((r) => r.getBoundingClientRect());
        const has = (u) => drawn.some((t) => t.x > u.x && t.right < u.right && t.y > u.y && t.bottom < u.bottom);
        return units.filter((g) => g.classList.contains('is-on') !== has(g.firstChild.getBoundingClientRect())).map((g) => g.textContent);
      });
      expect(wrong, `cycle ${cycle}`).toEqual([]);
    }
    const texts = [];
    for (const size of [{ width: 1280, height: 720 }, wide, { width: 1920, height: 1080 }, wide]) {
      await resize(() => page.setViewportSize(size));
      expect(await flow(), `${size.width} x ${size.height}`).toEqual(whole);
      texts.push((await flow()).text);
    }
    expect(texts[2], 'a larger window has a larger text').toBeGreaterThan(texts[0] + 1);
    await drag(1080);
    await expect.poll(flow).toEqual(whole);
    expect((await flow()).text).toBeLessThan(first.text - 1);
    // in a pane that is too narrow, the text stays at 10 px, and the diagram scrolls
    await drag(1450);
    await expect.poll(flow).toMatchObject({ text: expect.closeTo(10.2, 1), scroll: [0, 0, expect.any(Number), expect.any(Number)] });
    expect((await flow()).scroll[2]).toBeGreaterThan(50);
    await drag(1080, true);
    await expect.poll(flow).toEqual(whole);
    // the key starts closed, and takes its height from the diagram
    const key = page.locator('#flow-legend-fold');
    await expect(key).not.toHaveAttribute('open');
    await key.locator('summary').click();
    await expect.poll(flow).toMatchObject({ scroll: [0, 0, 0, expect.any(Number)] });
    await expect(key.locator('.flow-kind').last()).toBeInViewport({ ratio: 1 });
  },

  async 'panes: Waiting and Retire are one instruction wide, and the user can move their borders'(page) {
    await arrange(page);
    await run(page, fourAccumulators);
    const width = async (id) => (await place(page, `.flow-block[data-block="${id}"] > rect`)).w;
    // the change of a width, and of nothing else
    const changes = async (id, by, change) => {
      const before = await width(id);
      await change();
      expect(Math.abs((await width(id)) - before - by), `${id}: ${before} to ${await width(id)}`).toBeLessThan(4);
    };
    const drawn = (id) => page.locator(`.flow-token[data-block="${id}"]`).count();
    const last = +(await page.locator('#flow-cycle').getAttribute('max'));
    let counted = 0;
    for (let cycle = 0; cycle <= last; cycle++) {
      await atCycle(page, cycle);
      const line = await page.locator('#flow-status').textContent();
      for (const [id, word] of [['waiting', 'waiting'], ['retire', 'done']]) {
        const more = page.locator(`.flow-overflow[data-block="${id}"]`);
        const hidden = (await more.count()) ? +(await more.textContent()).slice(1, -' more'.length) : 0;
        counted += hidden;
        expect(hidden, 'the last line has room for one instruction').not.toBe(1);
        expect(line, `cycle ${cycle}`).toContain(` ${(await drawn(id)) + hidden} ${word}`);
      }
    }
    expect(counted, 'some instructions do not fit').toBeGreaterThan(0);
    await atCycle(page, Math.round(last / 2));
    const narrow = async (id) => (await width(id)) < (await place(page, '.flow-token >> nth=0')).w + 20;
    expect([await narrow('waiting'), await narrow('retire')]).toEqual([true, true]);
    const execute = await width('execute');
    const border = (id) => page.locator(`[data-size="${id}"]`);
    const drag = async (id, by) => {
      const { x, y, w, h } = await place(page, `[data-size="${id}"]`);
      await page.mouse.move(x + w / 2, y + h / 2);
      await page.mouse.down();
      await page.mouse.move(x + w / 2 + by, y + h / 2, { steps: 4 });
      await page.mouse.up();
    };
    await changes('waiting', 25, () => drag('waiting', 25));
    await changes('retire', 25, () => drag('retire', -25));
    expect(await width('execute')).toBeLessThan(execute - 30);
    await changes('waiting', 20, () => border('waiting').press('ArrowRight'));
    await expect(border('waiting')).toBeFocused();
    await changes('retire', -20, () => border('retire').press('ArrowRight'));
    // a border that goes too far stops, and it is there for the way back
    for (const [id, by] of [['waiting', 400], ['retire', -400]]) await drag(id, by);
    await border('retire').press('ArrowLeft');
    await expect(border('retire')).toBeFocused();
    await expect(border('waiting')).toHaveCount(1);
    expect(await page.locator('#flow').evaluate((e) => [e.scrollWidth - e.clientWidth, e.scrollHeight - e.clientHeight])).toEqual([0, 0]);
    await changes('waiting', -20, () => drag('waiting', -20));
    const reload = async () => { // the browser keeps the widths
      await page.reload();
      await run(page, fourAccumulators);
    };
    await changes('waiting', 0, reload);
    expect([await narrow('waiting'), await narrow('retire')]).toEqual([false, false]);
    await border('waiting').dblclick();
    expect([await narrow('waiting'), await narrow('retire')]).toEqual([true, false]);
    await page.locator('#layout-toggle').click();
    await page.locator('#layout-reset').click();
    await front(page, '#flow');
    await expect.poll(() => narrow('retire')).toBe(true);
  },

  async 'panes: the blocks of the CPU flow fill the height of the pane, and the user can move the borders between them'(page) {
    await arrange(page);
    await run(page, oneAccumulator);
    const high = async (sel) => (await place(page, sel)).h;
    const blocks = async () => [await high('.flow-unit[data-kind="int"] > rect >> nth=0'), await high('.flow-unit[data-kind="vec"] > rect >> nth=0'), await high('.flow-block[data-block="dispatch"] > rect')];
    const text = () => page.locator('#flow svg').evaluate((e) => e.getScreenCTM().a);
    const free = async () => (await place(page, '#flow')).bottom - Math.max(...(await page.locator('.flow-unit, .flow-idle').evaluateAll((l) => l.map((e) => e.getBoundingClientRect().bottom))));
    const [first, size] = [await blocks(), await text()];
    expect(await free(), 'the space below the units').toBeLessThan(12);
    const border = (id) => page.locator(`[data-size="${id}"]`);
    const middle = async (id) => { const r = await place(page, `[data-size="${id}"] .grip`); return [r.x + r.w / 2, r.y + r.h / 2]; };
    const drag = async (id, by) => {
      const [x, y] = await middle(id);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + by, { steps: 5 });
      const [, now] = await middle(id);
      await page.mouse.up();
      return now - y;
    };
    await drag('int', -900);
    expect((await blocks())[0], 'the least height is not the automatic one').toBeLessThan(first[0] - 1);
    await border('int').dblclick();
    expect(await blocks()).toEqual(first);
    for (const id of ['vec', 'int', 'dispatch']) {
      const i = ['int', 'vec', 'dispatch'].indexOf(id);
      const before = await blocks();
      expect(await drag(id, 30), `the border of ${id} stays at the pointer`).toBeCloseTo(30, 0);
      expect((await blocks())[i], `each row of ${id} gets a part`).toBeGreaterThan(before[i] + 5);
      expect(await free()).toBeLessThan(12);
    }
    const [, y] = await middle('int');
    await border('int').press('ArrowUp');
    await expect(border('int')).toBeFocused();
    expect(Math.abs((await middle('int'))[1] - y + 20), 'the text can get larger').toBeLessThan(2);
    await border('int').press('ArrowDown');
    // a border that goes too far stops, without a scroll bar and with text of 10 px or more
    await drag('vec', 900);
    expect(await page.locator('#flow').evaluate((e) => [e.scrollWidth - e.clientWidth, e.scrollHeight - e.clientHeight])).toEqual([0, 0]);
    expect(12 * (await text())).toBeGreaterThanOrEqual(10);
    const kept = await blocks();
    await page.reload(); // the browser keeps the heights
    await run(page, oneAccumulator);
    expect(await blocks()).toEqual(kept);
    await border('int').dblclick();
    expect((await middle('int'))[1]).toBeLessThan(y - 10);
    await page.locator('#layout-toggle').click();
    await page.locator('#layout-reset').click();
    await arrange(page);
    await run(page, oneAccumulator);
    expect([await blocks(), await text()]).toEqual([first, size]);
  },

  async 'panes: the lower edge of a pane opens its next tab below it, and puts it back'(page) {
    await run(page, oneAccumulator);
    const tabs = () => page.locator('.tab').allTextContents();
    const first = await tabs();
    const [edge, border] = [page.locator('.splitter.is-edge'), page.locator('.splitter.is-col:not(.is-edge)')];
    const top = async (sel) => { const r = await place(page, sel); return [r.x + r.w / 2, r.y + r.h / 2]; };
    const [x, y] = await top('.splitter.is-edge');
    // slowly, because the player comes with the CPU flow and moves the edge: one change on each way
    let changes = 0;
    const to = async (from, end) => {
      for (let at = from; at !== end; at += Math.sign(end - from) * 5) {
        const was = await border.count();
        await page.mouse.move(x, at);
        changes += was !== (await border.count());
      }
    };
    const low = Math.round(y);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await to(low, low - 60);
    expect(changes, 'a pull of 60 px is enough').toBe(1);
    await to(low - 60, low - 200);
    expect([changes, Object.keys(await inView(page))]).toEqual([1, ['run-form', 'answer', 'flow-panel']]);
    await to(low - 200, low);
    expect([changes, await tabs(), Object.keys(await inView(page))]).toEqual([2, first, ['run-form', 'answer']]);
    await to(low, low - 300);
    await page.mouse.up();
    expect(changes).toBe(3);
    expect((await top('.splitter.is-col:not(.is-edge)'))[1], 'the border is at the pointer').toBeCloseTo(low - 295, -1);
    await expect(page.locator('.flow-block')).toHaveCount(4);
    // a pane above another one has no such edge
    await expect(edge).toHaveCount(0);
    const [, now] = await top('.splitter.is-col:not(.is-edge)');
    await page.mouse.move(x, now);
    await page.mouse.down();
    await page.mouse.move(x, low, { steps: 20 });
    await page.mouse.up();
    expect([await tabs(), await border.count()]).toEqual([first, 0]);
    // the arrow keys do the same
    await edge.press('ArrowUp');
    await expect(border).toBeFocused();
    expect(Object.keys(await inView(page))).toEqual(['run-form', 'answer', 'flow-panel']);
    for (let i = 0; i < 30 && (await border.count()); i++) await border.press('ArrowDown');
    await expect(edge).toBeFocused();
    expect(await tabs()).toEqual(first);
    await edge.press('ArrowUp');
    await page.getByRole('button', { name: 'Maximize: CPU flow' }).click();
    await expect(edge).toHaveCount(0);
  },

  async 'panes: the user can move a unit of the CPU flow to another place in its block'(page) {
    await arrange(page);
    const mixed = fourAccumulators.replace('loop:', 'loop:\n  vaddps %ymm9, %ymm10, %ymm11\n  vaddps %ymm9, %ymm10, %ymm12\n  vmovups %ymm0, (%rcx,%rax,4)'); // work for more units
    await run(page, mixed);
    await atCycle(page, 14);
    const list = page.locator('#flow-list');
    const text = await list.textContent();
    // the units of a block, line by line
    const order = (kind) => page.locator(`.flow-unit[data-kind="${kind}"]`).evaluateAll((l) => {
      const at = (e) => e.getBoundingClientRect();
      return l.sort((a, b) => at(a).y - at(b).y || at(a).x - at(b).x).map((e) => e.querySelector('text').textContent);
    });
    const unit = (name) => page.locator('.flow-unit').filter({ has: page.locator('text', { hasText: new RegExp(`^${name}$`) }) });
    const first = await order('vec');
    const drag = async (from, to) => {
      const [a, b] = [await unit(from).boundingBox(), await unit(to).boundingBox()];
      await page.mouse.move(a.x + 10, a.y + 8);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
      await expect(page.locator('.is-held')).toHaveCount(1);
      await page.mouse.up();
      await expect(page.locator('.is-held')).toHaveCount(0);
    };
    await drag('FP0', 'FP2');
    const moved = ['FP1', 'FP2', 'FP0', ...first.slice(3)];
    expect([first.slice(0, 3), await order('vec')]).toEqual([['FP0', 'FP1', 'FP2'], moved]);
    // each instruction goes with its unit
    const inside = await page.locator('.flow-token[data-block="execute"]').evaluateAll((l) =>
      l.filter((e) => e.dataset.units).map((e) => {
        const t = e.firstChild.getBoundingClientRect();
        return e.dataset.units.split(' ').some((n) => {
          const u = document.querySelector(`.flow-unit[data-unit="${n}"] > rect`).getBoundingClientRect();
          return t.x > u.x && t.right < u.right && t.y > u.y && t.bottom < u.bottom;
        });
      })
    );
    expect(inside.length).toBeGreaterThan(0);
    expect(inside).not.toContain(false);
    // a unit stays in its block
    const ints = await order('int');
    await drag('FP1', ints[0]);
    expect([await order('int'), await order('vec')]).toEqual([ints, moved]);
    // the keyboard: an arrow goes to the next unit, and Shift takes the unit along
    const at = (name) => page.locator(`.flow-place[aria-label="${name}"]`);
    await at('FP1').press('ArrowRight');
    await expect(at('FP2')).toBeFocused();
    await at('FP2').press('Shift+ArrowRight');
    await expect(at('FP2')).toBeFocused();
    const keyed = ['FP1', 'FP0', 'FP2', ...first.slice(3)];
    expect(await order('vec')).toEqual(keyed);
    // the browser keeps the order, also after a run for another CPU, here one with the same units
    await page.reload();
    await run(page, mixed, 'znver5');
    expect(await order('vec')).toEqual(first);
    await page.locator('.flow-place').first().press('Shift+ArrowRight');
    await run(page, mixed);
    expect(await order('vec')).toEqual(keyed);
    // and the place of a unit that has no work in the code between
    await run(page, fourAccumulators);
    expect(await order('vec')).toEqual(['FP1', 'FP0', 'FP4', 'FP5']);
    await at('FP1').press('Shift+ArrowRight');
    await run(page, mixed);
    expect(await order('vec')).toEqual(first);
    await at('FP0').press('Shift+ArrowRight');
    expect(await order('vec')).toEqual(keyed);
    await page.locator('#layout-toggle').click();
    await page.locator('#layout-reset').click();
    await front(page, '#flow');
    await expect.poll(() => order('vec')).toEqual(first);
    await atCycle(page, 14);
    expect(await list.textContent()).toBe(text);
    // the reset draws again also when the pane is back at its size before the charts follow
    const waiting = () => page.locator('.flow-block[data-block="waiting"] > rect').getAttribute('width');
    const usual = await waiting();
    await page.locator('[data-size="waiting"]').press('ArrowRight');
    expect(await waiting()).not.toBe(usual);
    await page.evaluate(() => ['layout-reset', 'tab-flow-panel'].forEach((id) => document.getElementById(id).click()));
    await expect.poll(waiting).toBe(usual);
    // the units of the new rows have other widths: a unit that comes under the pointer in this way does not move
    await run(page, 'loop:\n  cmp x0, x1\n  add x2, x2, #1\n  add x3, x3, #1\n  mul x5, x6, x7\n  sdiv x8, x9, x10\n  b.ne loop', 'neoverse-v2');
    const boxes = () => page.locator('.flow-unit[data-kind="int"]').evaluateAll((l) =>
      l.map((e) => {
        const { x, y, width, height } = e.firstChild.getBoundingClientRect();
        return { name: e.querySelector('text').textContent, x, y, width, height };
      })
    );
    const third = async () => {
      const names = (await boxes()).map((u) => u.name);
      for (const a of names) for (const b of names.filter((n) => n !== a)) for (const part of [0.1, 0.9]) {
        const now = await boxes();
        const [from, to] = [a, b].map((n) => now.find((u) => u.name === n));
        const [x, y] = [to.x + to.width * part, to.y + to.height / 2];
        await page.mouse.move(from.x + 10, from.y + 8);
        await page.mouse.down();
        await page.mouse.move(x, y);
        const under = (await boxes()).find((u) => x > u.x + 2 && x < u.x + u.width - 2 && y > u.y && y < u.y + u.height)?.name;
        if (under && under !== a && under !== b) return [x, y];
        await page.mouse.up();
      }
      throw new Error('no move puts a third unit under the pointer');
    };
    const [x, y] = await third();
    const after = await order('int');
    for (const by of [1, 2, 1, 0]) {
      await page.mouse.move(x + by, y);
      expect(await order('int'), `${by} px beside`).toEqual(after);
    }
    await page.mouse.up();
  },

  async 'panes: the CPU flow goes to a window of its own, and comes back'(page) {
    await arrange(page);
    await run(page, oneAccumulator);
    await atCycle(page, 14);
    const newWindow = async () => (await Promise.all([page.waitForEvent('popup'), page.getByRole('button', { name: 'New window: CPU flow' }).click()]))[0];
    const win = await newWindow();
    const errors = [];
    win.on('pageerror', (e) => errors.push(e.message));
    const list = (p) => p.locator('#flow-list').textContent();
    await expect(win.locator('#flow-cycle-value')).toContainText('cycle 14 of');
    await expect(win.locator('.flow-block')).toHaveCount(4);
    for (const sel of ['.header', 'footer', '#run', '.tab', '#answer']) await expect(win.locator(sel).first(), sel).toBeHidden();
    for (const sel of ['#flow-play', '.flow-unit >> nth=-1']) await expect(win.locator(sel), sel).toBeInViewport({ ratio: 1 });
    expect(await win.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBe(0);
    for (const sel of ['#flow-panel', '#cycle-bar', '#tab-flow-panel']) await expect(page.locator(sel), sel).toBeHidden();
    // the player is in the new window, and the timeline of the first window follows it
    await win.locator('#flow-step').click();
    await expect(page.locator('#flow-cycle-value')).toContainText('cycle 15 of');
    await expect(page.locator('#timeline .flow-cur')).toHaveCount(1);
    expect(await list(win)).toBe(await list(page));
    // a file that the user drops on the new window goes to the first one
    await win.evaluate((text) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([text], 'run.json'));
      document.body.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true }));
    }, readFileSync(new URL('./fixtures/skylake.issue.json', import.meta.url), 'utf8'));
    await expect(page.locator('.flow-unit').first()).toContainText('SKL');
    await expect.poll(() => list(win)).toBe(await list(page));
    await run(page, fourAccumulators);
    await expect(page.locator('.flow-unit').first()).not.toContainText('SKL');
    await expect(page.locator('#flow-cycle')).not.toHaveValue('0');
    await expect(win.locator('#flow-cycle')).toHaveValue(await page.locator('#flow-cycle').inputValue());
    await expect.poll(() => list(win)).toBe(await list(page));
    await page.locator('#theme-toggle').click();
    await expect(win.locator('html')).toHaveAttribute('data-theme', await page.locator('html').getAttribute('data-theme'));
    await win.locator('.flow-token').first().hover();
    await expect(page.locator('.hl')).toHaveCount(1); // its line in the editor
    await expect(win.locator('#flow-card')).toBeVisible();
    await expect(page.locator('#flow-card')).toBeHidden();
    // the key and the widths are the same in the two windows
    const width = async () => (await place(win, '.flow-block[data-block="waiting"] > rect')).w;
    const narrow = await width();
    await win.locator('[data-size="waiting"]').press('ArrowRight');
    expect(await width()).toBeGreaterThan(narrow + 10);
    await page.locator('#layout-toggle').click();
    await page.locator('#layout-reset').click();
    await expect.poll(width).toBeCloseTo(narrow, 0);
    await front(page, '#timeline');
    await win.reload(); // still the same results, and no change in the first window
    await expect(win.locator('#flow-cycle-value')).toHaveText(await page.locator('#flow-cycle-value').textContent());
    await expect(page.locator('#timeline')).toBeVisible();
    // no window shows an old run beside an error
    await page.locator('#asm').fill('no instruction');
    await page.locator('#run').click();
    await expect(page.locator('#error')).toBeVisible();
    await expect(win.locator('#flow svg')).toBeHidden();
    await run(page, oneAccumulator);
    await expect(win.locator('#flow svg')).toBeVisible();
    // the pane comes back to its place, and it is in front if the user opened no other tab there
    await win.close();
    await front(page, '#flow');
    const back = async () => {
      for (const sel of ['#flow-panel svg', '#cycle-bar']) await expect(page.locator(sel).first(), sel).toBeVisible();
      expect(Object.keys(await inView(page))).toEqual(['run-form', 'flow-panel']); // the reset gave the first layout
    };
    await back();
    await (await newWindow()).close();
    await back();
    // a first window that goes away takes the other one with it
    const last = await newWindow();
    await expect(last.locator('.flow-block')).toHaveCount(4);
    await Promise.all([last.waitForEvent('close'), page.reload()]);
    expect(errors).toEqual([]);
  },

  async 'two separate pages have their own folds'(page) {
    const other = await page.context().newPage();
    await other.goto('/');
    for (const p of [page, other]) {
      await p.setViewportSize({ width: 900, height: 800 });
      await run(p, oneAccumulator);
    }
    for (const p of [other, page]) {
      await p.locator('#heatmap-fold > summary').click();
      await expect(p.locator('#heatmap rect').first()).toBeVisible();
    }
  },

  async 'panes: a splitter sets the size of two panes, and the charts follow'(page) {
    await arrange(page);
    await run(page, oneAccumulator);
    const sideways = () => page.locator('#timeline').evaluate((e) => e.scrollWidth - e.clientWidth);
    expect(await sideways()).toBeGreaterThan(0);
    const [timeline, flow] = [await place(page, '#timeline-panel'), await place(page, '#flow-panel')];
    const bar = page.locator('.splitter.is-row').last();
    await bar.hover();
    await page.mouse.down();
    await page.mouse.move(flow.x + 450, 400, { steps: 5 });
    await page.mouse.up();
    const after = await place(page, '#timeline-panel');
    expect(after.right).toBeGreaterThan(flow.x + 440);
    expect(after.x).toBeCloseTo(timeline.x, 0);
    // a hidden pane costs no layout, so a drag with a long loop is as fast as with a short one
    expect(await page.locator('.is-off').evaluateAll((l) => l.map((e) => getComputedStyle(e).contentVisibility))).toEqual(Array(6).fill('hidden'));
    expect((await place(page, '#flow-panel')).right).toBeCloseTo(flow.right, 0);
    expect(await page.locator('#flow-panel').evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0); // only the diagram scrolls in a narrow pane
    await expect.poll(sideways).toBe(0); // the timeline is drawn again
    await page.locator('#timeline').evaluate((e) => e.scrollTo(0, 200));
    await bar.press('ArrowRight');
    await expect.poll(() => page.locator('#timeline').evaluate((e) => [e.scrollTop, e.childElementCount])).toEqual([200, 1]);
    await page.waitForTimeout(300);
    expect(await page.locator('#timeline').evaluate((e) => e.scrollTop), 'a redraw keeps the scroll').toBe(200);
    await bar.press('ArrowLeft');
    await expect(page.locator('#timeline line.flow-cur')).toHaveCount(1);
    const share = +(await bar.getAttribute('aria-valuenow'));
    await bar.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    expect(+(await bar.getAttribute('aria-valuenow'))).toBeLessThan(share - 4);
    // no pane gets too small to take back
    for (let i = 0; i < 40; i++) await page.keyboard.press('ArrowRight');
    expect((await place(page, '#flow-panel')).w).toBeGreaterThan(80);
  },

  async 'panes: a tab goes to each side of a pane, into its tabs and to a full side'(page) {
    await arrange(page);
    await run(page, oneAccumulator);
    const at = async (x, y) => { const r = await place(page, '#flow-panel'); return [r.x + x * r.w, r.y + y * r.h]; };
    const start = await inView(page);
    for (const [x, y, side] of [[0.1, 0.5, 'left'], [0.9, 0.5, 'right'], [0.5, 0.1, 'above'], [0.5, 0.9, 'below']]) {
      await dragTab(page, 'scope', ...(await at(x, y)));
      const [scope, flow] = [await place(page, '#scope'), await place(page, '#flow-panel')];
      const [a, b] = side === 'left' || side === 'above' ? [scope, flow] : [flow, scope];
      if (side === 'left' || side === 'right') expect([a.y, a.bottom, a.right < b.x], side).toEqual([b.y, b.bottom, true]);
      else expect([a.x, a.right, a.bottom < b.y], side).toEqual([b.x, b.right, true]);
      await expect(page.locator('.drop-mark')).toBeHidden();
      expect(Object.keys(await inView(page))).toEqual(['run-form', 'answer', 'flow-panel', 'timeline-panel', 'scope']);
    }
    await dragTab(page, 'scope', ...(await at(0.5, 0.5)));
    expect(await inView(page)).toEqual({ ...start, 'flow-panel': undefined, scope: start['flow-panel'] });
    // in front of another tab
    const other = await place(page, '#tab-flow-panel');
    await dragTab(page, 'scope', other.x + 5, other.y + 9);
    expect(await page.locator('.tabs', { has: page.locator('#tab-scope') }).locator('.tab').allTextContents()).toEqual(['Not in the model', 'CPU flow']);
    const dock = await place(page, '#dock');
    await dragTab(page, 'scope', dock.x + 600, dock.bottom - 4);
    const scope = await place(page, '#scope');
    expect(scope.w).toBeGreaterThan(dock.w - 12);
    for (const [id, box] of Object.entries(await inView(page))) if (id !== 'scope') expect(box[3], id).toBeLessThan(scope.y);
    await dragTab(page, 'scope', 700, dock.y - 10);
    expect((await place(page, '#scope')).w).toBeGreaterThan(dock.w - 12);
    expect((await place(page, '#scope')).bottom).toBeLessThan((await place(page, '#answer')).y);
    // a drop far outside of the panes and Escape stop a drag
    const now = await inView(page);
    await dragTab(page, 'scope', 700, dock.y - 40);
    expect(await inView(page)).toEqual(now);
    await dragTab(page, 'scope', 700, 500, async () => {
      await expect(page.locator('.drop-mark')).toBeVisible();
      await page.keyboard.press('Escape');
      await page.mouse.up();
    });
    expect(await inView(page)).toEqual(now);
    // the window gets one column during a drag
    await dragTab(page, 'scope', 700, 500, async () => {
      await page.setViewportSize({ width: 800, height: 900 });
      await expect(page.locator('.tab').first()).toBeHidden();
      await page.mouse.up();
    });
    await page.setViewportSize(wide);
    await expect.poll(() => inView(page)).toEqual(now);
  },

  async 'panes: the menu and the arrow keys do the same without a drag'(page) {
    await arrange(page);
    await run(page, oneAccumulator);
    await page.locator('#tab-answer').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#tab-instructions-panel')).toBeFocused();
    await expect(page.locator('#instructions-panel')).toBeVisible();
    await expect(page.locator('#answer')).toBeHidden();
    // the Tab key goes from the tab over the buttons into the pane
    for (const id of ['move-instructions-panel', 'full-instructions-panel', 'close-instructions-panel', 'instructions-panel']) {
      await page.keyboard.press('Tab');
      await expect(page.locator(`#${id}`)).toBeFocused();
    }
    const menu = page.getByRole('button', { name: 'Move: Instructions' });
    const move = async (name) => {
      await menu.press('Enter');
      await page.getByRole('button', { name, exact: true }).press('Enter');
      await expect(page.locator('#tab-instructions-panel')).toBeFocused();
    };
    await menu.press('Enter');
    await expect(page.getByRole('button', { name: 'Split: left' })).toBeFocused();
    const [button, list] = [await place(page, '#move-instructions-panel'), await place(page, '.menu:popover-open')];
    expect([list.y, list.right]).toEqual([button.bottom, button.right].map((v) => expect.closeTo(v, 0)));
    await page.keyboard.press('Escape');
    await expect(menu).toBeFocused();
    await move('Split: right');
    const [answer, table] = [await place(page, '#answer'), await place(page, '#instructions-panel')];
    expect([answer.y, answer.right < table.x]).toEqual([table.y, true]);
    await move('Full side: above');
    expect((await place(page, '#instructions-panel')).w).toBeGreaterThan(1580);
    await move('Into the tabs of CPU flow');
    await expect(page.locator('#flow-panel')).toBeHidden();
    await expect(page.locator('.tabs', { has: page.locator('#tab-flow-panel') }).locator('.tab')).toHaveCount(2);
  },

  async 'panes: close and maximize, and the list brings a pane back to its place'(page) {
    await arrange(page);
    await run(page, oneAccumulator);
    const start = await inView(page);
    await page.getByRole('button', { name: 'Close: Timeline' }).click();
    expect(Object.keys(await inView(page))).toContain('heatmap-panel');
    await expect(page.locator('#tab-heatmap-panel')).toBeFocused();
    await page.getByRole('button', { name: 'Close: CPU flow' }).click();
    await expect(page.locator('#layout-toggle')).toBeFocused();
    expect((await inView(page)).answer[2]).toBeGreaterThan(1580);
    await page.locator('#layout-toggle').click();
    for (const name of ['CPU flow', 'Timeline']) {
      await expect(page.getByRole('checkbox', { name, exact: true })).not.toBeChecked();
      await page.getByRole('checkbox', { name, exact: true }).click();
      await expect(page.getByRole('checkbox', { name, exact: true })).toBeChecked();
    }
    await page.keyboard.press('Escape');
    expect(await inView(page)).toEqual(start);
    await page.getByRole('button', { name: 'Maximize: Timeline' }).click();
    expect(Object.keys(await inView(page))).toEqual(['timeline-panel']);
    expect((await place(page, '#timeline-panel')).w).toBeGreaterThan(1580);
    await page.getByRole('button', { name: 'Restore: Timeline' }).click();
    expect(await inView(page)).toEqual(start);
    // a kept result gets a pane, and it goes when the user removes A
    await press(page, '#keep');
    await expect(page.locator('#compare')).toBeVisible();
    await expect(page.locator('#tab-compare')).toBeFocused();
    await page.locator('#unpin').click();
    expect(await inView(page)).toEqual(start);
    await expect(page.locator('#tab-compare')).toHaveCount(0);
  },

  async 'panes: the browser keeps them, and Reset gives the first layout'(page) {
    await run(page, oneAccumulator);
    const start = await inView(page);
    const answer = await place(page, '#answer');
    await dragTab(page, 'timeline-panel', answer.x + 300, answer.bottom - 20);
    await dragTab(page, 'run-form', answer.right - 40, answer.y + 100);
    await page.locator('.splitter.is-col:not(.is-edge)').press('ArrowUp');
    await page.getByRole('button', { name: 'Close: Result' }).click();
    const changed = await inView(page);
    expect(Object.keys(changed)).toEqual(['run-form', 'flow-panel', 'timeline-panel']);
    expect(changed['run-form'][0]).toBeGreaterThan(changed['flow-panel'][2]);
    await page.reload();
    await run(page, oneAccumulator);
    expect(await inView(page)).toEqual(changed);
    await page.locator('#layout-toggle').click();
    await page.locator('#layout-reset').click();
    expect(await inView(page)).toEqual(start);
    await page.reload();
    await run(page, oneAccumulator);
    expect(await inView(page)).toEqual(start);
  },

  async 'panes: no pane moves between two cycles, also after the window gets narrower'(page) {
    await arrange(page);
    await run(page, fourAccumulators);
    await page.setViewportSize({ width: 1010, height: 900 });
    await page.waitForTimeout(300); // the charts follow after 100 ms
    const last = +(await page.locator('#flow-cycle').getAttribute('max'));
    const heights = new Set();
    for (let c = 0; c <= last; c++) {
      await atCycle(page, c);
      heights.add(await page.locator('#cycle-bar').evaluate((e) => e.offsetHeight));
    }
    expect(heights.size).toBe(1);
  },

  async 'panes: a narrow window has one column, and a wide one has the panes again'(page) {
    await arrange(page);
    await run(page, oneAccumulator);
    await atCycle(page, 5);
    const start = await inView(page);
    await page.setViewportSize({ width: 800, height: 900 });
    await expect(page.locator('.tab').first()).toBeHidden();
    expect(await order(page)).toEqual(usual);
    const column = await inView(page);
    expect(Object.keys(column)).toEqual(['run-form', ...usual.slice(1).filter((id) => id !== 'cycle-bar')]);
    Object.values(column).reduce((a, b) => (expect(b[1]).toBeGreaterThanOrEqual(a[3]), b));
    await expect(page.locator('#flow-cycle-value')).toContainText('cycle 5 of');
    await page.setViewportSize(wide);
    await expect.poll(() => inView(page)).toEqual(start);
    await expect(page.locator('#flow-cycle-value')).toContainText('cycle 5 of');
    // print has one column too, with all panes in full
    await page.emulateMedia({ media: 'print' });
    expect(Object.keys(await inView(page))).toHaveLength(9);
    await expect(page.locator('.tab').first()).toBeHidden();
    expect((await place(page, 'body')).h).toBeGreaterThan(2000);
    expect(await page.locator('[data-pane]').evaluateAll((l) => l.filter((e) => e.scrollHeight > e.clientHeight + 1).map((e) => e.id))).toEqual([]);
    await page.emulateMedia({ media: null });
  },
});

// one planted defect for each task: [file, text, wrong text]
const defects = {
  'T1 what limits the loop, by how much, and why': ['answer.js', 'a.cycles / next.cycles', 'next.cycles / a.cycles'],
  'T2 the chain: in the editor, in the table and in the timeline': ['render.js', 'e.distance * n + e.to', 'e.to'],
  'the answer says in words why, and what can help': ['answer.js', "like('mov').length &&", 'false &&'],
  'the advice holds for most of the work on the units, and names a measured width': ['answer.js', '2 * workOf(like(...parts)) >= workOf(bound.uses)', 'like(...parts).length > 0'],
  'T3 the unused capacity, and the work that is free': ['answer.js', 'count(Math.max(0, of - used))', 'count(used)'],
  'T4 1 or 4 accumulators: which is faster for each element, and why': ['answer.js', 'v.analysis.cycles / (known ? v.elements : 1)', 'v.analysis.cycles'],
  'T5 a branch or no branch: the rate of mispredicted branches that decides': ['answer.js', '(100 * lead) / penalty', '(100 * penalty) / lead'],
  'T6 the same loop on two CPUs': ['render.js', 'kept = current;', 'kept = current; Object.defineProperty(kept, "cpu", { get: () => cpu.value });'],
  'T7 what the model leaves out, and the command that measures it': ['answer.js', 'writeText(text)', "writeText('')"],
  'T8 where each instruction waits: for operands or for a unit': ['answer.js', "wait('operands'),\n      wait('unit'),", "wait('unit'),\n      wait('operands'),"],
  'no bound explains the loop: the page says so and shows the candidates': ['render.js', 'a.complete && !a.limits.length ?', 'false ?'],
  'one bound explains 90% of the cycles: mostly, and the row limit is the reason for a short run': ['answer.js', 'a.mostly ? `mostly ${nameOf(a.mostly)}` :', ''],
  'a CPU without renaming has no physical registers that can be used up': ['answer.js', "stall === 'RAT' && a.reorderBuffer === 0", 'false'],
  'the dispatch row shows the width that a nop measured': ['analysis.js', 'skylake: 4, ', ''],
  'the chain row names the carry that dec keeps': ['answer.js', "const CARRY = ['adc', ", 'const CARRY = ['],
  'the cycles of a chain belong to the instruction that needs them': ['answer.js', 'leave.write - (enter.write - enter.latency)', 'leave.latency'],
  'the lines of code from gcc, which has other names than llvm-mca': ['render.js', 'json.CodeRegions[0].LoopBoundsView.Lines', 'null'],
  'the free capacity: no value below 0, and each name one time': ['answer.js', '!seen.has(u) && ', ''],
  'the copies that fit use the measured cycles of an instruction': ['answer.js', 'roomFor(a, k, measured)', 'roomFor(a, k)'],
  'the elements belong to one text, a new text starts without them': ['render.js', 'same?.elements ?? null', 'current?.elements ?? null'],
  'the comparison shows the code and the memory order of A and B': ['answer.js', 'if (A.analysis.alias !== B.analysis.alias)', 'if (false)'],
  'inner branches: a lead that they cannot use up, and the last branch closes the loop': ['answer.js', 'if (lead >= inner * penalty)', 'if (false)'],
  'a chain through memory needs the option, and the page offers it': ['render.js', "alias.checked ? ['-noalias=false']", "alias.checked ? ['-noalias=true']"],
  'a chain that an idiom breaks is no limit of the hardware': ['answer.js', 'if (inModelOnly(a)) {', 'if (false) {'],
  'the check against simdref names a wrong latency in the chain': ['render.js', 'say(modelCheck(ann, model));', "say('');"],
  'a step moves each token from its place in the last cycle': ['render.js', 'before.get(t.row) ?? { x, y, g: null }', '{ x, y, g: null }'],
  'the slider and a system with reduced motion draw a cycle without motion': ['render.js', 'if (stillPage.matches) motion = null;', ''],
  'a token shows the part of its latency that is over': ['model.js', 'cycle - r.issued + 1, r.executed', 'cycle - r.issued, r.executed'],
  'the card says what an instruction waits for, and the line below the slider names the chain': ['render.js', 'filter((w) => w.from === row)', 'filter((w) => w.to === row)'],
  'an edit marks the results as old, and the same text again removes the mark': ['render.js', 'asm.value !== shownModel.source', 'false'],
  'in one column a long code leaves room, and Run brings the answer into the window': ['render.js', "if (model.fromAsm) reveal(document.getElementById('headline'));", ''],
  'after a run the editor shows the line that limits the code': ['render.js', 'if (model.fromAsm) showLine(', 'if (false) showLine('],
  'the CPU flow opens with work in each stage, and only names the units without work': ['render.js', 'r.iter === model.iters >> 1', 'r.iter === 0'],
  'code for another architecture than the CPU changes the CPU, and the page says so': ['render.js', ': switched || (isExample', ': (isExample'],
  'the timeline: the wait column covers no bar, and the line of the cycle is not the red of the limit': ['../style.css', '#timeline { margin-right: 40px; }', ''],
  'the CPU flow: only the instructions of the limit are red': ['render.js', 'red.has(t.instr) ?', 'true ?'],
  'the CPU flow: an instruction that loads and calculates stays on the unit that calculates': ['render.js', "=== 'mem') === moves", "=== 'mem') !== moves"],
  'a block of the CPU flow folds to its name and the number of its instructions': ['render.js', '(hidden[fold] ?? 0) + 1', '1'],
  'panes: a new visit has the editor and one result, and the player comes with the CPU flow and the timeline': ['../style.css', ', :not(:has(:is(#flow-panel, #timeline-panel):not(.is-off)))', ''],
  'panes: the editor and each other pane scroll alone, and the page does not': ['../style.css', 'overflow: auto;\n    scrollbar-gutter', 'overflow: hidden;\n    scrollbar-gutter'],
  'panes: in a narrow window the first layout gives the CPU flow the width that it needs': ['layout.js', 'innerWidth < 1200 ? 26', 'innerWidth < 1200 ? 34'],
  'panes: the CPU flow shows all of its diagram, and the text follows the size of the pane': ['../style.css', '#flow svg { width: 100%; height: 100%;', '#flow svg {'],
  'panes: Waiting and Retire are one instruction wide, and the user can move their borders': ['flow-plan.js', 'side[id] ?? 0', '0'],
  'panes: the blocks of the CPU flow fill the height of the pane, and the user can move the borders between them': ['flow-plan.js', 'side[b.band] - b.h, side.cut', 'b.h, side.cut'],
  'panes: the lower edge of a pane opens its next tab below it, and puts it back': ['layout.js', 'above && !isAbove(e)', '!isAbove(e)'],
  'panes: the user can move a unit of the CPU flow to another place in its block': ['flow-plan.js', 'order.indexOf(a.u) - order.indexOf(b.u) || ', ''],
  'panes: the CPU flow goes to a window of its own, and comes back': ['render.js', 'drawAway && setFlowCycle(currentFlowModel, cycle)', '{}'],
  'two separate pages have their own folds': ['render.js', ' || !(flowAlone || drawAway)', ''],
  'panes: a splitter sets the size of two panes, and the charts follow': ['render.js', 'sizeWatch.observe(document.getElementById(id))', 'id'],
  'panes: a tab goes to each side of a pane, into its tabs and to a full side': ['layout.js', "side === 'left' || side === 'above' ? [group", "side === 'left' ? [group"],
  'panes: the menu and the arrow keys do the same without a drag': ['layout.js', 'panes.get(activeOf(n)).before(frame)', 'bars.append(frame)'],
  'panes: close and maximize, and the list brings a pane back to its place': ['layout.js', 'closed.delete(id);', ''],
  'panes: the browser keeps them, and Reset gives the first layout': ['layout.js', 'JSON.stringify({ tree, closed', 'JSON.stringify({ tree: start(), closed'],
  'panes: no pane moves between two cycles, also after the window gets narrower': ['render.js', 'if (currentFlowModel) pinCycleBar(currentFlowModel);\n    repaint();', 'repaint();'],
  'panes: a narrow window has one column, and a wide one has the panes again': ['layout.js', "dockQuery.addEventListener('change', setMode);", ''],
};

for (const [name, task] of Object.entries(tasks)) {
  test(name, async ({ page }) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('/');
    await task(page);
    expect(errors).toEqual([]);
  });
  test(`${name} (planted defect)`, async ({ page }) => {
    const [file, good, bad] = defects[name];
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    expect(source.split(good).length, `the defect must match one place: ${good}`).toBe(2);
    await page.route(new URL(`src/${file}`, 'http://127.0.0.1:8787/').href, (route) => route.fulfill({ contentType: file.endsWith('.css') ? 'text/css' : 'text/javascript', body: source.replace(good, () => bad) }));
    await page.goto('/');
    let failure = null;
    await task(page).catch((e) => (failure = e));
    expect(failure, 'the task passes on a broken page').not.toBeNull();
    expect(failure.message, 'the failure must come from a check, not from a time limit').toContain('expect(');
  });
}

test('a new visit starts with the CPU flow open and the details closed, and the browser keeps each fold', async ({ page }) => {
  await page.setViewportSize({ width: 990, height: 768 }); // a wide window has tabs, no folds
  await page.goto('/');
  await run(page, oneAccumulator);
  const toggle = page.locator('#flow-toggle');
  const folds = ['#flow-legend-fold', '#instructions-fold', '#timeline-fold', '#scope-fold'];
  await expect(page.locator('#flow svg .flow-block')).toHaveCount(4);
  for (const sel of ['#busy', '#heatmap', '#validation-table']) await expect(page.locator(sel)).toBeHidden();
  for (const sel of folds) {
    const body = page.locator(`${sel} > :not(summary)`).last();
    await expect(body).toBeVisible();
    await page.locator(`${sel} > summary`).click();
    await expect(body).toBeHidden();
  }
  await page.locator('#heatmap-fold summary').click();
  await expect(page.locator('#heatmap svg')).toBeVisible();
  await page.locator('#flow [data-fold="retire"]').click();
  await page.reload();
  await run(page, oneAccumulator);
  await expect(page.locator('#heatmap svg')).toBeVisible();
  await expect(page.locator('#busy')).toBeHidden();
  for (const sel of folds) await expect(page.locator(sel)).not.toHaveAttribute('open');
  await expect(page.locator('#flow [data-fold="retire"]')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#flow [data-fold="waiting"]')).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  for (const sel of ['#flow-panel', '#flow-play', '#flow-cycle', '#flow-status']) await expect(page.locator(sel)).toBeHidden();
  await expect(page.locator('#timeline line.flow-cur')).toHaveCount(0);
  await page.reload();
  await run(page, oneAccumulator);
  await expect(page.locator('#flow-panel')).toBeHidden();
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#flow svg .flow-block')).toHaveCount(4);
  expect(await onScreen(page, '#cycle-bar')).toBe(true);
});

test('stored panes with wrong values give the first layout, and one column does not use them', async ({ page }) => {
  const tabs = () => page.locator('.tab').evaluateAll((l) => l.map((e) => [e.id, e.ariaSelected, e.getBoundingClientRect().x, e.getBoundingClientRect().y]));
  const open = async (v) => {
    await page.evaluate((o) => localStorage.setItem('simd-labs-dock', o), v);
    await page.reload({ waitUntil: 'domcontentloaded' });
    return tabs();
  };
  await page.goto('/');
  const start = await tabs();
  expect(start).toHaveLength(6); // three panes start closed, and "A and B" needs a kept result
  const good = { size: 1, tabs: ['run-form', ...usual.filter((id) => id !== 'cycle-bar')], active: 'scope' };
  const stored = (tree, closed = []) => JSON.stringify({ tree, closed });
  for (const v of ['x', 'null', '5', '{}', stored(5), stored({ size: 1, dir: 'row', kids: [null] }), stored({ ...good, size: 0 }), stored({ ...good, tabs: good.tabs.slice(1) }), stored(good, 5)]) {
    expect(await open(v), v).toEqual(start);
  }
  expect((await open(stored(good, ['answer', 'other']))).filter((t) => t[1] === 'true').map((t) => t[0])).toEqual(['tab-scope']);
  await expect(page.locator('.tab')).toHaveCount(8);
  await front(page, '#run-form');
  await run(page, oneAccumulator);
  await front(page, '#scope');
  expect(Object.keys(await inView(page))).toEqual(['scope']);
  for (const width of [800, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect.poll(async () => Object.keys(await inView(page)).length, String(width)).toBe(9);
    await expect(page.locator('#layout-toggle')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  }
});

test('Ctrl+Enter runs, and an edit removes the marks of the old run', async ({ page }) => {
  await page.goto('/');
  await run(page, oneAccumulator);
  await expect(page.locator('#asm-gutter .is-limit')).toHaveCount(1);
  await page.locator('#asm').fill(shuffles);
  await expect(page.locator('#asm-gutter .is-limit')).toHaveCount(0);
  await page.locator('#cpu').selectOption('skylake');
  await page.locator('#asm').press('Control+Enter');
  await expect(page.locator('#headline')).toContainText('5.00 cycles');
});

test('a JSON file of a stock llvm-mca has no limit, and the page says unknown', async ({ page }) => {
  await page.goto('/');
  await page.locator('#file').setInputFiles('test/fixtures/znver4-i100.json');
  await expect(page.locator('#headline')).toContainText('Limit: unknown. This file has no dependencies and no unit sets.');
  expect((await row(page, '.free', 'Execution units'))[0]).toBe('Execution units: unknown');
  await expect(page.locator('.is-limit')).toHaveCount(0);
  await expect(page.locator('#alias-field')).toBeHidden();
  // 10 iterations in the timeline, then 3
  await expect(page.locator('#headline')).toContainText('cycles per iteration in the model, the warm-up can be a part of it');
  await page.locator('#file').setInputFiles('test/fixtures/skylake.json');
  await expect(page.locator('#headline')).toContainText('cycles per iteration in the model, with the warm-up');
  await expect(page.locator('#scope-body')).toContainText('cycles:u (with the warm-up) and');
});

for (const theme of ['light', 'dark']) {
  for (const [w, h] of [[1920, 1080], [1366, 768], [390, 844]]) {
    test(`${theme} at ${w}x${h}: no page scroll sideways, and the answer has contrast`, async ({ browser }) => {
      const context = await browser.newContext({ colorScheme: theme, viewport: { width: w, height: h }, storageState: { cookies: [], origins: [] } });
      const page = await context.newPage();
      await page.goto('/');
      await run(page, oneAccumulator);
      await page.locator('#keep').click();
      await run(page, fourAccumulators);
      const m = await page.evaluate(() => {
        const rgb = (c) => { const x = document.createElement('canvas').getContext('2d'); x.fillStyle = c; x.fillRect(0, 0, 1, 1); return [...x.getImageData(0, 0, 1, 1).data]; };
        const lum = (c) => { const [r, g, b] = rgb(c).slice(0, 3).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
        const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
        const back = (e) => { for (; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (rgb(c)[3] === 255) return c; } return 'white'; };
        const texts = [...document.querySelectorAll('#compare *, #answer *, #scope *, .instructions *, #asm-gutter .is-limit')].filter((e) => e.getClientRects().length && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()));
        const bars = [...document.querySelectorAll('.bar')];
        return {
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          surface: lum(back(document.querySelector('#answer'))),
          count: texts.length,
          text: Math.min(...texts.map((e) => ratio(getComputedStyle(e).color, back(e)))),
          bar: Math.min(...bars.map((e) => ratio(getComputedStyle(e).backgroundColor, back(e.parentElement)))),
        };
      });
      expect(m.overflow).toBeLessThanOrEqual(0);
      if (theme === 'dark') expect(m.surface, 'the dark theme is dark').toBeLessThan(0.05);
      else expect(m.surface, 'the light theme is light').toBeGreaterThan(0.8);
      expect(m.count).toBeGreaterThan(50);
      expect(m.text).toBeGreaterThanOrEqual(4.5);
      expect(m.bar).toBeGreaterThanOrEqual(3);
      await context.close();
    });
  }
}
