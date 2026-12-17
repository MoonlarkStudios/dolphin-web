// SPDX-License-Identifier: GPL-2.0-or-later
// Local Linux runner. Use taskset on this parent so each browser inherits
// the same affinity. The caller supplies private aliases A.iso/A.sav … E.iso/E.sav.
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync,
  statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {verifyProbeSet} from '../scripts/browser-engine.mjs';
import {compareSuite, settings} from './compare-playback.mjs';
import {compilerPairs, compilerProbes, compilerComparison} from './compare-msr.mjs';

export function playbackEnv(parent, arm, disc, state, diagnostic = false) {
  const config = settings.get(arm);
  const compiler = compilerProbes.get(arm);
  if ((!compiler && (!config || diagnostic)) || (['returns','unmatched'].includes(arm) && !diagnostic))
    throw Error('Unknown playback arm or missing diagnostic mode');
  const [split, audio, variant] = config ?? [];
  const env = Object.fromEntries(Object.entries(parent).filter(([key]) => !key.startsWith('BENCH_')));
  return {...env, GAMECUBE_DISC:disc, GAMECUBE_STATE:state, BENCH_PROFILE:'guest', BENCH_TRACE:'1',
    BENCH_HOLD_A:'1', BENCH_PICTURES:'1', BENCH_CONTROL:'sync-idle', BENCH_VARIANT:compiler ?? variant,
    BENCH_REGIONS:diagnostic ? 'diagnostic' : 'on',
    ...(config && {BENCH_DISPLAY:'1', BENCH_QUEUE:'bounded', BENCH_SPLIT:split, BENCH_AUDIO_START:audio})};
}

export function snapshot(path) {
  const s = statSync(path, {bigint:true});
  if (!s.isFile()) throw Error('Expected a regular file');
  return [s.dev, s.ino, s.size, s.mtimeNs].join('/');
}

export function frozenBuild(variant) {
  const host = 'libretro-build/host-regions/';
  const probes = compilerPairs.get(variant)?.map(arm => compilerProbes.get(arm)) ?? [variant];
  if (variant === 'region-unmatched') probes.push('region-xer');
  const digest = createHash('sha256').update(verifyProbeSet(probes));
  for (const file of ['files.json', ...JSON.parse(readFileSync(host + 'files.json'))])
    digest.update(readFileSync(host + file));
  for (const dir of ['test', 'scripts', 'demo']) {
    for (const file of readdirSync(dir, {recursive:true}).sort()) {
      if (/\.(m?js|html)$/.test(file)) digest.update(file).update(readFileSync(join(dir, file)));
    }
  }
  return digest.digest('hex');
}

function identity(path) {
  const fd = openSync(path, 'r');
  try {
    const header = Buffer.alloc(6);
    if (readSync(fd, header) !== header.length) throw Error('Incomplete playback input');
    return header.toString('hex');
  } finally {
    closeSync(fd);
  }
}

export function fixtures(inputs) {
  const sources = new Map();
  const games = new Set();
  for (const scene of 'ABCDE') {
    const paths = ['iso','sav'].map(ext => realpathSync(join(inputs, scene + '.' + ext)));
    const identities = paths.map(snapshot);
    const key = identity(paths[0]);
    if (key !== identity(paths[1])) throw Error('Mismatched disc and checkpoint for ' + scene);
    if (games.has(key)) throw Error('Expected five distinct game checkpoints');
    games.add(key);
    sources.set(scene, () => {
      if (paths.some((path, i) => snapshot(path) !== identities[i]))
        throw Error('Playback inputs changed');
      return paths;
    });
  }
  return sources;
}

function compare(read, manifest, comparison) {
  if (!compilerPairs.has(manifest.variant)) return compareSuite(read, manifest.variant);
  return (comparison ?? compilerComparison(manifest.variant))(read, manifest);
}

