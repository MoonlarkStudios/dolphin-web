// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {digest} from '../../scripts/player-package.mjs';
import {parseGuestSymbols, sampleWindow, symbol} from '../guest-cpu.mjs';
import {beginGuestCpu} from '../guest-worker.mjs';
import {traceRestoreCompiler} from '../restore-compiler.mjs';

export function dispatchSymbols(archive, bytes, receipt) {
  if (receipt.archive !== archive || receipt.symbols !== digest(bytes))
    throw Error('Repackage the split worker and its symbol map together');
  return parseGuestSymbols(bytes.toString());
}

function kind(frame, core, fn) {
  if (frame.scriptId === core) {
    if (fn === 'CachedInterpreter::ExecuteOneBlock(bool)') return 'execute';
    if (fn?.startsWith('JitBaseBlockCache::Dispatch(')) return 'lookup';
    if (fn?.includes('::RegionChainNext(')) return 'chain';
    if (fn?.includes('::FindRegionIndexSlow(')) return 'slow';
    return 'core';
  }
  if (frame.scriptId) {
    const part = /^r[\da-f]{8}_(dispatch|inner|exit|f[\da-f]{8})$/.exec(frame.functionName)?.[1];
    if (part) return part.startsWith('f') ? 'fragment' : part;
    if (/^wasm-function\[\d+\]$/.test(frame.functionName)) return 'anonymous';
  }
  return 'other';
}

// V8 samples wall time. The page marks cannot tell us how much guest
// thread CPU time elapsed. Count exclusive leaves, retaining the named
// fragments on each stack only long enough to resolve the training set.
export function dispatchSamples({profile, symbols, scriptId}, {start, end}) {
  if (!scriptId) throw Error('No guest worker script');
  const {nodes, paths, samples} = sampleWindow(profile, symbols, start, end, scriptId);
  const owners = new Set();
  const counts = {outside:0, execute:0, lookup:0, chain:0, slow:0, core:0,
    dispatch:0, inner:0, exit:0, fragment:0, anonymous:0, other:0};
  const visited = new Set();
  for (const sample of samples) {
    let id = sample.id;
    if (!paths.get(id).loop) {
      ++counts.outside;
      continue;
    }
    const node = nodes.get(id);
    ++counts[kind(node.callFrame, scriptId, symbol(node, symbols))];
    while (paths.get(id)?.loop && !visited.has(id)) {
      visited.add(id);
      const {parent, callFrame} = nodes.get(id);
      if (kind(callFrame, scriptId) === 'fragment') owners.add(callFrame.functionName);
      id = parent;
    }
  }
  if (!counts.fragment) throw Error('No named region fragments in restore samples');
  return {summary:{samples:samples.length, counts, distinct:owners.size}, owners:[...owners]};
}

export async function profileDispatch(page, archive, restore) {
  const dir = 'libretro-build/region-split/';
  const symbols = dispatchSymbols(archive, readFileSync(dir + 'dolphin_libretro.js.symbols'),
    JSON.parse(readFileSync(dir + 'worker.json', 'utf8')));
  const browser = page.context().browser();
  const cdp = await page.context().newCDPSession(page);
  try {
    const finish = await beginGuestCpu(browser, cdp, symbols, 'emulatorjs-worker');
    let compiler, bounds, sample;
    try {
      compiler = await traceRestoreCompiler(browser, restore, marks => { bounds = marks; });
    } catch (error) {
      // A worker crash can also reject Profiler.stop. Preserve the
      // restore failure while still releasing the profiling session.
      await finish().catch(() => {});
      throw error;
    }
    sample = await finish();
    return {compiler, ...dispatchSamples(sample, bounds)};
  } finally {
    await cdp.detach();
  }
}
