// The loops of the text and the choices of the select `Code`. One rule for x86 (AT&T and Intel),
// AArch64 and RISC-V: a token that ends in ':' is a label, and a jump back to one is a loop.

// The statements of the text as { line, words }. `clean` has for each line whether it starts outside
// a /* */ comment, so a marker can go there.
function statements(text) {
  const out = [];
  const clean = [];
  let comment = false;
  text.split('\n').forEach((source, line) => {
    clean.push(!comment);
    let words = [];
    let word = '';
    const push = () => {
      if (word) words.push(word);
      word = '';
    };
    const end = () => {
      push();
      if (words.length) out.push({ line, words });
      words = [];
    };
    for (let i = 0; i < source.length; i++) {
      const [c, d] = [source[i], source[i + 1] ?? ' '];
      if (comment) {
        if (c === '*' && d === '/') [comment, i] = [false, i + 1];
      } else if (c === '/' && d === '*') {
        push();
        [comment, i] = [true, i + 1];
      } else if ((c === '/' && d === '/') || (c === '#' && ((!word && !words.length) || !'-:0123456789'.includes(d)))) {
        break; // '#16' and '#:lo12:' are AArch64 immediates
      } else if (c === '"') {
        const close = source.indexOf('"', i + 1);
        i = close < 0 ? source.length : close;
      } else if (c === ';') end();
      else if (c === ' ' || c === '\t' || c === '\r' || c === ',') push();
      else {
        word += c;
        if (c === ':' && !words.length) push(); // "1:j 1b"
      }
    }
    end();
  });
  return { list: out, clean };
}

// Registers that tell the architecture: names, and letters before a number. AArch64 and RISC-V both have x0:
// [x0] is an address of AArch64, and 0(x0) is one of RISC-V.
const REGISTERS = {
  x86_64: [['rax', 'rbx', 'rcx', 'rdx', 'rsi', 'rdi', 'rbp', 'rsp', 'eax', 'ebx', 'ecx', 'edx', 'esi', 'edi'], ['r', 'xmm', 'ymm', 'zmm']],
  aarch64: [['xzr', 'wzr', '16b', '8h', '4s', '2s', '2d'], ['x', 'w', 'q', 'z']],
  riscv64: [['zero', 'ra'], ['a', 't', 'x', 'fa', 'ft', 'fs']],
};
const LETTERS = 'abcdefghijklmnopqrstuvwxyz0123456789';

// The architectures with the most registers in the text: none, one, or more with the same number.
export function archsOfCode(text) {
  const count = Object.fromEntries(Object.keys(REGISTERS).map((arch) => [arch, 0]));
  const operands = statements(text).list.flatMap(({ words }) => words.slice(1));
  for (const word of operands) {
    const names = [...word.toLowerCase()].map((c) => (LETTERS.includes(c) ? c : ' ')).join('').split(' ');
    for (const [arch, [full, stems]] of Object.entries(REGISTERS)) {
      count[arch] += names.filter((n) => full.includes(n) || stems.some((s) => n.startsWith(s) && n.length > s.length && Number.isInteger(Number(n.slice(s.length))))).length;
    }
  }
  const some = (c) => operands.some((word) => word.includes(c));
  if (count.aarch64 && some('[')) count.aarch64++;
  if (count.riscv64 && some('(')) count.riscv64++;
  const most = Math.max(...Object.values(count));
  return Object.keys(count).filter((arch) => most && count[arch] === most);
}

const JUMPS = ['j', 'b', 'cb', 'tb', 'loop', 'c.b', 'c.j'];
const CALLS = ['bl', 'jal', 'c.jal'];
const BITS = ['bt', 'bs', 'blsi', 'blsr', 'blsm', 'blc', 'blend', 'bext', 'bzhi']; // x86, and a label can be their operand
const isJump = (m) => JUMPS.some((start) => m.startsWith(start)) && !CALLS.includes(m) && !BITS.some((start) => m.startsWith(start));
const isPrefix = (word) => ['cs', 'ds', 'data16', 'addr32', 'rex64'].includes(word) || word.startsWith('{'); // "ds jne a", "{disp32} jne a"

