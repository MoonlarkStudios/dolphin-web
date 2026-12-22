// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic guest code only. Run the actual multi-entry Dolphin fragment,
// including the original budget checks, dispatch and guarded mtxer join.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {BatchPipeline} from './pipeline.js';
import {registerRestoreCompiler} from './register-restore.js';

const batchWorker = process.env.DOLPHIN_PLACEMENT_WORKER ??
  new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm',import.meta.url);
const cached = 0x80080000, uncached = 0xc0080000;
const offsets = [-12,76,100,124,148,172,196,220,244,268,384];
const mtspr = spr => 0x7c8003a6 | (spr & 31) << 16 | (spr >>> 5) << 11;

// The first branch skips only lmw r13,20(r3). Both public entries read a
// common suffix into r4, with holes and a read overlapping the multiple load.
function program(asm, pc, join, exit) {
  const writes = [...[913,914,915,916,917,918,919].map(mtspr), 0x7c8ff120, mtspr(8), mtspr(9)];
  return [asm.bgt(pc,pc+8), 0xb9a30014,
    ...writes.flatMap((word,i) => [asm.lwz(4,3,offsets[i]),word]),
    asm.lwz(4,3,offsets.at(-1)), mtspr(1), asm.addi(7,4,5), asm.b(join+8,exit)
  ].map(word => word >>> 0);
}

// Count guard acceptance, rejection, interpreter calls, the first original
// RAM load and the original lmw helper separately. A miss alone doesn't
// prove that the original expression executed.
const skip = [0,0,0,0,0], hot = [1,0,0,0,0], miss = [0,1,0,1,0];
function marked({fragment,hot,fallback}, ptr) {
  const sites = [{offset:hot,address:ptr},{offset:fallback,address:ptr+8}];
  const original = fragment.relocs.find(r => r.kind === 'heap' && r.offset > fallback);
  assert.equal(original.form,'const');
  sites.push({offset:original.offset-1,address:ptr+24});
  for (const {kind,name,offset} of fragment.relocs) {
    if (kind === 'import' && (name === 'interpret' || name === 'system'))
      sites.push({offset:offset-1,address:ptr+(name === 'interpret' ? 16 : 32)});
  }
  return instrumentSites({...fragment,sites:sites.sort((a,b) => a.offset-b.offset)});
}

function checkShell(body, {fragment,start,end,prefix,hot,fallback}) {
  assert.ok(start < hot && hot < fallback && fallback < start+prefix.length);
  const {code,relocs} = fragment;
  const done = end+prefix.length;
  assert.deepEqual(code.slice(0,start),body.code.slice(0,start));
  assert.deepEqual(code.slice(start+prefix.length,done),body.code.slice(start,end));
  assert.equal(code[done],11);
  assert.deepEqual(code.slice(done+1),body.code.slice(end));
  assert.deepEqual(fragment.entries,body.entries);
  assert.deepEqual(fragment.heapBases,body.heapBases);
  assert.deepEqual(relocs.slice(0,body.relocs.length),body.relocs.map(r => {
    const shift = (r.offset >= start ? prefix.length : 0) + Number(r.offset >= end);
    return {...r,offset:r.offset+shift};
  }));
  const [heap,...imports] = relocs.slice(body.relocs.length);
  assert.deepEqual(heap,{kind:'heap',form:'const',name:'ram_base',offset:hot+1});
  assert.equal(imports.length,3);
  for (const {offset,kind,name} of imports) {
    assert.deepEqual([kind,name],['import','interpret']);
    assert.ok(offset > fallback && offset+5 < start+prefix.length);
  }
}

function checkRefusals({core,job,words,owner,body,bind,compile}, {start,end}) {
  // Preserve both the relocation count and a valid padded immediate. A
  // second copy of a real site must never cover a missing neighbor.
  for (const name of ['ram_base','read_u32']) {
    const [first,second] = body.relocs.filter(r => r.name === name && r.offset >= start && r.offset < end);
    assert.ok(first.offset < second.offset);
    const relocs = body.relocs.map(r => r === second ? {...first} : r);
    if (body !== owner) {
      assert.equal(compile(owner,{...body,relocs}),null);
      continue;
    }
    const altered = {...job,fragment:{...job.fragment,relocs}};
    assert.equal(bind(altered,words)?.({...owner,relocs}) ?? null,null);
    assert.equal(compile({...owner,relocs}),null);
  }
  if (body !== owner) return;
  const {packet} = job;
  const reject = changes => assert.equal(bind({...job,...changes},words)?.(owner) ?? null,null);
  reject({resume:true});
  assert.equal(compile({...owner,entries:owner.entries.filter(pc => pc !== job.entry+8)}),null);
  // Both occurrences of the shared suffix must agree, including all
  // analyzer fields of the first load and privileged write.
  for (let at = 8; at < packet.length; at += 5+12*packet[at+4]) {
    const count = packet[at+4];
    if (count !== 21 && count !== 22) continue;
    const first = at+5+12*(count-21);
    for (const index of [at+1,at+2,at+3,...Array.from({length:24},(_,i) => first+i)])
      reject({packet:packet.with(index,packet[index] ^ 1)});
  }
  // A changed successor invalidates the job even though the selected
  // restore and both of its public labels still have identical bytes.
  const tail = (job.entry & 0x01ffffff)+4*words.length-1;
  const saved = core.ram()[tail];
  try {
    core.ram()[tail] ^= 1;
    assert.equal(compile(owner),null);
  } finally {
    core.ram()[tail] = saved;
  }
  assert.ok(compile(owner));
}

