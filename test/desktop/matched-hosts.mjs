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
import {hostComparison, hostTrials} from '../compare-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {fixtures, playbackEnv, snapshot} from '../playback-suite.mjs';
import {desktopProfile, desktopResult} from './metrics.mjs';
import {desktopSession, executable} from './session.mjs';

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
  if (selected.length !== 4 || !Array.isArray(siblings) || siblings.length !== 4 || selected.some((cpu, i) => {
    const group = cpus(siblings[i]);
    return !group.includes(cpu) || selected.some(other => other !== cpu && group.includes(other));
  })) throw Error('Expected four distinct physical cores');
}

function topology(mask) {
  const siblings = cpus(mask).map(n => readFileSync(
    '/sys/devices/system/cpu/cpu' + n + '/topology/thread_siblings_list', 'utf8').trim());
  checkCores(mask, siblings);
  return siblings;
}

// Check the actual Dolphin CPU thread during the trial. A launch mask
// alone cannot attest to affinity once the emulator has started.
async function nativeReplay(env, mask) {
  const session = desktopSession(env, false, true);
  let timer;
  try {
    const child = spawn('taskset', ['-c', mask, executable, ...session.args],
      {env:{...env, DOLPHIN_DESKTOP_REPLAY:'1'}, stdio:['ignore','pipe','inherit'],
        timeout:90000, killSignal:'SIGKILL'});
    const task = '/proc/' + child.pid + '/task';
    let stdout = '', tid, polls = 0, error;
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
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
    if (code !== 0)
      throw Error(`Native Dolphin stopped (exit ${code}, signal ${signal}, ${polls} affinity samples)`);
    if (polls < 4) throw Error(`Insufficient native CPU affinity samples (${polls} of 4)`);
    return {target:'desktop', cpusAllowedList:mask, polls, data:desktopProfile(stdout)};
  } finally {
    clearInterval(timer);
    session.close();
  }
}

function workerReplay(paths, mask) {
  const env = {...playbackEnv(process.env, 'continue', ...paths), BENCH_SCHEDULER:'1', BENCH_REFILL:'normal'};
  return JSON.parse(execFileSync('taskset', ['-c', mask, process.execPath, 'test/benchmark.mjs', worker],
    {env, timeout:600000, stdio:['ignore','pipe','inherit']}));
}

function verifyBuild() {
  execFileSync('python3', ['-B', 'test/desktop/build.py', '--verify'], {timeout:15000});
  const files = [...emulatorDemoRoutes()].sort(([a], [b]) => a.localeCompare(b));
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

async function run(out, inputs, affinity) {
  const trials = pairedTrials(affinity);
  const sources = fixtures(inputs);
  const identity = () => hash(JSON.stringify([...sources.values()].map(source => source().map(snapshot))));
  const manifest = {affinity, siblings:topology(affinity[1]), inputs:identity(), build:verifyBuild(), reports:[]};
  mkdirSync(out, {mode:0o700});
  for (const {scene, target, cpus:mask, file} of trials) {
    const paths = sources.get(scene)();
    const result = target === worker ? workerReplay(paths, mask) :
      await nativeReplay({...process.env, GAMECUBE_DISC:paths[0], GAMECUBE_STATE:paths[1]}, mask);
    if (identity() !== manifest.inputs || verifyBuild() !== manifest.build)
      throw Error('Native or worker inputs changed');
    const bytes = JSON.stringify({inputs:manifest.inputs, build:manifest.build, file, result});
    save(join(out, file), bytes);
    manifest.reports.push([file, hash(bytes)]);
    console.error(manifest.reports.length + '/' + trials.length, file);
  }
  save(join(out, 'suite.json'), JSON.stringify(manifest));
  return checkPairs(out);
}

// The asynchronous video thread can complete one native swap on either
// side of a sample boundary. Count actual duplicate callbacks, including
// the normal half-rate cadence. Never infer a cadence from observed speed.
function nativeGuest({target, cpusAllowedList, polls, data}, trial) {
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
  const {affinity, siblings, inputs, build, reports} = JSON.parse(readFileSync(join(out, 'suite.json')));
  const trials = pairedTrials(affinity);
  checkCores(affinity[1], siblings);
  if (!digest(inputs) || !digest(build) || !Array.isArray(reports) || reports.length !== trials.length ||
      new Set(reports.map(r => r[1])).size !== trials.length || readdirSync(out).length !== trials.length + 1)
    throw Error('Missing, extra or reused native/worker reports');
  const compare = hostComparison(), results = [];
  let adapter;
  const captures = new Set();
  for (let i = 0; i < trials.length; i += 2) {
    let desktop, browser;
    const {scene, cpus, cadence, pass} = trials[i];
    for (const j of [i, i + 1]) {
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
        compare(trial, row);
        browser = row.guest;
        const {all} = browser.thread;
        if (browser.dispatch !== 30 || all.cpuMs > all.wallMs + 1 ||
            browser.periods.some(p => !Number.isSafeInteger(p.slowFields) || p.slowFields < 0 || p.slowFields > 240) ||
            browser.slowFields !== browser.periods.reduce((n,p) => n + p.slowFields, 0))
          throw Error('Invalid mode 30 CPU or field timing');
      } else {
        desktop = nativeGuest(row, trial);
        adapter ??= row.data.adapter;
        if (adapter !== row.data.adapter) throw Error('Changed desktop Vulkan adapter');
      }
    }
    compareGuest(desktop, browser);
    const native = summary(desktop, desktop.cpuMs, desktop.presents);
    const emulatorjs = summary(browser, browser.thread.all.cpuMs, browser.fields);
    results.push({scene, cpus, cadence, pass, first:trials[i].target, native, emulatorjs,
      cpuRatio:emulatorjs.cpuMsPerGuestSecond / native.cpuMsPerGuestSecond});
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, out, ...args] = process.argv.slice(2);
  if (cmd === 'run' && out && args.length === 3)
    console.log(JSON.stringify(await run(out, args[0], args.slice(1))));
  else if (cmd === 'check' && out && !args.length)
    console.log(JSON.stringify(checkPairs(out)));
  else throw Error('Use run OUT INPUTS TWO_CPUS FOUR_CPUS or check OUT');
}
