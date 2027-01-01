// Loop or block, throughput and latency: the select `Code`, the two figures and the words.
import { test, expect } from '@playwright/test';

test.use({ storageState: { cookies: [], origins: [] }, viewport: { width: 1366, height: 768 } });

const body = '  vfmadd231ps (%rsi), %ymm15, %ymm0\n';
const block = body;
const loop = `loop:\n${body}  decq %rcx\n  jne loop\n`;
// a prologue, a vector loop, a scalar loop and a ret
const fn = `sum:
  xorl %eax, %eax
  vxorps %ymm0, %ymm0, %ymm0
.Lvec:
  vaddps (%rdi,%rax,4), %ymm0, %ymm0
  addq $8, %rax
  cmpq %rsi, %rax
  jb .Lvec
.Ltail:
  vaddss (%rdi,%rax,4), %xmm0, %xmm0
  incq %rax
  cmpq %rdx, %rax
  jb .Ltail
  ret
`;

const select = (page) => page.locator('#code');
const entries = (page) => page.locator('#code option').allTextContents();
const figures = (page) => page.locator('#headline .cycles').allInnerTexts();
async function ran(page) {
  await expect(page.locator('#run')).toHaveText('Run', { timeout: 60000 });
  await expect(page.locator('#out')).toBeVisible({ timeout: 60000 });
}
async function run(page, asm) {
  await expect(page.locator('#run')).toBeEnabled({ timeout: 60000 });
  await page.locator('#asm').fill(asm);
  await page.locator('#run').click();
  await ran(page);
}
const open = async (page) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  return errors;
};

test('the select follows the text, and a choice stays while its entry does', async ({ page }) => {
  const errors = await open(page);
  await expect(select(page)).toHaveValue('Loop, lines 3 to 9'); // the example
  await page.locator('#asm').fill(block);
  expect(await entries(page)).toEqual(['All lines, as a block', 'All lines, as a loop body']);
  await expect(select(page)).toHaveValue('All lines, as a block');
  await page.locator('#asm').fill(fn);
  expect(await entries(page)).toEqual(['Loop, lines 4 to 8', 'Loop, lines 9 to 13', 'All lines, as a block', 'All lines, as a loop body']);
  await expect(select(page)).toHaveValue('Loop, lines 4 to 8');
  await select(page).selectOption('Loop, lines 9 to 13');
  await ran(page);
  await page.locator('#asm').fill(`${fn}  nop\n`);
  await expect(select(page)).toHaveValue('Loop, lines 9 to 13');
  // the entry goes away with the line: the default comes back
  await page.locator('#asm').fill(`\n${fn}`);
  await expect(select(page)).toHaveValue('Loop, lines 5 to 9');
  expect(errors).toEqual([]);
});

test('a change of the select runs again: two figures and the words of a block and of a loop', async ({ page }) => {
  const errors = await open(page);
  await run(page, block);
  expect(await figures(page)).toEqual(['0.50 cycles per run in the model', '11 cycles from start to end of one run alone (latency)']);
  await expect(page.locator('#evidence .path')).toHaveText('Latency: the longest path takes 11 cycles, vfmadd231ps (line 1) 11 cycles. Dispatch and units add no cycles.');
  await expect(page.locator('#headline .serial')).toHaveText('If each run needs the result of the run before it, as in a loop: at least 4.00 cycles per run, through vfmadd231ps (line 1).');
  await expect(page.locator('.bounds caption')).toHaveText('The block needs at least this many cycles per run');
  await expect(page.locator('#run-stats')).toContainText('c/run');
  await expect(page.locator('#notice')).toContainText('Showing runs 0-9 of 100.');
  await expect(page.locator('#scope-body')).toContainText('in a loop that gives each run independent inputs');
  await expect(page.locator('#scope-body')).toContainText('Stock llvm-mca has no option for independent runs');
  await expect(page.locator('#flow-legend')).toContainText('run:mnemonic:line (run 0 is the first pass through the block');
  await expect(page.locator('#timeline-table th').first()).toHaveText('Run');
  // no word of a loop stays in the answer
  expect(await page.locator('#answer #headline, #evidence, #instructions').allInnerTexts()).not.toContainEqual(expect.stringMatching(/iteration|the loop/));

  await select(page).selectOption('All lines, as a loop body');
  await expect(page.locator('#headline')).toContainText('cycles per iteration', { timeout: 60000 });
  expect(await figures(page)).toEqual(['4.00 cycles per iteration in the model', '11 cycles from start to end of one iteration alone (latency)']);
  await expect(page.locator('#headline .serial')).toHaveCount(0);
  await expect(page.locator('#flow-legend')).toContainText('iteration:mnemonic:line');
  await expect(page.locator('#scope-body')).toContainText('The same model on the command line:');
  expect(errors).toEqual([]);
});

