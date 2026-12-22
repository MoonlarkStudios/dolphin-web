// SPDX-License-Identifier: GPL-2.0-or-later
// Linux paced comparison. Only alias names, digests and measurements leave
// the individual processes. Keep the output directory private.
import {execFileSync, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {emulatorDemoRoutes} from '../../scripts/serve-emulatorjs.mjs';
import {withMeasurement} from '../measurement.mjs';
import {hostComparison, hostTrials} from '../compare-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {fixtures, playbackEnv, snapshot} from '../playback-suite.mjs';
import {desktopProfile, desktopResult} from './metrics.mjs';
import {desktopSession, executable} from './session.mjs';
import {profileTrials, regionProfile} from './region-profile.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const save = (path, bytes) => writeFileSync(path, bytes, {flag:'wx', mode:0o600});
const worker = 'emulatorjs-worker';

// Preserve the five-scene host order and closing D pass. Reverse the
// players at the other mask, then reverse the entire closing stress block.
export function pairedTrials(affinity) {
  return hostTrials(affinity).filter(t => t.target === worker && t.arm === 'continue')
    .flatMap((trial, i) => {
      const native = {...trial, target:'desktop', file:trial.scene + '-desktop' + trial.suffix + '.json'};
      const browser = {...trial, refill:'normal'};
      return i % 2 ? [browser, native] : [native, browser];
    });
}

// hostTrials has already checked canonical masks of 2 and 4 logical CPUs,
// nested in that order. Retain the sibling lists to recheck physical cores.
function cpus(mask) {
  if (typeof mask !== 'string' || !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(mask))
    throw Error('Invalid CPU topology');
  return mask.split(',').flatMap(part => {
    const [first, last = first] = part.split('-').map(Number);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
        first < 0 || last < first || last > 65535) throw Error('Invalid CPU topology');
    return Array.from({length:last - first + 1}, (_, i) => first + i);
  });
}

export function checkCores(mask, siblings) {
  const selected = cpus(mask);
  if (selected.length !== 4 || new Set(selected).size !== 4 ||
      !Array.isArray(siblings) || siblings.length !== 4 || selected.some((cpu, i) => {
    const group = cpus(siblings[i]);
    return !group.includes(cpu) || selected.some(other => other !== cpu && group.includes(other));
  })) throw Error('Expected four distinct physical cores');
}

export function topology(mask) {
  const siblings = cpus(mask).map(n => readFileSync(
    '/sys/devices/system/cpu/cpu' + n + '/topology/thread_siblings_list', 'utf8').trim());
  checkCores(mask, siblings);
  return siblings;
}

// Check the actual Dolphin CPU thread during the trial. A launch mask
// alone cannot attest to affinity once the emulator has started.
export function nativeReplay(env, mask) {
  return replay(env, mask, executable);
}

// A stopped trial has no score. Only this bounded process summary may
// cross the CLI's error filter. Other errors can include private paths.
export class NativeReplayError extends Error {}

// Keep the diagnostic executable out of every timed comparison.
export function nativeProfileReplay(env, mask, output) {
  return replay({...env, DOLPHIN_JIT_PROFILE:output}, mask,
    'test-results/jit64-profile/runtime/dolphin-emu-nogui');
}

async function replay(env, mask, binary) {
  const session = desktopSession(env, false, true);
  let timer;
  try {
    const start = performance.now();
    const child = spawn('taskset', ['-c', mask, binary, ...session.args],
      {env:{...env, DOLPHIN_DESKTOP_REPLAY:'1'}, stdio:['ignore','pipe','inherit'],
        timeout:90000, killSignal:'SIGKILL'});
    const task = '/proc/' + child.pid + '/task';
    let stdout = '', tid, polls = 0, error, reportedAt;
    child.stdout.setEncoding('utf8').on('data', data => {
      stdout += data;
      if (reportedAt === undefined && data.includes('\n') && /^\[desktop-profile\].+\n/m.test(stdout))
        reportedAt = Math.round(performance.now() - start);
    });
    timer = setInterval(() => {
      try {
        for (const id of tid ? [tid] : readdirSync(task)) {
          const status = readFileSync(join(task, id, 'status'), 'utf8');
          if (!/^Name:\s+CPU thread$/m.test(status)) continue;
          if (/^Cpus_allowed_list:\s+(\S+)$/m.exec(status)?.[1] !== mask)
            throw Error('Native CPU affinity changed');
          tid = id;
          ++polls;
          break;
        }
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ESRCH') error = e;
      }
    }, 250);
    const [code, signal] = await once(child, 'close');
    if (error) throw error;
    if (code !== 0) {
      // Distinguish failure before reporting from a possible shutdown
      // hang. Never accept a profile from an unsuccessful process.
      const headers = stdout.split('\n').filter(line => line.startsWith('[desktop-profile]')).length;
      const elapsed = Math.round(performance.now() - start);
      let progress = 'no complete profile';
      if (reportedAt !== undefined) {
        try {
          desktopProfile(stdout);
          progress = 'profile parsed, line received at ' + reportedAt + ' ms';
        } catch {
          progress = 'malformed or repeated profile';
        }
      }
      throw new NativeReplayError(`Native Dolphin stopped (exit ${code}, signal ${signal}, ${polls} affinity samples, ` +
        `${headers} profile headers, ${progress}, ${elapsed} ms elapsed)`);
    }
    if (polls < 4) throw Error(`Insufficient native CPU affinity samples (${polls} of 4)`);
    return {target:'desktop', cpusAllowedList:mask, polls, data:desktopProfile(stdout)};
  } finally {
    clearInterval(timer);
    session.close();
  }
}