function compileVariants({core,job,words,owner,worker,host,cppRegion,ptr}) {
  const batch = new BatchPipeline(new WebAssembly.Module(readFileSync(batchWorker)));
  const lowered = batch.lower(owner);
  assert.notDeepEqual(lowered.code,owner.code);
  const handles = [];
  for (const [stage,body] of [['original',owner],['batch',lowered]]) {
    const before = structuredClone(body);
    handles.push({stage,name:stage,control:true,handle:cppRegion(body)});
    for (const simd of [false,true]) {
      const bind = registerRestoreCompiler(worker,host,simd);
      const compile = bind(job,words);
      const name = stage + (simd ? ' SIMD' : ' scalar');
      const result = compile?.(owner,body);
      assert.ok(result,name);
      assert.deepEqual(body,before);
      checkShell(body,result);
      if (simd) checkRefusals({core,job,words,owner,body,bind,compile},result);
      handles.push({stage,name,handle:cppRegion(result.fragment)},
        {stage,name:name+' marked',probe:true,handle:cppRegion(marked(result,ptr))});
    }
  }
  return handles;
}

export async function checkRegisterRestore({core,pc,asm,base,translate,claimEntries,cppRegion,
    snapshot,fprf,identity,regionHash,worker}) {
  const long = pc+4, short = pc+8, join = long+88, exit = pc-32;
  const words = program(asm,pc,join,exit);
  const host = {identity,regionHash,readWords:(at,n) => readWords(core,at,n)};
  const m = core.module;
  const original = core.ram().slice(), ram = new Uint8Array(original.length);
  const data = Uint8Array.from({length:400},(_,i) => 137*i + (i >>> 4) + 11);
  const bytes = new DataView(data.buffer);
  const ptr = m._malloc(40) >>> 0;
  assert.ok(ptr && ptr % 8 === 0);
  const counters = () => new BigUint64Array(m.HEAPU8.buffer,ptr,5);
  const capture = () => ({cpu:snapshot(),cr:new BigUint64Array(m.HEAPU8.buffer,base+672,8).slice()});
  let cases = 0, legacy = 0, shortChecks = 0, delegated = 0, pendingDifferences = 0;
  const hits = skip.slice();
  try {
    const job = await translate(words);
    const [owner] = claimEntries([job.fragment]);
    assert.deepEqual(owner.entries,[pc,short,long,join,join+4]);
    const handles = compileVariants({core,job,words,owner,worker,host,cppRegion,ptr});

    function run({entry = long, addr = cached, budget = 64, msr = 0x2032, cr = 0x01234567,
        loadedCr = 0xc350a9e1, loadedXer = 0x6000ffff, steps = 25, cycles = 45, end = exit,
        counts = hot, fault, pending = 0} = {}) {
      const state = Uint32Array.from({length:248},(_,i) => Math.imul(i+1,0x9e3779b9));
      state[3] = addr+12;
      state.set([cr,0x6000ffff,0x55555555,0xabababab,0x15000,msr],32);
      state[46] = pending;
      bytes.setUint32(12+offsets[7],loadedCr);
      bytes.setUint32(12+offsets.at(-1),loadedXer);
      core.load(addr,data);
      const label = [fprf,++cases,entry,budget,msr,pending].join(' ');
      const reset = () => {
        core.loadState(state,entry);
        core.setDowncount(budget);
        counters().fill(0n);
      };
      function interpret(n,trap) {
        reset();
        ram.set(core.ram());
        for (let i = 0; i < n; ++i)
          assert.equal(core.interpretOne(),Number(trap && i === n-1),label);
        assert.equal(Buffer.compare(core.ram(),ram),0,label);
        return capture();
      }
      const expected = interpret(steps,!!fault);
      assert.equal(expected.cpu[47],end,label);
      assert.equal(expected.cpu[249] | 0,budget-cycles,label);
      if (fault) assert.equal(expected.cpu[240],fault,label);

      // Pinned C++ writes GQR1 even in user mode. Forced calls with
      // pending faults also run until the mtxer guard instead of trapping
      // at lmw. Independently model just these outcomes. The candidate
      // must still reproduce its own stage's exact control when delegated.
      let unchecked;
      if (pending || end === 0x700) {
        state[37] &= ~0x4000;
        state[46] = 0;
        unchecked = interpret(pending ? 23 : words.length-(entry-pc)/4,false);
        state[37] = unchecked.cpu[37] = msr;
        state[46] = unchecked.cpu[46] = pending;
        assert.equal(unchecked.cpu[47],pending ? join+4 : exit);
        assert.equal(expected.cpu[39],state[39]);
        if (!pending) assert.equal(expected.cpu[4],bytes.getUint32(0));
      }
      const controls = new Map();
      const viaShort = entry === short || (entry === pc && (cr & 0x40000000) !== 0);
      for (const {stage,name,control,probe,handle} of handles) {
        reset();
        const context = label+' '+name;
        const status = core.runRegion(handle);
        const observed = capture();
        if (control) controls.set(stage,{status,observed});
        else if (pending || viaShort) {
          assert.deepEqual({status,observed},controls.get(stage),context);
          if (viaShort) ++shortChecks;
          if (pending) ++delegated;
        }
        if (unchecked && (pending || control || viaShort) && status === 0) {
          assert.deepEqual(observed,unchecked,context);
          if (pending) ++pendingDifferences;
          else ++legacy;
        } else {
          assert.equal(status,fault ? 3 : 0,context);
          assert.deepEqual(observed,expected,context);
        }
        assert.equal(Buffer.compare(core.ram(),ram),0,'MEM1 '+context);
        const actual = Array.from(counters(),Number);
        assert.deepEqual(actual,probe ? counts : skip,context);
        actual.forEach((value,i) => { hits[i] += value; });
      }
      return expected.cpu;
    }

    for (const [entry,n,charge,counts] of [[long,22,41,hot],[short,21,30,skip]]) {
      const path = {entry,counts};
      for (const budget of [0,1,charge-1,charge])
        run({...path,budget,steps:n,cycles:charge,end:join});
      for (const budget of [charge+1,charge+2,64])
        run({...path,budget,steps:n+1,cycles:charge+2,end:join+4,loadedXer:0xe000ffff});
      const complete = {...path,steps:n+3,cycles:charge+4};
      run({...complete,budget:charge+3});
      run({...complete,addr:0x80000000,loadedCr:0x89abcdef});
      run({...complete,addr:0x81800000-data.length,loadedCr:0x01234567});
      run({...complete,addr:uncached,counts:entry === long ? miss : skip});
      for (const addr of [cached,uncached]) {
        const trapped = run({entry,addr,msr:0x6032,fault:short+4,end:0x700,
          steps:entry === long ? 3 : 2,cycles:entry === long ? 14 : 3,
          counts:entry === long ? [0,1,3,0,0] : skip});
        if (entry === long) assert.equal(trapped[13],bytes.getUint32(32));
      }
    }
    for (const misalignment of [1,2,3]) {
      const fault = {addr:cached+misalignment,fault:long,steps:1,cycles:11,end:0x600};
      run({...fault,counts:[0,1,0,0,1]});
      run({...fault,msr:0x6032,counts:[0,1,1,0,0]});
    }
    // Force the guard's pending-exception bits individually and together
    // in both privilege modes. These are outside normal dispatch.
    for (const msr of [0x2032,0x6032]) {
      for (const [pending,end] of [[8,0x300],[32,0x600],[128,0x700],[0xa8,0x300]])
        run({msr,pending,end,fault:long,steps:1,cycles:11,counts:miss});
    }
    // Exercise both internal successors and independent dispatch entries.
    run({entry:pc,budget:1,steps:1,cycles:1,end:long,counts:skip});
    run({entry:pc,steps:26,cycles:46});
    // The branch has charged local 58 but has not published downcount.
    // The interpreter helper must observe this charge on its precise exit.
    run({entry:pc,msr:0x6032,fault:short+4,end:0x700,steps:4,cycles:15,counts:[0,1,3,0,0]});
    run({entry:pc,cr:0x4567abce,steps:25,cycles:35,counts:skip});
    run({entry:join,steps:3,cycles:4,counts:skip});
    run({entry:join+4,steps:2,cycles:2,counts:skip});
    assert.ok(hits.every(n => n > 0) && shortChecks && delegated);
    console.log('Dolphin joined register restore',
      {fprf,cases,variants:handles.length,hits,legacy,shortChecks,delegated,pendingDifferences});
  } finally {
    core.ram().set(original);
    m._free(ptr);
  }
}
