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

export function playbackEnv(parent, arm, disc, state) {
  const config = settings.get(arm);
  if (!config) throw Error('Unknown playback arm');
  const [split, audio, variant] = config;
  const env = Object.fromEntries(Object.entries(parent).filter(([key]) => !key.startsWith('BENCH_')));
  return {...env, GAMECUBE_DISC:disc, GAMECUBE_STATE:state, BENCH_PROFILE:'guest', BENCH_TRACE:'1',
    BENCH_HOLD_A:'1', BENCH_PICTURES:'1', BENCH_CONTROL:'sync-idle', BENCH_VARIANT:variant,
    BENCH_REGIONS:'on', BENCH_DISPLAY:'1', BENCH_QUEUE:'bounded', BENCH_SPLIT:split, BENCH_AUDIO_START:audio};
}

function snapshot(path) {
  const s = statSync(path, {bigint:true});
  if (!s.isFile()) throw Error('Expected a regular file');
  return [s.dev, s.ino, s.size, s.mtimeNs].join('/');
}

function frozenBuild(variant) {
  const host = 'libretro-build/host-regions/';
  const digest = createHash('sha256').update(verifyProbeSet([variant]));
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

function launchSuite(out, inputs, variant) {
  const build = frozenBuild(variant);
  const sources = fixtures(inputs);
  mkdirSync(out, {mode:0o700});
  const digests = {};
  const results = compareSuite((scene, arm) => {
    function verify() {
      if (frozenBuild(variant) !== build) throw Error('Playback build changed');
      return sources.get(scene)();
    }
    const env = playbackEnv(process.env, arm, ...verify());
    const child = spawnSync(process.execPath, ['test/benchmark.mjs','direct'],
      {env, encoding:'utf8', stdio:['ignore','pipe','inherit'], timeout:600000});
    if (child.error || child.status !== 0) throw Error('Playback failed for ' + scene + ' ' + arm);
    verify();
    const file = scene + '-' + arm + '.json';
    digests[file] = createHash('sha256').update(child.stdout).digest('hex');
    writeFileSync(join(out, file), child.stdout, {flag:'wx', mode:0o600});
    return JSON.parse(child.stdout);
  }, variant);
  writeFileSync(join(out, 'suite.json'), JSON.stringify({variant, build, digests}), {flag:'wx', mode:0o600});
  return results;
}

export function checkSuite(out) {
  // Earlier playback manifests predate the audio probe and always used region-fe.
  const {variant = 'region-fe', build, digests} = JSON.parse(readFileSync(join(out, 'suite.json')));
  if (typeof build !== 'string' || !/^[0-9a-f]{64}$/.test(build))
    throw Error('Missing playback build identity');
  if (!digests || typeof digests !== 'object' || Array.isArray(digests))
    throw Error('Missing playback report digests');
  const results = compareSuite((scene, arm) => {
    const file = scene + '-' + arm + '.json';
    if (!Object.hasOwn(digests, file)) throw Error('Missing playback report digest');
    const bytes = readFileSync(join(out, file));
    if (createHash('sha256').update(bytes).digest('hex') !== digests[file])
      throw Error('Playback report changed');
    return JSON.parse(bytes);
  }, variant);
  if (Object.keys(digests).length !== results.length) throw Error('Unexpected playback report');
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, out, inputs, ...extra] = process.argv.slice(2);
  const variant = cmd === 'run' ? 'region-fe' : cmd === 'run-audio' ? 'region-audio' : null;
  if (!out || extra.length || !(variant && inputs || cmd === 'check' && inputs === undefined))
    throw Error('Use run|run-audio <new-output-dir> <input-dir> or check <output-dir>');
  const results = variant ? launchSuite(out, inputs, variant) : checkSuite(out);
  console.log(JSON.stringify(results));
}
