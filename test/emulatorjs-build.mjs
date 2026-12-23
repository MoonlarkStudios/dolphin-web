import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { fixture } from './build-fixture.mjs';
import './game-settings-audit.mjs';
import './restore-cleanup.mjs';
import './replay-qualification.mjs';
import './region-assembly.mjs';
import { checkLinkedSettings } from './linked-settings.mjs';

test('both linked players embed the reviewed Dolphin profile set', () => {
  for (const path of ['libretro-build/runtime', 'emulatorjs-build'])
    checkLinkedSettings(readFileSync(join(path, 'dolphin_libretro.wasm')));
});

test('the linked worker reports a fixed RetroArch revision and date across checkouts', () => {
  const [, revision] = JSON.parse(readFileSync('emulatorjs/revisions.json'))['ejs-retroarch'];
  const date = execFileSync('git', ['-C', 'vendor/ejs-retroarch', 'show', '-s',
    '--date=format-local:%b %e %Y', '--format=%cd', revision], {
    env:{...process.env, LC_ALL:'C', TZ:'UTC'}, encoding:'utf8'
  }).trim();
  const wasm = readFileSync('emulatorjs-build/dolphin_libretro.wasm');
  assert.ok(wasm.includes(revision.slice(0, 8) + '\0'), 'Check GIT_VERSION and the RetroArch object cache');
  assert.ok(wasm.includes(' Built: ' + date), 'Check SOURCE_DATE_EPOCH and the RetroArch object cache');
});

test('a 72 Hz core can quit on a worker while the browser ticks or pauses', t => {
  const dir = fixture(t);
  mkdirSync(join(dir, 'emscripten'));
  for (const name of ['atomic', 'emscripten', 'threading', 'proxying'])
    writeFileSync(join(dir, 'emscripten', name + '.h'), '// Emulated by browser-loop.c\n');
  const exe = join(dir, 'browser-loop');
  for (const flags of [[], ['-DDOLPHIN_AUDIO_PRODUCTION', '-Itest']]) {
    execFileSync('cc', ['-std=c11', '-pthread', '-Wall', '-Wextra', '-Werror', ...flags,
      '-I', dir, '-Ivendor/libretro-common/include', 'test/browser-loop.c', '-o', exe]);
    execFileSync(exe, [], {timeout:5000});
    execFileSync(exe, ['tick'], {timeout:5000});
  }
});

test('only an uncached, whole, local Dolphin response is handed to MEMFS by reference', async () => {
  const window = {};
  runInNewContext(readFileSync('emulatorjs-build/emulator.js', 'utf8'), {window, File});
  async function writes({core = 'dolphin', gameUrl = 'blob:local', cache = false, archive = false, slice = false} = {}) {
    const ownership = [];
    const frontend = Object.assign(Object.create(window.EmulatorJS.prototype), {
      debug:true, textElem:{}, config:{gameName:'disc.iso', gameUrl, disableDatabases:!cache, disableCue:true},
      getCore:() => core, localization:text => text, toData:() => false,
      downloadFile:async () => ({data:new ArrayBuffer(128), headers:{}}),
      async checkCompression(bytes, message, emit) {
        emit(archive ? 'entry.iso' : '!!notCompressedData', slice ? bytes.subarray(8) : bytes);
      },
      gameManager:{FS:{writeFile(path, data, options) { ownership.push(!!options?.canOwn); }}}
    });
    await frontend.downloadRom();
    return ownership;
  }
  assert.deepEqual(await writes(), [true]);
  for (const options of [{core:'other'}, {gameUrl:'/game.iso'}, {cache:true}, {archive:true}, {slice:true}]) {
    assert.deepEqual(await writes(options), [false]);
  }
});

