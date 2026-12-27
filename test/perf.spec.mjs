// The eight tasks of a performance engineer, each from a new visit to the end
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
const text = async (page, sel) => (await page.locator(sel).innerText()).split('\n').join(' ');
const cells = (page, sel) => page.locator(sel).evaluate((t) => [...t.rows].map((r) => [...r.cells].map((c) => c.innerText.trim())));
// the row of a table whose first cell starts with a name
const row = async (page, sel, name) => (await cells(page, sel)).find((r) => r[0].startsWith(name)) ?? [];
const atCycle = (page, cycle) => page.locator('#flow-cycle').fill(String(cycle));
// the place of each token on the page, by its label
const tokens = (page) => page.locator('.flow-token').evaluateAll((l) => Object.fromEntries(l.map((g) => { const r = g.querySelector('rect').getBoundingClientRect(); return [g.querySelector('text').textContent, [r.x, r.y]]; })));
// holds each animation of the flow at a time, or ends it
const freeze = (page, time) => page.evaluate((t) => { for (const a of document.querySelector('#flow').getAnimations({ subtree: true })) { if (t === 'end') a.finish(); else { a.pause(); a.currentTime = t; } } }, time);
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
    expect(await text(page, '#headline')).toContain('Limit: mostly execution units. The highest bound (execution units) is 1.20 cycles, the loop takes 1.33.');
    expect(await text(page, '#evidence')).toContain('Candidates');
    await expect(page.locator('.is-limit, .tag')).toHaveCount(0);
    await expect(page.locator('#chain-key')).toBeHidden();
    await expect(page.locator('#flow-chain-key')).toBeHidden();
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
    expect(await cells(page, '.bounds')).toContainEqual(['Dispatch limit', '4.00', '', '24 micro-ops, 6 slots each cycle. The CPU has 4 (measured with nop): this bound can be too low, and the free capacity too high.']);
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
    expect(free.map((r) => r[0])).toContain('Divider');
    expect(free.at(-1)[0]).toBe('Not used: Port 2, Port 3, Port 4 and Port 7');
  },

  async 'the copies that fit use the measured cycles of an instruction'(page) {
    await openSimdref(page);
    await run(page, `loop:\n${'  vmulss %xmm1, %xmm0, %xmm0\n'.repeat(3)}  vdivps %ymm9, %ymm8, %ymm12\n  decq %rcx\n  jne loop`, 'alderlake');
    // 12 cycles: the model has 1 cycle for each vdivps, uops.info measured 5
    await expect(page.locator('#model-check')).not.toHaveText('Checking the instruction values against simdref.');
    expect((await row(page, '.instructions', '5')).at(-1)).toBe('1 with measured values, 11 in the model');
  },

  async 'the elements belong to one text, a new text starts with 1'(page) {
    await run(page, oneAccumulator);
    await page.locator('#keep').click();
    await run(page, fourAccumulators);
    await page.getByLabel('Elements per iteration of B').fill('4');
    await run(page, oneAccumulator);
    expect(await text(page, '#compare .verdict')).toContain('A and B take the same number of cycles for each iteration.');
  },

  async 'the comparison shows the code and the memory order of A and B'(page) {
    await run(page, memorySum, 'skylake');
    await page.locator('#keep').click();
    await page.getByLabel('Loads wait for each earlier store').check();
    await ran(page);
    expect(await row(page, '.compare', 'Code')).toEqual(['Code', 'movss (%rsi), %xmm0', 'movss (%rsi), %xmm0']);
    expect(await row(page, '.compare', 'Loads wait')).toEqual(['Loads wait for each earlier store', 'no', 'yes']);
  },

  async 'inner branches: a lead that they cannot use up, and the last branch closes the loop'(page) {
    await run(page, `${withBranch}\n  ret`, 'alderlake');
    expect(await text(page, '#scope-body')).not.toContain('This loop has 2 inner branches.');
    await run(page, withBranch, 'alderlake');
    await page.locator('#keep').click();
    // 4 dependent divisions: the lead is more than the 14 cycles of a mispredicted branch
    await run(page, `loop:\n${'  vdivss %xmm1, %xmm0, %xmm0\n'.repeat(4)}  decq %rcx\n  jne loop`, 'alderlake');
    expect(await text(page, '#compare-body')).toContain('A keeps its lead of 43.00 cycles, even when each inner branch mispredicts.');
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
    // uops.info has no Raptor Lake
    await page.locator('#keep').click();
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
    expect(await check.innerText()).toBe('Check these values of the model first, simdref has other measured values: vfmadd231ps latency in the chain 6, measured 4 (line 4). With the measured values the loop needs at least 4.00 cycles.');
  },

  async 'a step moves each token from its place in the last cycle'(page) {
    await run(page, oneAccumulator);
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
    const seen = [];
    for (let cycle = 0; cycle < 25; cycle++) {
      await atCycle(page, cycle);
      const part = await page.locator('.flow-token[data-iter="0"][data-instr="1"] .flow-progress').evaluateAll((l) => l.map((e) => parseFloat(getComputedStyle(e).strokeDasharray)));
      const note = (await page.locator('#flow-list li').allTextContents()).filter((t) => t.startsWith('execute: 0:vfmadd231ps:4 '));
      if (part.length || note.length) seen.push([...part, note.join().split(', ').find((t) => t.startsWith('cycle '))]);
    }
    expect(seen.map(([, note]) => note)).toEqual(Array.from({ length: 11 }, (_, i) => `cycle ${i + 1} of 11`));
    seen.forEach(([part], i) => expect(part).toBeCloseTo((i + 1) / 11, 3));
  },

  async 'a result goes to the instruction that waited for it, thick on the limiting chain'(page) {
    await run(page, oneAccumulator);
    // rows of 5 instructions: 1 is the multiply-add of iteration 0, 6 the one of iteration 1
    const chain = page.locator('.flow-result[data-from="1"][data-to="6"]');
    let cycle = 0;
    while (cycle < 40 && !(await chain.count())) await atCycle(page, ++cycle);
    await expect(chain).toHaveClass('flow-result is-limit');
    await expect(page.locator('#flow-chain-key')).toBeVisible();
    await expect(page.locator('#flow-list li', { hasText: ' 1:vfmadd231ps:4 ' })).toContainText('YMM0 comes from 0:vfmadd231ps:4');
    const gap = await page.evaluate(() => {
      const dot = document.querySelector('.flow-result[data-to="6"] circle').getBoundingClientRect();
      const token = document.querySelector('.flow-token[data-iter="1"][data-instr="1"] rect').getBoundingClientRect();
      const [x, y] = [dot.x + dot.width / 2, dot.y + dot.height / 2];
      return Math.max(token.left - x, x - token.right, token.top - y, y - token.bottom);
    });
    expect(gap, 'the line ends at the token').toBeLessThanOrEqual(1);
    // the load ends the wait of the first multiply-add, and it is not on the chain
    for (cycle = 0; cycle < 40 && !(await page.locator('.flow-result[data-from="0"][data-to="1"]').count()); ) await atCycle(page, ++cycle);
    await expect(page.locator('.flow-result[data-from="0"][data-to="1"]')).toHaveClass('flow-result');
  },

  async 'a block of the CPU flow folds to its name and the number of its instructions'(page) {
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

// one planted defect for each task: [file, text, wrong text]
const defects = {
  'T1 what limits the loop, by how much, and why': ['answer.js', 'a.cycles / next.cycles', 'next.cycles / a.cycles'],
  'T2 the chain: in the editor, in the table and in the timeline': ['render.js', 'e.distance * n + e.to', 'e.to'],
  'T3 the unused capacity, and the work that is free': ['answer.js', 'count(Math.max(0, of - used))', 'count(used)'],
  'T4 1 or 4 accumulators: which is faster for each element, and why': ['answer.js', '(v) => v.analysis.cycles / v.elements', '(v) => v.analysis.cycles'],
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
  'the free capacity: no value below 0, and each name one time': ['answer.js', '!shown.has(model.units[u].name)', '!seen.has(u)'],
  'the copies that fit use the measured cycles of an instruction': ['answer.js', 'roomFor(a, k, measured)', 'roomFor(a, k)'],
  'the elements belong to one text, a new text starts with 1': ['render.js', 'same?.elements ?? 1', 'current?.elements ?? 1'],
  'the comparison shows the code and the memory order of A and B': ['answer.js', 'if (A.analysis.alias !== B.analysis.alias)', 'if (false)'],
  'inner branches: a lead that they cannot use up, and the last branch closes the loop': ['answer.js', 'if (lead >= inner * penalty)', 'if (false)'],
  'a chain through memory needs the option, and the page offers it': ['render.js', "alias.checked ? ['-noalias=false']", "alias.checked ? ['-noalias=true']"],
  'a chain that an idiom breaks is no limit of the hardware': ['answer.js', 'if (inModelOnly(a)) {', 'if (false) {'],
  'the check against simdref names a wrong latency in the chain': ['render.js', 'check.textContent = modelCheck(ann, model);', "check.textContent = '';"],
  'a step moves each token from its place in the last cycle': ['render.js', 'before.get(t.row) ?? { x, y, g: null }', '{ x, y, g: null }'],
  'the slider and a system with reduced motion draw a cycle without motion': ['render.js', 'if (stillPage.matches) motion = null;', ''],
  'a token shows the part of its latency that is over': ['model.js', 'cycle - r.issued + 1, r.executed', 'cycle - r.issued, r.executed'],
  'a result goes to the instruction that waited for it, thick on the limiting chain': ['render.js', 'const limit = chain.some(', 'const limit = !chain.some('],
  'a block of the CPU flow folds to its name and the number of its instructions': ['render.js', '(hidden[fold] ?? 0) + 1', '1'],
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

test('a new visit starts with the CPU flow open and the details closed, and the browser keeps each fold', async ({ page }) => {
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
