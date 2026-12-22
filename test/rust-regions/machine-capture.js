// SPDX-License-Identifier: GPL-2.0-or-later
// Private diagnostic. The page retains the exact assembled module once per
// group. Only the caller's selected bodies leave the page after sampling.
import {readFileSync} from 'node:fs';
import {chainAssembler} from './chain-stub.mjs';

// Inject this closure into the original optimizer on the test server only.
export function machineCapture(core, {coreAotKeyParts, coreHeapBases, regionHash, copyWords, tierGroup}) {
  const same = (a, b) => a.length === b?.length && a.every((v, i) => v === b[i]);
  const pending = new WeakMap(), names = new Map(), bodies = [];
  const heap = core.HEAPU8.buffer;
  let sealed = false, failed = false;

  function current(f) {
    const {compilerVersion, codegenMask} = coreAotKeyParts(core);
    const bases = coreHeapBases(core);
    return core.HEAPU8.buffer === heap && core._DolphinWeb_AotRamReady() &&
      compilerVersion === 0x72c00025 && codegenMask === 0x48270000 &&
      (core._DolphinWeb_AotLayoutHash() >>> 0) === 0x225b3795 && f.layout === 0x225b3795 &&
      bases.length === 2 && bases.every(n => n > 0 && n % 4 === 0) && same(bases, f.heapBases);
  }

  function endOf({entry, hash, ranges}) {
    if (!Array.isArray(ranges) || ranges.length !== 1 || ranges[0]?.length !== 2 ||
        typeof hash !== 'string' || !/^[0-9a-f]{16}$/.test(hash) || hash === '0000000000000000') return;
    const [start, end] = ranges[0];
    if (start === entry && Number.isInteger(start) && start >= 0x80000000 && !(start % 4) &&
        Number.isInteger(end) && end > start && end <= 0x81800000 && !(end % 4)) return end;
  }

  // ANA1 is borrowed only until the next translation. Preserve every
  // occurrence in the final analyzer's order, including shared suffixes.
  function snapshot(plan, f) {
    const end = endOf(plan);
    if (!end || f.entry !== plan.entry || core.HEAPU8.buffer !== heap) return;
    const ptr = core._DolphinWeb_AotAnalysisForTest() >>> 0;
    if (!ptr || ptr % 4 || ptr + 32 > heap.byteLength) return;
    const length = new Uint32Array(heap, ptr, 2)[1];
    if (length < 8 || length > 203080 || ptr + 4 * length > heap.byteLength) return;
    const packet = new Uint32Array(heap, ptr, length).slice();
    const {entry, hash} = plan;
    const count = f.entries.length;
    const payload = length - 8 - 5 * count;
    if (!count || count > 64 || payload <= 0 || payload % 12 || !current(f) ||
        !same([0x31414e41, length, entry, 0x48270000, f.layout, parseInt(hash.slice(8), 16),
          parseInt(hash.slice(0, 8), 16), count], packet.subarray(0, 8))) return;
    const words = copyWords(heap, f.heapBases[0], entry, end);
    if (!words || regionHash(pc => words[(pc - entry) / 4], plan.ranges) !== hash) return;
    const ops = new Uint32Array(payload / 6);
    const lengths = [];
    let at = 8, out = 0;
    for (const start of f.entries) {
      const n = packet[at + 4];
      if (packet[at] !== start || packet[at + 3] >= 128 || !n || n > 264 ||
          at + 5 + n * 12 > length) return;
      lengths.push(n);
      at += 5;
      for (let i = 0; i < n; ++i, at += 12) {
        const pc = packet[at], word = packet[at + 1];
        if (pc < start || pc % 4 || pc >= end || packet[at + 3] >= 4096 ||
            words[(pc - entry) / 4] !== word) return;
        ops[out++] = pc;
        ops[out++] = word;
      }
    }
    if (at !== length) return;
    return {entry, end, hash, words, ops, lengths, code:f.code.slice(), entries:f.entries.slice(),
      bases:f.heapBases.slice()};
  }

  function capture(m, plan, f) {
    if (m !== core || sealed) throw Error('Unexpected machine translation');
    pending.set(f.code, pending.has(f.code) ? null : snapshot(plan, f));
  }

  function remember(plan, result) {
    const {fragment:f} = result;
    const draft = pending.get(f.code);
    if (draft && !draft.accepted && !result.reason && !result.codeChanged &&
        result.entry === draft.entry && plan.entry === draft.entry && plan.hash === draft.hash &&
        endOf(plan) === draft.end) draft.accepted = true;
    else pending.delete(f.code);
  }

  function claim(f) {
    const draft = pending.get(f.code);
    pending.delete(f.code);
    if (!draft?.accepted || f.entry !== draft.entry || !same(draft.entries, f.entries) ||
        !same(draft.code, f.code) || !same(draft.bases, f.heapBases) || !current(f) ||
        !same(draft.words, copyWords(heap, f.heapBases[0], draft.entry, draft.end))) return null;
    return draft;
  }

  function assembled(fragments, chain, bytes, original = fragments, {wordReturn, bridge, batch}) {
    if (sealed || !chain || !(bytes instanceof Uint8Array) || !bytes.length ||
        original.length !== fragments.length)
      throw Error('Invalid machine assembly');
    const group = tierGroup(fragments);
    const module = new Uint8Array(bytes);
    let privateIndex = group.first + fragments.length;
    for (const [i, f] of fragments.entries()) {
      const [name, wasmBytes] = group.bodies[i];
      if (names.has(name)) throw Error('Ambiguous machine body');
      names.set(name, bodies.length);
      // Authenticate the original owner, then associate its ordered words
      // with the actual assembled replacement. No code is reconstructed.
      const prior = original[i], direct = !batch && prior !== f;
      const ops = claim(prior)?.ops ?? null;
      const validBody = () => bridge ? f.code === prior.code && f.cold?.code.length === 10 &&
        f.cold.relocs.length === 1 && f.cold.relocs[0].kind === 'dispatch' &&
        f.relocs.length === prior.relocs.length && f.relocs.filter(r => r.kind === 'cold').length === 1 &&
        f.relocs.every((r, j) => r === prior.relocs[j] || (r.kind === 'cold' &&
          r.offset === prior.relocs[j].offset && prior.relocs[j].kind === 'dispatch')) :
        wordReturn ? f.cold && f.entries.length === 2 &&
        same(f.cold.code, prior.code) && f.cold.relocs.length === prior.relocs.length &&
        f.cold.relocs.every((r, j) => JSON.stringify(r) === JSON.stringify(prior.relocs[j])) :
        (f.cold ?? f).code.length > prior.code.length;
      if (direct && (!ops || f.entry !== prior.entry || !same(f.entries, prior.entries) ||
          !current(f) || (!bridge && f.code === prior.code) || !validBody()))
        throw Error('Unexpected direct replacement');
      bodies.push({name, entry:f.entry, entries:f.entries.slice(), ops, ...(direct && {direct}),
        ...(f.cold && {privateIndex:privateIndex++, privateBytes:f.cold.code.length, privateOwner:i}),
        wasmBytes, module, index:group.first + i});
    }
    return bytes;
  }

  function observe(fragments, insert, original = fragments) {
    if (sealed) throw Error('Late counter observation');
    const group = tierGroup(fragments);
    return fragments.map((f, i) => {
      const draft = claim(original[i]);
      return insert(f, draft?.ops ?? null, group.bodies[i][0], draft?.lengths);
    });
  }

  // Placement has already authenticated the claimed order. The batch
  // pipeline may change bytes and relocation offsets, never the owners.
  // Read ANA1 from the original and sample only the final assembler inputs.
  async function placement(original, chain, study, batch, assemble, probe) {
    try {
      if (failed || sealed || !chain || typeof batch !== 'boolean' ||
          batch !== (typeof study.lower === 'function')) throw Error('Invalid placement mode');
      const final = batch ? study.lower(original.slice()) : original;
      if (!Array.isArray(final) || !final.length || final.length !== original.length)
        throw Error('Missing placement owners');
      for (const [i, f] of final.entries()) {
        const prior = original[i];
        if (f.cold || f.entry !== prior.entry || f.entries !== prior.entries ||
            f.heapBases !== prior.heapBases || f.layout !== prior.layout ||
            f.relocs.length !== prior.relocs.length ||
            (f !== prior && (f.code === prior.code || f.relocs === prior.relocs)))
          throw Error('Unexpected placement owner');
      }
      const input = probe ? observe(final, probe.group(final, original), original) : final;
      const bytes = await assemble(input);
      if (failed || sealed || !(bytes instanceof Uint8Array) || !bytes.length)
        throw Error('Invalid placement assembly');
      return probe ? bytes : assembled(final, chain, bytes, original, {batch});
    } catch {
      failed = true;
      throw Error('Machine capture unavailable');
    }
  }

  function encode(bytes) {
    if (bytes.toBase64) return bytes.toBase64();
    let encoded = '';
    // Every non-final chunk must contain a multiple of three bytes.
    for (let i = 0; i < bytes.length; i += 24576)
      encoded += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)));
    return encoded;
  }

  function selected(ids, includeModules = true) {
    if (!sealed || !Array.isArray(ids) || typeof includeModules !== 'boolean')
      throw Error('Invalid machine request');
    const encoded = new Map();
    return ids.map(id => {
      if (!Number.isSafeInteger(id) || id < 0 || id >= bodies.length) throw Error('Unknown machine body');
      const {module, entries, ops, ...info} = bodies[id];
      if (includeModules && !encoded.has(module)) encoded.set(module, encode(module));
      return {...info, entries:entries.slice(), ...(includeModules && {module:encoded.get(module)}),
        ops:ops && Array.from({length:ops.length / 2}, (_, i) => [ops[2 * i], ops[2 * i + 1]])};
    });
  }

  // Optimizer errors can be caught and retried. Never present a partial
  // roster after a failed observation or include private data in errors.
  function checked(fn) {
    return (...args) => {
      if (!failed) {
        try { return fn(...args); } catch { failed = true; }
      }
      throw Error('Machine capture unavailable');
    };
  }
  return {
    capture:checked(capture), remember:checked(remember), placement,
    observe:checked((fragments, insert) => observe(fragments, insert)),
    assembled:checked((fragments, chain, bytes, original, wordReturn, bridge) =>
      assembled(fragments, chain, bytes, original, {wordReturn, bridge})),
    seal:checked(() => { sealed = true; }),
    names:checked(() => {
      if (!names.size) throw Error('Empty machine capture');
      sealed = true;
      return Array.from(names);
    }),
    bodies:checked(selected),
    replacements:checked(() => {
      if (!sealed) throw Error('Incomplete machine capture');
      return bodies.flatMap((body, id) => body.direct ? [id] : []);
    })
  };
}

