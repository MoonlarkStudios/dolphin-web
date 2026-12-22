// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {directArtifact} from '../scripts/qualification/direct-package.mjs';

// Recreate the private package layout. Keep the real capture, live binder,
// paired adapter and counter emitter. Only the core and compiler ABIs are
// synthetic. No linked executable or staged player is needed.
const root = mkdtempSync(join(tmpdir(),'dolphin-direct-'));
const dir = join(root,'qualification');
mkdirSync(dir);
mkdirSync(join(root,'devices'));
writeFileSync(join(root,'package.json'),'{"type":"module"}');
for (const path of ['../scripts/qualification/direct.js','gpr-traffic/emit.js','rust-regions/paired-body.js',
  'rust-regions/expressions.js','rust-regions/expression-packets.js','rust-regions/expression-paths.js',
  'rust-regions/placement-proof.js','rust-regions/source-snapshot.js'])
  copyFileSync(new URL(path,import.meta.url),join(dir,path.split('/').at(-1)));
writeFileSync(join(root,'devices/aot-orchestrator.js'),`
  export const coreAotKeyParts = m => m.key;
  export const coreHeapBases = m => m.bases.slice();`);
writeFileSync(join(root,'devices/aot-plan.js'),`
  export function regionHash(read, [[start,end]]) {
    let value = 0;
    for (let at = start; at < end; at += 4) value = (value + read(at)) >>> 0;
    return value.toString(16).padStart(16,'0');
  }`);
copyFileSync(new URL('../scripts/qualification/paired-adapter.js',import.meta.url),join(dir,'backend.js'));
const {directCompiler} = await import(pathToFileURL(join(dir,'direct.js')));
const {regionHash} = await import(pathToFileURL(join(root,'devices/aot-plan.js')));
after(() => rmSync(root,{recursive:true,force:true}));

const entry = 0x80000020, trailer = 1024, ram = 65536;
const key = {compilerVersion:0x72c00025,codegenMask:0x48270000,layout:0x225b3795};
const vec = a => [...(a.length < 128 ? [a.length] : [128 | a.length & 127,a.length >> 7]),...a];
const text = s => vec([...new TextEncoder().encode(s)]);
const section = (id,bytes) => [id,...vec(bytes)];
const wasm = (...parts) => new WebAssembly.Module(Uint8Array.of(0,97,115,109,1,0,0,0,...parts.flat()));
const signature = [0x60,1,127,1,127];

// ABI fixtures use one read and one publication. Keep data beyond both
// inputs. A scanner refusal publishes nothing and returns zero.
function translator(scan, bytes) {
  const from = scan ? 'census' : 'guard';
  const name = scan ? 'paired_slot_v1' : 'paired_body_v1';
  const fn = n => [...text(from),...text(n),0,0];
  const constant = n => [65,128 | n & 127,n >> 7];
  const body = [0,65,8,32,0,16,0,...(bytes.length ?
    [...constant(512),...constant(scan ? 2 : bytes.length),16,1,65,1] : [65,0]),11];
  return wasm(
    section(1,[2,96,2,127,127,0,...(scan ? signature : [96,2,127,127,1,127])]),
    section(2,[2,...fn('read'),...fn(scan ? 'sites' : 'publish')]),
    section(3,[1,1]),section(5,[1,0,1]),
    section(7,[2,...text('memory'),2,0,...text(name),0,2]),
    section(10,[1,...vec(body)]),section(11,[1,0,65,128,4,11,...vec(bytes)]));
}

const bytesOf = words => new Uint8Array(Uint32Array.from(words).buffer);
const scanner = translator(true,bytesOf([entry,19,51,20]));
const refused = translator(true,[]);

// A tiny executable prefix with four distinct probe points. The helper
// imports use the same padded zero as an unassembled region fragment.
function emitter() {
  const prefix = [32,0,69,4,64,1], imports = [];
  function helper() {
    imports.push(prefix.length+1);
    prefix.push(16,128,128,128,128,0,1);
  }
  for (let i = 0; i < 50; ++i) helper();
  prefix.push(5,65);
  const heap = prefix.length;
  prefix.push(128,128,128,128,0,26,32,0,65,1,70,4,64);
  helper();
  const cold = prefix.length;
  prefix.push(5,1,11,11);
  return translator(false,[...bytesOf([imports.length,heap,cold+2,cold,5,...imports]),...prefix]);
}
const worker = emitter();

