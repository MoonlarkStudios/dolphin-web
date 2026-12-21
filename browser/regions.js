// SPDX-License-Identifier: GPL-2.0-or-later
import {readDiscKeyFromFile} from './devices/aot-cache.js';
import {planDiscInWorker} from './devices/aot-plan-worker.js';
import {AotOptimizer} from './devices/aot-optimizer.js';
import {coreAotKeyParts, coreAssembleOptions, coreHeapBases, coreRegionTranslator,
  yieldToEventLoop} from './devices/aot-orchestrator.js';
import {regionHeapOfBytes} from './devices/aot-region-module.js';
import {probeWasmFeatures} from './devices/wasm-feature-probe.js';
import {regionSession} from './region-session.js';
import {createRegionQueue} from './region-queue.js';

async function policy(signal) {
  const response = await fetch(new URL('./region-policy.wasm', import.meta.url), {signal});
  if (!response.ok) throw Error('Region policy unavailable');
  const {instance} = await WebAssembly.instantiateStreaming(response, {});
  return instance.exports.region_bytes;
}

// Compile only the mounted file against this live engine. There is deliberately
// no persistent cache or loader. The CPU owns installation and revalidation.
export function beginRegions(core, file, busy) {
  return beginRegionPlan(core, busy, async signal => {
    const discKey = await readDiscKeyFromFile(file);
    if (!discKey || signal.aborted) return;
    return {discKey, plan:await planDiscInWorker(file)};
  });
}

// The host owns discovery and disc access. Both hosts share translation,
// memory limits, compilation identity and the same CPU install queue.
export function beginRegionPlan(core, busy, prepare, {createAssembler, beforeTranslate, loadCompiler} = {}) {
  const stats = {policy:false,requested:Boolean(loadCompiler),rewritten:0,direct:0,fallbacks:0};
  core.dolphinCompiler = () => ({...stats});
  return regionSession(busy, async (signal, access, warmup) => {
    if (!probeWasmFeatures().tailCall) return;
    const quote = await policy(signal);
    stats.policy = typeof quote === 'function';
    signal.throwIfAborted();
    const result = await prepare(signal);
    if (!result) return;
    const {discKey, plan} = result;
    await access();
    if (!core._DolphinWeb_AotRamReady()) return;
    const keyParts = coreAotKeyParts(core);
    const {helperNames, assemble} = coreAssembleOptions(core);
    const layout = core._DolphinWeb_AotLayoutHash() >>> 0;
    const [ram, l1] = coreHeapBases(core);
    if (!keyParts || !layout || !ram || !l1 || typeof quote !== 'function') return;
    const queue = createRegionQueue(core, quote);
    const translator = coreRegionTranslator(core, {
      helperNames, mask:keyParts.codegenMask, sliceMs:4,
      async yieldNow() {
        await yieldToEventLoop();
        if (beforeTranslate && !signal.aborted) await beforeTranslate(signal);
        // Recheck cancellation and ownership after every host wait.
        await access();
      }
    });
    if (!translator) return;
    const assembleOptions = {...assemble, fragmentEntries:Boolean(keyParts.codegenMask & (1 << 16))};
    const assembler = createAssembler?.(assembleOptions, signal);
    let compiler;
    if (loadCompiler && assembler) {
      try {
        const deadline = AbortSignal.any([signal,AbortSignal.timeout(5000)]);
        const create = await loadCompiler({...keyParts,layout},deadline);
        await access();
        deadline.throwIfAborted();
        compiler = create(core,{signal,stats,coreAotKeyParts,coreHeapBases,assemble:assembler.assemble});
      } catch {
        ++stats.fallbacks;
      }
      if (signal.aborted) { assembler.terminate(); return; }
    }
    const source = compiler?.remember ? {...translator,async translate(batch) {
      const rows = await translator.translate(batch);
      rows.forEach((row,i) => compiler.remember(batch[i],row));
      return rows;
    }} : translator;
    let stale = 0;
    const optimizer = new AotOptimizer({
      discKey, keyParts, translator:source, buildPlan:() => plan, maxNotReadyWaits:3,
      assembleOptions, assemble:compiler?.assemble ?? assembler?.assemble,
      // The optimizer offers each result to the installer before its optional
      // write. Do not retain another copy of any module or read cached code.
      openCache:() => ({put:() => ({failed:[]})}),
      install(region) {
        if (signal.aborted) return;
        if (busy()) { ++stale; return; }
        const current = coreAotKeyParts(core);
        const bases = coreHeapBases(core);
        const heap = regionHeapOfBytes(region.bytes);
        if (current.compilerVersion !== keyParts.compilerVersion ||
            current.codegenMask !== keyParts.codegenMask || region.layout !== layout ||
            (core._DolphinWeb_AotLayoutHash() >>> 0) !== layout ||
            ram !== bases[0] || l1 !== bases[1] || heap?.ramBase !== ram || heap.l1Base !== l1) {
          ++stale;
          return;
        }
        if (queue.push(region, bases)) {
          compiler?.queued(region.bytes);
          warmup.offer(region.bytes);
        }
      }
    });
    let done;
    optimizer.addEventListener('optimization-done', event => { done = event.detail; });
    const cancel = () => {
      optimizer.cancel();
      assembler?.terminate();
    };
    signal.addEventListener('abort', cancel);
    try {
      if (compiler?.capture) core.dolphinCaptureDirect = compiler.capture;
      await optimizer.start({resume:false});
      return {done, totals:{...queue.snapshot(), warmed:warmup.completed(),
        ...(assembler && {assemblyFallback:Boolean(assembler.failed)})}, stale};
    } finally {
      if (compiler?.capture && core.dolphinCaptureDirect === compiler.capture)
        delete core.dolphinCaptureDirect;
      signal.removeEventListener('abort', cancel);
      assembler?.terminate();
    }
  }, () => core._DolphinWeb_JitSetRegionsEnabled(1));
}