// The lines (from 0) of each instruction and of each loop { from: label line, to: jump line }.
export function parseAsm(text) {
  const { list, clean } = statements(text);
  const labels = new Map(); // name: the statements and lines that define it, in order
  const known = new Set();
  const instructions = [];
  const jumps = [];
  list.forEach(({ line, words }, at) => {
    let i = 0;
    for (; i < words.length && words[i].endsWith(':'); i++) {
      const name = words[i].slice(0, -1);
      labels.set(name, [...(labels.get(name) ?? []), { at, line }]);
    }
    const [mnemonic, ...operands] = words.slice(i);
    // a directive or an assignment is no instruction
    if (!mnemonic || mnemonic.startsWith('.') || mnemonic.includes('=') || operands[0] === '=') return;
    instructions.push(line);
    while (i < words.length - 1 && isPrefix(words[i].toLowerCase())) i++;
    if (isJump(words[i].toLowerCase())) jumps.push({ at, line, operands: words.slice(i + 1) });
  });
  for (const name of labels.keys()) known.add(name);
  // "1b" is the last label 1 before the jump, "1f" the next one
  const numeric = (t) => (t.endsWith('b') || t.endsWith('f')) && known.has(t.slice(0, -1)) && String(Number(t.slice(0, -1))) === t.slice(0, -1);
  const loops = [];
  for (const { at, line, operands } of jumps) {
    const target = operands.find((t) => known.has(t) || numeric(t));
    if (target === undefined || (!known.has(target) && target.endsWith('f'))) continue;
    const label = labels.get(known.has(target) ? target : target.slice(0, -1)).findLast((l) => l.at <= at);
    if (label && !loops.some((l) => l.from === label.line && l.to === line)) loops.push({ from: label.line, to: line });
  }
  return { instructions, loops: loops.sort((a, b) => a.from - b.from || a.to - b.to), clean };
}

// The entries of the select: { name, block, fallback }, `fallback` for the default. A loop that is
// only a part of the text has the lines of its markers { begin, end }.
export function codeChoices(text) {
  const { instructions, loops, clean } = parseAsm(text);
  const lines = text.split('\n');
  const first = lines.findIndex((l) => l.includes('LLVM-MCA-BEGIN'));
  if (first >= 0) {
    // the usual marked text is a loop body without its jump: llvm-mca repeats the marked lines
    return [
      { name: 'Marked lines, as a loop', block: false, fallback: true },
      { name: 'Marked lines, as a block', block: true, fallback: false },
    ];
  }
  const inside = (l) => instructions.filter((i) => i >= l.from && i <= l.to).length;
  const inner = loops.filter((l) => !loops.some((o) => o !== l && o.from >= l.from && o.to <= l.to));
  const longest = inner.reduce((best, l) => (!best || inside(l) > inside(best) ? l : best), null);
  const whole = loops.some((l) => inside(l) === instructions.length);
  return [
    ...loops.map((l) => {
      const choice = { name: `Loop, lines ${l.from + 1} to ${l.to + 1}`, block: false, fallback: l === longest };
      if (inside(l) === instructions.length) return choice;
      const after = clean.findIndex((ok, i) => i > l.to && ok);
      return { ...choice, begin: clean.lastIndexOf(true, l.from), end: after < 0 ? null : after };
    }),
    { name: 'All lines, as a block', block: true, fallback: !longest },
    ...(whole ? [] : [{ name: 'All lines, as a loop body', block: false, fallback: false }]),
  ];
}

// The text for llvm-mca: markers around the loop of a choice, on the same lines, so each line
// keeps its number.
export function markLoop(text, { begin, end }) {
  if (begin === undefined) return text;
  const lines = text.split('\n');
  lines[begin] = `/* LLVM-MCA-BEGIN */ ${lines[begin]}`;
  if (end !== null) lines[end] = `/* LLVM-MCA-END */ ${lines[end]}`;
  return lines.join('\n');
}