function fixture({apply = true,mark = false,count = 51,scan = scanner,settings = key,save = false} = {}) {
  const memory = new WebAssembly.Memory({initial:386,maximum:386,shared:true});
  const {buffer} = memory;
  const core = {
    HEAPU8:new Uint8Array(buffer), key:{compilerVersion:settings.compilerVersion,codegenMask:settings.codegenMask},
    bases:[ram,32768], _malloc:n => n === 16 ? 64 : 96, _free() {},
    _DolphinWeb_AotLayoutHash:() => settings.layout, _DolphinWeb_AotRamReady:() => 1,
    _DolphinWeb_JitStateLayout:p => new Uint32Array(buffer,p,4).set([0,4,752,1])
  };
  const direct = directCompiler(core,settings,scan,worker,apply,mark);
  const start = ram+entry-0x80000000;
  const ranges = [[entry,entry+4*(count+1)]];
  const source = Array(count+1).fill(0x60000000);
  source[0] = save ? 0xbfe1fffc : 0x10000000;
  source[count-1] = 0x4e800020;
  const view = new DataView(buffer,start);
  source.forEach((word,i) => view.setUint32(i*4,word));
  const hash = regionHash(pc => source[(pc-entry)/4],ranges);
  const plan = {entry,ranges,hash};
  const lab = new Uint32Array(buffer,trailer,2+13+12*count);
  const packet = lab.subarray(2);
  lab.set([0x3142414c,packet.length]);
  packet.set([0x31414e41,packet.length,entry,settings.codegenMask,settings.layout,parseInt(hash.slice(8),16),
    0,1,entry,entry+4*count,count,save ? 4 : 12,count]);
  for (let i = 0; i < count; ++i)
    packet.set([entry+4*i,source[i],1,i === count-1 ? 0x802 : 0x800],13+i*12);
  const code = Uint8Array.of(9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123,2,127,65,42,11);
  const fragment = {entry,entries:[entry],layout:settings.layout,heapBases:core.bases.slice(),code,relocs:[]};
  const owner = {...fragment,entries:[entry]};
  const result = {entry,fragment};
  const capture = () => direct.capture(core,plan,fragment,trailer);
  const remember = () => direct.remember(plan,result);
  const lower = () => direct.lower([owner])[0];
  return {core,direct,lab,packet,memory,view,capture,remember,lower,owner,fragment,result,plan};
}

test('both arms compile the same borrowed packet, only the applied arm changes the owner', async () => {
  const hashes = [];
  for (const apply of [true,false]) {
    const f = fixture({apply});
    const before = structuredClone(f.owner);
    f.capture();
    f.lab.fill(0);
    f.remember();
    const out = f.lower();
    hashes.push(await f.direct.proof());
    assert.deepEqual(f.owner,before);
    assert.equal(out !== f.owner,apply);
    assert.deepEqual(out.entries,f.owner.entries);
    assert.equal(out.relocs.length,apply ? 52 : 0);
    assert.deepEqual(f.direct.report(),{captured:1,packets:1,candidates:1,groups:1,fragments:1,
      matched:1,changed:Number(apply),inputBytes:before.code.length,outputBytes:out.code.length});
  }
  assert.match(hashes[0],/^[a-f0-9]{64}$/);
  assert.equal(hashes[0],hashes[1]);
  const changed = fixture({apply:true});
  changed.owner.code[20] ^= 1;
  changed.capture();
  changed.remember();
  changed.lower();
  assert.notEqual(await changed.direct.proof(),hashes[0]);
});

test('optional execution markers count distinct paths in the emitted Wasm body', () => {
  const f = fixture({mark:true});
  f.capture();
  f.remember();
  const out = f.lower();
  const program = wasm(
    section(1,[2,96,0,0,...signature]),
    section(2,[2,...text('env'),...text('helper'),0,0,...text('env'),...text('ram'),2,3,130,3,130,3]),
    section(3,[1,1]),section(7,[1,...text('run'),0,1]),section(10,[1,...vec(out.code)]));
  const {run} = new WebAssembly.Instance(program,{env:{helper() {},ram:f.memory}}).exports;
  const before = f.direct.report();
  assert.deepEqual([0,1,2,2].map(run),[42,42,42,42]);
  assert.deepEqual(f.direct.report(),{...before,hot:2,cold:1,fallback:4,interpreted:1});
});

test('ordinary refusals, continuations, stale tails and unclaimed entries keep C++ intact', () => {
  for (const [options,edit] of [
    [{count:50},() => {}],[{scan:refused},() => {}],
    [{},f => { f.result.continuations = [f.fragment]; }],
    [{},f => { f.result.resume = () => {}; }],
    [{},f => { f.result.codeChanged = true; }],
    [{},f => { f.view.setUint32(51*4,0); }],
    [{},f => { f.owner.entries.length = 0; }],
    [{},f => { ++f.owner.code[19]; }],
    [{},f => { f.owner.heapBases[0] += 4; }],
    [{},f => { f.plan.hash = '1111111111111111'; }]
  ]) {
    const f = fixture(options);
    f.capture();
    edit(f);
    f.remember();
    assert.equal(f.lower(),f.owner);
    assert.equal(f.direct.report().matched,0);
  }
  const f = fixture();
  f.lab[1] = 0;
  f.capture();
  f.remember();
  assert.equal(f.lower(),f.owner);
  assert.equal(f.direct.report().packets,0);
});

