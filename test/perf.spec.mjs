// The eight tasks of a performance engineer, each from a new visit to the end
// state. Each task runs twice: on the page, where it must pass, and on a copy
// of the page with one planted defect, where it must fail.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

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

const ran = (page) => page.waitForFunction(() => document.querySelector('#run').textContent === 'Run' && !document.querySelector('#out').hidden);
async function run(page, asm, cpu = 'znver4') {
  await expect(page.locator('#run')).toBeEnabled({ timeout: 60000 });
  await page.locator('#cpu').selectOption(cpu);
  await page.locator('#asm').fill(asm);
  await page.locator('#run').click();
  await ran(page);
}
const text = async (page, sel) => (await page.locator(sel).innerText()).split('\n').join(' ');
const cells = (page, sel) => page.locator(sel).evaluate((t) => [...t.rows].map((r) => [...r.cells].map((c) => c.innerText.trim())));
// the row of a table whose first cell starts with a name
const row = async (page, sel, name) => (await cells(page, sel)).find((r) => r[0].startsWith(name)) ?? [];
const onScreen = (page, sel) => page.locator(sel).evaluate((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });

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
    // one click and no scroll
    for (const sel of ['#headline', '.bounds']) expect(await onScreen(page, sel), `${sel} on the first screen`).toBe(true);
    expect(await page.evaluate(() => scrollY)).toBe(0);
  },

  async 'T2 the chain: in the editor, in the table and in the timeline'(page) {
    await run(page, oneAccumulator);
    expect(await page.locator('#asm-gutter .is-limit').allTextContents()).toEqual(['4']);
    const rows = await cells(page, '.instructions');
    expect(rows.filter((r) => r[2]).map((r) => [r[0], r[2]])).toEqual([['Line', 'Slowest chain'], ['4', '4 cycles, YMM0 limit']]);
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
    await page.locator('#keep').click();
    await run(page, fourAccumulators);
    await page.getByLabel('Elements per iteration of A').fill('8');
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
    expect(await text(page, '#scope-body')).toContain('This loop has 1 inner branch. The model runs each line in order and never mispredicts. Its table gives 14 cycles');
    await page.locator('#keep').click();
    await run(page, withoutBranch, 'alderlake');
    // the multiply chain needs 3 cycles, the branch version 1: a lead of 2 cycles, 2 / 14 = 14.29%
    expect(await text(page, '#compare .verdict')).toContain('A is faster: B needs 3.00 times the cycles of A for each iteration.');
    expect(await text(page, '#compare-body')).toContain('A loses its lead of 2.00 cycles when more than 14.29% of its iterations mispredict.');
  },

  async 'T6 the same loop on two CPUs'(page) {
    await run(page, oneAccumulator, 'znver4');
    await page.locator('#keep').click();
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
    expect(await text(page, '#headline')).toContain('Limit: not determined. The highest bound (execution units) explains 1.20 of 1.33 cycles.');
    expect(await text(page, '#evidence')).toContain('Candidates');
    await expect(page.locator('.is-limit, .tag')).toHaveCount(0);
    await expect(page.locator('#chain-key')).toBeHidden();
  },

  async 'a chain through memory needs the option, and the page offers it'(page) {
    await run(page, memorySum, 'skylake');
    expect(await text(page, '#headline')).toContain('1.00 cycles');
    expect(await text(page, '#scope-body')).toContain('Loads do not wait for earlier stores here.');
    await page.getByLabel('Loads wait for each earlier store').check();
    await ran(page);
    // load 5 + add 4 + store 1
    expect(await text(page, '#headline')).toContain('10.00 cycles');
    expect(await text(page, '#headline')).toContain('Limit: dependency chain.');
    expect(await page.locator('#scope code').last().innerText()).toContain(' -noalias=false ');
  },

  async 'a chain that an idiom breaks is no limit of the hardware'(page) {
    await run(page, zeroIdiom, 'alderlake');
    const head = await text(page, '#headline');
    expect(head).toContain('8.00 cycles per iteration in the model');
    expect(head).toContain('Limit: dependency chain in the model only. This limit is not real: the hardware breaks the chain at vxorps (line 2), because the result is the same for each value of XMM0. The next bound is 1.50 cycles (dispatch). The cycles and the free capacity on this page are too high.');
    expect((await cells(page, '.bounds'))[0]).toEqual(['Dependency chain in the model only limit', '8.00', '', 'vxorps (line 2) 1 cycle, then vcvtsi2sd (line 3) 7 cycles, then the next iteration. Through XMM0.']);
    // the model of Skylake knows the idiom
    await page.locator('#keep').click();
    await run(page, zeroIdiom, 'skylake');
    expect(await text(page, '#headline')).not.toContain('not real');
    expect(await text(page, '#compare .verdict')).toContain('The hardware does not have the limit of A.');
  },

  async 'the check against simdref names a wrong latency of the model'(page) {
    await run(page, oneAccumulator, 'alderlake');
    const check = (latency, pair, kind = 'measured', cycles = 6) => page.evaluate(async ([latency, pair, kind, cycles]) => {
      const { modelCheck } = await import('/src/answer.js');
      const asm = ['vdivpd %ymm2, %ymm1, %ymm3', 'vfmadd231ps %ymm2, %ymm1, %ymm0', 'jne loop'];
      const rows = asm.map((instruction, k) => ({
        instruction,
        mca: { latency: [15, 6, 1][k], rthroughput: [1, 0.5, 0.5][k] },
        ref: { latency: '-', rthroughput: ['8.00', '0.50', '7.12'][k], kind, latencyPairs: k === 1 ? [{ start: 'ymm1', target: 'ymm0', value: '9' }, { start: 'ymm0', target: 'ymm0', value: pair }] : [] },
        diff: { latency: [null, latency, null][k], rthroughput: [-7, 0, -6.62][k] },
      }));
      const analysis = { cycles, bounds: [{ kind: 'latency', chain: [{ from: 1, to: 1, latency: 6, distance: 1 }] }] };
      return modelCheck({ rows }, { instructions: asm, lines: [2, 3, 4], analysis });
    }, [latency, pair, kind, cycles]);
    expect(await check(0, '4')).toBe('Check these values of the model first, simdref has other measured values: vdivpd cycles per instruction 1, measured 8.00 (line 2); vfmadd231ps latency in the chain 6, measured 4 (line 3).');
    expect(await check(0, '6')).not.toContain('chain');
    // a loop of 9 cycles: a chain of 4 or 6 cannot change it, a chain of 9 can
    expect(await check(0, '4', 'measured', 9)).not.toContain('chain');
    expect(await check(0, '9', 'measured', 9)).toContain('latency in the chain 6, measured 9 (line 3)');
    expect(await check(0, '4', 'modeled')).toBe('simdref has a measured value for 0 of 3 instructions, and none is more than 1 cycle away from the model.');
  },
};

