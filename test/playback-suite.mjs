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
  const [split, audio] = settings.get(arm);
  const env = Object.fromEntries(Object.entries(parent).filter(([key]) => !key.startsWith('BENCH_')));
  return {...env, GAMECUBE_DISC:disc, GAMECUBE_STATE:state, BENCH_PROFILE:'guest', BENCH_TRACE:'1',
    BENCH_HOLD_A:'1', BENCH_PICTURES:'1', BENCH_CONTROL:'sync-idle', BENCH_VARIANT:'region-fe',
    BENCH_REGIONS:'on', BENCH_DISPLAY:'1', BENCH_QUEUE:'bounded', BENCH_SPLIT:split, BENCH_AUDIO_START:audio};
}

function snapshot(path) {
  const s = statSync(path, {bigint:true});
  if (!s.isFile()) throw Error('Expected a regular file');
  return [s.dev, s.ino, s.size, s.mtimeNs].join('/');
}

function frozenBuild() {
  const host = 'libretro-build/host-regions/';
  const digest = createHash('sha256').update(verifyProbeSet(['region-fe']));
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

function launchSuite(out, inputs) {
  const build = frozenBuild();
  const sources = fixtures(inputs);
  mkdirSync(out, {mode:0o700});
  const digests = {};
  const results = compareSuite((scene, arm) => {
    function verify() {
      if (frozenBuild() !== build) throw Error('Playback build changed');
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
  });
  writeFileSync(join(out, 'suite.json'), JSON.stringify({build, digests}), {flag:'wx', mode:0o600});
  return results;
}

export function checkSuite(out) {
  const {build, digests} = JSON.parse(readFileSync(join(out, 'suite.json')));
  if (!/^[0-9a-f]{64}$/.test(build)) throw Error('Missing playback build identity');
  return compareSuite((scene, arm) => {
    const file = scene + '-' + arm + '.json';
    const bytes = readFileSync(join(out, file));
    if (createHash('sha256').update(bytes).digest('hex') !== digests[file])
      throw Error('Playback report changed');
    return JSON.parse(bytes);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, out, inputs, ...extra] = process.argv.slice(2);
  if (!out || extra.length || !(cmd === 'run' && inputs || cmd === 'check' && !inputs))
    throw Error('Use run <new-output-dir> <input-dir> or check <output-dir>');
  const results = cmd === 'run' ? launchSuite(out, inputs) : checkSuite(out);
  console.log(JSON.stringify(results));
}
