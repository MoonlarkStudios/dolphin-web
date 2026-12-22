// SPDX-License-Identifier: GPL-2.0-or-later
// Only synthetic guest code. Compare the installed compiler with Dolphin's
// interpreter and the unchanged C++ region that supplied its ANA1 packet.
import assert from 'node:assert/strict';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {registerSaveCompiler} from './register-save.js';

const cached = 0x8010_0080, uncached = 0xc010_0080;
const hot = [1,0], miss = [0,1], skip = [0,0];
const store = (op,r,b,disp) => (op << 26 | r << 21 | b << 16 | disp & 0xffff) >>> 0;
const stw = (r,disp,b = 3) => store(36,r,b,disp);
const stmw = (r,disp,b = 3) => store(47,r,b,disp);
const mf = (r,xo,spr = 0) =>
  (31 << 26 | r << 21 | (spr & 31) << 16 | (spr >>> 5) << 11 | xo << 1) >>> 0;

// A 448-byte span with holes and a privileged read partway through.
function program(asm) {
  const reads = [mf(7,19), mf(8,83), ...[1,8,9,913,914,915,916,917,918,919].map(s => mf(6,339,s))];
  return [stmw(13,-128), stw(1,-4), stw(2,4), stw(3,8), stw(31,316),
    ...reads.flatMap((w,i) => [w,stw(w >>> 21 & 31,24 + i*4)]),
    asm.addi(7,0,-4), asm.addi(5,3,28), asm.blr()];
}

function initial(exit, {addr = cached, cr = 0x4567abce, xer = 0x6000ffff, msr = 0x2032,
    lr = exit+3, pending = 0}) {
  const state = Uint32Array.from({length:248}, (_,i) => 0x55555555 + i*0x10001);
  state[3] = addr;
  state.set([cr,xer,lr,0xfedcba98,0x15000,msr],32);
  state[46] = pending;
  state.fill(0xabababab,176,240);
  return state;
}

function checkShell(owner, {fragment,hot,fallback,prefix,imports,edits}, expectedImports) {
  const [{start}] = edits;
  const end = start + prefix.length;
  assert.ok(start >= 19 && hot > start && hot < fallback && fallback <= end);
  assert.equal(imports,expectedImports);
  assert.equal(fallback === end,imports === 0);
  assert.equal(owner.code[17],2);
  assert.deepEqual(fragment.code.slice(0,start),owner.code.slice(0,start).with(17,4));
  assert.deepEqual(fragment.code.slice(end),owner.code.slice(start));
  assert.deepEqual(fragment.entries,owner.entries);
  assert.deepEqual(fragment.heapBases,owner.heapBases);
  const count = owner.relocs.length;
  assert.deepEqual(fragment.relocs.slice(0,count),owner.relocs.map(r =>
    r.offset < start ? r : {...r,offset:r.offset + prefix.length}));
  assert.deepEqual(fragment.relocs[count],{kind:'heap',form:'const',name:'ram_base',offset:hot+1});
  assert.equal(fragment.relocs.length,count+1+imports);
  for (const {kind,name,offset} of fragment.relocs.slice(count+1)) {
    assert.deepEqual([kind,name],['import','interpret']);
    assert.ok(offset > fallback && offset+5 < end);
    assert.equal(fragment.code[offset-1],0x10);
  }
}