export function machineSetup(routes) {
  for (const name of ['coverage', 'lower', 'swap', 'relocations', 'source-snapshot'])
    routes.set('/player/' + name + '.js', 'test/rust-regions/' + name + '.js');
  return `import {tierGroup} from '/player/coverage.js';
import {copyWords} from '/player/source-snapshot.js';
const machine = (${machineCapture})(window.EJS_emulator.Module,
  {coreAotKeyParts, coreHeapBases, regionHash, copyWords, tierGroup});
globalThis.machineTranslation = machine.capture;
window.machineNames = machine.names;
window.machineBodies = machine.bodies;
window.machineReplacements = machine.replacements;
`;
}

export function machineRoutes(routes, path, parts, mode = 'machine', placement) {
  const translator = '/player/devices/aot-orchestrator.js';
  const original = placement ? placement.translator : readFileSync(routes.get(translator), 'utf8');
  const result = '  return { entry: f.entry, fragment: { entry, entries, code: m.HEAPU8.slice(at, at + codeLength), relocs, layout, ...(heapBases ? { heapBases } : {}) } };';
  const accepted = 'if (r.fragment) fragments.push(r.fragment, ...(r.continuations ?? []));';
  if (original.split(result).length !== 2 || parts.length !== 2 || parts[0].split(accepted).length !== 2)
    throw Error('Unrecognized machine capture hook');
  const translate = original.replace(result, result.replace('return ', 'const result = ') +
    '\n  globalThis.machineTranslation(m, f, result.fragment);\n  return result;');
  let setup = `import {coreAotKeyParts, coreHeapBases} from './aot-orchestrator.js';
import {regionHash} from './aot-plan.js';
` + machineSetup(routes);
  let assembly = 'machine.assembled(fragments, this.chain, await this.assemble(fragments))';
  const assembler = '/player/devices/aot-region-module.js';
  let adapted;
  if (mode === 'paired' || mode === 'multi' || mode === 'transfer') {
    for (const name of [mode + '-probe', 'expressions', 'expression-packets', 'expression-paths'])
      routes.set('/player/' + name + '.js', 'test/rust-regions/' + name + '.js');
    routes.set('/player/marker.js', 'test/gpr-traffic/emit.js');
    const examples = 'compiler/target/wasm32-unknown-unknown/release/examples/';
    routes.set('/player/census.wasm', examples + 'region_census.wasm');
    if (mode === 'paired') routes.set('/player/paired-guard.wasm', examples + 'paired_guard.wasm');
    if (mode === 'transfer') {
      routes.set('/player/transfer-markers.js', 'test/rust-regions/transfer-markers.js');
      adapted = chainAssembler(readFileSync(routes.get(assembler), 'utf8'), {channels:!!placement});
      setup += `import {transferProbe} from '/player/transfer-probe.js';
import {instrumentFragment, increment} from '/player/marker.js';
import {bindStudy} from './aot-region-module.js';
const probe = transferProbe(window.EJS_emulator.Module,
  await WebAssembly.compileStreaming(fetch('/player/census.wasm')), instrumentFragment, increment,
  {channels:${!!placement}});
bindStudy(probe);
${placement ? 'window.transferChannels = probe.channels;' : ''}
window.multiBodies = probe.results;
`;
    } else setup += mode === 'multi' ? `import {multiProbe} from '/player/multi-probe.js';
import {instrumentFragment} from '/player/marker.js';
const probe = multiProbe(window.EJS_emulator.Module,
  await WebAssembly.compileStreaming(fetch('/player/census.wasm')), instrumentFragment);
window.multiBodies = probe.results;
` : `import {pairedProbe} from '/player/paired-probe.js';
import {increment} from '/player/marker.js';
const probe = pairedProbe(window.EJS_emulator.Module,
  await WebAssembly.compileStreaming(fetch('/player/paired-guard.wasm')),
  await WebAssembly.compileStreaming(fetch('/player/census.wasm')), increment);
window.pairedBodies = probe.results;
`;
    setup += `window.rustHits = probe.snapshot;
window.rustReport = () => { machine.seal(); return probe.report(); };
`;
    const insert = mode === 'transfer' ? 'probe.group(fragments)' : 'probe.insert';
    assembly = 'await this.assemble(machine.observe(fragments, ' + insert + '))';
  }
  if (placement) {
    if (!['machine','transfer'].includes(mode) || typeof placement.batch !== 'boolean')
      throw Error('Invalid machine placement');
    assembly = `await machine.placement(fragments, this.chain, globalThis.placementStudy, ${placement.batch},
      group => this.assemble(group)${mode === 'transfer' ? ', probe' : ''})`;
  }
  const optimizer = setup + parts[0].replace(accepted,
    'if (r.fragment) machine.remember(batch[n], r);\n        ' + accepted) + assembly + parts[1];
  return (route, body) => route === path ? optimizer : route === translator ? translate :
    adapted && route === assembler ? adapted : body;
}