test('an interrupted vendor fetch can be retried without disturbing an existing checkout', t => {
  const cwd = fixture(t);
  const remote = join(cwd, 'upstream');
  const checkout = join(cwd, 'vendor', 'fixture');
  const env = {...process.env, GIT_ALLOW_PROTOCOL:'file', GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1'};
  const git = (...args) => execFileSync('git', args, {cwd, env, encoding:'utf8'}).trim();
  git('init', '-q', remote);
  git('-C', remote, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'fixture', '--allow-empty');
  const revision = git('-C', remote, 'rev-parse', 'HEAD');
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, 'emulatorjs'));
  copyFileSync('scripts/build-emulatorjs.py', join(cwd, 'scripts/build-emulatorjs.py'));
  writeFileSync(join(cwd, 'emulatorjs/revisions.json'), JSON.stringify({fixture:['local/demo', revision]}));
  const fetch = () => spawnSync('python3', ['scripts/build-emulatorjs.py', '--fetch'], {cwd, env, encoding:'utf8'});
  const failed = fetch();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /git exited/);
  assert.equal(existsSync(checkout), false);
  // The same invocation can now reach a local fixture, with networking still disabled.
  Object.assign(env, {GIT_CONFIG_COUNT:'1', GIT_CONFIG_KEY_0:`url.${remote}.insteadOf`,
    GIT_CONFIG_VALUE_0:'https://github.com/local/demo.git'});
  const retry = fetch();
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(git('-C', checkout, 'rev-parse', 'HEAD'), revision);
  writeFileSync(join(checkout, 'local'), 'work');
  git('-C', checkout, 'add', 'local');
  assert.match(fetch().stderr, /Unexpected local edits/);
  assert.equal(git('-C', checkout, 'status', '--porcelain'), 'A  local');
});

test('an older archive cannot qualify a new build', t => {
  const cwd = fixture(t);
  const out = join(cwd, 'emulatorjs-build');
  mkdirSync(out);
  mkdirSync(join(cwd, 'vendor/emulatorjs/data/src'), {recursive:true});
  copyFileSync('vendor/emulatorjs/data/src/GameManager.js', join(cwd, 'vendor/emulatorjs/data/src/GameManager.js'));
  copyFileSync('emulatorjs-build/dolphin-thread-wasm.data', join(out, 'dolphin-thread-wasm.data'));
  const inspect = () => spawnSync(process.execPath, [resolve('scripts/emulatorjs.mjs'), '--retroarch'], {cwd, encoding:'utf8'});
  writeFileSync(join(out, 'dolphin_libretro.wasm'), 'different');
  assert.match(inspect().stderr, /Archive does not match .*dolphin_libretro\.wasm/);
  copyFileSync('emulatorjs-build/dolphin_libretro.wasm', join(out, 'dolphin_libretro.wasm'));
  writeFileSync(join(out, 'dolphin_libretro.js'), 'different');
  assert.match(inspect().stderr, /Archive does not match .*dolphin_libretro\.js/);
});

test('even an early checkout failure invalidates the previous guest profile', t => {
  const cwd = fixture(t);
  const guest = join(cwd, 'emulatorjs-build/guest');
  mkdirSync(guest, {recursive:true});
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, 'emulatorjs'));
  copyFileSync('scripts/build-emulatorjs.py', join(cwd, 'scripts/build-emulatorjs.py'));
  copyFileSync('emulatorjs/revisions.json', join(cwd, 'emulatorjs/revisions.json'));
  writeFileSync(join(guest, 'digests.json'), '{}');
  const result = spawnSync('python3', ['-B', 'scripts/build-emulatorjs.py', '--guest-profile'], {cwd, encoding:'utf8'});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Expected EmulatorJS/);
  assert.equal(existsSync(join(guest, 'digests.json')), false);
});

async function stageRegions(t) {
  const {regionAssets} = await import('../scripts/region-assets.mjs');
  const folder = fixture(t);
  mkdirSync(join(folder, 'devices'));
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
  for (const [name, body] of regionAssets()) {
    mkdirSync(dirname(join(folder,name)),{recursive:true});
    writeFileSync(join(folder,name),body);
  }
  return folder;
}

test('the staged region worker warms isolated functions and refuses invalid Wasm', async t => {
  const {Worker} = await import('node:worker_threads');
  const {once} = await import('node:events');
  const {pathToFileURL} = await import('node:url');
  const dir = await stageRegions(t);
  await import(pathToFileURL(join(dir, 'regions.js')));
  const url = pathToFileURL(join(dir, 'region-compiler.js'));
  const child = new Worker(new URL('data:text/javascript,' + encodeURIComponent(`
    import {parentPort} from 'node:worker_threads';
    globalThis.self = {postMessage:data => parentPort.postMessage(data)};
    await import(${JSON.stringify(url.href)});
    parentPort.on('message', data => self.onmessage({data}));
  `)));
  t.after(() => child.terminate());
  // A single exported function. A scratch trap terminates that call, not the worker.
  const code = Uint8Array.of(0,97,115,109,1,0,0,0, 1,4,1,96,0,0, 3,2,1,0,
    7,5,1,1,102,0,0, 10,5,1,3,0,0,11);
  for (const [bytes, expected] of [[code, true], [code.slice(0, 9), false]]) {
    const reply = once(child, 'message', {signal:AbortSignal.timeout(5000)});
    child.postMessage(bytes);
    assert.deepEqual(await reply, [expected]);
  }
});

