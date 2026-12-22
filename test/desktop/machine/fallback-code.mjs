// SPDX-License-Identifier: GPL-2.0-or-later
// Compare separately compiled public and private Wasm functions from
// matched CPU captures. Keep all raw data in the local replay directory.
import {mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {compareGuest} from '../../guest.mjs';
import {machineChrome} from '../../rust-regions/machine-chrome.mjs';
import {paired, readSelection} from './compare.mjs';
import {readRegion, readSites} from './fallback-census.mjs';
import {allocation} from './fallback-counts.mjs';
import {verifyBrowserBuild} from './record.mjs';
import {pairedKernel} from './weights.mjs';

const passes = new Map([['browser', undefined], ['bridge', 'pairedBridge'], ['merged', 'pairedMerged'],
  ['split', 'pairedSplit'], ['direct', 'pairedBody']]);

function sibling(host) {
  return host === 'split' || host === 'bridge';
}

function select(pair) {
  const {host, result} = pair.source;
  const {rust} = result.preparation.prepared;
  const rows = pair.rows.filter(r => r.exact.length === 1 && pairedKernel(r.body.ops));
  const body = rows[0]?.body;
  if (!passes.has(host) || rust?.pass !== passes.get(host) ||
      (host === 'browser' ? rust !== undefined : rust.large !== 1) ||
      rows.length !== 1 || !/^[a-f0-9]{64}$/.test(body.digest) ||
      body.direct !== (host === 'browser' ? undefined : true))
    throw Error('Expected one retained exact paired kernel');
  const fields = [body.privateIndex, body.privateOwner, body.privateBytes];
  if (sibling(host) ? (!fields.every(n => Number.isSafeInteger(n) && n >= 0) ||
      body.privateIndex <= body.index || !body.privateBytes) : fields.some(n => n !== undefined))
    throw Error('Invalid private fallback identity');
  return rows[0];
}

// Paired() already checks each native/browser combination. Match the
// browser arms to one another before compiling any selected module.
export function matchFallback(pairs) {
  const first = pairs[0];
  if (first?.source.host !== 'browser' || pairs.length < 2 ||
      new Set(pairs.map(p => p.source.host)).size !== pairs.length)
    throw Error('Expected one control and distinct candidates');
  const original = select(first).body;
  const a = first.source.result.preparation.prepared;
  const keys = ['planDigest','regionCompiler','entries','total','compiled','modules','deferred'];
  return pairs.map(pair => {
    const {host, result} = pair.source;
    const b = result.preparation.prepared;
    const row = select(pair), {body} = row;
    compareGuest(first.source.result.guest, result.guest);
    if (first.scene !== pair.scene || first.browser !== pair.browser || first.builds[0] !== pair.builds[0] ||
        ['inputs','cpus','siblings'].some(k => !same(first.source[k], pair.source[k])) ||
        !/^[a-f0-9]{64}$/.test(a.planDigest) || keys.some(k => !same(a[k], b[k])) ||
        ['name','entry','entries','ops'].some(k => !same(original[k], body[k])) ||
        (host === 'bridge' && (body.wasmBytes !== original.wasmBytes || body.privateBytes !== 10)) ||
        (host === 'split' && body.privateBytes <= original.wasmBytes) ||
        (['merged','direct'].includes(host) && body.wasmBytes <= original.wasmBytes))
      throw Error('Unmatched fallback study');
    return row;
  });
}

function bodies(module, body) {
  const targets = [body];
  if (body.privateIndex !== undefined) targets.push({digest:body.digest, index:body.privateIndex,
    name:'paired_cold_' + body.privateOwner, wasmBytes:body.privateBytes});
  return targets.map((target, i) => {
    const {code, hints} = module.bodies.get(target.index);
    const {counts, tails, coldBytes} = readSites(code, module.imports, hints);
    const next = targets[i+1]?.index ?? module.inner;
    if (module.names.get(target.index) !== target.name || code.length !== target.wasmBytes ||
        tails.size !== 1 || !tails.has(next))
      throw Error('Unexpected dispatch tail');
    const wasm = {bytes:code.length, hintedColdBytes:coldBytes, sites:counts,
      tailTarget:next === module.inner ? 'dispatcher' : 'private'};
    return {target, wasm};
  });
}

async function study(pairs, out, noInline) {
  const rows = matchFallback(pairs);
  let entries, ordinal, version;
  const variants = {};
  mkdirSync(out, {mode:0o700});
  for (const [i, pair] of pairs.entries()) {
    const {host} = pair.source;
    const {body, rank, browser} = rows[i];
    const input = join(pair.folder, body.digest + '.wasm');
    const module = readRegion(readFileSync(input));
    entries ??= module.entries;
    // The Rust path can import another helper, shifting every function index.
    const owner = body.index - module.imports.length - 3;
    ordinal ??= owner;
    if (ordinal < 0 || ordinal !== owner || (sibling(host) && owner !== body.privateOwner) ||
        !same(entries, module.entries)) throw Error('Different dispatcher rosters');
    const roster = new Set(entries);
    const arm = variants[host] = {profile:{rank, namedPublicMsPerGuestSecond:browser,
      namedPublicShare:browser/pair.total, threadMsPerGuestSecond:pair.total},
      totals:{wasmBytes:0, instructionBytes:0, codeBytes:0}};
    const dir = join(out, host);
    let publicEntries;
    for (const {target, wasm} of bodies(module, body)) {
      const isPublic = target === body;
      const path = isPublic ? dir : join(dir, 'private');
      await machineChrome(input, target.index, path, {noInline});
      const {evidence, text} = readSelection(pair, target, path);
      const {instructionBytes, codeBytes, jsVersion} = evidence;
      version ??= jsVersion;
      if (!version || jsVersion !== version || evidence.noInline !== noInline)
        throw Error('Changed TurboFan settings');
      const {counts, compared} = allocation(text, roster);
      arm[isPublic ? 'public' : 'private'] = {wasm, instructionBytes, codeBytes, ...counts};
      arm.totals.wasmBytes += wasm.bytes;
      arm.totals.instructionBytes += instructionBytes;
      arm.totals.codeBytes += codeBytes;
      if (isPublic) publicEntries = compared;
      else arm.sharedDispatchComparisons = compared.intersection(publicEntries).size;
    }
  }
  return {scene:pairs[0].scene, noInline, compiler:'TurboFan', stage:'after register allocation',
    gameplayTier:null, variants,
    limits:[
      'Independent static compilations include all arms. Summed sizes include any duplicated code.',
      'Named CPU samples exclude separate private leaves. They cannot attribute time to cold paths or tiers.',
      'Scheduled stack moves and slots do not give final spills, frame bytes or dynamic execution counts.',
      'State offsets and installed-entry comparisons are proxies. Repeated constants do not prove inlining.'
    ]};
}

async function main([native, profiles, scene, out, ...options]) {
  const hosts = options.find(s => s.startsWith('--hosts='));
  const noInline = options.includes('--no-inline');
  const selected = hosts ? hosts.slice(8).split(',') : [...passes.keys()];
  if (!out || !/^[A-E]$/.test(scene) || options.length !== Number(noInline) + Number(Boolean(hosts)) ||
      selected.some(host => !passes.has(host))) throw Error('Invalid options');
  const pairs = selected.map(host => paired(native, profiles, scene, host));
  for (const pair of pairs) verifyBrowserBuild(pair.source);
  return study(pairs, out, noInline);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2))));
  } catch {
    console.error('Private fallback comparison failed. Expected NATIVE_DIR PROFILES_DIR SCENE NEW_OUT ' +
      '[--no-inline] [--hosts=browser,bridge,merged,split,direct]');
    process.exitCode = 1;
  }
}
