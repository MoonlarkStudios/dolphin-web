// SPDX-License-Identifier: GPL-2.0-or-later
// Local only: node test/rust-regions/machine-chrome.mjs MODULE.wasm INDEX NEW_DIRECTORY
// INDEX includes imported functions. Never instantiate, invoke, or patch the input.
// This observes TurboFan's allocated instructions, before final machine encoding.
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {compilerBrowser, compilerTrace} from './compiler-browser.mjs';

class Diagnostic extends Error {}

function check(ok, message = 'Unverified Chrome instruction trace') {
  if (!ok) throw new Diagnostic(message);
}

function reader(bytes) {
  let at = 0;
  function take(size) {
    check(at + size <= bytes.length, 'Incomplete Wasm section');
    at += size;
    return bytes.subarray(at - size, at);
  }
  function uint() {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const b = take(1)[0];
      value += (b & 127) * 2 ** shift;
      if (b < 128 && value <= 0xffff_ffff) return value;
    }
    throw new Diagnostic('Invalid Wasm integer');
  }
  return {take, uint, more:() => at < bytes.length};
}

// Custom sections are not validated by WebAssembly.Module. Accept the pinned
// assembler's simple names only. Never interpolate arbitrary text in V8 flags.
export function targetOf(bytes, index) {
  check(Number.isSafeInteger(index) && index >= 0, 'Invalid Wasm function index');
  let module;
  try { module = new WebAssembly.Module(bytes); }
  catch { throw new Diagnostic('Invalid Wasm module'); }
  const imports = WebAssembly.Module.imports(module).filter(i => i.kind === 'function').length;
  const sections = WebAssembly.Module.customSections(module, 'name');
  check(sections.length <= 1, 'Ambiguous Wasm name section');
  const names = new Map(), used = new Set();
  if (sections.length) {
    const section = reader(new Uint8Array(sections[0]));
    while (section.more()) {
      const id = section.take(1)[0], data = reader(section.take(section.uint()));
      if (id !== 1) continue;
      check(!names.size, 'Duplicate Wasm function map');
      for (let n = data.uint(); n > 0; --n) {
        const i = data.uint(), name = new TextDecoder().decode(data.take(data.uint()));
        check(/^[a-zA-Z0-9_]{1,80}$/.test(name) && !names.has(i) && !used.has(name),
          'Unsupported or ambiguous Wasm function name');
        names.set(i, name);
        used.add(name);
      }
      check(!data.more(), 'Invalid Wasm function map');
    }
  }
  const file = reader(bytes);
  file.take(8);
  while (file.more()) {
    const id = file.take(1)[0], data = reader(file.take(file.uint()));
    if (id !== 10) continue;
    const count = data.uint();
    check(index >= imports && index < imports + count, 'Expected a defined Wasm function');
    for (let i = imports; i < index; ++i) data.take(data.uint());
    return {index, name:names.get(index) ?? null, bodyBytes:data.uint()};
  }
  throw new Diagnostic('Missing Wasm code section');
}

function method({name, index}) {
  return name ?? 'wasm-function#' + index;
}

