// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {instrumentSites} from './gpr-traffic/emit.js';
import {score} from './rust-regions/score.mjs';
import {trials, checkBlockInputs, checkBlockProbes, checkCompiler, checkLowering,
  checkInlined, checkSelection, checkStageHits} from './rust-regions/gameplay.mjs';
import {stages, stageCounts, stageDifference} from './rust-regions/pipeline.js';
import {passCounters, timingPasses} from './rust-regions/lower.js';
import {checkCensus, difference} from './rust-regions/census.js';
import {selectionCounters, selectionSites} from './rust-regions/selection.js';
import {pathCounters, pathSites} from './rust-regions/expression-paths.js';
import {researchWorkerPath, rustRoutes, workerPath} from './rust-regions/routes.mjs';
import {checkPairedHits, pairedDifference} from './rust-regions/paired-counts.mjs';
import {existsSync} from 'node:fs';
import {DeferredSites} from './rust-regions/relocations.js';

test('deferred CR uses the opt-in worker and exact edge and byte counts', () => {
  assert.deepEqual(trials('8-11','deferred'),trials('8-11','edge'));
  const stats = {mode:'timing',pass:'deferred',fragments:5,changed:2,refused:3,
    deferred:3,removedLoads:0,foldedAdds:0,inputBytes:1000,outputBytes:985};
  checkLowering('rust',stats,'deferred');
  checkLowering('hits',{...stats,mode:'hits'},'deferred');
  for (const edit of [{deferred:1},{guards:0},{outputBytes:984},{removedLoads:1},
    {deferred:127,outputBytes:365},{mode:'hits'}])
    assert.throws(() => checkLowering('rust',{...stats,...edit},'deferred'));
  assert.throws(() => checkLowering('cpp',stats,'deferred'));
});

test('cycle uses the balanced schedule and requires bounded growth per pair', () => {
  assert.deepEqual(trials('8-11','cycle'),trials('8-11','repeat'));
  assert.ok(!stages.includes('cycle'));
  assert.ok(!timingPasses.includes('cycle'));
  assert.ok(!Object.hasOwn(passCounters,'cycle'));
  const stats = {mode:'timing',pass:'cycle',fragments:5,changed:2,refused:3,
    cycles:3,removedLoads:0,foldedAdds:0,inputBytes:1000,outputBytes:1084};
  checkLowering('rust',stats,'cycle');
  checkLowering('hits',{...stats,mode:'hits',outputBytes:1153},'cycle');
  const limit = stats.inputBytes + 64 * 18 * stats.changed;
  checkLowering('rust',{...stats,cycles:64,outputBytes:limit},'cycle');
  for (const edit of [{cycles:1,outputBytes:1028},{cycles:65,outputBytes:1000+65*28},
    {cycles:64,outputBytes:limit+1},
    {changed:1,refused:4,cycles:1,outputBytes:1040},
    {changed:1,refused:4,cycles:24,outputBytes:2152},
    {cycles:2.5},{cycles:undefined},{outputBytes:1083},{outputBytes:1154},{outputBytes:916},
    {removedLoads:1},{foldedAdds:undefined},{deferred:0},{repeats:0},{carried:0},{mode:'hits'}])
    assert.throws(() => checkLowering('rust',{...stats,...edit},'cycle'));
  assert.throws(() => checkLowering('cpp',stats,'cycle'));
  assert.throws(() => checkLowering('rust',{...stats,pass:'deferred',deferred:3,outputBytes:985},'deferred'));
});