function syntheticDisc() {
  // A synthetic disc with a single executable section and two PPC opcodes.
  const image = new Uint8Array(0x5000);
  const words = new DataView(image.buffer);
  image.set(new TextEncoder().encode('TEST01'));
  words.setUint32(0x1c, 0xc2339f3d);
  words.setUint32(0x420, 0x3000);
  words.setUint32(0x424, 0x4000);
  words.setUint32(0x428, 12);
  words.setUint32(0x3000, 0x100);
  words.setUint32(0x3048, 0x80004000);
  words.setUint32(0x3090, 8);
  words.setUint32(0x30e0, 0x80004000);
  words.setUint32(0x3100, 0x38600001);
  words.setUint32(0x3104, 0x4e800020);
  return image;
}

test('the staged module worker discovers code through logical mounted volume reads', async t => {
  const {Worker} = await import('node:worker_threads');
  const {pathToFileURL} = await import('node:url');
  const {planMountedDisc} = await import('../emulatorjs/region-volume.js');
  const folder = await stageRegions(t);
  const source = pathToFileURL(join(folder, 'region-planner.js'));
  const spawn = () => {
    const child = new Worker(new URL('data:text/javascript,' + encodeURIComponent(`
      import {parentPort} from 'node:worker_threads';
      globalThis.self = {postMessage:data => parentPort.postMessage(data)};
      await import(${JSON.stringify(source.href)});
      parentPort.on('message', data => self.onmessage({data}));
    `)));
    const worker = {
      terminate:() => child.terminate(),
      postMessage:(data, transfer) => child.postMessage(data, transfer)
    };
    child.on('message', data => worker.onmessage({data}));
    child.on('error', error => worker.onerror(error));
    return worker;
  };
  const image = syntheticDisc();
  const reads = [];
  const core = {
    HEAPU8:new Uint8Array(0x5000), _GetDataSize:() => image.length, _malloc:() => 64, _free() {},
    _ReadDisc(offset, length, pointer) {
      reads.push([offset,length]);
      this.HEAPU8.set(image.subarray(offset, offset + length), pointer);
      return length;
    }
  };
  const result = await planMountedDisc(core, new AbortController().signal, spawn, 5000);
  assert.ok(result?.discKey && result.plan.modules.length > 0);
  assert.equal(reads.filter(([offset, length]) => offset === 0x3000 && length === 0x108).length, 1);
  assert.ok(reads.every(([_, length]) => length < image.byteLength));
});

test('the mounted planner observes a restore before or after its dynamic import', async t => {
  const {pathToFileURL} = await import('node:url');
  const dir = await stageRegions(t);
  writeFileSync(join(dir, 'regions.js'), `
    export function beginRegionPlan(core, busy, prepare, {beforeTranslate}) {
      core.beforeTranslate = beforeTranslate;
      return {stopWarmup:() => ++core.stops, metrics:() => ({}), close:() => ++core.closed};
    }
  `);
  const {beginMountedRegions} = await import(pathToFileURL(join(dir, 'mounted-regions.js')));
  for (const epoch of [0, 1]) {
    const resetEvents = new EventTarget();
    const stats = {epoch, appliedEpoch:0, active:true};
    const core = {stops:0, closed:0, presentation:{stats, resetEvents}, dolphinPaceTranslation:true};
    let playing = true;
    const session = beginMountedRegions(core, () => playing);
    assert.equal(core.stops, epoch);
    ++core.presentation.stats.epoch;
    resetEvents.dispatchEvent(new Event('change'));
    resetEvents.dispatchEvent(new Event('change'));
    assert.equal(core.stops, 1);
    const controller = new AbortController();
    await core.beforeTranslate(controller.signal);
    assert.equal(session.metrics().translationPacing.pauses, 0);
    stats.appliedEpoch = stats.epoch;
    stats.firstAppliedAt = performance.now();
    core.AL = {currentCtx:{audioCtx:{state:'running', currentTime:1}, sources:{1:{audioQueue:[]}}}};
    playing = false;
    await core.beforeTranslate(controller.signal);
    assert.equal(session.metrics().translationPacing.pauses, 0);
    playing = true;
    const pending = core.beforeTranslate(controller.signal);
    assert.equal(session.metrics().translationPacing.pauses, 1);
    controller.abort();
    await pending;
    session.close();
    assert.equal(core.closed, 1);
  }
  const resetEvents = new EventTarget();
  const core = {stops:0, closed:0, presentation:{stats:{epoch:0}, resetEvents}};
  const regular = beginMountedRegions(core, () => true);
  assert.equal(core.beforeTranslate, undefined);
  assert.equal(regular.metrics().translationPacing, undefined);
  regular.close();
  resetEvents.dispatchEvent(new Event('change'));
  assert.equal(core.stops, 0);
});