function checkRefusals(live, job, words, owner) {
  const {packet,fragment} = job;
  assert.deepEqual([...packet.slice(7,13)],[1,job.entry,job.entry+128,42,4,32]);
  const refuse = (job,source = words) => assert.equal(live(job,source)?.(job.fragment) ?? null,null);
  refuse({...job,resume:true});
  refuse(job,words.with(0,stmw(12,-128)));
  assert.equal(live(job,words)({...owner,entries:[]}),null);
  for (let index = 0; index < 13; ++index)
    refuse({...job,packet:packet.with(index,packet[index] ^ 1)});
  for (const i of [0,1,5,7,9,29,31]) for (const field of [0,1,2,3,4,9,10]) {
    const at = 13 + 12*i + field;
    refuse({...job,packet:packet.with(at,packet[at] ^ 1)});
  }
  const {code,relocs} = fragment;
  const charge = [0x20,58,0x41,42,0x6b,0x22,58,0x41,0,0x4c,0x0d,2];
  const at = code.findIndex((_,i) => charge.every((b,j) => b === code[i+j]));
  assert.ok(at > 19);
  for (const index of [17,at+3,at+11,code.length-1])
    refuse({...job,fragment:{...fragment,code:code.with(index,code[index] ^ 1)}});
  refuse({...job,fragment:{...fragment,relocs:relocs.filter(r => r.kind !== 'dispatch')}});
}

