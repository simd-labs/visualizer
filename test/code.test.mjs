// The parser of src/code.js: the loops of x86, AArch64 and RISC-V text, the choices of the select,
// and the markers around a loop, which llvm-mca must read without a change of the line numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { run } from '../wasm/run.mjs';
import { archsOfCode, parseAsm, codeChoices, markLoop } from '../src/code.js';
import { EXAMPLES } from '../src/examples.js';

// the loops as "first-last" lines, counted from 1 as the editor does
const loops = (text) => parseAsm(text).loops.map((l) => `${l.from + 1}-${l.to + 1}`);
const names = (text) => codeChoices(text).map((c) => c.name);
const fallback = (text) => codeChoices(text).filter((c) => c.fallback).map((c) => c.name);

test('each architecture: the example loop', () => {
  assert.deepEqual(loops(EXAMPLES.x86_64), ['3-9']);
  assert.deepEqual(loops(EXAMPLES.aarch64), ['3-10']);
  assert.deepEqual(loops(EXAMPLES.riscv64), ['3-10']);
});

test('the registers tell the architecture, or two for x0, and a text without them tells none', () => {
  for (const [arch, text] of Object.entries(EXAMPLES)) assert.deepEqual(archsOfCode(text), [arch]);
  const codes = {
    x86_64: ['mov rax, [rbx+rcx*8]', 'vmulps %zmm1, %zmm2, %zmm3', 'ADD R8, 1'],
    aarch64: ['fmla v0.4s, v1.4s, v2.4s', 'ld1w {z0.s}, p0/z, [x0]', 'ldr x1, [x0], #8', 'madd w0, w1, w2, wzr'],
    riscv64: ['fadd.s fa0, fa0, ft1', 'beq a0, zero, a', 'vle32.v v8, (a1)', 'add x0, a0', 'lw x6, 0(x5)'],
    'aarch64,riscv64': ['add x5, x5, x6', 'bne x5, x7, a'],
    '': ['', 'nop', 'vfadd.vv v1, v2, v3', 'a1:\n  jne a1b', '# %rax\nnop'],
  };
  for (const [arch, texts] of Object.entries(codes)) for (const t of texts) assert.equal(String(archsOfCode(t)), arch, t);
});

test('jumps of each kind: b., cb, tb, loop, c.b, c.j and j', () => {
  for (const jump of ['jmp a', 'jne a', 'loop a', 'loopne a', 'b a', 'b.ne a', 'cbz x0, a', 'cbnz w1, a', 'tbz x0, #3, a', 'tbnz x0, #63, a',
    'j a', 'beq a0, a1, a', 'bnez a0, a', 'c.bnez a0, a', 'c.j a', 'JNE a']) assert.deepEqual(loops(`a:\n  nop\n  ${jump}`), ['1-3'], jump);
});

test('a jump after an x86 prefix', () => {
  for (const jump of ['ds jne a', 'CS jne a', '{disp32} jmp a', 'data16 jmp a', 'data16 rex64 jmp a', 'addr32 loop a']) assert.deepEqual(loops(`a:\n  nop\n  ${jump}`), ['1-3'], jump);
  assert.deepEqual(loops('a:\n  nop\n  ds'), []);
});

test('an x86 bit instruction with a label as its operand is no jump', () => {
  for (const code of ['btl $3, a', 'btsl %eax, a', 'bsfl a, %eax', 'bsr eax, a', 'blsrl a, %eax', 'blsi eax, a', 'blsmskl a, %eax', 'blcfilll a, %eax',
    'blendps $1, a, %xmm0', 'bextrl %eax, a, %ecx', 'bzhil %eax, a, %ecx', 'ds bt a, eax']) assert.deepEqual(loops(`a:\n  nop\n  ${code}`), [], code);
  // the AArch64 and RISC-V branches with the same first letters
  for (const jump of ['bls a', 'blt a', 'ble a', 'bc.ne a', 'blez a0, a', 'bltu a0, a1, a']) assert.deepEqual(loops(`a:\n  nop\n  ${jump}`), ['1-3'], jump);
});

test('a call to an earlier label is no loop', () => {
  for (const call of ['bl a', 'jal a', 'jal ra, a', 'c.jal a', 'call a', 'callq a']) assert.deepEqual(loops(`a:\n  nop\n  ${call}`), [], call);
});

test('forward jumps only: no loop', () => {
  assert.deepEqual(loops('  testl %eax, %eax\n  je out\n  nop\nout:\n  ret\n'), []);
  assert.deepEqual(loops('  b.eq 1f\n  nop\n1:\n  ret'), []);
});

test('numeric labels: 1b is the last 1 before the jump, and 1f is not a loop', () => {
  assert.deepEqual(loops('1:\n  nop\n  jne 1b\n1:\n  nop\n  nop\n  b.ne 1b'), ['1-3', '4-7']);
  assert.deepEqual(loops('1:\n  j 1f\n1:\n  ret'), []);
  assert.deepEqual(loops('1: j 1b'), ['1-1']);
});

test('Intel syntax, with its comments', () => {
  assert.deepEqual(loops('.intel_syntax noprefix\n.L3:\n  vaddps ymm0, ymm0, YMMWORD PTR [rdi+rax] # sum\n  add rax, 32\n  cmp rax, rdx\n  jne short .L3'), ['2-6']);
});

