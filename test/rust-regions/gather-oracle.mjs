// SPDX-License-Identifier: GPL-2.0-or-later
// Installed integer stores against Dolphin's interpreter and an independent
// byte model. The analysis probe has no video backend or GatherReset export.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gatherBins,gatherDifference,gatherNames} from './gather.js';
import {gatherAssembler} from './gather-store.mjs';
import {BatchPipeline} from './pipeline.js';

const port = 0xcc008000, scratch = 0x00100000, fifo = scratch+64;
const remapped = 0x00108000;
const widths = [1,2,4];
const name = width => 'write_u'+8*width;
const store = (width,reg) => (({1:38,2:44,4:36}[width]<<26) | reg<<21 | 4<<16) >>> 0;
const blank = () => Object.fromEntries(gatherNames.map(key =>
  [key,Object.fromEntries(gatherBins.map(bin => [bin,0]))]));

// Mirror test/gather-oracle.cpp for this one pinned link. The constants
// were checked against GPFifoManager::UpdateGatherPipe and the three
// CachedInterpreterWriteU* helpers. Refuse a different layout before
// touching the pipe, processor interface, DBAT or statistics.
function fixture(core,state) {
  const heap = core.module.HEAPU8;
  const u32 = (at,n = 1) => new Uint32Array(heap.buffer,at,n);
  const impl = u32(95436512)[0], pipe = impl+2098912, mmu = impl+2452512;
  const stats = heap.subarray(5861088,5861089);
  const slow = new BigUint64Array(heap.buffer,5862880,1);
  const ptr = u32(state+12,2), pi = u32(impl+2714752,3);
  const dbat = u32(mmu+131160+4*(port>>>17));
  const data = heap.subarray(pipe,pipe+64);
  assert.equal(state,impl+2367984);
  assert.equal(Atomics.load(heap,95436524)&1,1);
  assert.equal(u32(pipe+512)[0],95436512);
  assert.equal(u32(impl+2714780)[0],95436512);
  assert.equal(u32(impl+444)[0]>>>16,0,'CP must be unlinked');
  assert.deepEqual(Array.from(u32(mmu+8,2)),[state,state]);
  assert.equal(u32(state+84252)[0],u32(state+84256)[0]);
  assert.equal(dbat[0]&~6,0x0c000001,'oracle DBAT does not map the FIFO');
  assert.equal(stats[0],0);
  assert.deepEqual(Array.from(pi),[0,0,0]);
  assert.deepEqual(Array.from(ptr),[0,0]);
  const bytes = core.ram().subarray(remapped,remapped+0x1004);
  const saved = [ptr,pi,data,dbat,stats,slow,bytes].map(view => [view,view.slice()]);
  const original = dbat[0];
  function setup({pending,wrap,remap,wrongBase,count}) {
    ptr.set([pipe+pending,pipe+Number(wrongBase)]);
    pi.set([fifo,fifo+32,fifo+32*wrap]);
    data.fill(0);
    for (let i=0; i<pending; ++i) data[i] = i+1;
    dbat[0] = remap ? 0x00100001 : original;
    stats[0] = Number(count);
    bytes.fill(0xa5);
  }
  function restore() {
    for (const [view,copy] of saved) view.set(copy);
  }
  function inspect({pending,wrap,wrongBase,expected},label) {
    assert.deepEqual(Array.from(ptr),[pipe+pending,pipe+Number(wrongBase)],label);
    assert.deepEqual(Array.from(pi),[fifo,fifo+32,fifo+32*wrap],label);
    assert.deepEqual(data,expected,label);
  }
  return {setup,restore,inspect,slow};
}