function workerReplay(paths, mask, sampled) {
  const env = {...playbackEnv(process.env, 'continue', ...paths), BENCH_SCHEDULER:'1', BENCH_REFILL:'normal'};
  if (sampled) env.BENCH_CPU = '1';
  return JSON.parse(execFileSync('taskset', ['-c', mask, process.execPath, 'test/benchmark.mjs', worker],
    {env, timeout:600000, stdio:['ignore','pipe','inherit']}));
}

export function verifyBuild() {
  execFileSync('python3', ['-B', 'test/desktop/build.py', '--verify'], {timeout:15000});
  const files = [...emulatorDemoRoutes()].sort(([a], [b]) => a.localeCompare(b));
  const host = 'libretro-build/host-regions/';
  for (const name of ['files.json', ...JSON.parse(readFileSync(host + 'files.json'))])
    files.push([host + name, host + name]);
  for (const path of ['emulatorjs-build/guest/digests.json','emulatorjs-build/desktop/digests.json'])
    files.push([path, path]);
  for (const dir of ['scripts','test']) {
    for (const item of readdirSync(dir, {recursive:true}).sort()) {
      const path = join(dir, item);
      if (path.endsWith('.mjs')) files.push([path, path]);
    }
  }
  return hash(JSON.stringify(files.map(([label, path]) => [label, hash(readFileSync(path))])));
}

async function run(out, inputs, affinity, profile) {
  const trials = profile ? profileTrials(affinity[0]) : pairedTrials(affinity);
  const sources = fixtures(inputs);
  const identity = () => hash(JSON.stringify([...sources.values()].map(source => source().map(snapshot))));
  const manifest = {affinity, siblings:topology(affinity.at(-1)), inputs:identity(), build:verifyBuild(), reports:[]};
  mkdirSync(out, {mode:0o700});
  for (const {scene, target, cpus:mask, file, sampled} of trials) {
    const paths = sources.get(scene)();
    const result = target === worker ? workerReplay(paths, mask, sampled) :
      await nativeReplay({...process.env, GAMECUBE_DISC:paths[0], GAMECUBE_STATE:paths[1]}, mask);
    if (identity() !== manifest.inputs || verifyBuild() !== manifest.build)
      throw Error('Native or worker inputs changed');
    const bytes = JSON.stringify({inputs:manifest.inputs, build:manifest.build, file, result});
    save(join(out, file), bytes);
    manifest.reports.push([file, hash(bytes)]);
    console.error(manifest.reports.length + '/' + trials.length, file);
  }
  save(join(out, 'suite.json'), JSON.stringify(manifest));
  return checkCampaign(out, profile);
}

// The asynchronous video thread can complete one native swap on either
// side of a sample boundary. Count actual duplicate callbacks, including
// the normal half-rate cadence. Never infer a cadence from observed speed.
export function nativeGuest({target, cpusAllowedList, polls, data}, trial) {
  if (target !== 'desktop' || cpusAllowedList !== trial.cpus || !Number.isSafeInteger(polls) || polls < 4)
    throw Error('Missing native task affinity');
  const {guest:g} = desktopResult(data, false, true);
  const half = trial.cadence === 'half';
  if (Math.abs(g.presents - g.fields) > 1 || (half && Math.abs(g.newPresents - 720) > 1) ||
      g.periods.some(p => Math.abs(p.ticks - 1945944000) > 81000 || Math.abs(p.presents - 240) > 1 ||
        Math.abs(p.newPresents - (half ? 120 : 240)) > (trial.cadence === 'stress' ? 24 : 1) ||
        p.cpuMs > p.wallMs + 1))
    throw Error('Incomplete native controller clock, CPU or picture cadence');
  return g;
}