test('a block with a branch: both sides count in the model', async ({ page }) => {
  await open(page);
  await run(page, `  jz skip\n${body}skip:\n`);
  await expect(select(page)).toHaveValue('All lines, as a block');
  await expect(page.locator('#scope-body')).toContainText('This block has 1 branch. The model runs each line one time, so the lines on both sides of a branch count, and it never mispredicts.');
});

test('the latency is from a run of one iteration: no later one takes the divider first', async ({ page }) => {
  await open(page);
  await run(page, 'vdivsd %xmm1, %xmm2, %xmm3\nvdivsd %xmm3, %xmm4, %xmm5\n');
  // as a loop body: iteration 0 of the 100 takes 28 here
  await select(page).selectOption('All lines, as a loop body');
  await expect(page.locator('#headline .cycles').nth(1)).toHaveText('26 cycles from start to end of one iteration alone (latency)', { timeout: 60000 });
});

test('a loop in the middle of a function: its lines only, with the numbers of the editor', async ({ page }) => {
  const errors = await open(page);
  await run(page, fn);
  await expect(page.locator('#instructions tr td:first-child')).toHaveText(['5', '6', '7', '8']);
  await expect(page.locator('#headline')).toContainText('cycles per iteration');
  await expect(page.locator('#scope-body')).toContainText('with LLVM-MCA-BEGIN and LLVM-MCA-END comments around the loop');
  await select(page).selectOption('Loop, lines 9 to 13');
  await expect(page.locator('#instructions tr td:first-child')).toHaveText(['10', '11', '12', '13'], { timeout: 60000 });
  expect(errors).toEqual([]);
});

test('A and B have a latency row, and the verdict stays on the throughput', async ({ page }) => {
  await open(page);
  await run(page, loop);
  await page.locator('#keep').click();
  await run(page, block);
  for (const name of ['Elements per iteration of A', 'Elements per run of B']) await page.getByLabel(name).fill('1');
  const rows = await page.locator('.compare tr').evaluateAll((l) => l.map((r) => [...r.cells].map((c) => c.textContent)));
  expect(rows).toContainEqual(['Cycles per iteration or run', '4.00', '0.50']);
  expect(rows).toContainEqual(['Latency of one iteration or run', '11', '11']);
  await expect(page.locator('#compare .verdict')).toContainText('B is faster: A needs 8.00 times the cycles of B for each iteration or run.');
});

test('a JSON file is a loop, and its latency comes from iteration 0', async ({ page }) => {
  await open(page);
  await page.locator('#file').setInputFiles('test/fixtures/znver4-i100.json');
  await expect(page.locator('#headline .cycles').nth(1)).toHaveText(/^\d+ cycles from start to end of the first iteration \(latency\)$/);
  // a timeline that was cut before the end of iteration 0
  await page.locator('#file').setInputFiles('test/fixtures/skylake-idivq.json');
  await expect(page.locator('#headline .cycles').nth(1)).toHaveText('unknown latency of the first iteration');
});

test('a new CPU runs the assembly again, but only when there is an answer', async ({ page }) => {
  await open(page);
  await page.locator('#cpu').selectOption('haswell');
  await expect(page.locator('#run')).toBeEnabled({ timeout: 60000 });
  await expect(page.locator('#out')).toHaveAttribute('hidden');
  await run(page, loop);
  expect((await figures(page))[0]).toBe('5.00 cycles per iteration in the model');
  await page.locator('#cpu').selectOption('znver4');
  await expect.poll(() => figures(page), { timeout: 60000 }).toEqual(['4.00 cycles per iteration in the model', '11 cycles from start to end of one iteration alone (latency)']);
});

test('a layout that was saved with the old name of the pane stays', async ({ page }) => {
  const group = (size, ...tabs) => ({ size, tabs, active: tabs[0] });
  const tree = { dir: 'row', size: 1, kids: [group(30, 'run-form'), group(40, 'flow-panel', 'compare', 'timeline-panel', 'instructions-panel', 'scope', 'validation-panel', 'heatmap-panel', 'tables-panel'), group(30, 'answer')] };
  await open(page);
  await page.evaluate((v) => localStorage.setItem('simd-labs-dock', v), JSON.stringify({ tree, closed: [] }));
  await page.reload();
  await run(page, loop);
  await expect(page.locator('#tab-answer')).toHaveText('Result');
  const [answer, flow] = await Promise.all(['#answer', '#flow-panel'].map((s) => page.locator(s).boundingBox()));
  expect(answer.x).toBeGreaterThan(flow.x + flow.width - 2);
});