const optimizer = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/aot-optimizer.js';
test('only the opt-in worker exposes deferred counters and only during probes', {
  skip:!existsSync(optimizer)
},() => {
  const path = '/player/devices/aot-optimizer.js';
  for (const mode of ['hits','timing']) {
    const routes = new Map([[path,optimizer]]);
    const rewrite = rustRoutes(routes,mode,'deferred');
    assert.match(routes.get('/player/region-worker.wasm'),/target\/research\//);
    assert.equal(routes.has('/player/marker.js'),mode === 'hits');
    assert.equal(rewrite(path,'').includes('stage.map(at =>'),mode === 'hits');
  }
});

test('cycle probes count every taken backedge, excluding both loop exits', {
  skip:!existsSync(optimizer)
}, () => {
  const path = '/player/devices/aot-optimizer.js';
  const route = (mode, pass) => {
    const routes = new Map([[path,optimizer]]);
    const source = rustRoutes(routes,mode,pass)(path);
    assert.equal(routes.get('/player/region-worker.wasm'),pass === 'cycle' ? researchWorkerPath : workerPath);
    assert.equal(routes.has('/player/marker.js'),mode === 'hits');
    return source;
  };
  route('timing','repeat');
  assert.match(route('timing','cycle'),/new RegionLowering\(rustModule, undefined, 'cycle'\)/);
  const source = route('hits','cycle');
  assert.match(source,/new RegionLowering\(rustModule, mark, 'cycle'\)/);
  // Run only the generated counter hook with two independent countdown loops.
  const memory = new WebAssembly.Memory({initial:1});
  const Module = {HEAPU8:new Uint8Array(memory.buffer),_malloc:() => 8};
  const window = {EJS_emulator:{Module}};
  const hook = source.slice(source.indexOf('const core = window.'),source.indexOf('const rustModule ='));
  const mark = runInNewContext(hook+'\nmark',{window,instrumentSites});
  const loop = i => [0x03,0x40,0x20,i,0x41,1,0x6b,0x22,i,0x0d,0,0x0b];
  const fragment = {code:Uint8Array.of(0,...loop(0),...loop(1),0x0b),relocs:[]};
  for (const edges of [undefined,[],[22],[10,21],[10,10]])
    assert.throws(() => mark(fragment,10,edges));
  const {code} = mark(fragment,10,[10,22]);
  const bytes = Uint8Array.of(0,97,115,109,1,0,0,0,
    1,6,1,0x60,2,0x7f,0x7f,0, 2,8,1,1,109,1,109,2,0,1,
    3,2,1,0, 7,5,1,1,102,0,0, 10,code.length+2,1,code.length,...code);
  const {f} = new WebAssembly.Instance(new WebAssembly.Module(bytes),{m:{m:memory}}).exports;
  f(1,1);
  assert.equal(window.rustHits(),0);
  f(3,1);
  assert.equal(window.rustHits(),2);
  f(1,4);
  assert.equal(window.rustHits(),5);
});

test('deferred budget hints must follow the relocated store and match the guarded label',() => {
  const before = new Uint8Array(120), after = new Uint8Array(115);
  const at = 86, width = 6, old = at - width, probe = at - 5 - 33 - 2;
  const pc = [0x41,0x80,0x80,0x80,0x80,0x78];
  before.set([0x0d,4,0x20,56,...pc,0x46,0x0d,1],old);
  after.set([0x4a,0x20,56,...pc,0x46,0x71,0x0d,1,0x20,0,0x20],probe - width - 5);
  after.set([0x37,3,0xa0,5,0x20,58,0x41,0,0x4c,0x0d,4],at - 9);
  const sites = new DeferredSites();
  assert.ok(sites.accept('hint',-width,before,after,at));
  assert.ok(sites.accept('heap',5,before,after,100));
  assert.ok(sites.complete(5,1,probe));
  assert.deepEqual(sites.branches(),[probe]);
  for (const pos of [probe - 3,probe + 1,at - 9,at - 1,at + 1]) {
    const bad = after.slice();
    bad[pos] ^= 1;
    assert.equal(new DeferredSites().accept('hint',-width,before,bad,at),false);
  }
  assert.equal(new DeferredSites().accept('import',-width,before,after,at),false);
  assert.equal(sites.complete(5,1,probe+1),false);
});

test('paired bodies require installed growth and executed 51-instruction paths', () => {
  assert.deepEqual(trials('8-11', 'pairedBody'), trials('8-11', 'blocks'));
  const stats = {mode:'hits', pass:'pairedBody', large:1, changed:2, blocks:2, refused:1,
    fragments:3, inputBytes:1000, outputBytes:22000, digest:'a'.repeat(64)};
  checkLowering('hits', stats, 'pairedBody');
  checkLowering('rust', {...stats, mode:'timing'}, 'pairedBody');
  const split = {...stats, pass:'pairedSplit', publicBytes:19000, privateBytes:2800, replacedBytes:800};
  assert.deepEqual(trials('8-11', 'pairedSplit'), trials('8-11', 'pairedBody'));
  checkLowering('hits', split, 'pairedSplit');
  checkLowering('rust', {...split, mode:'timing'}, 'pairedSplit');
  for (const change of [{publicBytes:19001}, {privateBytes:800}, {replacedBytes:1001}, {publicBytes:0}])
    assert.throws(() => checkLowering('hits', {...split, ...change}, 'pairedSplit'));
  assert.throws(() => checkLowering('hits', split, 'pairedBody'));
  for (const change of [{large:0}, {large:3}, {blocks:3}, {outputBytes:999}, {outputBytes:150000}])
    assert.throws(() => checkLowering('hits', {...stats, ...change}, 'pairedBody'));
  const before = Array(8).fill(1);
  const p = pairedDifference(before, [5,2,3,1,15,4,2,2]);
  assert.deepEqual(p, {hot:18, cold:4, fallback:3, interpreted:1,
    large:{hot:14, cold:3, fallback:1, interpreted:1}});
  checkPairedHits({rustPaired:p, rustHits:22});
  assert.throws(() => checkPairedHits({rustPaired:p, rustHits:26}));
  for (const change of [{hot:0}, {hot:19}, {cold:4.5}, {fallback:-1}, {interpreted:2}])
    assert.throws(() => checkPairedHits({rustHits:22, rustPaired:{...p, large:{...p.large, ...change}}}));
  for (const bad of [0, 1.1, NaN, undefined])
    assert.throws(() => pairedDifference(before, [...before.slice(1), bad]));
});

test('matched runs require the corrected analyzer and a stable code generator', () => {
  const current = {version:0x72c00025, mask:0x48270000, layout:0x225b3795};
  checkCompiler(current);
  assert.throws(() => checkCompiler(undefined));
  for (const change of [{version:0x72800025}, {layout:0}, {mask:0x48270001},
    {mask:0xc8270000, layout:0x9ad4b883}, {mask:0x08270000},
    {mask:0xc8270000}, {layout:0xec9e7a63}, {mask:-1}, {layout:1.5}])
    assert.throws(() => checkCompiler({...current, ...change}));
});

test('block runs compare original and claimed work independently of code size', () => {
  assert.deepEqual(trials('8-11', 'blocks'), trials('8-11', 'batch'));
  const blockInputs = {digest:'d'.repeat(64), groups:1, fragments:3, captured:2, bytes:1200};
  const prepared = {modules:1, blockInputs};
  checkBlockInputs(prepared);
  const rust = {pass:'blocks', mode:'hits', fragments:3, blocks:5, changed:2, refused:1,
    inputBytes:1200, outputBytes:798, digest:'a'.repeat(64)};
  checkBlockInputs({...prepared, rust}, blockInputs);
  checkLowering('hits', rust, 'blocks');
  checkLowering('rust', {...rust, mode:'timing'}, 'blocks');
  for (const change of [{groups:2}, {digest:'1'.repeat(64)}, {bytes:1199}, {captured:1}, {fragments:4}])
    assert.throws(() => checkBlockInputs({...prepared, blockInputs:{...blockInputs, ...change}}, blockInputs));
  for (const change of [{digest:''}, {blocks:0}, {blocks:129}, {changed:0}, {outputBytes:1200}])
    assert.throws(() => checkLowering('hits', {...rust, ...change}, 'blocks'));
  assert.throws(() => checkLowering('cpp', rust, 'blocks'));
  assert.throws(() => rustRoutes(new Map(), 'control', 'batch'), /mode/);
  const stats = {...rust, pass:'blockBatch', calls:2, candidates:7};
  assert.deepEqual(trials('8-11', 'blockBatch'), trials('8-11', 'blocks'));
  checkLowering('hits', {...stats, matched:2}, 'blockBatch');
  checkLowering('rust', {...stats, mode:'timing'}, 'blockBatch');
  const source = {...stats, pass:'blockSource', extended:1, matched:2};
  checkLowering('hits', source, 'blockSource');
  const paths = {...source, pass:'blockPaths', outputBytes:1300, pairs:3};
  checkLowering('hits', paths, 'blockPaths');
  for (const pairs of [0, 4, 1.5, undefined])
    assert.throws(() => checkLowering('hits', {...paths, pairs}, 'blockPaths'));
  assert.deepEqual(trials('8-11', 'blockPaths'), trials('8-11', 'blocks'));
  checkInlined({rustHits:12, rustInlined:6});
  for (const rustInlined of [0, 7, 3.5, undefined])
    assert.throws(() => checkInlined({rustHits:12, rustInlined}));
  for (const extended of [0, 6, undefined])
    assert.throws(() => checkLowering('hits', {...source, extended}, 'blockSource'));
  for (const change of [{calls:1}, {calls:3}, {candidates:4}, {candidates:129}, {matched:1}, {matched:undefined}])
    assert.throws(() => checkLowering('hits', {...stats, matched:2, ...change}, 'blockBatch'));
  assert.throws(() => checkLowering('rust', {...stats, matched:2, mode:'timing'}, 'blockBatch'));
  assert.throws(() => checkBlockInputs({...prepared, rust:{...stats, calls:3}}));
});

test('block marker growth must cover every changed entry', () => {
  checkBlockProbes(1026, 1000, 2);
  for (const measured of [1025, 1000, 990, undefined])
    assert.throws(() => checkBlockProbes(measured, 1000, 2));
});

test('selection probes move by the cumulative change and account for every replacement', () => {
  const edits = [{start:10, end:25, bytes:new Uint8Array(5)}, {start:40, end:45, bytes:new Uint8Array(7)}];
  const pass = selectionSites('refused', edits);
  const bin = name => selectionCounters.indexOf(name);
  assert.deepEqual(pass.classify(4, 0), [4, bin('activations')]);
  assert.deepEqual(pass.classify(10, 9), [10, bin('emitted')]);
  assert.deepEqual(pass.classify(27, 1), [17, bin('other')]);
  assert.deepEqual(pass.classify(40, 4), [30, bin('emitted')]);
  assert.deepEqual(pass.classify(55, 8), [47, bin('refused')]);
  pass.complete();
  assert.deepEqual(selectionSites('range').classify(8, 6), [8, bin('range')]);
  for (const reason of ['unknown', 'activations', 'emitted', 'range'])
    assert.throws(() => selectionSites(reason, edits));
  const fresh = () => selectionSites('refused', edits);
  assert.throws(() => fresh().complete());
  for (const site of [[10, 3], [11, 7], [10, 10], [NaN, 1]])
    assert.throws(() => fresh().classify(...site));
  const bad = fresh();
  bad.classify(10, 5);
  assert.throws(() => bad.classify(20, 6));
});

test('selection requires the same number of regenerated blocks and probe sites', () => {
  assert.deepEqual(trials('8-11', 'selection'), trials('8-11', 'census'));
  assert.throws(() => rustRoutes(new Map(), 'timing', 'selection'), /pass/);
  const sites = Object.fromEntries(selectionCounters.map(k => [k, 0]));
  Object.assign(sites, {activations:1, emitted:2, secondary:1, other:1});
  const rust = {mode:'hits', pass:'selection', inspected:1, fragments:2, inputBytes:50,
    inspectedBytes:30, inserted:5, sites, blocks:2, changed:1};
  const row = {preparation:{prepared:{rust}}, rustCensus:sites, rustHits:1};
  checkCensus(row, 'selection');
  for (const change of [{changed:2}, {changed:0}, {blocks:1}, {inserted:4}])
    assert.throws(() => checkCensus({...row, preparation:{prepared:{rust:{...rust, ...change}}}}, 'selection'));
  assert.throws(() => checkCensus({...row, rustCensus:{...sites, emitted:0}}, 'selection'));
  assert.deepEqual(trials('8-11', 'sourceSelection'), trials('8-11', 'selection'));
  const edges = {...sites, ...Object.fromEntries(pathCounters.map(k => [k, 0])), update:1};
  const probe = {...rust, inserted:6, pass:'sourceSelection', sites:edges};
  const withEdges = {preparation:{prepared:{rust:probe}}, rustHits:1, rustCensus:edges};
  checkCensus(withEdges, 'sourceSelection');
  const prepared = {rust:{...rust, pass:'blockSource'}, blockSelection:probe};
  checkSelection({...withEdges, preparation:{prepared}});
  for (const key of ['blocks', 'fragments', 'inputBytes', 'changed']) {
    const changed = {...prepared, blockSelection:{...probe, [key]:probe[key] + 1}};
    assert.throws(() => checkSelection({...withEdges, preparation:{prepared:changed}}), /disagree/);
  }
  assert.throws(() => checkCensus({...withEdges, rustCensus:{...edges, both:1}}, 'sourceSelection'));
  probe.inserted += 2;
  edges.update += 2;
  assert.throws(() => checkCensus(withEdges, 'sourceSelection'));
});

test('direct edges must connect two actual edits after rebasing', () => {
  const owner = {entries:[4, 8, 12], code:new Uint8Array(40)};
  owner.code.set([0x0d, 1], 14);
  const edits = [{pc:4, start:3, end:10, bytes:new Uint8Array(4)},
    {pc:12, start:30, end:35, bytes:new Uint8Array(2)}];
  const result = {fragment:{code:new Uint8Array(34)}, edits};
  result.fragment.code.set([0x0d, 1], 11);
  const data = Uint32Array.of(0, 2, 14, 1 << 31, 1, 0);
  assert.deepEqual(pathSites(owner, result, data), [{offset:11, name:'both'}]);
  assert.deepEqual(pathSites(owner, {...result, edits:edits.slice(1)}, data), []);
  for (const change of [data.with(2, 13), data.with(1, 1), data.with(5, 1), data.slice(1)])
    assert.throws(() => pathSites(owner, result, change));
  result.fragment.code[12] = 0;
  assert.throws(() => pathSites(owner, result, data));
});

test('five triples in each order and independent diagnostic launches', () => {
  const all = trials('8-11');
  assert.equal(all.length, 35);
  assert.equal(new Set(all.map(t => t.file)).size, 35);
  assert.throws(() => trials('8-10'));
  for (const scene of 'ABCDE') {
    const [hits, ...timed] = all.filter(t => t.scene === scene);
    assert.equal(hits.kind, 'hits');
    assert.equal(hits.pass, 1);
    assert.equal(timed.length, 6);
    const first = timed.slice(0, 3).map(t => t.kind);
    assert.deepEqual([...first].sort(), ['cpp', 'native', 'rust']);
    assert.deepEqual(timed.slice(3).map(t => t.kind), first.reverse());
    assert.ok(timed.every(t => t.cpus === '8-11' && t.arm === 'continue' && t.refill === 'normal'));
  }
});

test('reject unchanged jobs, crossed probes, missing edits and counter leakage', () => {
  const row = {mode:'timing',fragments:4,changed:3,refused:1,removedLoads:4,foldedAdds:1,
    inputBytes:120,outputBytes:88};
  checkLowering('cpp', undefined);
  checkLowering('rust', row);
  checkLowering('hits', {...row, mode:'hits'});
  assert.throws(() => checkLowering('cpp', row));
  assert.throws(() => checkLowering('hits', row));
  assert.throws(() => checkLowering('rust', undefined));
  for (const change of [{removedLoads:0}, {foldedAdds:-1}, {changed:0}, {refused:0},
    {fragments:3.5}, {outputBytes:121}, {outputBytes:0}, {mode:'hits'}])
    assert.throws(() => checkLowering('rust', {...row, ...change}));
});

test('the test route rejects modes and changes to the assembly site', () => {
  assert.throws(() => rustRoutes(new Map(), 'on'), /mode/);
  const path = '/player/devices/aot-optimizer.js';
  assert.throws(() => rustRoutes(new Map([[path,'test/worker-regions.mjs']]), 'timing'), /assembly hook/);
});

test('branch timing requires provable direct jumps and its own campaign identity', () => {
  const stats = {mode:'timing',pass:'branches',fragments:4,changed:2,refused:2,redirected:3,
    removedLoads:0,foldedAdds:0,inputBytes:1000,outputBytes:982};
  checkLowering('rust', stats, 'branches');
  assert.throws(() => checkLowering('rust', stats));
  for (const change of [{pass:undefined}, {redirected:0}, {removedLoads:1}, {outputBytes:983}])
    assert.throws(() => checkLowering('rust', {...stats, ...change}, 'branches'));
});

test('guard trials reject mixed passes and unearned byte savings', () => {
  const stats = {mode:'timing',pass:'guards',fragments:4,changed:2,refused:2,guards:3,
    removedLoads:0,foldedAdds:0,inputBytes:1000,outputBytes:994};
  checkLowering('rust', stats, 'guards');
  for (const change of [{pass:undefined}, {guards:1}, {guards:NaN}, {redirected:1}, {foldedAdds:1}, {outputBytes:998}])
    assert.throws(() => checkLowering('rust', {...stats, ...change}, 'guards'));
  assert.throws(() => checkLowering('rust', {...stats, pass:'branches', redirected:1}, 'branches'));
});

test('table trials require independent counts and at least one byte saved per comparison', () => {
  const stats = {mode:'timing', pass:'tables', fragments:4, changed:2, refused:2, tables:12,
    removedLoads:0, foldedAdds:0, inputBytes:1000, outputBytes:988};
  assert.equal(trials('8-11', 'tables').length, 35);
  checkLowering('rust', stats, 'tables');
  checkLowering('hits', {...stats, mode:'hits'}, 'tables');
  for (const change of [{tables:11}, {tables:12.5}, {tables:13}, {tables:129, outputBytes:800},
    {outputBytes:1000}, {pass:undefined},
    {guards:0}, {forwarded:2}, {redirected:2}, {removedLoads:3}])
    assert.throws(() => checkLowering('rust', {...stats, ...change}, 'tables'));
});

test('forward growth must encode one to 63 targets per changed fragment and fit its load count', () => {
  const stats = {mode:'timing', pass:'forward', fragments:4, changed:2, refused:2, forwarded:4,
    removedLoads:0, foldedAdds:0, inputBytes:1000, outputBytes:1006};
  assert.equal(trials('8-11', 'forward').length, 35);
  checkLowering('rust', stats, 'forward');
  checkLowering('hits', {...stats, mode:'hits', outputBytes:1378, forwarded:126}, 'forward');
  for (const change of [{forwarded:1}, {forwarded:65}, {forwarded:NaN}, {outputBytes:999}, {outputBytes:1000},
    {outputBytes:1003}, {outputBytes:1007}, {outputBytes:1015}, {outputBytes:1381, forwarded:127},
    {tables:2}, {guards:0}, {foldedAdds:1}, {pass:'guards'}])
    assert.throws(() => checkLowering('rust', {...stats, ...change}, 'forward'));
});

test('conditional frame elision requires valid per-block counts and bounded savings', () => {
  const stats = {mode:'timing', pass:'edge', fragments:4, changed:2, refused:2, edges:2,
    removedLoads:0, foldedAdds:0, inputBytes:500, outputBytes:448};
  assert.equal(trials('8-11', 'edge').length, 35);
  checkLowering('rust', stats, 'edge');
  checkLowering('rust', {...stats, outputBytes:500, edges:126}, 'edge');
  for (const change of [{edges:1}, {edges:127}, {edges:NaN}, {outputBytes:447}, {outputBytes:501},
    {words:0}, {pass:'branches'}, {foldedAdds:1}])
    assert.throws(() => checkLowering('rust', {...stats, ...change}, 'edge'));
});

test('escape counts and positive growth must agree across the edited bodies', () => {
  const stats = {mode:'timing', pass:'escape', fragments:4, changed:2, refused:2, escapes:3,
    removedLoads:0, foldedAdds:0, inputBytes:500, outputBytes:548};
  assert.equal(trials('8-11', 'escape').length, 35);
  checkLowering('rust', stats, 'escape');
  checkLowering('hits', {...stats, mode:'hits', escapes:128, outputBytes:500 + 128 * 18}, 'escape');
  for (const change of [{escapes:1}, {escapes:129, outputBytes:2000}, {escapes:NaN}, {edges:1},
    {outputBytes:529}, {outputBytes:555}, {pass:'edge'}, {foldedAdds:1}])
    assert.throws(() => checkLowering('rust', {...stats, ...change}, 'escape'));
});

test('word jobs count exactly four bytes per store and seven per load', () => {
  const stats = {mode:'timing', pass:'word', fragments:3, changed:2, refused:1, words:2,
    removedLoads:0, foldedAdds:0, inputBytes:500, outputBytes:489};
  assert.equal(trials('8-11', 'word').length, 35);
  for (const outputBytes of [486,489,492]) checkLowering('rust', {...stats, outputBytes}, 'word');
  for (const change of [{words:1}, {words:3}, {outputBytes:485}, {outputBytes:490}, {outputBytes:493},
    {guards:2}, {pass:'words'}, {foldedAdds:1}])
    assert.throws(() => checkLowering('rust', {...stats, ...change}, 'word'));
});

test('repeat jobs require bounded growth and an exact count of skipped reloads', () => {
  const stats = {mode:'timing', pass:'repeat', fragments:3, changed:2, refused:1, repeats:2, carried:0,
    removedLoads:0, foldedAdds:0, inputBytes:500, outputBytes:510};
  checkLowering('rust', stats, 'repeat');
  checkLowering('rust', {...stats, outputBytes:536, carried:64}, 'repeat');
  for (const change of [{repeats:1}, {carried:65}, {carried:undefined}, {forwarded:0}, {outputBytes:509},
    {outputBytes:537}, {pass:'forward'}, {foldedAdds:1}])
    assert.throws(() => checkLowering('rust', {...stats, ...change}, 'repeat'));
});

test('the pipeline preserves the byte handoff and verifies independent final probes', () => {
  const stage = (pass, inputBytes, outputBytes, extra) => ({pass, fragments:10, changed:1, refused:9,
    removedLoads:0, foldedAdds:0, inputBytes, outputBytes, ...extra});
  const row = {mode:'timing', pass:'pipeline', fragments:10, changed:4, refused:6, inputBytes:500, outputBytes:470,
    stages:[stage('guards', 500, 495, {guards:2}),
      stage('registers', 495, 485, {removedLoads:1, foldedAdds:1}),
      stage('branches', 485, 479, {redirected:1}),
      stage('repeat', 479, 484, {repeats:1, carried:1}),
      stage('tables', 484, 470, {tables:8})]};
  assert.equal(trials('8-11','pipeline').length, 35);
  assert.deepEqual(trials('8-11','batch'), trials('8-11','pipeline'));
  checkLowering('rust', {...row, pass:'batch'}, 'batch');
  checkLowering('hits', {...row, mode:'hits', pass:'batch', matched:10}, 'batch');
  for (const matched of [undefined, 0, 9, 11])
    assert.throws(() => checkLowering('hits', {...row, mode:'hits', pass:'batch', matched}, 'batch'));
  assert.throws(() => checkLowering('rust', {...row, pass:'batch', matched:10}, 'batch'));
  assert.throws(() => checkLowering('rust', row, 'batch'));
  assert.throws(() => checkLowering('rust', {...row, pass:'batch', stages:row.stages.slice(1)}, 'batch'));
  checkLowering('rust', row, 'pipeline');
  checkLowering('hits', {...row, mode:'hits'}, 'pipeline');
  for (const change of [{stages:row.stages.toReversed()}, {stages:row.stages.slice(1)},
    {changed:6, refused:4}, {carried:0}, {inputBytes:501}, {outputBytes:471},
    {stages:row.stages.with(2, {...row.stages[2], inputBytes:490})},
    {stages:row.stages.with(3, {...row.stages[3], carried:33})}])
    assert.throws(() => checkLowering('rust', {...row, ...change}, 'pipeline'));
  const begin = stageCounts([1, 2, 3, 4, 5]);
  const end = stageCounts([2, 3, 4, 5, 6]);
  const rustStages = stageDifference(begin, end);
  assert.deepEqual(Object.keys(rustStages), stages);
  checkStageHits({rustStages, rustHits:5});
  assert.throws(() => stageDifference(end, begin));
  assert.throws(() => stageCounts([1,2,3,4]));
  assert.throws(() => checkStageHits({rustStages, rustHits:4}));
  for (const change of [{guards:0, repeat:2}, {forward:1}, {tables:NaN}, {registers:1.5}])
    assert.throws(() => checkStageHits({rustStages:{...rustStages, ...change}, rustHits:5}));
});

test('swap requires two four-byte loads per changed fragment and exact aggregate savings', () => {
  assert.deepEqual(trials('8-11', 'swap'), trials('8-11'));
  const stats = {pass:'swap', mode:'timing', fragments:3, changed:2, refused:1,
    inputBytes:840, outputBytes:825, removedLoads:0, foldedAdds:0, swaps:5};
  checkLowering('rust', stats, 'swap');
  checkLowering('hits', {...stats, mode:'hits'}, 'swap');
  for (const change of [{swaps:3, outputBytes:839}, {swaps:4}, {outputBytes:824},
    {words:0}, {carried:0}, {removedLoads:1}, {mode:'hits'}])
    assert.throws(() => checkLowering('rust', {...stats, ...change}, 'swap'));
});

test('a census uses separate instrumented launches and preserves one C++ control per scene', () => {
  const jobs = trials('8-11', 'census');
  assert.equal(jobs.length, 10);
  for (const scene of 'ABCDE')
    assert.deepEqual(jobs.filter(t => t.scene === scene).map(t => t.kind), ['hits','cpp']);
  for (const pass of ['census','flow','words','loops','effects'])
    assert.throws(() => rustRoutes(new Map(), 'timing', pass), /pass/);
  assert.throws(() => trials('8-11', 'flow'), /candidate/);
});

test('the census rejects missing, decreasing, uninstrumented and unsafe counters', () => {
  const sites = {activations:1, heads:1, blocks:3, misses:1, mem1:2, swap32:1, swap16:0, multiply:0,
    calls:3, lookups:3, fpRefused:0, xerRefused:1};
  const before = Object.fromEntries(Object.keys(sites).map(k => [k, 0]));
  const stats = {mode:'hits', pass:'census', fragments:2, inspected:1, inputBytes:520, inspectedBytes:505,
    sites, inserted:16};
  const row = {rustHits:1, rustCensus:difference(before, sites), preparation:{prepared:{rust:stats}}};
  checkCensus(row, 'census');
  assert.throws(() => checkCensus(row, 'flow'));
  for (const change of [{blocks:NaN}, {calls:undefined}, {mem1:-1}, {misses:2 ** 53}])
    assert.throws(() => difference(before, {...sites, ...change}));
  assert.throws(() => difference(sites, before));
  assert.throws(() => checkCensus({...row, rustHits:2}, 'census'));
  assert.throws(() => checkCensus({...row, rustCensus:{...sites, swap16:1}}, 'census'));
  stats.pass = 'flow';
  assert.throws(() => checkCensus(row, 'flow'));
  Object.assign(row.rustCensus, {mem1:0, swap32:0, calls:0});
  assert.throws(() => checkCensus(row, 'flow'));
  stats.inserted = 10;
  checkCensus(row, 'flow');
});

test('word runs count only executed continuations and cannot be used as dispatch results', () => {
  const sites = {activations:1, other:1, first:3, loads:1, stores:1, copies:1, mixed:2};
  const before = Object.fromEntries(Object.keys(sites).map(k => [k, 0]));
  const stats = {mode:'hits', pass:'words', fragments:2, inspected:1, inputBytes:1550, inspectedBytes:1200,
    sites, inserted:10};
  const row = {rustHits:1, rustCensus:difference(before, sites, 'words'), preparation:{prepared:{rust:stats}}};
  checkCensus(row, 'words');
  assert.equal(trials('8-11','words').length, 10);
  assert.throws(() => checkCensus(row, 'flow'));
  for (const change of [{first:0}, {other:0}, {copies:-1}, {stores:1.1}, {blocks:7}])
    assert.throws(() => checkCensus({...row, rustCensus:{...sites, ...change}}, 'words'));
});

test('loop diagnostics require executed constant arms and enforce the fragment block limit', () => {
  const sites = {activations:1, opaque:1, external:1, forward:1, self:1, pair:0, short:0, long:0, backward:0};
  const stats = {mode:'hits', pass:'loops', fragments:1, inspected:1, inputBytes:500, inspectedBytes:500,
    sites, inserted:5};
  const row = {rustHits:1, rustCensus:{...sites}, preparation:{prepared:{rust:stats}}};
  checkCensus(row, 'loops');
  assert.deepEqual(trials('8-11','loops'), trials('8-11','census'));
  assert.throws(() => checkCensus(row, 'words'));
  for (const change of [{long:1}, {external:0, forward:0, self:0}, {self:NaN}, {pair:-1}, {first:0}])
    assert.throws(() => checkCensus({...row, rustCensus:{...sites, ...change}}, 'loops'));
  stats.sites.self = 124;
  stats.inserted = 128;
  checkCensus(row, 'loops');
  ++stats.sites.self;
  ++stats.inserted;
  assert.throws(() => checkCensus(row, 'loops'));
});

test('expression probes permit zero candidates but require one site per block', () => {
  const sites = {activations:1, fp:1, opaque:1, otherStatic:1, jump:0, conditional:0,
    longJump:0, longConditional:0};
  const stats = {mode:'hits', pass:'expressions', fragments:1, inspected:1, inputBytes:500,
    inspectedBytes:500, sites, inserted:4};
  const row = {rustHits:1, rustCensus:{...sites}, preparation:{prepared:{rust:stats}}};
  checkCensus(row, 'expressions');
  assert.deepEqual(trials('8-11','expressions'), trials('8-11','census'));
  const extended = {...sites, compareJump:1, compareConditional:2};
  const newer = {...stats, sites:extended, pass:'compares', inserted:7};
  const repeat = {...row, rustCensus:extended, preparation:{prepared:{rust:newer}}};
  assert.deepEqual(trials('8-11','compares'), trials('8-11','census'));
  checkCensus(repeat, 'compares');
  assert.throws(() => checkCensus(repeat, 'expressions'));
  assert.throws(() => checkCensus(row, 'compares'));
  for (const change of [{longJump:1}, {opaque:0, otherStatic:0, fp:0}, {activations:2}])
    assert.throws(() => checkCensus({...row, rustCensus:{...sites, ...change}}, 'expressions'));
  stats.sites.opaque = 63;
  stats.inserted = 66;
  assert.throws(() => checkCensus(row, 'expressions'));
});

test('effect probes count block shapes and word uses independently', () => {
  const sites = {activations:1, other:1, static:1, call:1, jump:1, linked:1, returns:1, indirect:1,
    isolated:1, first:2, same:1, different:1};
  const stats = {mode:'hits', pass:'effects', fragments:1, inspected:1, inputBytes:5000, inspectedBytes:5000,
    sites, inserted:13};
  const row = {rustHits:1, rustCensus:{...sites, same:0, different:0}, preparation:{prepared:{rust:stats}}};
  checkCensus(row, 'effects');
  assert.deepEqual(trials('8-11','effects'), trials('8-11','census'));
  assert.throws(() => checkCensus(row, 'words'));
  for (const update of [{first:3}, {first:0}, {jump:60}, {static:-1}, {linked:0}]) {
    const changed = {...sites, ...update};
    const inserted = Object.values(changed).reduce((a, b) => a + b, 0);
    const prepared = {rust:{...stats, sites:changed, inserted}};
    assert.throws(() => checkCensus({...row, preparation:{prepared}}, 'effects'));
  }
});

test('CPU scores give each scene one vote and native clocks stay paired within each order', () => {
  const base = {cpu:20, code:256, prep:80, p99:30, slow:2, uncovered:40, drops:2, fresh:720,
    warmupAudioMs:43, gameplayAudioMs:0};
  const rows = [1,2].flatMap(pass => [...'ABCDE'].map((scene, i) => {
    const native = {cpu:pass === 1 ? 2 : 4};
    const rust = {...base, cpu:2 * (i + 2), prep:80 + pass, code:240, slow:1,
      warmupAudioMs:41, gameplayAudioMs:i === 4 ? 5 : 0};
    return {scene, pass, native, cpp:base, rust, cppRatio:base.cpu / native.cpu,
      rustRatio:rust.cpu / native.cpu, cpuChangePercent:100 * (rust.cpu / base.cpu - 1)};
  }));
  const report = score(rows);
  assert.deepEqual(report.medianNativeMultiples, {cpp:7.5, rust:3});
  assert.equal(report.remainingCpuCutPercent.three, 0);
  assert.equal(report.medianPairedChange.preparationMs, 1.5);
  assert.equal(report.medianPairedChange.installedBytes, -16);
  assert.equal(report.medianPairedChange.warmupAudioMs, -2);
  assert.equal(report.medianPairedChange.gameplayAudioMs, 0);
  assert.deepEqual(report.mostUncoveredGameplayMs, {cpp:0, rust:5});
  assert.throws(() => score(rows.map(r => ({...r, rust:{...r.rust, gameplayAudioMs:undefined}}))));
  assert.equal(report.sameFreshPictures, true);
  assert.throws(() => score(rows.slice(1)));
  assert.throws(() => score([...rows.slice(0,9),rows[4]]));
  assert.throws(() => score(rows.map(r => ({...r, rustRatio:NaN}))));
  assert.throws(() => score(rows.map(r => ({...r, rust:{...r.rust, p99:NaN}}))));
});