test('the verified FPRF layout keeps C++ regions without a direct compiler claim',async () => {
  const settings = {...key,codegenMask:0xc8270000,layout:0x9ad4b883};
  assert.equal(fixture().direct.supported,true);
  for (const options of [{apply:false},{apply:true},{mark:true}]) {
    const f = fixture({settings,...options});
    assert.equal(f.direct.supported,false);
    const before = structuredClone(f.owner);
    f.capture();
    f.remember();
    assert.equal(f.lower(),f.owner);
    assert.deepEqual(f.owner,before);
    const report = f.direct.report();
    assert.equal(report.packets,1);
    assert.equal(report.inputBytes,report.outputBytes);
    for (const field of ['matched','changed','candidates']) assert.equal(report[field],0);
    for (const field of ['hot','cold','fallback','interpreted'])
      assert.equal(report[field],options.mark ? 0 : undefined);
    await assert.rejects(f.direct.proof(),/direct qualification/);
  }
  for (const change of [{layout:key.layout},{codegenMask:key.codegenMask},{compilerVersion:0}])
    assert.throws(() => fixture({settings:{...settings,...change}}),/direct qualification/);
  for (const change of [f => f.owner.layout = key.layout,f => f.core.key.codegenMask = key.codegenMask]) {
    const f = fixture({settings});
    f.capture();
    f.remember();
    change(f);
    assert.throws(f.lower,/direct qualification/);
    assert.throws(f.direct.report);
  }
  const malformed = fixture({settings});
  malformed.lab[0]++;
  assert.throws(malformed.capture,/direct qualification/);
});

test('both direct adapters withhold FPRF execution proof and identify the applied arm',async t => {
  const settings = {...key,codegenMask:0xc8270000,layout:0x9ad4b883};
  for (const abi of ['paired_v1','register_save_v1']) {
    const {files,file,exports} = directArtifact(abi);
    const scan = exports.find(name => name.endsWith('_slot_v1'));
    const emit = exports.find(name => name !== scan);
    const extra = abi === 'paired_v1' ? [127] : [127,127];
    // Both compiler entry points trap if called in this unsupported mode.
    const bytes = Uint8Array.of(0,97,115,109,1,0,0,0,
      ...section(1,[2,...signature,96,1+extra.length,127,...extra,1,127]),
      ...section(3,[2,0,1]),...section(5,[1,0,1]),
      ...section(7,[3,...text('memory'),2,0,...text(scan),0,0,...text(emit),0,1]),
      ...section(10,[2,3,0,0,11,3,0,0,11]));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const target = join(root,abi);
    mkdirSync(target);
    for (const [name,source] of files) if (name !== file)
      copyFileSync(new URL('../'+source,import.meta.url),join(target,name));
    const fetch = t.mock.method(globalThis,'fetch',async url => {
      assert.equal(url.href,pathToFileURL(join(target,file)).href);
      return new Response(bytes);
    });
    try {
      for (const apply of [false,true]) {
        const module = await import(pathToFileURL(join(target,'direct-session.js')).href+'?apply='+apply);
        const save = abi === 'register_save_v1';
        const {core,packet,fragment,owner,plan,result} = fixture({settings,save,count:save ? 2 : 51});
        const {eligible} = await import(pathToFileURL(join(target,'backend.js')));
        assert.equal(eligible(packet),true);
        await module.startDirect(core,settings,new AbortController().signal,digest,apply);
        module.session.capture(core,plan,fragment,trailer);
        module.session.remember(plan,result);
        assert.equal(module.session.lower([owner])[0],owner);
        assert.equal(core.dolphinDirect().packets,1);
        assert.equal(core.dolphinDirect().candidates,0);
        assert.equal(core.dolphinDirect().abi,abi);
        assert.equal(core.dolphinDirect().apply,apply);
        assert.equal(core.dolphinDirect().changed,0);
        if (apply) assert.equal(core.dolphinQualification().state,'unsupported');
        else assert.equal(core.dolphinQualification,undefined);
        await assert.rejects(core.dolphinDirectProof(),/direct qualification/);
      }
    } finally {
      fetch.mock.restore();
    }
  }
});

test('malformed LAB1 or ANA1 and changed runtime identity retire the whole receipt', () => {
  for (const at of [0,1,2,3,4,5,6,7,9,10,14]) {
    const f = fixture();
    ++f.lab[at];
    assert.throws(f.capture,/direct qualification/);
    assert.throws(f.direct.report);
  }
  const f = fixture();
  assert.throws(() => directCompiler(f.core,{...key,layout:0x9ad4b883},scanner,worker,true));
  assert.throws(() => directCompiler(f.core,key,scanner,worker,false,true));
  f.capture();
  f.remember();
  f.core.bases[0] += 4;
  assert.throws(f.lower,/direct qualification/);
  assert.throws(f.direct.report);
});
