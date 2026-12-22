// SPDX-License-Identifier: GPL-2.0-or-later
// Local replay only. Keep primary source, code and observations private.
import {copyWords} from './source-snapshot.js';
import {expressionBinder} from './expressions.js';

const mem1 = 0x80000000;
const maxPacket = 8 + 64 * 5 + 256 * 12;
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;

// Hash only the ordered plan facts needed to compare two launches. A
// replay may legitimately allocate RAM and L1 at different heap offsets.
function transcript() {
  const chunks = [];
  let words = new Uint32Array(16384), at = 0;
  return {
    record(...values) {
      if (at + values.length > words.length) {
        chunks.push(words.subarray(0, at));
        if (chunks.length >= 256) throw Error('Oversized block transcript');
        words = new Uint32Array(words.length);
        at = 0;
      }
      words.set(values, at);
      at += values.length;
    },
    async digest() {
      const blob = new Blob([...chunks, words.subarray(0, at)]);
      const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
    }
  };
}

export function copyPacket(core) {
  const ptr = core._DolphinWeb_AotAnalysisForTest() >>> 0;
  if (!ptr) return null;
  const heap = core.HEAPU8.buffer;
  if (ptr % 4 || ptr + 32 > heap.byteLength) throw Error('Missing analysis header');
  const [tag, length] = new Uint32Array(heap, ptr, 2);
  if (tag !== 0x31414e41 || length < 8 || length > 203080 || ptr + length * 4 > heap.byteLength)
    throw Error('Invalid analysis header');
  return length <= maxPacket ? new Uint32Array(heap, ptr, length).slice() : null;
}

// Move each cold-entry marker and optional inline marker exactly once.
// The second counter advances only inside the successful budget arm.
export function editSites(edits, counter) {
  let delta = 0;
  const sites = [];
  for (const {start, end, bytes, inline} of edits) {
    sites.push({offset:start + delta, address:counter, edge:false});
    if (inline !== undefined)
      sites.push({offset:start + delta + inline, address:counter + 8, edge:false});
    delta += bytes.length - (end - start);
  }
  return sites;
}