test('the mounted assembler transfers identical modules and distinguishes invalid input from worker failure', async t => {
  const dir = await stageRegions(t);
  const {createMountedAssembler} = await import(join(dir, 'mounted-regions.js'));
  const {installAotAssemblerWorker} = await import(join(dir, 'devices/aot-assembler-worker.js'));
  const {assembleRegion} = await import(join(dir, 'devices/aot-region-module.js'));
  const options = {helpers:{}, pcOffset:0, memoryPages:2, chain:true, fragmentEntries:true};
  const fragments = [{entry:4, entries:[4], code:[0, 0x41, 0, 0x0b], relocs:[]}];
  const expected = assembleRegion(fragments, options).bytes;
  const controller = new AbortController();
  let sent = 0, stopped = 0;
  const worker = {
    postMessage(data) {
      ++sent;
      scope.onmessage({data:structuredClone(data)});
    },
    terminate() { ++stopped; }
  };
  const scope = {
    postMessage(data, transfer) {
      worker.onmessage({data:structuredClone(data, {transfer})});
    }
  };
  installAotAssemblerWorker(scope);
  const client = createMountedAssembler(options, controller.signal, () => worker);
  t.after(() => client.terminate());
  await assert.rejects(client.assemble([]), /no fragments/);
  assert.deepEqual(await client.assemble(fragments), expected);
  assert.equal(client.failed, null);
  worker.postMessage = () => { ++sent; worker.onmessageerror(); };
  assert.deepEqual(await client.assemble(fragments), expected);
  assert.deepEqual(await client.assemble(fragments), expected);
  assert.ok(client.failed);
  assert.equal(sent, 3);
  assert.equal(stopped, 1);
});

test('retiring the planner drops a pending assembly without synchronous retry', async t => {
  const dir = await stageRegions(t);
  const {createMountedAssembler} = await import(join(dir, 'mounted-regions.js'));
  const controller = new AbortController();
  let stopped = 0;
  const worker = {postMessage() {}, terminate() { ++stopped; }};
  const client = createMountedAssembler({}, controller.signal, () => worker);
  const pending = client.assemble([]);
  controller.abort();
  client.terminate();
  await assert.rejects(pending, {name:'AbortError'});
  assert.equal(stopped, 1);
});

// Only the native translation interface is synthetic. Exercise the staged
// optimizer, assembler, Rust policy, heap decoder and install queue.
function stageTranslator(dir) {
  writeFileSync(join(dir, 'devices/aot-orchestrator.js'), `
    export const yieldToEventLoop = () => {};
    export const coreHeapBases = core => core.bases;
    export const coreAotKeyParts = core => ({compilerVersion:1, codegenMask:core.mask});
    export const coreAssembleOptions = () => ({assemble:{helpers:{}, pcOffset:0, memoryPages:2}});
    export const coreRegionTranslator = core => ({
      translate:batch => batch.map(({entry}) => ({fragment:{entry, entries:[entry],
        heapBases:core.bases, layout:core.layout, code:[0, 0x41, 0, 0x0b], relocs:[]}}))
    });
  `);
}

