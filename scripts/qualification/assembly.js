// SPDX-License-Identifier: GPL-2.0-or-later
// The page imports this module as a client. A dedicated module worker loads
// the same URL to run the existing qualification adapter and pinned assembler.
import {attachQualification} from './adapter.js';

const passes = ['guards', 'registers', 'branches', 'repeat', 'tables'];
const u32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const privateBytes = code => code instanceof Uint8Array && code.buffer instanceof ArrayBuffer &&
  code.byteLength > 0 && code.byteLength === code.buffer.byteLength;

function signature(types) {
  if (!Array.isArray(types)) throw Error('Invalid qualification signature');
  const copy = Array.from(types);
  if (!copy.every(type => ['i32', 'i64', 'f32', 'f64'].includes(type)))
    throw Error('Invalid qualification type');
  return copy;
}

// Assemble options describe the pinned core. Project each level of this
// descriptor explicitly so no other host object can accompany a signature.
function initialization(options, key, sha256) {
  const {compilerVersion, codegenMask, layout} = key;
  const {helpers, pcOffset, memoryPages, chain, fragmentEntries} = options;
  if (![compilerVersion, codegenMask, layout, pcOffset, memoryPages].every(u32) ||
      !memoryPages || memoryPages > 65536 || typeof chain !== 'boolean' ||
      fragmentEntries !== Boolean(codegenMask & (1 << 16)) ||
      typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) ||
      !helpers || ![Object.prototype, null].includes(Object.getPrototypeOf(helpers)))
    throw Error('Invalid qualification configuration');
  const imports = Object.fromEntries(Object.entries(helpers).map(([name, {params, results}]) =>
    [name, {params:signature(params), results:signature(results)}]));
  return {
    id:0, sha256, key:{compilerVersion, codegenMask, layout},
    options:{helpers:imports, pcOffset, memoryPages, chain, fragmentEntries}
  };
}

// Copy the same flat records as translateOne. Never send a view of the
// shared heap, a plan, a module handle or the enclosing translation job.
function relocation({kind, offset, name, targetPc, form, likely}) {
  if (u32(offset)) {
    if (kind === 'dispatch') return {offset, kind};
    if (kind === 'hint' && typeof likely === 'boolean') return {offset, kind, likely};
    if ((kind === 'call' || kind === 'jump') && u32(targetPc)) return {offset, kind, targetPc};
    if (kind === 'import' && typeof name === 'string') return {offset, kind, name};
    if (kind === 'heap' && typeof name === 'string' && typeof form === 'string')
      return {offset, kind, name, form};
  }
  throw Error('Invalid qualification relocation');
}

function group(fragments, layout) {
  if (!Array.isArray(fragments) || !fragments.length) throw Error('Missing qualification fragments');
  return fragments.map(({entry, entries, layout:actual, code, relocs, heapBases}) => {
    if (actual !== layout || !privateBytes(code) || !u32(entry) || !Array.isArray(entries) ||
        !entries.includes(entry) || !entries.every(u32) || !Array.isArray(relocs) ||
        !Array.isArray(heapBases) || heapBases.length !== 2 || !heapBases.every(u32))
      throw Error('Invalid qualification fragment');
    return {entry, entries:entries.slice(), layout, code, relocs:relocs.map(relocation), heapBases:heapBases.slice()};
  });
}

// The adapter checks the compiler, live layout, worker digest and ABI.
// All three instances (adapter, Rust and assembler) are local to this job.
export async function assemblyTask({key, sha256, options}, BatchPipeline, assembleRegion) {
  const runtime = {};
  const sink = {assemble:fragments => assembleRegion(fragments, options)};
  await attachQualification(runtime, sink, BatchPipeline, key, new AbortController().signal, sha256);
  let compiled = 0;
  const report = () => ({...runtime.dolphinQualification(), compiled});
  return {
    report,
    assemble(fragments) {
      const {bytes, entries, layout} = sink.assemble(fragments);
      // The installer keeps the original ownership list on the page.
      // Require the same sorted (PC, fragment index) map from the assembler.
      if (!privateBytes(bytes) || layout !== key.layout ||
          entries.length !== fragments.reduce((n, f) => n + f.entries.length, 0) ||
          !entries.every(([pc, owner], i) => (!i || pc > entries[i-1][0]) &&
            fragments[owner]?.entries.includes(pc)))
        throw Error('Changed qualification ownership');
      ++compiled;
      return {bytes, report:report()};
    }
  };
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let task, next = 0, busy = false;
  self.onmessage = async ({data}) => {
    try {
      if (busy || data.id !== next) throw Error('Unexpected assembly request');
      busy = true;
      if (next === 0) {
        const [{BatchPipeline}, {assembleRegion}] = await Promise.all([
          import('./pipeline.js'), import('../devices/aot-region-module.js')
        ]);
        task = await assemblyTask(data, BatchPipeline, assembleRegion);
        self.postMessage({id:next, report:task.report()});
      } else {
        const {bytes, report} = task.assemble(data.fragments);
        self.postMessage({id:next, report, bytes}, [bytes.buffer]);
      }
      ++next;
      busy = false;
    } catch {
      self.postMessage({failed:true});
      self.close();
    }
  };
  self.onmessageerror = () => { self.postMessage({failed:true}); self.close(); };
}