// one planted defect for each task: [file, text, wrong text]
const defects = {
  'T1 what limits the loop, by how much, and why': ['answer.js', 'a.cycles / next.cycles', 'next.cycles / a.cycles'],
  'T2 the chain: in the editor, in the table and in the timeline': ['render.js', 'e.distance * n + e.to', 'e.to'],
  'T3 the unused capacity, and the work that is free': ['answer.js', '`${count(of - used)} of', '`${count(used)} of'],
  'T4 1 or 4 accumulators: which is faster for each element, and why': ['answer.js', '(v) => v.analysis.cycles / v.elements', '(v) => v.analysis.cycles'],
  'T5 a branch or no branch: the rate of mispredicted branches that decides': ['answer.js', '(100 * lead) / penalty', '(100 * penalty) / lead'],
  'T6 the same loop on two CPUs': ['render.js', 'kept = current;', 'kept = current; Object.defineProperty(kept, "cpu", { get: () => cpu.value });'],
  'T7 what the model leaves out, and the command that measures it': ['answer.js', 'writeText(text)', "writeText('')"],
  'T8 where each instruction waits: for operands or for a unit': ['answer.js', "wait('operands'),\n      wait('unit'),", "wait('unit'),\n      wait('operands'),"],
  'no bound explains the loop: the page says so and shows the candidates': ['render.js', 'a.complete && !a.limits.length ?', 'false ?'],
  'a chain through memory needs the option, and the page offers it': ['render.js', "alias.checked ? ['-noalias=false']", "alias.checked ? ['-noalias=true']"],
  'a chain that an idiom breaks is no limit of the hardware': ['answer.js', "} else if (a.limits[0].kind === 'idiom') {", '} else if (false) {'],
  'the check against simdref names a wrong latency of the model': ['answer.js', 'p.start === p.target', 'p.start !== p.target'],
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
    await page.route(`**/src/${file}`, (route) => route.fulfill({ contentType: 'text/javascript', body: source.replace(good, () => bad) }));
    await page.goto('/');
    let failure = null;
    await task(page).catch((e) => (failure = e));
    expect(failure, 'the task passes on a broken page').not.toBeNull();
    expect(failure.message, 'the failure must come from a check, not from a time limit').toContain('expect(');
  });
}

test('a new visit starts with the folds closed, and the browser keeps the open ones', async ({ page }) => {
  await page.goto('/');
  await run(page, oneAccumulator);
  const toggle = page.locator('#flow-toggle');
  for (const sel of ['#cycle-bar', '#flow-panel', '#busy', '#heatmap', '#validation-table']) await expect(page.locator(sel)).toBeHidden();
  await expect(page.locator('#timeline line.flow-cur')).toHaveCount(0);
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#flow svg .flow-block')).toHaveCount(4);
  expect(await onScreen(page, '#cycle-bar')).toBe(true);
  await page.locator('#heatmap-fold summary').click();
  await expect(page.locator('#heatmap svg')).toBeVisible();
  await page.reload();
  await run(page, oneAccumulator);
  await expect(page.locator('#flow svg')).toBeVisible();
  await expect(page.locator('#heatmap svg')).toBeVisible();
  await expect(page.locator('#busy')).toBeHidden();
  await toggle.click();
  await expect(page.locator('#flow-panel')).toBeHidden();
  await expect(page.locator('#timeline line.flow-cur')).toHaveCount(0);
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
        const texts = [...document.querySelectorAll('#compare *, #answer *, #scope *, .instructions *, #asm-gutter .is-limit')].filter((e) => e.checkVisibility() && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()));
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