function model(test,stores,state,ram,bigEndian) {
  const {address,remap,wrongBase,count} = test;
  const counters = blank(), expected = new Uint8Array(64);
  let {pending,wrap} = test;
  for (let i=0; i<pending; ++i) expected[i] = i+1;
  for (const [width,reg] of stores) {
    const value = bigEndian([state[reg]]).subarray(4-width);
    if (address === 0x80100090) {
      // The normal direct memory path bypasses the helper entirely.
      ram.set(value,scratch+144);
      continue;
    }
    const row = counters[name(width)];
    ++row.calls;
    row.port += Number(address === port);
    row.crossing += Number((address&4095)+width > 4096);
    row.stats += Number(count);
    if (remap) {
      ram.set(value,remapped+(address-port));
      ++row.other;
      continue;
    }
    expected.set(value,pending);
    pending += width;
    if (pending >= 32) {
      ram.set(expected.subarray(0,32),fifo+32*wrap);
      pending -= 32;
      expected.copyWithin(0,32,32+pending);
      wrap ^= 1;
      ++row.burst;
    } else {
      ++row.append;
      if (address === port && !wrongBase && !count) ++row.selected;
    }
  }
  return {pending,wrap,wrongBase,expected,counters};
}

export async function checkGatherStores({core,pc,asm,bigEndian,base,fprf,snapshot,translate,
    assembleRegion,coreAssembleOptions,claimEntries}) {
  const m = core.module;
  const {assemble} = coreAssembleOptions(m);
  const options = {...assemble,fragmentEntries:true};
  const expectedRam = new Uint8Array(core.ram().length);
  const batch = new BatchPipeline(new WebAssembly.Module(readFileSync(new URL(
    '../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm',import.meta.url))));
  const entry = pc+0x30000, next = entry+8, exit = entry+512;
  const variants = [];
  for (const mode of ['control','forward','probe','hits','timing'])
    variants.push({mode,...await gatherAssembler(m,mode)});
  const memory = fixture(core,base);
  let comparisons = 0, invalidations = 0, selected = 0, bursts = 0;

  async function check(stores,mixed,lower = false) {
    const writes = stores.map(([width,reg]) => store(width,reg));
    const words = mixed ?
      [writes[0],asm.b(entry+4,next),...writes.slice(1),asm.lwz(12,1,92)>>>0,asm.blr()] :
      [...writes,asm.addi(12,3,1),asm.blr()];
    const job = await translate(words,{entry});
    assert.ok(job.fragment);
    const [original] = claimEntries([job.fragment]);
    const fragment = lower ? batch.lower(original) : original;
    if (lower) assert.notDeepEqual(fragment.code,original.code);
    const entries = mixed ? [entry,next] : [entry];
    assert.deepEqual(fragment.entries,entries);
    const imports = fragment.relocs.filter(r => r.kind === 'import').map(r => r.name);
    assert.deepEqual(imports.filter(n => n.startsWith('write_')),stores.map(([w]) => name(w)));
    const before = structuredClone(fragment);
    const reference = assembleRegion([fragment],options);
    for (const variant of variants) {
      const {mode,snapshot:counts} = variant;
      const marked = mode === 'probe' || mode === 'hits';
      const unit = variant.assembleRegion([fragment],options);
      assert.deepEqual(fragment,before);
      if (mode === 'control') assert.deepEqual(unit.bytes,reference.bytes);
      assert.deepEqual(unit.entries,reference.entries);
      assert.equal(unit.layout,reference.layout);
      assert.deepEqual([unit.hintsDropped,unit.hintsConflicting],[0,0]);
      const queue = () => {
        core.queueRegion(unit.bytes,entries,[{ranges:job.ranges,hash:job.hash}],unit.layout);
        core.serviceRegions();
      };

      function run(values = {},stale = false) {
        const test = {pending:5,wrap:0,address:port,remap:false,wrongBase:false,count:false,
          at:entry,budget:64,msr:0x2032,...values};
        const {address,wrap,at,budget,msr} = test;
        const label = [mode,lower,comparisons,JSON.stringify(test)].join(' ');
        const state = new Uint32Array(248);
        state[1] = 0x80100000+32*wrap;
        state.set([0x89abcdef,address,0x09876543,0xfedcba98],3);
        state[34] = exit;
        state[37] = msr;
        state.fill(0xa5a5a5a5,176,240);
        const reset = () => {
          core.loadState(state,at);
          core.setDowncount(budget);
          memory.setup(test);
        };

        const refused = stale || !(msr&16);
        const early = mixed && at === entry && budget <= 2;
        const steps = refused ? 0 : early ? 2 : words.length-(at-entry)/4;
        const live = refused ? [] : early ? stores.slice(0,1) :
          at === next ? stores.slice(1) : stores;
        reset();
        expectedRam.set(core.ram());
        const result = model(test,live,state,expectedRam,bigEndian);
        const inspect = () => {
          memory.inspect(result,label);
          assert.equal(Buffer.compare(core.ram(),expectedRam),0,'MEM1 '+label);
        };
        for (let i=0; i<steps; ++i) assert.equal(core.interpretOne(),0,label);
        const expected = snapshot();
        assert.equal(expected[47],refused ? at : early ? next : exit,label);
        assert.equal(expected[249]|0,budget-steps,label);
        if (mixed && !refused && !early)
          assert.equal(expected[12],new DataView(expectedRam.buffer).getUint32(fifo+32*wrap+28),label);
        inspect();

        reset();
        const prior = marked && counts();
        const slow = memory.slow[0];
        assert.equal(core.dispatchRegion(),Number(!refused),label);
        assert.deepEqual(snapshot(),expected,label);
        inspect();
        assert.equal(memory.slow[0]-slow,test.count ? BigInt(live.length) : 0n,label);
        if (marked) assert.deepEqual(gatherDifference(prior,counts()),result.counters,label);
        if (mode === 'hits') {
          for (const row of Object.values(result.counters)) {
            selected += row.selected;
            bursts += row.burst;
          }
        }
        ++comparisons;
      }

      assert.equal(core.regionCount(),0);
      core.setRegionsEnabled(true);
      core.setRegionChaining(true);
      try {
        queue();
        assert.equal(core.regionCount(),entries.length);
        if (!mixed) {
          for (let pending=0; pending<32; ++pending)
            run({pending,wrap:pending%2,budget:pending%3+1});
          for (const pending of [32-stores[0][0],31]) run({pending,wrap:1-pending%2});
          run({address:port+4});
          run({address:0x8c008000});
          run({address:0x80100090});
          run({wrongBase:true});
          run({msr:0x2022});
          // Remap the live DBAT page to scratch RAM. A crossing now
          // exercises the real MMU splitter without entering device MMIO.
          run({remap:true});
          run({remap:true,address:port+4095});
          run({count:true});
        } else {
          // In-block readback must already see a completed burst.
          for (const pending of [0,24,25,26,29,30,31]) for (const wrap of [0,1])
            run({pending,wrap});
          for (const budget of [1,2,3,6]) run({pending:31,budget});
          run({at:next,pending:26});
          run({pending:25,count:true});
          core.load(next,bigEndian([asm.nop()]));
          core.invalidate(next,4);
          for (const late of [false,true]) {
            if (late) queue();
            for (const at of entries) run({at},true);
            assert.equal(core.regionCount(),0);
          }
          core.load(next,bigEndian([words[2]]));
          queue();
          run({pending:25});
          ++invalidations;
        }
      } finally {
        memory.restore();
        core.setRegionChaining(false);
        core.setRegionsEnabled(false);
        m._DolphinWeb_AotForgetRegionsForTest();
        assert.equal(core.regionCount(),0);
      }
    }
  }

  for (const width of widths) await check([[width,3]],false);
  for (const lower of [false,true]) await check([[1,3],[2,5],[4,6]],true,lower);
  const reports = await Promise.all(variants.map(v => v.report()));
  for (const report of reports) {
    assert.equal(report.digest,reports[0].digest);
    assert.equal(report.link,2);
    assert.equal(report.modules,5);
    assert.equal(report.sites,9);
    assert.equal(report.added > 0,report.mode !== 'control');
  }
  assert.ok(selected && bursts);
  console.log('Dolphin gather stores',{fprf,comparisons,invalidations,selected,bursts});
}