export async function checkRegisterSave({core, pc, asm, bigEndian, fprf, snapshot, cppRegion,
    translate, claimEntries, base, worker, identity, regionHash, assembleRegion, coreAssembleOptions}) {
  const m = core.module;
  const live = registerSaveCompiler(worker,{identity,regionHash,readWords:(at,n) => readWords(core,at,n)});
  const caller = pc+256, outer = pc+384, exit = pc+1024;
  const ptr = m._malloc(16) >>> 0;
  assert.ok(ptr && ptr % 8 === 0 && base);
  const counters = () => new BigUint64Array(m.HEAPU8.buffer,ptr,2);
  const original = core.ram().slice(), ram = new Uint8Array(original.length);
  const raw = () => new Uint8Array(m.HEAPU8.buffer,base,4480 + 8*4); // through GQR7
  const hits = [0,0];
  let programs = 0, cases = 0, refused = 0, delegated = 0, invalidations = 0;

  function reset(entry,state,budget) {
    core.loadState(state,entry);
    core.setDowncount(budget);
    counters().fill(0n);
  }

  async function prepare(words, {wrappers = false, supported = true, imports = 0} = {}) {
    const job = await translate(words);
    assert.ok(job.fragment && job.packet);
    const jobs = [job];
    if (wrappers) for (const [entry,target] of [[caller,pc],[outer,caller]]) {
      const ops = [asm.addi(11,11,1),asm.bl(entry+4,target),asm.addi(11,11,2),asm.b(entry+12,exit)];
      const peer = await translate(ops,{entry});
      assert.ok(peer.fragment.relocs.some(r => r.kind === 'call' && r.targetPc === target));
      jobs.push(peer);
    }
    const [owner,...peers] = claimEntries(jobs.map(j => j.fragment));
    const before = structuredClone(owner);
    const result = live(job,words)?.(owner) ?? null;
    assert.deepEqual(owner,before);
    let marked, stop;
    const handles = [cppRegion(owner,...peers)];
    if (!supported || fprf) {
      assert.equal(result,null);
      ++refused;
      if (!supported) return;
    } else {
      assert.ok(result,'Missing register save ' + programs);
      checkShell(owner,result,imports);
      if (wrappers) checkRefusals(live,job,words,owner);
      const {fragment,hot,fallback} = result;
      const sites = [{offset:hot,address:ptr},{offset:fallback,address:ptr+8}];
      marked = instrumentSites({...fragment,sites});
      handles.push(cppRegion(fragment,...peers),cppRegion(marked,...peers));
      // Stop after admission or immediately before the original slow path.
      // No writes are allowed at either boundary, even on an unsafe span.
      if (wrappers) stop = cppRegion(instrumentSites({...fragment,sites},
        {emit:({offset}) => [0x41,offset === hot ? 6 : 7,0x0f]}));
    }
    ++programs;
    const baseline = core.ram().slice();
    const cost = words.length + 10*words.filter(w => w >>> 26 === 47).length;
    assert.equal(job.packet[10],cost);

    function boundary(options,accepted) {
      reset(pc,initial(exit,options),64);
      const before = raw().slice();
      ram.set(core.ram());
      assert.equal(core.runRegion(stop),accepted ? 6 : 7);
      assert.deepEqual(raw(),before);
      assert.equal(Buffer.compare(core.ram(),ram),0);
    }

    function run({steps = words.length, cycles = cost, entry = pc, budget = 64, end = exit,
        counts = hot, status = 0, depth = 0, delegate = false, installed = false, cppFault,
        ...options} = {}) {
      const state = initial(exit,options);
      const restore = () => {
        // Restore even the stores beyond loadState's 256-byte scratch.
        core.ram().set(baseline);
        reset(entry,state,budget);
      };
      const label = [fprf,programs,cases,delegated,entry,budget].join(' ');
      if (stop && entry === pc && counts !== skip) boundary(options,counts[0] !== 0);
      restore();
      let expected;
      if (delegate) {
        // Forced calls with pending faults or translation disabled are
        // outside normal dispatch. Compare directly to the linked C++.
        ++delegated;
      } else {
        for (let i = 0; i < steps; ++i)
          assert.equal(core.interpretOne(),Number(status === 3 && i === steps-1),label);
        expected = snapshot();
        ram.set(core.ram());
        assert.equal(expected[47],end,label);
        assert.equal(expected[249] | 0,(budget-cycles) | 0,label);
        ++cases;
      }
      for (const [i,handle] of handles.entries()) {
        restore();
        const stats = m._DolphinWeb_RegionCallStats(1) >>> 0;
        if (i === 2 && installed) assert.equal(core.dispatchRegion(),1,label);
        else if (!i && cppFault) {
          const outcome = core.runRegion(handle);
          const actual = snapshot();
          // Accept a future corrected control. Only the pinned original
          // is allowed to exhibit this particular discrepancy.
          if (actual[240] !== expected[240]) {
            cppFault(outcome,actual,expected,state,budget);
            continue;
          }
          assert.equal(outcome,status,label);
        } else assert.equal(core.runRegion(handle),status,label);
        if (delegate && !i) {
          expected = snapshot();
          ram.set(core.ram());
        }
        assert.deepEqual(snapshot(),expected,label);
        assert.equal(Buffer.compare(core.ram(),ram),0,'MEM1 ' + label);
        assert.equal(m._DolphinWeb_RegionCallDepthForTest(-1),0,label);
        const calls = new Uint32Array(m.HEAPU8.buffer,stats,6);
        assert.deepEqual([calls[0],calls[5]],[depth,depth],label);
        assert.deepEqual(Array.from(counters(),Number),i === 2 ? counts : skip,label);
      }
      if (result) counts.forEach((n,i) => { hits[i] += n; });
      return expected;
    }
    return {run,boundary,jobs,bodies:[marked,...peers],baseline};
  }

  function install({run,jobs,bodies,baseline}) {
    const unit = assembleRegion(bodies,{...coreAssembleOptions(m).assemble,fragmentEntries:true});
    const entries = unit.entries.map(([entry]) => entry);
    assert.deepEqual(entries,[pc,caller,caller+8,outer,outer+8]);
    const queue = () => {
      core.queueRegion(unit.bytes,entries,jobs.map(({ranges,hash}) => ({ranges,hash})),unit.layout);
      core.serviceRegions();
    };
    const nested = {entry:outer,steps:38,cycles:48,depth:2,installed:true};
    assert.equal(core.regionCount(),0);
    core.setRegionsEnabled(true);
    core.setRegionChaining(true);
    try {
      queue();
      assert.equal(core.regionCount(),entries.length);
      run(nested);
      run({addr:uncached,counts:miss,installed:true});
      for (const {entry} of jobs) {
        core.load(entry,bigEndian([asm.nop()]));
        core.invalidate(entry,4);
        for (const stale of [false,true]) {
          if (stale) queue(); // late completion after invalidation
          for (const at of entries) {
            reset(at,initial(exit,{}),64);
            const state = snapshot();
            ram.set(core.ram());
            assert.equal(core.dispatchRegion(),0);
            assert.deepEqual(snapshot(),state);
            assert.equal(Buffer.compare(core.ram(),ram),0);
            assert.deepEqual(Array.from(counters(),Number),skip);
          }
          assert.equal(core.regionCount(),0);
        }
        core.ram().set(baseline);
        queue();
        assert.equal(core.regionCount(),entries.length);
        run(nested);
        ++invalidations;
      }
    } finally {
      core.setRegionChaining(false);
      core.setRegionsEnabled(false);
      m._DolphinWeb_AotForgetRegionsForTest();
      assert.equal(core.regionCount(),0);
    }
  }

  async function checkTail(words) {
    // The analyzer stops at blr, but the binder owns every source byte.
    const source = [...words,asm.nop()];
    const job = await translate(source);
    const [owner] = claimEntries([job.fragment]);
    const replace = live(job,source);
    assert.ok(replace(owner));
    const tail = pc+4*words.length;
    try {
      core.load(tail,bigEndian([asm.blr()]));
      assert.equal(replace(owner),null);
    } finally {
      core.load(tail,bigEndian([asm.nop()]));
    }
    assert.ok(replace(owner));
  }

  const saved = (bytes,offset) => new DataView(bytes.buffer,bytes.byteOffset+0x100000,448).getUint32(offset);
  async function gqrFirst() {
    // The pinned C++ translator skips the privilege check on mfspr GQR1.
    // Pin its late or missing trap separately. The candidate must reproduce
    // the interpreter precisely, including writes before the first fault.
    const early = [asm.addi(7,7,1),stmw(13,-128),mf(7,339,913),mf(8,83),asm.blr()];
    const {run:pendingRun} = await prepare(early,{imports:3});
    // The C++ fallback reaches mfmsr in user mode and reports a trap.
    for (const pending of [8,32,128])
      pendingRun({pending,msr:0x6032,counts:miss,delegate:true,status:3});
    for (const later of [true,false]) {
      const words = [stmw(13,-128),mf(7,339,913),stw(7,24),...(later ? [mf(8,83)] : []),asm.blr()];
      const {run} = await prepare(words,{imports:2});
      run();
      const trap = {msr:0x6032,counts:miss,status:3};
      const aligned = run({...trap,steps:2,cycles:12,end:0x700,
        cppFault(status,actual,expected,input,budget) {
          assert.equal(status,later ? 3 : 0);
          assert.equal(actual[47],later ? 0x700 : exit);
          assert.equal(actual[249],budget-14);
          if (later) assert.equal(actual[240],pc+12);
          assert.equal(actual[7],input[39]);
          assert.equal(saved(core.ram(),152),input[39]);
          assert.equal(expected[7],input[7]);
          assert.equal(saved(ram,152),0xabababab);
          assert.equal(saved(ram,0),input[13]);
        }});
      assert.equal(aligned[240],pc+4);
      const earlier = run({...trap,addr:cached+1,steps:1,cycles:11,end:0x600});
      assert.equal(earlier[240],pc);
    }
  }

  try {
    const words = program(asm);
    const fixture = await prepare(words,{wrappers:true});
    const {run,boundary} = fixture;
    const input = initial(exit,{});
    for (const budget of [0,1,11,41,42,43,128]) {
      const state = run({budget});
      assert.equal(state[34],exit+3);
      assert.equal(state[248],exit);
      for (let i = 13; i < 32; ++i) assert.equal(saved(ram,4*(i-13)),input[i]);
      assert.equal(saved(ram,444),input[31]);
      assert.equal(saved(ram,156),input[37]);
      assert.equal(saved(ram,164),input[34]);
      assert.equal(saved(ram,168),input[35]);
      for (let i = 1; i <= 7; ++i) assert.equal(saved(ram,168+4*i),input[38+i]);
    }
    // Exercise all sixteen CR nibbles, including contradictory flags,
    // arbitrary string control, and every combination of XER.CA and OV.
    for (let i = 0; i < 16; ++i) {
      const cr = i * 0x11111111, xer = (i & 3) << 29 | i*0x1111;
      run({cr,xer,lr:exit+(i&3)});
      assert.equal(saved(ram,152),cr);
      assert.equal(saved(ram,160),xer & 0x6000ff7f);
    }
    const start = 0x80000000, end = start + ram.length;
    run({addr:start+128});
    run({addr:end-320});
    run({addr:uncached,counts:miss});
    run({msr:0x32});
    for (const low of [1,2,3]) {
      const fault = run({addr:cached+low,steps:1,cycles:11,end:0x600,status:3,counts:miss});
      assert.equal(fault[240],pc);
      assert.equal(saved(ram,0),0xabababab);
    }
    const privilege = run({msr:0x6032,steps:8,cycles:18,end:0x700,status:3,counts:miss});
    assert.equal(privilege[240],pc+28);
    assert.equal(saved(ram,152),input[32]);
    assert.equal(saved(ram,156),0xabababab);
    const empty = {steps:0,cycles:0,end:pc,counts:skip,status:1};
    run({...empty,xer:0xe0000000});
    run({...empty,msr:0x2033,status:4});
    run({...empty,entry:pc+4,end:pc+4});
    if (!fprf) {
      // Stop at the guard boundary. Never access MMIO or unmapped memory.
      for (const addr of [start+124,end-316,0xfffffff0,64,0xcc000080])
        boundary({addr},false);
      for (const pending of [8,32,128]) run({pending,counts:miss,delegate:true});
      for (const msr of [0x2012,0x2022]) run({msr,counts:miss,delegate:true});
    }

    // Exhaustion at a call or return must beat a local dispatch hit.
    run({lr:pc+3,budget:43,steps:64,cycles:84,end:pc,counts:[2,0]});
    run({lr:caller+9,steps:34,cycles:44});
    for (const entry of [caller,outer]) {
      const depth = entry === caller ? 1 : 2, prefix = depth*2;
      run({entry:entry+8,steps:2,cycles:2,counts:skip});
      run({entry,budget:prefix,steps:prefix,cycles:prefix,end:pc,depth:depth-1,counts:skip});
      for (const delta of [-1,0,1]) {
        const resume = delta > 0;
        const steps = prefix + (resume ? 34 : 32);
        run({entry,budget:prefix+42+delta,steps,cycles:steps+10,depth,end:resume ? exit : caller+8});
      }
      run({entry,steps:prefix+34,cycles:prefix+44,depth,addr:uncached,counts:miss});
    }
    if (!fprf) {
      install(fixture);
      await checkTail(words);
    }

    // One to 128 expanded stores, base and source overlap, later stores
    // overwriting earlier ones, signed displacement extremes, and GQR0.
    for (const body of [
      [stmw(31,0)], [stmw(0,0)], [stmw(31,4),asm.addi(3,3,16)],
      [mf(8,83),mf(0,339,912),stmw(0,0)],
      [stmw(0,-128),asm.addi(7,7,-1),stmw(7,-128)],
      [stmw(0,-32768),stw(31,32764)],
      Array.from({length:4},(_,i) => stmw(0,i*128)),
      [stmw(31,0),...Array(62).fill(stw(7,4))]
    ]) (await prepare([...body,asm.blr()])).run();
    for (const body of [
      [stw(1,0)], [stmw(8,2)], [stmw(9,0,0)], [stmw(9,0),stw(1,4,5)],
      [stmw(5,0),asm.addi(3,3,1),stw(9,4)], [asm.lwz(8,3,0),stmw(9,0)],
      [...Array(4).fill(stmw(0,0)),stw(1,0)]
    ]) await prepare([...body,asm.blr()],{supported:false});
    if (!fprf) {
      await gqrFirst();
      assert.ok(hits.every(n => n > 0));
    }
    console.log('Dolphin register-save comparisons',{fprf,programs,cases,delegated,refused,hits,invalidations});
  } finally {
    core.ram().set(original);
    m._DolphinWeb_RegionCallStats(0);
    m._free(ptr);
  }
}