test('a delayed module must still match the live core when assembly completes', {timeout:5000}, async t => {
  const dir = await stageRegions(t);
  const image = syntheticDisc();
  const {planDisc} = await import(join(dir, 'devices/aot-recomp.js'));
  const plan = await planDisc(async (offset, length) => image.slice(offset, offset + length));
  stageTranslator(dir);
  t.mock.method(globalThis, 'fetch', async url => new Response(readFileSync(url),
    {headers:{'Content-Type':'application/wasm'}}));
  const {beginRegionPlan} = await import(join(dir, 'regions.js'));
  const {assembleRegion} = await import(join(dir, 'devices/aot-region-module.js'));
  for (const change of ['none', 'bases', 'layout', 'mask', 'abort']) {
    let queued = 0, enabled = 0, closed = false;
    const core = {
      mask:0, layout:123, bases:[1024, 64], HEAPU8:new Uint8Array(65536),
      _malloc:() => 8, _free() {}, _DolphinWeb_AotRamReady:() => true,
      _DolphinWeb_AotLayoutHash:() => core.layout,
      _DolphinWeb_AotQueueRegion:() => ++queued,
      _DolphinWeb_JitSetRegionsEnabled:() => ++enabled
    };
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    const createAssembler = options => ({
      async assemble(fragments) {
        const {bytes} = assembleRegion(fragments, options);
        started.resolve();
        await resume.promise;
        return bytes;
      },
      terminate() { closed = true; }
    });
    const session = beginRegionPlan(core, () => false, () => ({discKey:'test', plan}), {createAssembler});
    await started.promise;
    if (change === 'bases') core.bases = [2048, 64];
    if (change === 'layout') ++core.layout;
    if (change === 'mask') ++core.mask;
    if (change === 'abort') session.close();
    resume.resolve();
    while (session.metrics().state === 'preparing') {
      t.signal.throwIfAborted();
      await new Promise(resolve => setImmediate(resolve));
    }
    const accepted = Number(change === 'none');
    assert.equal(queued, accepted, change);
    assert.equal(enabled, accepted, change);
    assert.equal(closed, true, change);
    if (!accepted && change !== 'abort') assert.equal(session.metrics().stale, 1, change);
    session.close();
  }
});

test('saved modules skip preparation and are discarded if the engine refuses them', {timeout:5000}, async t => {
  const dir = await stageRegions(t);
  const image = syntheticDisc();
  const {planDisc} = await import(join(dir, 'devices/aot-recomp.js'));
  const plan = await planDisc(async (offset, length) => image.slice(offset, offset + length));
  stageTranslator(dir);
  t.mock.method(globalThis, 'fetch', async url => new Response(readFileSync(url),
    {headers:{'Content-Type':'application/wasm'}}));
  const {beginRegionPlan} = await import(join(dir, 'regions.js'));
  const saves = [], keys = [];
  let saved = null, discarded = 0, closed = 0;
  // The store has its own tests. Record only what this host asks of it.
  const createStore = () => {
    const added = [];
    let cursor = 0;
    return {
      async find(discKey, key) { keys.push([discKey, key]); return saved && {...saved.summary, count:saved.regions.length}; },
      next:async () => structuredClone(saved.regions[cursor++]),
      add:region => added.push(structuredClone(region)),
      async save(summary) { saves.push({summary, regions:added}); return true; },
      async discard() { ++discarded; },
      close() { ++closed; }
    };
  };
  async function launch(change) {
    let queued = 0, enabled = 0, planned = 0;
    const core = {
      mask:0, layout:123, bases:[1024, 64], HEAPU8:new Uint8Array(65536),
      _malloc:() => 8, _free() {}, _DolphinWeb_AotRamReady:() => true,
      _DolphinWeb_AotLayoutHash:() => core.layout,
      _DolphinWeb_AotQueueRegion:() => ++queued,
      _DolphinWeb_JitSetRegionsEnabled:() => ++enabled
    };
    const prepare = async (signal, reuse) => {
      if (await reuse('disc')) { change?.(core); return {discKey:'disc'}; }
      ++planned;
      return {discKey:'disc', plan};
    };
    const session = beginRegionPlan(core, () => false, prepare, {createStore});
    while (session.metrics().state === 'preparing') {
      t.signal.throwIfAborted();
      await new Promise(resolve => setImmediate(resolve));
    }
    session.close();
    return {queued, enabled, planned, metrics:session.metrics()};
  }
  const first = await launch();
  assert.deepEqual([first.queued, first.enabled, first.planned, saves.length], [1, 1, 1, 1]);
  assert.deepEqual(keys, [['disc', [1, 0, 123, 1024, 64, false]]]);
  [saved] = saves;
  const second = await launch();
  assert.deepEqual([second.queued, second.enabled, second.planned], [1, 1, 0]);
  assert.equal(second.metrics.state, 'ready');
  assert.equal(second.metrics.reused, true);
  for (const name of ['modules', 'codeBytes', 'total', 'compiled', 'refused', 'deferred'])
    assert.equal(second.metrics[name], first.metrics[name], name);
  assert.equal(discarded, 0);
  const moved = await launch(core => { core.bases = [2048, 64]; });
  assert.deepEqual([moved.queued, moved.enabled, discarded], [0, 0, 1]);
  assert.equal(saves.length, 1);
  assert.equal(closed, 3);
});
