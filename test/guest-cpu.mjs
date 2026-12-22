// V8 samples stacks on a wall clock. The guest thread's CPU clock at each
// field boundary supplies the budget to apportion across those samples.
export const cpuGroups = ['generated', 'fragment', 'regionControl', 'chain',
  'runner', 'dispatch', 'joinBoundary', 'lookup', 'interpreter',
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

// Names from the pinned assembler's Wasm name section. A fragment label
// embeds guest addresses. Share only its kind between the two profilers.
export function regionPart(frame, core) {
  if (!frame.scriptId || frame.scriptId === core) return;
  const part = /^r[\da-f]{8}_(dispatch|inner|exit|f[\da-f]{8})$/.exec(frame.functionName)?.[1];
  return part?.startsWith('f') ? 'fragment' : part;
}

// Only the unscored machine capture needs the memory breakdown. Use
// fixed labels. An MMU operation alone cannot establish a guest width,
// address, FIFO transfer or even whether the access completed.
function memoryEntry(fn) {
  const imported = /^DolphinWeb_CachedInterpreter((?:Read|Write)U(?:8|16|32)|Lfs|Lfd|Stfs|FastCheckGatherPipe)$/.exec(fn);
  if (imported) return imported[1];
  return /\b(TryFastRam(?:ByteHalf|Float|Multiword|Word)LoadStore)\(/.exec(fn)?.[1];
}

function memoryLeaf(fn) {
  if (fn.includes('GPFifo::GPFifoManager::UpdateGatherPipe(')) return 'gatherUpdate';
  if (fn.includes('GPFifo::')) return 'gatherOther';
  if (fn.includes('PowerPC::MMU::ReadFromHardware')) return 'mmuReadHardware';
  if (fn.includes('PowerPC::MMU::WriteToHardware')) return 'mmuWriteHardware';
  if (fn.includes('PowerPC::MMU::Read<')) return 'mmuRead';
  if (fn.includes('PowerPC::MMU::Write<')) return 'mmuWrite';
  if (fn.includes('PowerPC::MMU::Memcheck(')) return 'mmuMemcheck';
  if (fn.includes('PowerPC::MMU::Translate')) return 'mmuTranslate';
  return fn.includes('PowerPC::MMU::') ? 'mmuOther' : 'other';
}

function chainPart(fn) {
  if (fn === 'DolphinWeb_RegionChainHelper') return 'helper';
  const method = fn &&
    /::(RegionChainNext|RegionChainSlow|TryRunRegion|RunVerifiedRegion|FindRegionIndex(?:Slow)?)\(/.exec(fn)?.[1];
  if (!method) return;
  if (method === 'RegionChainNext') return 'next';
  if (method === 'RegionChainSlow') return 'slow';
  return method.startsWith('FindRegionIndex') ? 'lookup' : 'runner';
}

function classify(nodes, symbols, expectedScript, memoryHelpers) {
  const core = loopScript(nodes, symbols);
  if (!core || (expectedScript !== undefined && core !== expectedScript))
    throw Error('Cannot identify the guest execution loop');

  const paths = new Map(), functions = new Map();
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
      else if (fn && /^(DolphinWeb_CachedInterpreter(FpOp|Fma|Fctiwz|Fmr)$|fma$|FPResult NI_madd_msub<)/.test(fn)) {
        scope = 'floatingPoint';
        fpEntry = fpSymbol(fn);
      }
    }
    let group = 'unknown', controlPart;
    if (loop) {
      const part = regionPart(frame, core);
      const chain = !scope && !part && chainPart(fn);
      if (scope) group = scope;
      else if (part) group = part === 'fragment' ? 'fragment' : 'regionControl';
      // V8 can inline the runner into the dispatcher. Generated code
      // belongs to a different Wasm script in either case.
      else if (/^wasm-function\[\d+\]$/.test(frame.functionName) && frame.scriptId && frame.scriptId !== core) group = 'generated';
      else if (chain) group = 'chain';
      else if (fn?.startsWith('CachedInterpreter::RunWasmBlock(')) group = 'runner';
      else if (fn === 'CachedInterpreter::ExecuteOneBlock(bool)') group = 'dispatch';
      // The joined function calls advance, which calls a typed step in
      // the scanner. Count their leaves only. Inlined entry checks stay
      // with dispatch and separate modules can reuse the same indices.
      else if (fn === 'guest_join::advance(int)' ||
               (fn?.startsWith('unsigned int guest_join::run<CachedInterpreter::ExecuteOneBlock(') &&
                fn.endsWith('::__invoke(guest_join::Run&, unsigned int)'))) group = 'joinBoundary';
      else if (fn && /PowerPC::MMU::|GPFifo::|TryFastRam|DolphinWeb_CachedInterpreter(Read|Write|Lfs|Lfd|Stfs|FastCheckGatherPipe)/.test(fn))
        group = 'memory';
      else if (fn === 'DolphinWeb_CachedInterpreterInterpret' || (fn && /CachedInterpreter::(Fast|Interpret)/.test(fn)))
        group = 'interpreter';
      else if (fn) group = 'other';
      // Exclusive leaves only. Never inherit a caller's control label.
      if (memoryHelpers && (group === 'regionControl' || group === 'chain')) controlPart = part ?? chain;
    }
    // A function may appear on several stacks. Intern its identity within
    // this capture so field details never carry module or fragment names.
    let functionId;
    if (group === 'generated' || group === 'fragment') {
      const key = frame.scriptId + ':' + frame.functionName;
      if (!functions.has(key)) functions.set(key, functions.size + 1);
      functionId = functions.get(key);
    }
    const path = {loop, scope, group, functionId, fpEntry, fpLeaf:fpEntry && fpSymbol(fn)};
    if (controlPart) path.controlPart = controlPart;
    // Keep the first observed memory helper on a contiguous core stack.
    // Re-entry from another Wasm module starts a new attribution. Only
    // leaves in the existing memory group contribute, preserving the
    // precedence of timing, JIT, lookup and floating-point scopes.
    if (memoryHelpers && loop && !scope && frame.scriptId === core) {
      const entry = group === 'memory' && memoryEntry(fn);
      if (parent?.memoryEntry || entry) path.memoryEntry = parent?.memoryEntry ?? entry;
      if (group === 'memory') path.memoryLeaf = entry ?? memoryLeaf(fn);
    }
    paths.set(id, path);
  }
  return paths;
}

// Only report known core symbols. Generated script IDs and function indices
// are meaningful inside one capture and never leave the sampler.
function fpSymbol(fn) {
  if (fn === 'fma') return 'libmFma';
  if (fn?.startsWith('FPResult NI_madd_msub<')) return 'maddMsub';
  if (fn?.startsWith('DolphinWeb_CachedInterpreter'))
    return fn.match(/^DolphinWeb_CachedInterpreter(FpOp|Fma|Fctiwz|Fmr)$/)?.[1] ?? 'other';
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

export function sampleWindow(profile, symbols, first, last, expectedScript, {memoryHelpers = false} = {}) {
  const {startTime, endTime, timeDeltas, samples:ids} = profile;
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) ||
      startTime > first.ts || endTime < last.ts || !ids?.length || ids.length !== timeDeltas?.length)
    throw Error('Incomplete guest CPU profile');
  const nodes = callTree(profile.nodes);
  const paths = classify(nodes, symbols, expectedScript, memoryHelpers);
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

export function guestCpuSampler(profile, symbols, first, last, expectedScript, coverage,
  {memoryHelpers = false} = {}) {
  if (typeof memoryHelpers !== 'boolean') throw Error('Invalid memory helper option');
  const {nodes, paths, samples} = sampleWindow(profile, symbols, first, last, expectedScript, {memoryHelpers});
  // Eligibility describes the original fragment, not the instructions
  // executed by a sample. Resolve names here and retain only the mask.
  const hasCoverage = coverage !== undefined;
  if (hasCoverage) {
    if (!(coverage instanceof Map)) throw Error('Invalid fragment coverage map');
    for (const [id, path] of paths) {
      if (path.group !== 'fragment') continue;
      const name = nodes.get(id).callFrame.functionName;
      if (!coverage.has(name)) continue;
      const flags = coverage.get(name);
      if (!Number.isInteger(flags) || flags < 0 || flags > 0xffffffff)
        throw Error('Invalid fragment coverage flags');
      path.flags = flags;
    }
  }
  let cursor = 0;
  return (boundary, start, end) => {
    // Exclude wall samples while stopped. The two guest thread timestamps
    // already measure CPU consumed before re-entry, including stop handling.
    while (cursor < samples.length && samples[cursor].time < start.ts) ++cursor;
    const counts = {};
    const controlCounts = memoryHelpers && {};
    const detail = [];
    const index = cursor;
    while (cursor < samples.length && samples[cursor].time < end.ts) {
      const path = paths.get(samples[cursor++].id);
      const {group,controlPart} = path;
      counts[group] = (counts[group] ?? 0) + 1;
      if (controlPart) controlCounts[controlPart] = (controlCounts[controlPart] ?? 0) + 1;
      if (path.functionId || path.fpEntry || path.memoryLeaf) detail.push(path);
    }
    const count = cursor - index;
    const cpuMs = (end.tts - start.tts) / 1000;
    const estimatedMs = {};
    for (const group of cpuGroups)
      estimatedMs[group] = count ? cpuMs * (counts[group] ?? 0) / count : group === 'unknown' ? cpuMs : 0;
    return {count, beforeEntryCpuMs:(start.tts - boundary.tts) / 1000, estimatedMs,
      detail, sampleMs:count ? cpuMs / count : 0, ...(hasCoverage && {hasCoverage}),
      ...(memoryHelpers && {memoryHelpers, controlCounts})};
  };
}

function concentration(functions) {
  const ranked = [...functions.values()].sort((a,b) => b - a);
  const top = n => ranked.slice(0,n).reduce((a,b) => a + b, 0);
  return {functions:ranked.length, top1Ms:top(1), top10Ms:top(10), top100Ms:top(100)};
}

export function summarizeCpu(rows) {
  const functions = new Map(), fragments = new Map(), entries = new Map(), leaves = new Map();
  const memory = rows[0]?.cpuProfile.memoryHelpers && new Map();
  // Earlier machine captures have no control counts. Keep that absence
  // distinct from a measured period with no samples in either group.
  const cells = names => Object.fromEntries(names.map(name => [name,{samples:0,ms:0}]));
  const parts = rows[0]?.cpuProfile.controlCounts && {
    regionControl:cells(['dispatch','inner','exit']),
    chain:cells(['helper','next','slow','lookup','runner'])
  };
  const byFlags = rows[0]?.cpuProfile.hasCoverage && new Map();
  const unmapped = byFlags && new Set();
  let unmappedMs = 0;
  const add = (map, key, ms) => map.set(key, (map.get(key) ?? 0) + ms);
  const estimatedMs = Object.fromEntries(cpuGroups.map(name => [name, 0]));
  const total = {samples:0, unsampledFields:0, beforeEntryCpuMs:0, estimatedMs};
  for (const {cpuProfile:p} of rows) {
    if (Boolean(memory) !== Boolean(p.memoryHelpers)) throw Error('Mixed memory helper profiles');
    if (Boolean(parts) !== Boolean(p.controlCounts) || (parts && !memory))
      throw Error('Mixed control profiles');
    if (parts) {
      const counts = {regionControl:0,chain:0};
      for (const [name,samples] of Object.entries(p.controlCounts)) {
        const group = Object.hasOwn(parts.regionControl,name) ? 'regionControl' : 'chain';
        if (!Object.hasOwn(parts[group],name) || !Number.isSafeInteger(samples) || samples <= 0)
          throw Error('Invalid control count');
        counts[group] += samples;
        const cell = parts[group][name];
        cell.samples += samples;
        cell.ms += samples*p.sampleMs;
      }
      if (counts.regionControl+counts.chain > p.count || Object.keys(parts).some(group =>
          !(Math.abs(counts[group]*p.sampleMs-p.estimatedMs[group]) < 1e-6)))
        throw Error('Incomplete control attribution');
    }
    total.samples += p.count;
    if (!p.count) ++total.unsampledFields;
    total.beforeEntryCpuMs += p.beforeEntryCpuMs;
    for (const group of cpuGroups) estimatedMs[group] += p.estimatedMs[group];
    for (const {functionId, group, fpEntry, fpLeaf, flags, memoryEntry, memoryLeaf} of p.detail) {
      // A sample belongs to one exact combination, even if several passes
      // apply. Zero means the fragment was inspected and none applied.
      if (byFlags && group === 'fragment') {
        if (flags === undefined) {
          unmapped.add(functionId);
          unmappedMs += p.sampleMs;
        } else add(byFlags, flags, p.sampleMs);
      }
      if (functionId) add(group === 'fragment' ? fragments : functions, functionId, p.sampleMs);
      else if (memory && group === 'memory') {
        const entry = memoryEntry ?? 'unattributed';
        const key = entry + '/' + memoryLeaf;
        const cell = memory.get(key) ?? {entry, leaf:memoryLeaf, samples:0, ms:0};
        ++cell.samples;
        cell.ms += p.sampleMs;
        memory.set(key, cell);
      } else {
        add(entries, fpEntry, p.sampleMs);
        add(leaves, fpLeaf, p.sampleMs);
      }
    }
  }
  total.generated = concentration(functions);
  total.fragments = concentration(fragments);
  if (byFlags) total.coverage = {byFlagsMs:Object.fromEntries(byFlags), unmappedMs, unmappedFragments:unmapped.size};
  total.fpEntryMs = Object.fromEntries(entries);
  total.fpLeafMs = Object.fromEntries(leaves);
  if (memory) {
    total.memoryHelpers = [...memory.values()];
    const ms = total.memoryHelpers.reduce((sum, cell) => sum + cell.ms, 0);
    if (!(Math.abs(ms - estimatedMs.memory) < 0.001)) throw Error('Incomplete memory helper attribution');
  }
  if (parts) {
    for (const [group,cells] of Object.entries(parts)) {
      const ms = Object.values(cells).reduce((sum,cell) => sum+cell.ms,0);
      if (!(Math.abs(ms - estimatedMs[group]) < 0.001)) throw Error('Incomplete control attribution');
    }
    total.controlParts = parts;
  }
  return total;
}
