// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {machineChrome, selection, targetOf} from './rust-regions/machine-chrome.mjs';

const first = 'r00000010_f00000010', second = 'r00000010_f00000020';

// Two equal-sized, unexported functions after an import. Neither is invoked.
function sample(name = second) {
  const str = s => [s.length, ...Buffer.from(s)];
  const module = str('r00000010');
  const names = [2,1,...str(first),2,...str(name)];
  const custom = [...str('name'),0,module.length,...module,1,names.length,...names];
  return Buffer.from([
    0,97,115,109,1,0,0,0, 1,6,1,96,1,127,1,127,
    2,7,1,1,97,1,98,0,0, 3,3,2,0,0,
    10,23,2, 10,0,32,0,65,7,108,65,11,106,11,
    10,0,32,0,65,31,108,65,22,106,11,
    0,custom.length,...custom
  ]);
}

test('Chrome target proof accounts for imports and refuses ambiguous or unsafe names', () => {
  const bytes = sample();
  assert.deepEqual(targetOf(bytes, 1), {index:1, name:first, bodyBytes:10});
  assert.deepEqual(targetOf(bytes, 2), {index:2, name:second, bodyBytes:10});
  for (const index of [0, 3, -1, 1.5]) assert.throws(() => targetOf(bytes, index));
  for (const name of [first, 'prefix*', 'unsafe --flag']) assert.throws(() => targetOf(sample(name), 2));
  assert.throws(() => targetOf(bytes.subarray(0, -1), 2));
});

test('Chrome requires matching graph, allocated sequence, index, body size and final header', async () => {
  const target = targetOf(sample(), 2);
  const event = 'Compiled function 0x10#2 using TurboFan, took 4 μs; bodysize 10 codesize 32 name ' + second;
  const lines = [
    'Begin compiling method ' + second + ' using Turboshaft',
    '----- Instruction sequence before register allocation -----', 'discard me',
    '----- Instruction sequence after register allocation -----',
    'B0: AO#0  instructions: [0, 1)', '       0: gap () ()', '          ArchRet #0', '----------',
    'Finished compiling method ' + second + ' using Turboshaft', event,
    '--- WebAssembly code ---', 'name: ' + second, 'index: 2', 'kind: wasm function',
    'compiler: TurboFan', 'Body (size = 64 = 32 + 32 padding)',
    'Instructions (size = 20, 0x10-0x24)', '--- End code ---',
    'Compiled function 0x20#0 using TurboFan, took 3 μs; bodysize 4 codesize 32 name wasm-function#0'
  ];
  const parse = records => selection(records.map(s => 'pw:browser [pid=10][out] ' + s), target);
  const {text, codeBytes, instructionBytes} = await parse(lines);
  assert.deepEqual(text.split('\n'), [...lines.slice(4, 7), '']);
  assert.deepEqual([codeBytes, instructionBytes], [32,20]);
  for (const [i, value] of [[0, lines[0].replace(second, first)], [3, lines[1]],
    [8, lines[8].replace(second, first)], [9, event.replace('size 10', 'size 12')],
    [9, event.replace('#2', '#1')], [11, 'name: ' + first], [12, 'index: 1'], [14, 'compiler: Liftoff']])
    await assert.rejects(parse(lines.with(i, value)));
  await assert.rejects(parse(lines.slice(0, -2)));
  await assert.rejects(parse([...lines, event]));
  await assert.rejects(parse([...lines, ...lines]));

  const traced = records => selection([...records,...lines].map(s => 'pw:browser [pid=10][out] '+s),target,true);
  const tail = '[function 2: inlining direct tail call #1 to function 5]';
  const normal = '[function 2: inlining direct call #2 to function 5]';
  const footer = '[function 2: emitted 432 nodes]';
  assert.deepEqual((await traced([tail,normal,'[function 2 (inlined): inlining direct call #2 to function 4]',
    '[function 3: inlining direct call #2 to function 3]',footer])).inlining,
    [{site:1,tail:true,target:5},{site:2,tail:false,target:5}]);
  for (const records of [[tail],[tail,tail,footer],[footer,tail],[footer,footer],
    ['[function 2: inlining unknown #0]',footer]]) await assert.rejects(traced(records));
});

test('sandboxed Chrome selects only the requested body across modules', {
  skip:process.env.DOLPHIN_MACHINE_CHROME !== '1' && 'Set DOLPHIN_MACHINE_CHROME=1 with Playwright Chromium'
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'machine-sample-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const input = join(root, 'sample.wasm'), output = join(root, 'selection');
  const bytes = sample();
  await writeFile(input, bytes, {flag:'wx', mode:0o600});
  const result = await machineChrome(input, 2, output);
  assert.deepEqual(Object.keys(result).sort(), ['codeBytes','instructionBytes','jsVersion','product']);
  assert.deepEqual((await readdir(output)).sort(), ['evidence.json','selection.txt']);
  for (const path of [output, join(output, 'evidence.json'), join(output, 'selection.txt')])
    assert.equal((await stat(path)).mode & 0o077, 0);
  const evidence = JSON.parse(await readFile(join(output, 'evidence.json'), 'utf8'));
  assert.equal(evidence.moduleSha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual([evidence.name, evidence.index, evidence.bodyBytes], [second, 2, 10]);
  const selected = await readFile(join(output, 'selection.txt'), 'utf8');
  assert.equal(evidence.noInline, false);
  assert.equal(evidence.selectionSha256, createHash('sha256').update(selected).digest('hex'));
  assert.match(selected, /X64Imul32 .*#31/);
  assert.match(selected, /X64Lea32 .*#22/);
  assert.doesNotMatch(selected, /#7\b|#11\b|before register allocation/);
  await assert.rejects(machineChrome(input, 1, output), {code:'EEXIST'});
  assert.equal(await readFile(join(output, 'selection.txt'), 'utf8'), selected);
  assert.deepEqual(await readFile(input), bytes);

  // An imported memory does not shift the function index. Exercise the
  // anonymous method label, a branch and a trapping load without execution.
  const anon = join(root, 'anonymous.wasm');
  await writeFile(anon, Buffer.from([
    0,97,115,109,1,0,0,0, 1,6,1,96,1,127,1,127,
    2,8,1,1,97,1,98,2,0,1, 3,2,1,0, 10,17,1,15,
    0,32,0,4,127,32,0,40,2,0,5,65,9,11,11
  ]), {flag:'wx', mode:0o600});
  const script = fileURLToPath(new URL('./rust-regions/machine-chrome.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, anon, '0', join(root, 'other')], {encoding:'utf8'});
  assert.equal(run.status, 0);
  assert.equal(run.stderr.length, 0);
  assert.deepEqual(Object.keys(JSON.parse(run.stdout)).sort(), Object.keys(result).sort());
  const info = JSON.parse(await readFile(join(root, 'other', 'evidence.json'), 'utf8'));
  assert.deepEqual([info.name, info.index, info.bodyBytes], [null, 0, 15]);
});
