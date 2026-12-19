// V8 samples stacks on a wall clock. The guest thread's CPU clock at each
// field boundary supplies the budget to apportion across those samples.
const groups = ['generated', 'runner', 'dispatch', 'joinBoundary', 'lookup', 'interpreter',
  'memory', 'floatingPoint', 'jit', 'timing', 'other', 'unknown'];

export function parseGuestSymbols(text) {
  const symbols = new Map();
  for (const line of text.trimEnd().split('\n')) {
    const match = /^(\d+):(.+)$/.exec(line);
    if (!match || symbols.has(Number(match[1]))) throw Error('Invalid guest symbol map');
    symbols.set(Number(match[1]), match[2]);
  }
  for (const name of ['CachedInterpreter::Run()', 'CachedInterpreter::ExecuteOneBlock(bool)']) {
    if (![...symbols.values()].includes(name)) throw Error('Missing guest loop symbols');
  }
  return symbols;
}

export function symbol(node, symbols) {
  const index = /^wasm-function\[(\d+)\]$/.exec(node.callFrame.functionName)?.[1];
  return index !== undefined ? symbols.get(Number(index)) : undefined;
}

// Each generated Wasm module can reuse the core's function indices.
// Require the same loop and dispatch frame in discovery and measurement.
function loopScript(nodes, symbols) {
  const scripts = new Set();
  for (const node of nodes.values()) {
    if (symbol(node, symbols) !== 'CachedInterpreter::ExecuteOneBlock(bool)') continue;
    const parent = nodes.get(node.parent);
    if (parent && symbol(parent, symbols) === 'CachedInterpreter::Run()' &&
        parent.callFrame.scriptId === node.callFrame.scriptId)
      scripts.add(node.callFrame.scriptId);
  }
  const [core] = scripts;
  if (scripts.size > 1) throw Error('Ambiguous guest execution loop');
  return core;
}

export function guestWorkerScript(profile, symbols) {
  return loopScript(callTree(profile.nodes), symbols);
}

function classify(nodes, symbols, expectedScript) {
  const core = loopScript(nodes, symbols);
  if (!core || (expectedScript !== undefined && core !== expectedScript))
    throw Error('Cannot identify the guest execution loop');

  const paths = new Map();
  for (const [id, node] of nodes) {
    const parent = paths.get(node.parent);
    const frame = node.callFrame;
    const fn = frame.scriptId === core ? symbol(node, symbols) : undefined;
    const loop = parent?.loop || fn === 'CachedInterpreter::Run()';
    // Timing, JIT, cache lookup and floating point helpers include callees.
    // Other buckets use the leaf, including anything inlined into it.
    let scope = parent?.scope;
    let fpEntry = parent?.fpEntry;
    if (loop && !scope) {
      if (fn === 'CoreTiming::CoreTimingManager::Advance()') scope = 'timing';
      else if (fn?.startsWith('CachedInterpreter::Jit(')) scope = 'jit';
      else if (fn?.startsWith('JitBaseBlockCache::Dispatch(')) scope = 'lookup';
      else if (fn && /^(DolphinWeb_CachedInterpreter(FpOp|Fma|Fctiwz)$|fma$|FPResult NI_madd_msub<)/.test(fn)) {
        scope = 'floatingPoint';
        fpEntry = fpSymbol(fn);
      }
    }
    let group = 'unknown';
    if (loop) {
      if (scope) group = scope;
      // V8 can inline the runner into the dispatcher. Generated code
      // belongs to a different Wasm script in either case.
      else if (/^wasm-function\[\d+\]$/.test(frame.functionName) && frame.scriptId && frame.scriptId !== core) group = 'generated';
      else if (fn?.startsWith('CachedInterpreter::RunWasmBlock(')) group = 'runner';
      else if (fn === 'CachedInterpreter::ExecuteOneBlock(bool)') group = 'dispatch';
      // The joined function calls advance, which calls a typed step in
      // the scanner. Count their leaves only. Inlined entry checks stay
      // with dispatch and separate modules can reuse the same indices.
      else if (fn === 'guest_join::advance(int)' ||
               (fn?.startsWith('unsigned int guest_join::run<CachedInterpreter::ExecuteOneBlock(') &&
                fn.endsWith('::__invoke(guest_join::Run&, unsigned int)'))) group = 'joinBoundary';
      else if (fn && /PowerPC::MMU::|GPFifo::|TryFastRam|DolphinWeb_CachedInterpreter(Read|Write)/.test(fn))
        group = 'memory';
      else if (fn && /CachedInterpreter::(Fast|Interpret)/.test(fn)) group = 'interpreter';
      else if (fn) group = 'other';
    }
    const generated = group === 'generated' && frame.scriptId + ':' + frame.functionName;
    paths.set(id, {loop, scope, group, generated, fpEntry, fpLeaf:fpEntry && fpSymbol(fn)});
  }
  return paths;
}