export function blockPass(core, api, {mode, census, analysis, insert, createCensus, layout, study = false,
  pairedCompiler, wordReturnCompiler, registerSaveCompiler, registerRestoreCompiler, callCompiler, parentExitSites, pass = 'blocks',
  placed = false, placedSnapshot}) {
  const restore = pass === 'registerRestore';
  const registers = restore || pass === 'registerSave';
  const registerCompiler = restore ? registerRestoreCompiler : registerSaveCompiler;
  const pair = ['pairOriginal','pairDirect','pairInline','pairCarry'].includes(pass);
  if (pair && (!placed || (mode === 'control') !== (pass === 'pairOriginal')))
    throw Error('Expected a placed paired call');
  const pairBodies = pair && new Map();
  if (registers && (!placed || callCompiler || (mode !== 'control') !== !!registerCompiler))
    throw Error('Expected an isolated register transfer');
  if (placed && (!placedSnapshot || (!registers && (!callCompiler ||
      !pair && !['parentTriple','parentInline','leafJoint','leafInline'].includes(pass)))))
    throw Error('Expected a placed direct region');
  const emission = placed && transcript(), sourceProof = registers && transcript();
  let editedBody;
  if (parentExitSites && (mode !== 'hits' || pass !== 'parentInline' || !callCompiler))
    throw Error('Expected an isolated parent exit probe');
  const control = mode === 'control';
  const wordReturn = pass === 'wordReturn';
  const bridge = pass === 'pairedBridge', merged = pass === 'pairedMerged';
  const parent = pass === 'parentInline' || pass === 'parentFrame';
  const leaf = pass === 'leafInline' || parent;
  const split = pass === 'pairedSplit' || wordReturn || bridge || (!!callCompiler && !leaf && !pair);
  const paired = ['pairedSplit','pairedBody','pairedMerged','pairedBridge'].includes(pass);
  const owners = study && transcript(), payload = study && transcript();
  const exits = study && mode === 'hits';
  if ((study && !paired) || (exits && pass !== 'pairedSplit') ||
      ((bridge || merged) && (mode === 'hits' || control || !layout)))
    throw Error('Unsupported fallback layout');
  const paths = pass === 'blockPaths';
  const source = paths || pass === 'blockSource' || pass === 'sourceSelection';
  const batch = source || pass === 'blockBatch';
  const measurePaths = pass === 'blockSource' && mode === 'hits';
  if ((!control && mode !== 'hits' && mode !== 'timing') || (createCensus && mode !== 'hits') ||
      (measurePaths && (!createCensus || !batch || !source)) ||
      typeof core._DolphinWeb_AotAnalysisForTest !== 'function')
    throw Error('Expected the analysis worker');
  const selection = createCensus?.(core, census, insert, source ? 'sourceSelection' : 'selection');
  const reasons = selection && new WeakMap();
  const remembered = selection && new WeakSet();
  const probe = mode === 'hits' && !selection;
  const copies = new WeakMap(), primary = new WeakMap();
  const original = transcript(), selected = transcript();
  const stats = {mode, pass, ...(paths && {pairs:0}), ...(paired && {large:0}),
    ...(split && {publicBytes:0, privateBytes:0, replacedBytes:0}),
    fragments:0, inputBytes:0, outputBytes:0, ...(source && {extended:0}),
    changed:0, refused:0, blocks:0, ...(batch && {calls:0, candidates:0, ...(mode === 'hits' && {matched:0})})};
  const inputs = {groups:0, captured:0, fragments:0, bytes:0};
  let session, buffer, failed = false;
  const bins = pair || parentExitSites ? 7 : exits ? 12 : paired ? 8 : registers ? 2 : callCompiler ? 4 : wordReturn ? 3 : paths ? 2 : 1;
  const counter = probe ? core._malloc(8 * bins) >>> 0 : 0;
  if (probe && (!counter || counter % 8)) throw Error('Missing block counter');
  const hits = () => new BigUint64Array(core.HEAPU8.buffer, counter, bins);
  if (probe) hits().fill(0n);

  function identity() {
    const key = {...api.coreAotKeyParts(core), layout:core._DolphinWeb_AotLayoutHash() >>> 0,
      heapBases:api.coreHeapBases(core)};
    if (!session) {
      const ptr = core._malloc(16) >>> 0;
      if (!ptr) throw Error('Missing block state');
      try {
        core._DolphinWeb_JitStateLayout(ptr);
        const fields = new Uint32Array(core.HEAPU8.buffer, ptr, 4);
        if (![0, 4, 752, 1].every((n, i) => fields[i] === n) ||
            !key.heapBases?.every(n => u32(n) && n && n % 4 === 0)) throw Error('Unexpected block layout');
      } finally {
        core._free(ptr);
      }
      session = key;
      buffer = core.HEAPU8.buffer;
    }
    if (buffer !== core.HEAPU8.buffer || key.compilerVersion !== 0x72c00025 ||
        key.codegenMask !== 0x48270000 || key.layout !== 0x225b3795 ||
        !key.heapBases || key.heapBases.length !== 2 ||
        !key.heapBases.every((n, i) => n === session.heapBases[i]))
      throw Error('Changed block session');
    return key;
  }

  const readWords = (entry, length) => core._DolphinWeb_AotRamReady() ?
    copyWords(buffer, session.heapBases[0], entry, entry + 4 * length) : null;
  const compiler = wordReturn ? wordReturnCompiler : paired ? pairedCompiler : expressionBinder;
  const call = callCompiler?.(census, analysis, {identity, readWords, regionHash:api.regionHash},
    globalThis.callRecipe, pass, control, {placed});
  const bind = registers ? registerCompiler?.(analysis,{identity,readWords,regionHash:api.regionHash}) :
    call ? call.bind : (!control || study) && compiler(census, analysis, {
    identity, readWords, regionHash:api.regionHash, batch, source, paths, split:split || merged,
    verify:batch && mode === 'hits',
    onBatch({slots, candidates, emitted}) {
      if (!batch || ![slots, candidates, emitted].every(u32) || slots > 64 ||
          !candidates || candidates > slots || emitted > candidates) throw Error('Invalid block batch');
      ++stats.calls;
      stats.candidates += candidates;
      if (mode === 'hits') ++stats.matched;
    }
  });

  // Called inside translateOne, before a continuation or retry can reuse
  // the borrowed packet. Registration uses the exact C++ code object.
  function capture(m, plan, result) {
    const {entry, fragment} = result;
    const {hash, ranges} = plan;
    const [start, end] = ranges[0] ?? [];
    if (m !== core) throw Error('Wrong analysis provider');
    if (ranges.length !== 1 || !hash || start !== entry || !u32(start) || start < mem1 ||
        start % 4 || !u32(end) || end % 4 || end > mem1 + (24 << 20) ||
        end <= start) {
      reasons?.set(fragment.code, 'range');
      return;
    }
    if (end - start > 1024) {
      reasons?.set(fragment.code, 'large');
      return;
    }
    const packet = copyPacket(m);
    if (!packet) return;
    const key = identity();
    if (packet[2] !== entry || packet[3] !== key.codegenMask || packet[4] !== key.layout ||
        packet[5] !== parseInt(hash.slice(8), 16) || packet[6] !== parseInt(hash.slice(0, 8), 16))
      throw Error('Unbound analysis packet');
    const words = readWords(start, (end - start) / 4);
    if (!words || api.regionHash(pc => words[(pc - start) / 4], ranges) !== hash) return;
    const eligible = restore ? packet[7] >= 3 && packet.length >= 8 + 5*packet[7] + 44*12 :
      registers ? packet[7] === 1 && packet[11] === 4 && packet[12] <= 64 :
      wordReturn ? packet[7] === 2 && packet.length === 90 :
      !paired || (packet[7] === 1 && packet[11] === 12);
    const compile = !bind || !eligible ? null : bind({entry, fragment, hash, ranges, packet}, words);
    const entries = fragment.entries.length;
    const incomplete = packet.length !== 8 + entries * 5 + words.length * 12;
    if (selection && !compile) reasons.set(fragment.code, incomplete ? 'coverage' : 'binding');
    copies.set(fragment.code, {entry, hash, end, compile, entries, incomplete, count:packet[12]});
  }

  function remember(plan, result) {
    const code = result.fragment.code;
    remembered?.add(code);
    const draft = copies.get(code);
    copies.delete(code);
    const siblings = pair && draft?.compile && result.continuations?.length;
    if (result.reason || (result.continuations?.length && !siblings) || result.resume ||
        result.codeChanged || result.oversize || result.budgetRefused) {
      reasons?.set(code, 'partial');
      return;
    }
    if (!draft || draft.entry !== plan.entry || draft.hash !== plan.hash || plan.ranges.length !== 1 ||
        plan.ranges[0][0] !== plan.entry || plan.ranges[0][1] !== draft.end) {
      if (selection && !reasons.has(code)) reasons.set(code, 'unavailable');
      return;
    }
    if (siblings) draft.siblings = call.siblings(draft.end,result);
    primary.set(code, draft);
  }

  function replace(owner, input) {
    const draft = primary.get(owner.code);
    primary.delete(owner.code);
    ++inputs.fragments;
    inputs.bytes += owner.code.length;
    original.record(owner.entry, owner.code.length, owner.entries.length, ...owner.entries, Number(!!draft));
    if (draft) {
      ++inputs.captured;
      original.record(draft.end, parseInt(draft.hash.slice(8), 16), parseInt(draft.hash.slice(0, 8), 16));
    }
    if (control && !study) return input;
    ++stats.fragments;
    stats.inputBytes += input.code.length;
    let result = call ? call.take(owner) : draft?.compile?.(owner,input);
    if (!result) {
      ++stats.refused;
      stats.outputBytes += input.code.length;
      if (selection) {
        const reason = !remembered.has(owner.code) ? 'secondary' :
          reasons.get(owner.code) ?? (draft.entries !== owner.entries.length ? 'trimmed' : 'refused');
        return selection.instrumentSelection(owner, reason, null);
      }
      return input;
    }
    ++stats.changed;
    if (study) {
      owners.record(owner.entry, draft.count, owner.code.length, parseInt(draft.hash.slice(8),16),
        parseInt(draft.hash.slice(0,8),16));
      payload.record(result.prefix.length);
      for (let i = 0; i < result.prefix.length; i += 8192)
        payload.record(...result.prefix.subarray(i, i+8192));
      if (control) return owner;
    }
    if (merged) {
      result = layout.combinePaired(result);
      if (!result) throw Error('Ineligible paired merge');
    }
    if (bridge) {
      const fragment = layout.splitDispatch(owner);
      if (!fragment) throw Error('Ineligible C++ dispatch');
      ++stats.blocks;
      if (draft.count === 51) ++stats.large;
      stats.publicBytes += fragment.code.length;
      stats.privateBytes += fragment.cold.code.length;
      stats.replacedBytes += owner.code.length;
      stats.outputBytes += fragment.code.length + fragment.cold.code.length;
      selected.record(owner.entry, draft.count, owner.code.length,
        fragment.relocs.find(r => r.kind === 'cold').offset, ...fragment.cold.code);
      return fragment;
    }
    const {fragment, edits} = result;
    if (leaf || registers || pair) {
      if (placed) {
        // The live binder returns private copies to protect its source.
        const same = (a,b) => a.length === b.length && a.every((v,i) => v === b[i]);
        const links = pair ? result.links : registers ? 1+result.imports : Number(parent);
        if (editedBody || fragment.entry !== input.entry || !same(fragment.entries,input.entries) ||
            !same(fragment.heapBases,input.heapBases) || fragment.layout !== input.layout ||
            fragment.cold || fragment.relocs.length !== input.relocs.length + links)
          throw Error('Unexpected placed insertion');
        if (pair) {
          if (typeof result.caller !== 'boolean' || pairBodies.has(result.caller) || edits.length !== 1)
            throw Error('Unexpected paired edit');
          pairBodies.set(result.caller,placedSnapshot(fragment));
        } else editedBody = placedSnapshot(fragment);
        if (registers) sourceProof.record(fragment.entry,...(restore ? result.receipt : result.words));
      }
      stats.blocks += edits.length;
      stats.outputBytes += fragment.code.length;
      selected.record(owner.entry, edits.length);
      const frameGrowth = parent || pair ? 4 : 0;
      const first = pair && result.caller ? 4 : 0;
      let added = frameGrowth;
      const sites = [];
      for (const {start,pc,bytes,markers} of edits) {
        selected.record(pc, start, bytes.length, ...markers);
        if (placed) emission.record(pc, bytes.length, ...markers);
        for (let i = 0; i < bytes.length; i += 8192) {
          const chunk = bytes.subarray(i,i+8192);
          selected.record(...chunk);
          if (placed) emission.record(...chunk);
        }
        for (const [i,at] of markers.entries())
          sites.push({offset:start + added - frameGrowth + at, address:counter + 8*(first+i)});
        added += bytes.length;
      }
      if (added + input.code.length !== fragment.code.length || sites.length !== edits.length*(registers ? 2 : first ? 3 : 4))
        throw Error('Incomplete guarded leaf edits');
      if (parentExitSites) sites.push(...parentExitSites(result,counter));
      return probe ? insert({...fragment, sites:sites.sort((a,b) => a.offset-b.offset)}) : fragment;
    }
    if (paired || wordReturn || call) {
      const large = paired && draft.count === 51;
      stats.blocks += call ? 4 : wordReturn ? 2 : 1;
      if (large) ++stats.large;
      stats.outputBytes += fragment.code.length;
      const offsets = call ? [result.hot, result.second, result.continuation, result.fallback] :
        wordReturn ? [result.hot, result.second, result.fallback] :
        [result.hot, result.cold, result.fallback, result.interpreted];
      if (split) {
        stats.publicBytes += fragment.code.length;
        stats.privateBytes += fragment.cold.code.length;
        stats.replacedBytes += owner.code.length;
        stats.outputBytes += fragment.cold.code.length;
        selected.record(fragment.code.length, fragment.cold.code.length);
      }
      selected.record(owner.entry, draft.count, ...offsets, result.prefix.length);
      // The prefix still holds a zero heap immediate, unlike installed code.
      for (let i = 0; i < result.prefix.length; i += 8192)
        selected.record(...result.prefix.subarray(i, i + 8192));
      if (!probe) return fragment;
      const sites = offsets.map((offset, i) => ({offset, address:counter + (large ? 32 : 0) + 8*i}));
      const mark = (f, points) => insert({...f, sites:points.sort((a,b) => a.offset - b.offset)});
      if (!split || wordReturn || call) return mark(fragment, sites);
      const cold = mark(fragment.cold, sites.slice(2));
      if (exits) {
        // Reaching the end of $delegate by fallthrough means a successful
        // external depth-zero return. A branch to $delegate skips that bin.
        const at = fragment.relocs.find(r => r.kind === 'cold').offset - 4;
        if (![11,32,0,18].every((b,i) => fragment.code[at+i] === b))
          throw Error('Unexpected private handoff');
        const address = counter + (large ? 80 : 64);
        return mark({...fragment, cold}, [...sites.slice(0,2),
          {offset:at, address}, {offset:at+1, address:address+8}]);
      }
      return mark({...fragment, cold}, sites.slice(0, 2));
    }
    stats.blocks += edits.length;
    if (source && draft.incomplete) stats.extended += edits.length;
    stats.outputBytes += fragment.code.length;
    selected.record(owner.entry, edits.length);
    for (const {start, end, bytes, pc, inline, successor} of edits) {
      selected.record(pc, start, end, bytes.length);
      if (paths) {
        selected.record(successor ?? 0, inline ?? 0);
        if (inline !== undefined) {
          ++stats.pairs;
          selected.record(...bytes);
        }
      }
    }
    if (selection) return selection.instrumentSelection(owner, 'refused', result);
    return probe ? insert({...fragment, sites:editSites(edits, counter)}) : fragment;
  }

  function checked(fn) {
    return (...args) => {
      if (failed) throw Error('Incomplete block replay');
      try {
        return fn(...args);
      } catch (error) {
        failed = error ?? true;
        throw error;
      }
    };
  }
  return {
    ...(call && {group:checked(call.group)}),
    ...(call?.resolved && {resolved:checked(call.resolved)}),
    capture:checked(capture), remember:checked(remember),
    rewrite:checked((fragments,chain,lowered = fragments) => {
      // ANA1 and the live ranges belong to the claimed C++ fragments.
      // Preserve that binding even when the assembler sees a lowered copy.
      if (lowered !== fragments && (!placed || lowered.length !== fragments.length ||
          fragments.some((f,i) => {
            const out = lowered[i];
            return !out || out.entry !== f.entry || out.entries !== f.entries ||
              out.layout !== f.layout || out.heapBases !== f.heapBases || out.cold ||
              out.relocs.length !== f.relocs.length;
          }))) throw Error('Invalid placed lowering');
      ++inputs.groups;
      original.record(fragments.length);
      const redirected = call?.prepare(fragments, primary, chain, lowered);
      if (placed && redirected) throw Error('Unexpected placement redirect');
      const output = fragments.map((owner,i) => replace(owner,lowered[i]));
      return redirected ?? output;
    }),
    hits:checked(() => {
      if (selection) return selection.snapshot();
      const counters = hits();
      if (paired || wordReturn || call || registers) return Array.from({length:bins}, (_, i) => Number(Atomics.load(counters, i)));
      const entries = Number(Atomics.load(counters, 0));
      return paths ? {entries, inline:Number(Atomics.load(counters, 1))} : entries;
    }),
    async report() {
      if (pair && failed instanceof Error) throw failed;
      if (failed || !session || !inputs.captured) throw Error('Incomplete analysis capture');
      identity();
      const report = {inputs:{...inputs, digest:await original.digest()}};
      if (call) report.call = await call.report();
      if (placed && !control) {
        const count = pair && pass !== 'pairDirect' ? 2 : 1;
        if (stats.changed !== count || (pair ? !pairBodies.has(false) || pairBodies.size !== count : !editedBody))
          throw Error('Missing direct insertion');
        const digest = async bytes => {
          const hash = await crypto.subtle.digest('SHA-256',bytes);
          return Array.from(new Uint8Array(hash),b => b.toString(16).padStart(2,'0')).join('');
        };
        const target = registers ? report : report.call;
        target.insertion = {
          body:await digest(pair ? await new Blob([...pairBodies.values()]).arrayBuffer() : editedBody),
          ...(pair && {callee:await digest(pairBodies.get(false))}),
          ...(registers && {source:await sourceProof.digest()}),
          emission:await emission.digest()
        };
      }
      if (study) report.study = {owners:await owners.digest(), payload:await payload.digest(),
        count:stats.changed};
      if (selection) {
        const counts = {...selection.report(), changed:stats.changed, blocks:stats.blocks};
        if (!measurePaths) return {...report, stats:counts};
        report.paths = counts;
      }
      if (!control) report.stats = {...stats, digest:await selected.digest()};
      return report;
    }
  };
}
