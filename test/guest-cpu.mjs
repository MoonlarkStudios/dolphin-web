// V8 samples stacks on a wall clock. The guest thread's CPU clock at each
// field boundary supplies the budget to apportion across those samples.
const groups = ['generated', 'runner', 'dispatch', 'lookup', 'interpreter',
  'memory', 'jit', 'timing', 'other', 'unknown'];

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
    return frame.codeType === 'wasm' && index !== undefined ? symbols.get(Number(index)) : undefined;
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
    // Timing, JIT and cache lookup include callees. Other buckets are
    // exclusive leaf samples, including anything inlined into that function.
    let scope = parent?.scope;
    if (loop && !scope) {
      if (fn === 'CoreTiming::CoreTimingManager::Advance()') scope = 'timing';
      else if (fn?.startsWith('CachedInterpreter::Jit(')) scope = 'jit';
      else if (fn?.startsWith('JitBaseBlockCache::Dispatch(')) scope = 'lookup';
    }
    let group = 'unknown';
    if (loop && frame.functionName !== 'mark') {
      if (scope) group = scope;
      // V8 can inline the runner into the dispatcher. Generated code
      // belongs to a different Wasm script in either case.
      else if (frame.codeType === 'wasm' && frame.scriptId && frame.scriptId !== core) group = 'generated';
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

export function guestCpuSampler(events, symbols, first, last) {
  // ProfileChunk is emitted on a profiler thread. Only the header carries
  // the guest tid. The profile ID is scoped to its renderer process.
  const headers = events.filter(e => e.name === 'Profile' && e.pid === first.pid && e.tid === first.tid);
  if (headers.length !== 1 || headers[0].id == null) throw Error('Expected one guest CPU profile');
  const header = headers[0];
  const chunks = events.filter(e => e.name === 'ProfileChunk' && e.pid === first.pid && e.id === header.id)
    .sort((a,b) => a.ts - b.ts);
  let time = header.args.data.startTime;
  if (!Number.isSafeInteger(time) || time > first.ts) throw Error('Late guest CPU profile');
  const nodes = new Map(), samples = [];
  for (const chunk of chunks) {
    const {cpuProfile, timeDeltas} = chunk.args.data;
    for (const node of cpuProfile.nodes ?? []) {
      if (!Number.isSafeInteger(node.id) || nodes.has(node.id) || !node.callFrame ||
          (node.parent !== undefined && !nodes.has(node.parent)))
        throw Error('Invalid guest CPU profile node');
      nodes.set(node.id, node);
    }
    const ids = cpuProfile.samples ?? [];
    if (ids.length !== (timeDeltas?.length ?? 0)) throw Error('Missing CPU sample timestamps');
    for (const [i, id] of ids.entries()) {
      if (!nodes.has(id) || !Number.isSafeInteger(timeDeltas[i])) throw Error('Invalid CPU sample');
      // V8 can emit a sample just before the preceding sample. Accumulate
      // signed deltas in stream order before sorting absolute timestamps.
      time += timeDeltas[i];
      if (time >= first.ts && time < last.ts) samples.push({time, id});
    }
  }
  if (time < last.ts || !samples.length) throw Error('Incomplete guest CPU profile');
  const paths = classify(nodes, symbols);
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
