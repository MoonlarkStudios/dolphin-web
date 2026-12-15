// V8 samples stacks on a wall clock. The guest thread's CPU clock at each
// field boundary supplies the budget to apportion across those samples.
const groups = ['generated', 'runner', 'dispatch', 'lookup', 'interpreter',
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

function classify(nodes, symbols) {
  // The linked core and generated Wasm modules have independent function
  // indices. Identify the core from the loop and its dispatch frame together.
  const name = node => {
    const frame = node.callFrame;
    const index = /^wasm-function\[(\d+)\]$/.exec(frame.functionName)?.[1];
    return index !== undefined ? symbols.get(Number(index)) : undefined;
  };
  const scripts = new Set();
  for (const node of nodes.values()) {
    if (name(node) !== 'CachedInterpreter::ExecuteOneBlock(bool)') continue;
    const parent = nodes.get(node.parent);
    if (parent && name(parent) === 'CachedInterpreter::Run()' &&
        parent.callFrame.scriptId === node.callFrame.scriptId)
      scripts.add(node.callFrame.scriptId);
  }
  const [core] = scripts;
  if (scripts.size !== 1 || !core) throw Error('Cannot identify the guest execution loop');

  const paths = new Map();
  for (const [id, node] of nodes) {
    const parent = paths.get(node.parent);
    const frame = node.callFrame;
    const fn = frame.scriptId === core ? name(node) : undefined;
    const loop = parent?.loop || fn === 'CachedInterpreter::Run()';
    // Timing, JIT, cache lookup and floating point helpers include callees.
    // Other buckets use the leaf, including anything inlined into it.
    let scope = parent?.scope;
    if (loop && !scope) {
      if (fn === 'CoreTiming::CoreTimingManager::Advance()') scope = 'timing';
      else if (fn?.startsWith('CachedInterpreter::Jit(')) scope = 'jit';
      else if (fn?.startsWith('JitBaseBlockCache::Dispatch(')) scope = 'lookup';
      else if (fn && /^(DolphinWeb_CachedInterpreter(FpOp|Fma|Fctiwz)$|fma$|FPResult NI_madd_msub<)/.test(fn))
        scope = 'floatingPoint';
    }
    let group = 'unknown';
    if (loop) {
      if (scope) group = scope;
      // V8 can inline the runner into the dispatcher. Generated code
      // belongs to a different Wasm script in either case.
      else if (/^wasm-function\[\d+\]$/.test(frame.functionName) && frame.scriptId && frame.scriptId !== core) group = 'generated';
      else if (fn?.startsWith('CachedInterpreter::RunWasmBlock(')) group = 'runner';
      else if (fn === 'CachedInterpreter::ExecuteOneBlock(bool)') group = 'dispatch';
      else if (fn && /PowerPC::MMU::|GPFifo::|TryFastRam|DolphinWeb_CachedInterpreter(Read|Write)/.test(fn))
        group = 'memory';
      else if (fn && /CachedInterpreter::(Fast|Interpret)/.test(fn)) group = 'interpreter';
      else if (fn) group = 'other';
    }
    paths.set(id, {loop, scope, group});
  }
  return paths;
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

export function guestCpuSampler(profile, symbols, first, last) {
  const {startTime, endTime, timeDeltas, samples:ids} = profile;
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) ||
      startTime > first.ts || endTime < last.ts || !ids?.length || ids.length !== timeDeltas?.length)
    throw Error('Incomplete guest CPU profile');
  const nodes = callTree(profile.nodes);
  const paths = classify(nodes, symbols);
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
  let cursor = 0;
  return (boundary, start, end) => {
    // Exclude wall samples while stopped. The two guest thread timestamps
    // already measure CPU consumed before re-entry, including stop handling.
    while (cursor < samples.length && samples[cursor].time < start.ts) ++cursor;
    const counts = {};
    const index = cursor;
    while (cursor < samples.length && samples[cursor].time < end.ts) {
      const group = paths.get(samples[cursor++].id).group;
      counts[group] = (counts[group] ?? 0) + 1;
    }
    const count = cursor - index;
    const cpuMs = (end.tts - start.tts) / 1000;
    const estimatedMs = {};
    for (const group of groups)
      estimatedMs[group] = count ? cpuMs * (counts[group] ?? 0) / count : group === 'unknown' ? cpuMs : 0;
    return {count, beforeEntryCpuMs:(start.tts - boundary.tts) / 1000, estimatedMs};
  };
}

export function summarizeCpu(rows) {
  const estimatedMs = Object.fromEntries(groups.map(name => [name, 0]));
  const total = {samples:0, unsampledFields:0, beforeEntryCpuMs:0, estimatedMs};
  for (const {cpuProfile:p} of rows) {
    total.samples += p.count;
    if (!p.count) ++total.unsampledFields;
    total.beforeEntryCpuMs += p.beforeEntryCpuMs;
    for (const group of groups) estimatedMs[group] += p.estimatedMs[group];
  }
  return total;
}