// Only report known core symbols. Generated script IDs and function indices
// are meaningful inside one capture and never leave the sampler.
function fpSymbol(fn) {
  if (fn === 'fma') return 'libmFma';
  if (fn?.startsWith('FPResult NI_madd_msub<')) return 'maddMsub';
  if (fn?.startsWith('DolphinWeb_CachedInterpreter'))
    return fn.match(/^DolphinWeb_CachedInterpreter(FpOp|Fma|Fctiwz)$/)?.[1] ?? 'other';
  return fn?.match(/^Interpreter::(\w+)\(/)?.[1] ?? 'other';
}

// CDP uses one monotonic clock for the profiler and field marks. Use
// children to recover parents independently of the order of returned nodes.
function callTree(list) {
  const nodes = new Map(), parents = new Map();
  for (const {id, children, callFrame} of list) {
    if (!Number.isSafeInteger(id) || nodes.has(id) || !callFrame)
      throw Error('Invalid guest CPU profile node');
    nodes.set(id, {id, callFrame, children});
    for (const child of children ?? []) {
      if (parents.has(child)) throw Error('Duplicate guest CPU parent');
      parents.set(child, id);
    }
  }
  const queue = [...nodes.keys()].filter(id => !parents.has(id));
  if (queue.length !== 1) throw Error('Ambiguous guest CPU root');
  const ordered = new Map();
  for (let i = 0; i < queue.length; ++i) {
    const id = queue[i];
    const node = nodes.get(id);
    if (!node || ordered.has(id)) throw Error('Invalid guest CPU child');
    ordered.set(id, {...node, parent:parents.get(id)});
    queue.push(...(node.children ?? []));
  }
  if (ordered.size !== nodes.size) throw Error('Disconnected guest CPU profile');
  return ordered;
}

export function sampleWindow(profile, symbols, first, last, expectedScript) {
  const {startTime, endTime, timeDeltas, samples:ids} = profile;
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) ||
      startTime > first.ts || endTime < last.ts || !ids?.length || ids.length !== timeDeltas?.length)
    throw Error('Incomplete guest CPU profile');
  const nodes = callTree(profile.nodes);
  const paths = classify(nodes, symbols, expectedScript);
  const samples = [];
  let time = startTime;
  for (const [i, id] of ids.entries()) {
    if (!nodes.has(id) || !Number.isSafeInteger(timeDeltas[i])) throw Error('Invalid CPU sample');
    // V8 can emit a sample just before the preceding sample. Accumulate
    // signed deltas in stream order before sorting absolute timestamps.
    time += timeDeltas[i];
    if (time < first.ts || time >= last.ts) continue;
    // User Timing can force an extra sample at each instrumentation mark.
    if (nodes.get(id).callFrame.functionName === 'mark') continue;
    samples.push({time, id});
  }
  if (!samples.some(sample => paths.get(sample.id).loop))
    throw Error('No guest loop samples inside the measured window');
  samples.sort((a,b) => a.time - b.time);
  return {nodes, paths, samples};
}

export function guestCpuSampler(profile, symbols, first, last, expectedScript) {
  const {paths, samples} = sampleWindow(profile, symbols, first, last, expectedScript);
  let cursor = 0;
  return (boundary, start, end) => {
    // Exclude wall samples while stopped. The two guest thread timestamps
    // already measure CPU consumed before re-entry, including stop handling.
    while (cursor < samples.length && samples[cursor].time < start.ts) ++cursor;
    const counts = {};
    const detail = [];
    const index = cursor;
    while (cursor < samples.length && samples[cursor].time < end.ts) {
      const path = paths.get(samples[cursor++].id);
      const {group} = path;
      counts[group] = (counts[group] ?? 0) + 1;
      if (path.generated || path.fpEntry) detail.push(path);
    }
    const count = cursor - index;
    const cpuMs = (end.tts - start.tts) / 1000;
    const estimatedMs = {};
    for (const group of groups)
      estimatedMs[group] = count ? cpuMs * (counts[group] ?? 0) / count : group === 'unknown' ? cpuMs : 0;
    return {count, beforeEntryCpuMs:(start.tts - boundary.tts) / 1000, estimatedMs,
      detail, sampleMs:count ? cpuMs / count : 0};
  };
}

export function summarizeCpu(rows) {
  const functions = new Map(), entries = new Map(), leaves = new Map();
  const add = (map, key, ms) => map.set(key, (map.get(key) ?? 0) + ms);
  const estimatedMs = Object.fromEntries(groups.map(name => [name, 0]));
  const total = {samples:0, unsampledFields:0, beforeEntryCpuMs:0, estimatedMs};
  for (const {cpuProfile:p} of rows) {
    total.samples += p.count;
    if (!p.count) ++total.unsampledFields;
    total.beforeEntryCpuMs += p.beforeEntryCpuMs;
    for (const group of groups) estimatedMs[group] += p.estimatedMs[group];
    for (const {generated, fpEntry, fpLeaf} of p.detail) {
      if (generated) add(functions, generated, p.sampleMs);
      else {
        add(entries, fpEntry, p.sampleMs);
        add(leaves, fpLeaf, p.sampleMs);
      }
    }
  }
  const ranked = [...functions.values()].sort((a,b) => b - a);
  const top = n => ranked.slice(0,n).reduce((a,b) => a + b, 0);
  total.generated = {functions:ranked.length, top1Ms:top(1), top10Ms:top(10), top100Ms:top(100)};
  total.fpEntryMs = Object.fromEntries(entries);
  total.fpLeafMs = Object.fromEntries(leaves);
  return total;
}