// One fresh browser, one module of interest. The auxiliary modules use a
// different function index. Require agreement between the graph, compilation
// event, indexed code header and the original name and code sections.
export async function selection(lines, target, traceInlining = false) {
  const {index, name, bodyBytes} = target;
  const label = method(target);
  const start = '----- Instruction sequence after register allocation -----';
  const allocated = [], header = [], inlining = [];
  let nodes;
  let phase = 0, codeBytes, complete = false;
  for await (const line of lines) {
    check(!/\[err\].*(?:unrecognized flag|unknown flag|error.*flag)/i.test(line),
      'Chrome rejected a diagnostic flag');
    const text = /\[pid=\d+\]\[out\] (.*)$/.exec(line)?.[1];
    if (text === undefined) continue;
    // Exclude nested decisions in copies of the same body. The eager
    // compilation of this top-level function must have its own footer.
    if (traceInlining && text.startsWith('[function '+index+': ')) {
      check(!nodes && !codeBytes);
      const call = /^\[function \d+: inlining direct (tail )?call #(\d+) to function (\d+)\]$/.exec(text);
      if (call) {
        inlining.push({tail:!!call[1],site:+call[2],target:+call[3]});
      } else {
        const summary = /^\[function \d+: emitted (\d+) nodes\]$/.exec(text);
        check(summary && Number.isSafeInteger(+summary[1]) && +summary[1] > 0);
        nodes = +summary[1];
      }
      continue;
    }
    if (text.startsWith('Begin compiling method ')) {
      check(phase === 0 && text === 'Begin compiling method ' + label + ' using Turboshaft');
      phase = 1;
    } else if (text === start) {
      check(phase === 1);
      phase = 2;
    } else if (text.startsWith('Finished compiling method ')) {
      check(phase === 2 && text === 'Finished compiling method ' + label + ' using Turboshaft');
      phase = 3;
    } else if (text.startsWith('Compiled function ')) {
      const match = /^Compiled function 0x[\da-f]+#(\d+) using TurboFan, .* bodysize (\d+) codesize (\d+) name (\S+)$/.exec(text);
      check(match);
      if (Number(match[1]) === index) {
        check(phase === 3 && !codeBytes && Number(match[2]) === bodyBytes && match[4] === label);
        codeBytes = Number(match[3]);
      }
    } else if (text === '--- WebAssembly code ---') {
      check(phase === 3 && codeBytes && !header.length);
      phase = 4;
    } else if (text === '--- End code ---') {
      check(phase === 4);
      complete = true;
      phase = 5;
    } else if (phase === 2) {
      if (!/^-+$/.test(text)) allocated.push(text);
    } else if (phase === 4) {
      header.push(text);
    }
  }
  // Live constants (CST) may precede the first block.
  check(complete && allocated.some(s => s.startsWith('B0: ')) && allocated.some(s => /^\s*0: gap /.test(s)));
  check(header[0] === 'name: ' + (name ?? 'wasm-function[' + index + ']') &&
    header[1] === 'index: ' + index && header[2] === 'kind: wasm function' &&
    header[3] === 'compiler: TurboFan' &&
    Number(/^Body \(size = \d+ = (\d+) \+ /.exec(header[4])?.[1]) === codeBytes);
  const instructionBytes = Number(/^Instructions \(size = (\d+), /.exec(header[5])?.[1]);
  check(instructionBytes > 0 && instructionBytes <= codeBytes);
  if (traceInlining) check(nodes && new Set(inlining.map(r => r.site)).size === inlining.length);
  return {codeBytes, instructionBytes, text:allocated.join('\n') + '\n',
    ...(traceInlining && {nodes,inlining})};
}

// Run Playwright only in a child whose browser logs go to a private file.
async function compile({bytes, target, noInline, traceInlining}) {
  const flags = ['--no-liftoff', '--no-wasm-lazy-compilation', '--wasm-num-compilation-tasks=1',
    ...(noInline ? ['--no-wasm-inlining'] : []),
    ...(traceInlining ? ['--trace-wasm-inlining'] : []),
    '--trace-wasm-compilation-times', '--trace-turbo-graph', '--trace-turbo-filter=' + method(target),
    '--print-wasm-code-function-index=' + target.index];
  return compilerBrowser(flags, async page => {
    await page.evaluate(({encoded, index}) => {
      new WebAssembly.Module(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
      // Chrome buffers renderer stdout. Flush the final trace with distinct
      // constant functions, each at a different index from the target.
      const imports = index ? [] : [2,7,1,1,97,1,98,0,0];
      for (let i = 0; i < 64; ++i) {
        new WebAssembly.Module(Uint8Array.of(0,97,115,109,1,0,0,0, 1,5,1,96,0,1,127,
          ...imports, 3,2,1,0, 10,6,1,4,0,65,i,11));
      }
    }, {encoded:bytes.toString('base64'), index:target.index});
  });
}

async function capture(bytes, target, work, noInline, traceInlining) {
  const {trace, result:version} = await compilerTrace(new URL(import.meta.url), ['--compile'],
    work, {bytes, target, noInline, traceInlining});
  const lines = createInterface({input:createReadStream(trace)});
  return {...version, ...await selection(lines, target, traceInlining)};
}

export async function machineChrome(input, index, directory, {noInline = false, traceInlining = false} = {}) {
  check(process.platform === 'linux' && process.arch === 'x64', 'Expected Linux x64');
  check(typeof noInline === 'boolean' && typeof traceInlining === 'boolean' && !(traceInlining && noInline));
  const bytes = await readFile(input);
  const target = targetOf(bytes, index);
  await mkdir(directory, {mode:0o700});
  const work = await mkdtemp(join(tmpdir(), 'dolphin-chrome-'));
  try {
    const {text, ...summary} = await capture(bytes, target, work, noInline, traceInlining);
    const evidence = {...summary, ...target, compiler:'TurboFan', stage:'after register allocation',
      noInline, selectionSha256:createHash('sha256').update(text).digest('hex'),
      moduleSha256:createHash('sha256').update(bytes).digest('hex')};
    const options = {flag:'wx', mode:0o600};
    await writeFile(join(directory, 'selection.txt'), text, options);
    await writeFile(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', options);
    return summary;
  } finally {
    await rm(work, {recursive:true, force:true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.connected && process.argv[2] === '--compile') {
      const payload = await new Promise(resolve => process.once('message', resolve));
      process.send(await compile(payload));
    } else {
      const [input, index, directory] = process.argv.slice(2);
      check(process.argv.length === 5 && /^\d+$/.test(index), 'Expected MODULE INDEX NEW_DIRECTORY');
      console.log(JSON.stringify(await machineChrome(input, Number(index), directory)));
    }
  } catch (error) {
    console.error(error instanceof Diagnostic ? error.message : 'Private Chrome diagnostic failed');
    process.exitCode = 1;
  }
}