function launchSuite(out, inputs, variant, schedule) {
  const sources = fixtures(inputs);
  const manifest = {variant, build:frozenBuild(variant)};
  if (schedule) {
    // Match local file identity across independent processes, without storing paths.
    const snapshots = [...sources.values()].map(verify => verify().map(snapshot));
    manifest.inputs = createHash('sha256').update(JSON.stringify(snapshots)).digest('hex');
    Object.assign(manifest, schedule);
  }
  mkdirSync(out, {mode:0o700});
  const digests = {};
  const results = compare((scene, arm, suffix = '', cpus) => {
    function verify() {
      if (frozenBuild(variant) !== manifest.build) throw Error('Playback build changed');
      return sources.get(scene)();
    }
    const env = playbackEnv(process.env, arm, ...verify(), manifest.order === 'diagnostic');
    const command = [process.execPath, 'test/benchmark.mjs','direct'];
    if (cpus) {
      env.BENCH_SCHEDULER = '1';
      command.unshift('taskset', '-c', cpus);
    }
    const child = spawnSync(command[0], command.slice(1),
      {env, encoding:'utf8', stdio:['ignore','pipe','inherit'], timeout:600000});
    if (child.error || child.status !== 0) throw Error('Playback failed for ' + scene + ' ' + arm);
    verify();
    const file = scene + '-' + arm + suffix + '.json';
    digests[file] = createHash('sha256').update(child.stdout).digest('hex');
    writeFileSync(join(out, file), child.stdout, {flag:'wx', mode:0o600});
    return JSON.parse(child.stdout);
  }, manifest);
  writeFileSync(join(out, 'suite.json'), JSON.stringify({...manifest, digests}), {flag:'wx', mode:0o600});
  return results;
}

function readManifest(out) {
  const manifest = JSON.parse(readFileSync(join(out, 'suite.json')));
  const {variant, build, digests, inputs} = manifest;
  if (compilerPairs.has(variant) &&
      (Object.keys(manifest).length !== (manifest.order === 'scheduler' || attribution.has(variant) ? 7 : 6) ||
        typeof inputs !== 'string' || !/^[0-9a-f]{64}$/.test(inputs)))
    throw Error('Invalid compiler manifest');
  if (typeof build !== 'string' || !/^[0-9a-f]{64}$/.test(build))
    throw Error('Missing playback build identity');
  if (!digests || typeof digests !== 'object' || Array.isArray(digests))
    throw Error('Missing playback report digests');
  return manifest;
}

export function checkSuite(out, manifest = readManifest(out), comparison) {
  const {digests} = manifest;
  // The runner appends one nonnumeric filename after each successful launch.
  // Check the recorded sequence before comparing results in the claimed order.
  const recorded = Object.keys(digests);
  let index = 0;
  if (manifest.affinity && new Set(Object.values(digests)).size !== recorded.length)
    throw Error('Reused scheduler report');
  const results = compare((scene, arm, suffix = '') => {
    const file = scene + '-' + arm + suffix + '.json';
    if (!Object.hasOwn(digests, file)) throw Error('Missing playback report digest');
    if (compilerPairs.has(manifest.variant) && file !== recorded[index++])
      throw Error('Compiler report order differs from the declared pass');
    const bytes = readFileSync(join(out, file));
    if (createHash('sha256').update(bytes).digest('hex') !== digests[file])
      throw Error('Playback report changed');
    return JSON.parse(bytes);
  }, manifest, comparison);
  if (recorded.length !== results.length) throw Error('Unexpected playback report');
  return results;
}

export function checkMsr(...dirs) {
  if (![2,3].includes(dirs.length)) throw Error('Expected two timing passes and optional diagnostics');
  return checkCompiler(dirs, 'region-msr', ['forward','reverse','diagnostic']);
}

export function checkXer(...dirs) {
  if (dirs.length !== 2) throw Error('Expected XER scheduler and diagnostic campaigns');
  return checkCompiler(dirs, 'region-xer', ['scheduler','diagnostic']);
}

export function checkRfi(...dirs) {
  if (dirs.length !== 2) throw Error('Expected RFI scheduler and diagnostic campaigns');
  return checkCompiler(dirs, 'region-rfi', ['scheduler','diagnostic']);
}

