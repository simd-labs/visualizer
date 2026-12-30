// Worker: instantiate the WASM llvm-mca once and run it on one input file.
// Reads JSON from stdin: { module, input, args }. The output goes to
// "-o /out.txt", as in src/mca-worker.js. main must run only once: LLVM deletes
// its option parser at the end of the first run.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const { module: modPath, input, args } = JSON.parse(readFileSync(0, 'utf8'));
const { default: createModule } = await import(pathToFileURL(modPath).href);
let stderr = '';
try {
  const mod = {
    noInitialRun: true,
    print: () => {},
    printErr: t => { stderr += t + '\n'; },
    preRun: [() => mod.FS.writeFile('/input.s', input)],
  };
  const M = await createModule(mod);
  const exit = M.callMain([...args, '-o', '/out.txt', '/input.s']);
  // The Emscripten printErr hook fires twice per line for reasons internal to
  // this build, so consecutive duplicates are collapsed before reporting.
  stderr = [...new Set(stderr.split('\n'))].join('\n');
  let stdout = '';
  try { stdout = M.FS.readFile('/out.txt', { encoding: 'utf8' }); } catch { /* -o unused, e.g. -mcpu=help */ }
  process.stdout.write(JSON.stringify({ exit, stdout, stderr }));
} catch (e) {
  process.stdout.write(JSON.stringify({ exit: -1, stdout: '', stderr: stderr + '\n' + String(e) }));
}