test('nested loops: all are listed, and the default is the longest one with no loop in it', () => {
  const text = 'outer:\n  nop\nshort:\n  decl %eax\n  jne short\nlong:\n  nop\n  nop\n  decl %ecx\n  jne long\n  decl %edx\n  jne outer';
  assert.deepEqual(loops(text), ['1-12', '3-5', '6-10']);
  assert.deepEqual(names(text), ['Loop, lines 1 to 12', 'Loop, lines 3 to 5', 'Loop, lines 6 to 10', 'All lines, as a block']);
  assert.deepEqual(fallback(text), ['Loop, lines 6 to 10']);
});

test('comments and strings make no label and no jump', () => {
  assert.deepEqual(loops('a:\n  nop # jne a\n  nop // b a\n  /* jne a */\n  /*\n  jne a\n  */\n.string "; jne a"'), []);
  assert.deepEqual(loops('# a:\n// a:\n  jne a'), []);
  // an AArch64 immediate starts with '#' too
  assert.deepEqual(loops('a:\n  tbnz x0, #3, a'), ['1-2']);
});

test('one line with two statements, and no newline at the end', () => {
  assert.deepEqual(loops('a: nop; decl %eax; jne a'), ['1-1']);
  assert.equal(parseAsm('a: nop; decl %eax; jne a').instructions.length, 3);
  assert.deepEqual(loops('a:\n  jne a'), ['1-2']);
});

test('no loop: the block is the default, and a loop body is offered', () => {
  assert.deepEqual(names('nop\nnop\n'), ['All lines, as a block', 'All lines, as a loop body']);
  assert.deepEqual(fallback('nop\nnop\n'), ['All lines, as a block']);
  assert.deepEqual(fallback(''), ['All lines, as a block']);
});

test('a loop that covers all instructions leaves out "as a loop body" and needs no marker', () => {
  assert.deepEqual(names(EXAMPLES.x86_64), ['Loop, lines 3 to 9', 'All lines, as a block']);
  assert.equal(markLoop(EXAMPLES.x86_64, codeChoices(EXAMPLES.x86_64)[0]), EXAMPLES.x86_64);
  assert.deepEqual(names('a:\n  jne a\n  ret'), ['Loop, lines 1 to 2', 'All lines, as a block', 'All lines, as a loop body']);
});

test('markers: two entries, and the default is a loop, also for a body without its jump', () => {
  for (const text of ['# LLVM-MCA-BEGIN\n  nop\n# LLVM-MCA-END\n  ret', 'a:\n# LLVM-MCA-BEGIN\n  nop\n  jne a\n# LLVM-MCA-END']) {
    assert.deepEqual(names(text), ['Marked lines, as a loop', 'Marked lines, as a block']);
    assert.deepEqual(fallback(text), ['Marked lines, as a loop']);
  }
});

test('a block comment after the jump does not take the END marker', () => {
  const text = '  nop\na:\n  jne a /* one\n  two */\n  ret';
  assert.equal(markLoop(text, codeChoices(text)[0]), '  nop\n/* LLVM-MCA-BEGIN */ a:\n  jne a /* one\n  two */\n/* LLVM-MCA-END */   ret');
});

const TARGETS = {
  x86: ['x86_64-unknown-linux-gnu', 'znver4', '  pushq %rbx\n  xorl %eax, %eax\n.L1:\n  addl (%rdi), %eax\n  decl %ecx\n  jne .L1\n  popq %rbx\n  ret', 3],
  aarch64: ['aarch64-unknown-linux-gnu', 'neoverse-v2', '  mov x3, #0\n  mov x4, #1\n.L1:\n  add x3, x3, x4\n  subs x2, x2, #1\n  b.ne .L1\n  mov x0, x3\n  ret', 3],
  riscv: ['riscv64-unknown-linux-gnu', 'sifive-u74', '  li a3, 0\n  li a4, 1\n.L1:\n  add a3, a3, a4\n  addi a2, a2, -1\n  bnez a2, .L1\n  mv a0, a3\n  ret', 3],
};
for (const [arch, [triple, cpu, text, n]] of Object.entries(TARGETS)) {
  test(`${arch}: llvm-mca reads the markers, and each line keeps its number`, () => {
    for (const source of [text, `${text}\n`]) {
      const choice = codeChoices(source).find((c) => c.fallback);
      assert.equal(choice.name, 'Loop, lines 3 to 6');
      const r = run(markLoop(source, choice), [`-mtriple=${triple}`, `-mcpu=${cpu}`, '-iterations=2', '-timeline', '-json', '-loop-bounds']);
      assert.equal(r.exit, 0, r.stderr);
      const region = JSON.parse(r.stdout).CodeRegions[0];
      assert.equal(region.Instructions.length, n);
      assert.deepEqual(region.LoopBoundsView.Lines, [4, 5, 6]);
    }
  });
}

test('the fixtures that the page runs are loops over all their instructions', () => {
  for (const f of ['loop.s', 'loop_a64.s']) {
    const text = readFileSync(`test/fixtures/${f}`, 'utf8');
    assert.equal(codeChoices(text).find((c) => c.fallback).begin, undefined, f);
    assert.match(codeChoices(text).find((c) => c.fallback).name, /^Loop, /, f);
  }
});
