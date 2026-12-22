// SPDX-License-Identifier: GPL-2.0-or-later
// Local Linux diagnostic. Exercise the original continuation worker and
// the counter build in fresh processes. No timing ratios come from here.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {emulatorDemoRoutes} from '../../scripts/serve-emulatorjs.mjs';
import {hostComparison} from '../compare-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {fixtures, playbackEnv, snapshot} from '../playback-suite.mjs';
import {profileTrials} from '../desktop/region-profile.mjs';
import {trafficReport} from './metrics.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const save = (path, data) => writeFileSync(path, data, {flag:'wx', mode:0o600});

export function trafficTrials(cpus) {
  return profileTrials(cpus).filter(t => t.target === 'emulatorjs-worker').map(({sampled, ...t}) =>
    ({...t, gpr:Boolean(sampled), file:t.file.replace('-sample-', '-gpr-')}));
}

function build() {
  const host = 'libretro-build/host-regions/';
  const files = [...emulatorDemoRoutes()].sort(([a], [b]) => a.localeCompare(b));
  const manifest = 'emulatorjs-build/guest/digests.json';
  files.push([manifest, manifest]);
  for (const name of ['files.json', ...JSON.parse(readFileSync(host + 'files.json'))])
    files.push([host + name, host + name]);
  for (const dir of ['scripts','test']) {
    for (const name of readdirSync(dir, {recursive:true}).sort())
      if (/\.(m?js|html)$/.test(name) && !name.endsWith('.test.mjs')) files.push([join(dir, name), join(dir, name)]);
  }
  return hash(JSON.stringify(files.map(([label, path]) => [label, hash(readFileSync(path))])));
}

function checkPlan(plans, scene, row) {
  const plan = row.preparation.prepared.planDigest;
  if (!digest(plan) || (plans.has(scene) && plans.get(scene) !== plan))
    throw Error('Different GPR region membership on ' + scene);
  plans.set(scene, plan);
}

function run(out, inputs, cpus) {
  const trials = trafficTrials(cpus);
  const sources = fixtures(inputs);
  const identity = () => hash(JSON.stringify([...sources.values()].map(source => source().map(snapshot))));
  const manifest = {cpus, inputs:identity(), build:build(), reports:[]};
  const plans = new Map();
  mkdirSync(out, {mode:0o700});
  for (const {scene, target, file, gpr} of trials) {
    const env = {...playbackEnv(process.env, 'continue', ...sources.get(scene)()),
      BENCH_SCHEDULER:'1', BENCH_REFILL:'normal', BENCH_GPR_PLAN:'1'};
    if (gpr) env.BENCH_VARIANT = 'region-gpr';
    const bytes = execFileSync('taskset', ['-c', cpus, process.execPath, 'test/benchmark.mjs', target],
      {env, timeout:600000, stdio:['ignore','pipe','inherit']});
    if (manifest.inputs !== identity() || manifest.build !== build()) throw Error('Replay inputs or build changed');
    const result = JSON.parse(bytes);
    const data = JSON.stringify({file, inputs:manifest.inputs, build:manifest.build, result});
    save(join(out, file), data);
    checkPlan(plans, scene, result);
    manifest.reports.push([file, hash(data)]);
    console.error(manifest.reports.length + '/' + trials.length, file);
  }
  save(join(out, 'suite.json'), JSON.stringify(manifest));
  return checkCampaign(out);
}

export function checkCampaign(out) {
  const {cpus, inputs, build, reports} = JSON.parse(readFileSync(join(out, 'suite.json')));
  const trials = trafficTrials(cpus);
  if (!digest(inputs) || !digest(build) || !Array.isArray(reports) || reports.length !== trials.length ||
      readdirSync(out).length !== reports.length + 1) throw Error('Incomplete GPR campaign');
  // Different emitted byte lengths are expected. Require byte-for-byte
  // plan sizes on repeats within an arm and identical membership across arms.
  const control = hostComparison(), diagnostic = hostComparison();
  const seen = new Set(), plans = new Map(), results = [];
  let browser;
  for (let i = 0; i < trials.length; i += 2) {
    let plain, probe;
    const {scene, pass} = trials[i];
    for (const [j, trial] of trials.slice(i, i + 2).entries()) {
      const [file, expected] = reports[i + j];
      if (file !== trial.file) throw Error('Different GPR replay order');
      const bytes = readFileSync(join(out, file));
      if (hash(bytes) !== expected) throw Error('Changed GPR report');
      const record = JSON.parse(bytes);
      const row = record.result;
      const fingerprint = hash(JSON.stringify(row));
      browser ??= row.browser;
      if (record.build !== build || record.inputs !== inputs || record.file !== file ||
          row.browser !== browser || seen.has(fingerprint)) throw Error('GPR report identity mismatch');
      seen.add(fingerprint);
      if (trial.gpr) {
        diagnostic(trial, row, {gpr:true});
        probe = row;
      } else {
        control(trial, row);
        plain = row;
      }
      checkPlan(plans, scene, row);
    }
    compareGuest(plain.guest, probe.guest);
    const a = plain.preparation.prepared, b = probe.preparation.prepared;
    if (['total','modules','entries','deferred'].some(k => a[k] !== b[k]) || b.codeBytes <= a.codeBytes)
      throw Error('Different GPR plan or missing instrumentation');
    results.push({scene, pass, modules:a.modules, mapped:a.entries, extraBytes:b.codeBytes - a.codeBytes,
      ...trafficReport(probe.guest.regions.gpr, probe.guest.fields)});
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, out, ...args] = process.argv.slice(2);
  if (cmd === 'run' && out && args.length === 2) console.log(JSON.stringify(run(out, ...args)));
  else if (cmd === 'check' && out && !args.length) console.log(JSON.stringify(checkCampaign(out)));
  else throw Error('Use run OUT INPUTS FOUR_CPUS or check OUT');
}
