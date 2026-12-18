// SPDX-License-Identifier: GPL-2.0-or-later
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {emulatorDemoRoutes} from '../scripts/serve-emulatorjs.mjs';
import {hostComparison, hostTrials, refillTrials} from './compare-hosts.mjs';
import {fixtures, frozenBuild, playbackEnv, snapshot} from './playback-suite.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const save = (file, data) => writeFileSync(file, data, {flag:'wx', mode:0o600});

function build() {
  const worker = [...emulatorDemoRoutes()].sort(([a],[b]) => a.localeCompare(b))
    .map(([route, path]) => [route, hash(readFileSync(path))]);
  return hash(JSON.stringify([frozenBuild('region-continue'), worker,
    hash(readFileSync('emulatorjs-build/guest/digests.json'))]));
}

// Persist only relative trial labels, hashes and aggregated results. Keep
// each private output directory separate, including failed attempts.
function run(out, folder, affinity, schedule) {
  const trials = schedule(affinity);
  const sources = fixtures(folder);
  const inputs = hash(JSON.stringify([...sources.values()].map(verify => verify().map(snapshot))));
  const manifest = {affinity, inputs, build:build(), reports:[]};
  mkdirSync(out, {mode:0o700});
  for (const trial of trials) {
    const {scene, target, arm, cpus, file} = trial;
    const source = sources.get(scene);
    const env = {...playbackEnv(process.env, arm, ...source()), BENCH_SCHEDULER:'1'};
    if (trial.refill) env.BENCH_REFILL = trial.refill;
    const child = spawnSync('taskset', ['-c', cpus, process.execPath, 'test/benchmark.mjs',target],
      {env, stdio:['ignore','pipe','inherit'], timeout:600000});
    if (child.error || child.status !== 0) throw Error('Playback failed for ' + file, {cause:child.error});
    save(join(out, file), child.stdout);
    source();
    if (build() !== manifest.build) throw Error('Host build changed');
    manifest.reports.push([file, hash(child.stdout)]);
    console.error(manifest.reports.length + '/' + trials.length, file);
  }
  // Do not stop sampling on an unfavorable result. Publish a comparison
  // only if the complete, pre-selected matrix passes the offline checks.
  save(join(out, 'suite.json'), JSON.stringify(manifest));
  return checkHosts(out, schedule);
}

export function checkHosts(out, schedule = hostTrials) {
  const {affinity, inputs, build, reports} = JSON.parse(readFileSync(join(out, 'suite.json')));
  const trials = schedule(affinity);
  if (!digest(inputs) || !digest(build) || !Array.isArray(reports) || reports.length !== trials.length ||
      readdirSync(out).length !== trials.length + 1 || new Set(reports.map(r => r[1])).size !== trials.length)
    throw Error('Missing, additional or reused host reports');
  const compare = hostComparison();
  return trials.map((trial, i) => {
    const [file, expected] = reports[i];
    if (file !== trial.file) throw Error('Incorrect host replay order');
    const bytes = readFileSync(join(out, file));
    if (hash(bytes) !== expected) throw Error('Host report changed');
    return compare(trial, JSON.parse(bytes));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, out, ...args] = process.argv.slice(2);
  const schedule = cmd?.endsWith('-refill') ? refillTrials : hostTrials;
  if (['check', 'check-refill'].includes(cmd) && out && !args.length)
    console.log(JSON.stringify(checkHosts(out, schedule)));
  else if (['run', 'run-refill'].includes(cmd) && out && args.length === 3)
    console.log(JSON.stringify(run(out, args[0], args.slice(1), schedule)));
  else throw Error('Use run[-refill] OUT INPUTS TWO_CPUS FOUR_CPUS or check[-refill] OUT');
}