export function checkReturnCampaigns(...dirs) {
  if (dirs.length !== 2) throw Error('Expected return scheduler and diagnostic campaigns');
  return checkCompiler(dirs, 'region-returns', ['scheduler','diagnostic']);
}

const attribution = new Set(['region-returns','region-unmatched']);

export function checkUnmatched(...dirs) {
  if (dirs.length !== 2) throw Error('Expected unmatched scheduler and diagnostic campaigns');
  return checkCompiler(dirs, 'region-unmatched', ['scheduler','diagnostic']);
}

function checkCompiler(dirs, variant, orders) {
  const manifests = dirs.map(readManifest);
  const comparison = compilerComparison(variant);
  const seen = new Set();
  return manifests.flatMap((manifest, i) => {
    if (manifest.variant !== variant || manifest.order !== orders[i] ||
        manifest.build !== manifests[0].build || manifest.inputs !== manifests[0].inputs ||
        (attribution.has(variant) && JSON.stringify(manifest.affinity) !== JSON.stringify(manifests[0].affinity)))
      throw Error('Mismatched compiler campaigns');
    const rows = checkSuite(dirs[i], manifest, comparison);
    for (const digest of Object.values(manifest.digests)) {
      if (seen.has(digest)) throw Error('Reused compiler report');
      seen.add(digest);
    }
    return rows;
  });
}

function main([cmd, ...args]) {
  const [out, inputs, scenes] = args;
  if (cmd === 'check-msr') return checkMsr(...args);
  if (cmd === 'check-xer') return checkXer(...args);
  if (cmd === 'check-rfi') return checkRfi(...args);
  if (cmd === 'check-returns') return checkReturnCampaigns(...args);
  if (cmd === 'check-unmatched') return checkUnmatched(...args);
  if (cmd === 'check' && args.length === 1) return checkSuite(out);
  if (args.length === 2) {
    if (cmd === 'run') return launchSuite(out, inputs, 'region-fe');
    if (cmd === 'run-audio') return launchSuite(out, inputs, 'region-audio');
    if (cmd === 'run-msr' || cmd === 'run-msr-reverse')
      return launchSuite(out, inputs, 'region-msr', {order:cmd === 'run-msr' ? 'forward' : 'reverse', scenes:'ABCDE'});
  }
  if (cmd === 'run-msr-diagnostic' && args.length === 3 && ['D','ABCDE'].includes(scenes))
    return launchSuite(out, inputs, 'region-msr', {order:'diagnostic', scenes});
  if (['run-xer-diagnostic','run-rfi-diagnostic'].includes(cmd) && args.length === 3 && scenes === 'D')
    return launchSuite(out, inputs, cmd === 'run-rfi-diagnostic' ? 'region-rfi' : 'region-xer',
      {order:'diagnostic', scenes});
  for (const variant of attribution) {
    const run = variant.replace('region-', 'run-');
    if ([run, run + '-diagnostic'].includes(cmd) && args.length === 4)
      return launchSuite(out, inputs, variant,
        {order:cmd === run ? 'scheduler' : 'diagnostic', scenes:'ABCDE', affinity:args.slice(2)});
  }
  const scheduled = new Map([['run-scheduler','region-msr'], ['run-xer','region-xer'], ['run-rfi','region-rfi']]);
  if (scheduled.has(cmd) && args.length === 4)
    return launchSuite(out, inputs, scheduled.get(cmd), {order:'scheduler', scenes:'ABCDE', affinity:args.slice(2)});
  throw Error('Use run|run-audio|run-msr|run-msr-reverse OUT INPUTS, run-msr-diagnostic OUT INPUTS D|ABCDE, ' +
    'run-xer-diagnostic|run-rfi-diagnostic OUT INPUTS D, ' +
    'run-scheduler|run-xer|run-rfi|run-returns[-diagnostic]|run-unmatched[-diagnostic] OUT INPUTS TWO_CPUS FOUR_CPUS, ' +
    'check OUT, check-msr FORWARD REVERSE [DIAGNOSTIC] or check-xer|check-rfi|check-returns|check-unmatched SCHEDULE DIAGNOSTIC');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(main(process.argv.slice(2))));