function summary(g, cpuMs, presents) {
  return {guestSeconds:g.guestSeconds, wallMs:g.wallMs, guestSecondsPerWallSecond:1000*g.guestSeconds/g.wallMs,
    cpuMs, cpuMsPerGuestSecond:cpuMs/g.guestSeconds, p99Ms:g.fieldP99Ms, slow:g.slowFields,
    fresh:g.newPresents, repeated:presents - g.newPresents};
}

export function checkPairs(out) {
  return checkCampaign(out, false);
}

export function checkProfiles(out) {
  return checkCampaign(out, true);
}

function checkCampaign(out, profile) {
  const {affinity, siblings, inputs, build, reports} = JSON.parse(readFileSync(join(out, 'suite.json')));
  if (profile && (!Array.isArray(affinity) || affinity.length !== 1)) throw Error('Expected one CPU mask');
  const trials = profile ? profileTrials(affinity[0]) : pairedTrials(affinity);
  checkCores(affinity.at(-1), siblings);
  if (!digest(inputs) || !digest(build) || !Array.isArray(reports) || reports.length !== trials.length ||
      new Set(reports.map(r => r[1])).size !== trials.length || readdirSync(out).length !== trials.length + 1)
    throw Error('Missing, extra or reused native/worker reports');
  const compare = hostComparison(), results = [];
  let adapter;
  const captures = new Set();
  const stride = profile ? 3 : 2;
  for (let i = 0; i < trials.length; i += stride) {
    let desktop, browser, attribution;
    const {scene, cpus, cadence, pass} = trials[i];
    for (let j = i; j < i + stride; ++j) {
      const trial = trials[j], [file, expected] = reports[j];
      if (file !== trial.file) throw Error('Different native/worker replay order');
      const bytes = readFileSync(join(out, file));
      if (hash(bytes) !== expected) throw Error('Changed native/worker report');
      const report = JSON.parse(bytes);
      if (report.inputs !== inputs || report.build !== build || report.file !== file)
        throw Error('Native/worker report identity mismatch');
      const row = report.result;
      const fingerprint = hash(JSON.stringify(row));
      if (captures.has(fingerprint)) throw Error('Reused native/worker capture');
      captures.add(fingerprint);
      if (trial.target === worker) {
        compare(trial, row, {sampled:trial.sampled});
        const g = row.guest;
        const {all} = g.thread;
        if (g.dispatch !== 30 || all.cpuMs > all.wallMs + 1 ||
            g.periods.some(p => !Number.isSafeInteger(p.slowFields) || p.slowFields < 0 || p.slowFields > 240) ||
            g.slowFields !== g.periods.reduce((n,p) => n + p.slowFields, 0))
          throw Error('Invalid mode 30 CPU or field timing');
        if (trial.sampled) attribution = regionProfile(g.thread);
        else browser = g;
      } else {
        desktop = nativeGuest(row, trial);
        adapter ??= row.data.adapter;
        if (adapter !== row.data.adapter) throw Error('Changed desktop Vulkan adapter');
      }
    }
    compareGuest(desktop, browser);
    const native = summary(desktop, desktop.cpuMs, desktop.presents);
    const emulatorjs = summary(browser, browser.thread.all.cpuMs, browser.fields);
    results.push({scene, cpus, cadence, pass, first:trials[i].sampled ? 'sample' : trials[i].target,
      native, emulatorjs, ...(profile && {attribution}),
      cpuRatio:emulatorjs.cpuMsPerGuestSecond / native.cpuMsPerGuestSecond});
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, out, ...args] = process.argv.slice(2);
  if (cmd === 'run' && out && args.length === 3)
    console.log(JSON.stringify(await withMeasurement(() => run(out, args[0], args.slice(1)))));
  else if (cmd === 'profile' && out && args.length === 2)
    console.log(JSON.stringify(await withMeasurement(() => run(out, args[0], args.slice(1), true))));
  else if (cmd === 'check-profile' && out && !args.length)
    console.log(JSON.stringify(checkProfiles(out)));
  else if (cmd === 'check' && out && !args.length)
    console.log(JSON.stringify(checkPairs(out)));
  else throw Error('Use run OUT INPUTS TWO_CPUS FOUR_CPUS, check OUT, profile OUT INPUTS FOUR_CPUS or check-profile OUT');
}