function checkReply(data, pending, identity, previous) {
  const report = data?.report;
  const {id, count, bytes} = pending;
  const valid = stats => stats.fragments === count &&
    [stats.changed, stats.refused, stats.inputBytes, stats.outputBytes]
      .every(n => Number.isSafeInteger(n) && n >= 0) && stats.changed + stats.refused === count;
  if (data?.failed || data?.id !== id || !report || report.compiled !== id ||
      report.state !== 'ready' || report.pass !== 'batch' ||
      Object.entries(identity).some(([key, value]) => report[key] !== value) ||
      !valid(report) || report.inputBytes !== bytes || report.changed < previous.changed ||
      report.refused < previous.refused || report.outputBytes < previous.outputBytes ||
      !Array.isArray(report.stages) || report.stages.length !== passes.length ||
      !report.stages.every((stage, i) => stage.pass === passes[i] && valid(stage) &&
        stage.inputBytes === (i ? report.stages[i-1].outputBytes : bytes)) ||
      report.stages.at(-1).outputBytes !== report.outputBytes ||
      (id ? !privateBytes(data.bytes) : data.bytes !== undefined))
    throw Error('Invalid assembly response');
}

function spawnWorker() {
  return new Worker(new URL('./assembly.js', import.meta.url), {type:'module', name:'Dolphin region assembly'});
}

// AotOptimizer translates the next group while awaiting this one. There is
// exactly one outstanding request and no second queue of translated bodies.
export async function attachAssembly(core, optimizer, options, key, signal, sha256, spawn = spawnWorker) {
  const identity = {};
  let report = {compiled:0, fragments:0, changed:0, refused:0, inputBytes:0, outputBytes:0};
  let state = 'loading', worker, pending, closed = false;
  core.dolphinQualification = () => ({
    ...structuredClone(report), ...identity, state, assembly:'worker', pass:'batch'
  });

  function close() {
    closed = true;
    signal.removeEventListener('abort', fail);
    if (worker) {
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      worker = undefined;
    }
  }

  function fail() {
    if (closed) return;
    state = 'failed';
    close();
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(Error('Qualification assembly failed'));
      pending = undefined;
    }
    // The optimizer normally treats a rejected assembly as a per-unit
    // refusal. Stop the entire candidate instead of enabling a partial run.
    optimizer.cancel();
  }

  function receive({data}) {
    if (closed) return;
    try {
      if (!pending || signal.aborted || optimizer.cancelled) return fail();
      checkReply(data, pending, identity, report);
      report = data.report;
      clearTimeout(pending.timer);
      pending.resolve(data.bytes);
      pending = undefined;
    } catch {
      fail();
    }
  }

  function request(message, count, bytes) {
    if (closed || pending || signal.aborted || optimizer.cancelled)
      throw Error('Unexpected qualification assembly request');
    return new Promise((resolve, reject) => {
      pending = {id:message.id, count, bytes, resolve, reject, timer:setTimeout(fail, 30000)};
      // Keep input buffers owned by the optimizer. Only the reply transfers.
      worker.postMessage(message);
    });
  }

  try {
    signal.throwIfAborted();
    const init = initialization(options, key, sha256);
    Object.assign(identity, init.key, {sha256});
    worker = spawn();
    signal.addEventListener('abort', fail, {once:true});
    worker.onmessage = receive;
    worker.onerror = event => { event.preventDefault(); fail(); };
    worker.onmessageerror = fail;
    await request(init, 0, 0);
    signal.throwIfAborted();
    state = 'ready';
    optimizer.assemble = async input => {
      try {
        const fragments = group(input, identity.layout);
        const bytes = fragments.reduce((n, f) => n + f.code.byteLength, report.inputBytes);
        return await request({id:report.compiled + 1, fragments}, report.fragments + fragments.length, bytes);
      } catch (error) {
        fail();
        throw error;
      }
    };
  } catch (error) {
    fail();
    throw error;
  }

  // The planner calls this in finally, including optimizer returns without
  // an optimization-done event. Preserve the final counters on success.
  return done => {
    if (closed || pending || signal.aborted || optimizer.cancelled || done?.compiled !== report.compiled) {
      fail();
      throw Error('Incomplete qualification assembly');
    }
    close();
  };
}
