// SPDX-License-Identifier: GPL-2.0-or-later
// Local diagnostic only. DOLPHIN_LINUX_GPU=1 node ... INPUTS FOUR_CPUS SCENE
// benchmark.mjs must opt in to tierOptions and tierSample in the sampled
// continuation worker only. No raw logs, names or profile records are saved.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {hostComparison} from '../compare-hosts.mjs';
import {playbackScenes} from '../compare-playback.mjs';
import {parseCpus} from '../compare-scheduler.mjs';
import {regionProfile} from '../desktop/region-profile.mjs';
import {fixtures, playbackEnv} from '../playback-suite.mjs';
import {collect, fragment, now, PilotError} from './tier-log.mjs';
import {checkpoints, observations} from './tier-window.mjs';

const target = 'emulatorjs-worker';

export function tierOptions(options) {
  if (!process.connected || process.env.BENCH_V8_TIERS !== '1' ||
      process.env.DEBUG !== 'pw:browser' || process.env.DEBUG_FILE ||
      options.chromiumSandbox !== true || options.args.some(s => s.startsWith('--js-flags')))
    throw Error('Expected a private sandboxed tier pilot');
  const flags = '--trace-wasm-compilation-times';
  return {...options, args:[...options.args, '--js-flags=' + flags]};
}

// The parent records only events it has already received when it sends
// this acknowledgment. Pending log messages may arrive later.
export async function beforeRestore() {
  const ack = new Promise((resolve, reject) => process.once('message', message => {
    if (message !== 'recorded') reject(Error('Invalid phase acknowledgment'));
    else resolve();
  }));
  process.send('before-restore');
  await ack;
}

// Use the existing per-field guest-thread weights. Names travel only over
// the private parent IPC pipe. Multiple script owners remain unmapped.
export async function tierSample(sample, page, marks) {
  const scripts = new Map();
  for (const {callFrame:{functionName:name, scriptId}} of sample.profile.nodes) {
    if (!scriptId || scriptId === sample.scriptId || !fragment.test(name)) continue;
    scripts.set(name, scripts.has(name) && scripts.get(name) !== scriptId ? null : scriptId);
  }
  const names = [...scripts.keys()].filter(n => scripts.get(n) !== null);
  if (!process.connected || !names.length || sample.coverage !== undefined)
    throw Error('No unique guest fragment profile');
  const groups = await page.evaluate(() => window.rustTierGroups());
  const times = checkpoints(marks);
  await new Promise((resolve, reject) => process.send({names, groups, times}, e => e ? reject(e) : resolve()));
  return {...sample, coverage:new Map(names.map((name, id) => [name, id]))};
}

async function pilot(inputs, cpus, scene) {
  parseCpus(cpus, 4);
  const cadence = new Map(playbackScenes).get(scene);
  if (!cadence || process.env.DOLPHIN_LINUX_GPU !== '1') throw new PilotError('Invalid pilot configuration');
  const source = fixtures(inputs).get(scene);
  const env = {...playbackEnv(process.env, 'continue', ...source()),
    BENCH_SCHEDULER:'1', BENCH_REFILL:'normal', BENCH_CPU:'1', BENCH_V8_TIERS:'1',
    DEBUG:'pw:browser', DEBUG_COLORS:'0', DEBUG_FILE:'', VERBOSE:''};
  const child = spawn('taskset', ['-c', cpus, process.execPath, 'test/benchmark.mjs', target],
    {env, timeout:600000, stdio:['ignore','pipe','pipe','ipc']});
  const trace = collect();
  let sample, invalid, restore, captured, json = '';
  child.on('message', payload => {
    if (payload === 'before-restore') {
      if (restore || sample) invalid ??= new PilotError('Invalid restore checkpoint');
      restore = now();
      child.send('recorded', error => {
        if (error) invalid ??= new PilotError('Failed restore acknowledgment');
      });
      return;
    }
    if (sample !== undefined || !restore) invalid ??= new PilotError('Unexpected guest profile');
    captured = now();
    sample = payload;
  });
  child.stdout.setEncoding('utf8').on('data', data => {
    if (json.length + data.length > (32 << 20)) invalid ??= new PilotError('Replay report too large');
    else json += data;
  });
  createInterface({input:child.stderr}).on('line', line => {
    if (invalid) return;
    try { trace.line(line); } catch (error) { invalid = error; }
  });
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  source(); // recheck input identity after browser exit
  if (invalid) throw invalid;
  if (status !== 0) throw new PilotError('Sandboxed benchmark failed');
  if (!sample) throw new PilotError('Missing tier sampler hook');
  const row = JSON.parse(json);
  hostComparison()({scene, cadence, cpus, pass:1, target, arm:'continue', refill:'normal'},
    row, {sampled:true});
  if (sample.groups.length !== row.preparation.prepared.modules)
    throw new PilotError('Incomplete installed module evidence');
  const {samples, functions, cpuMs} = regionProfile(row.guest.thread);
  const events = trace.finish(sample.groups);
  const weights = observations(row.guest.thread, sample, events, restore, captured);
  return {scene, browser:row.browser, launch:events.launch,
    gameplay:{samples, functions, cpuMs, ...weights}};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 5) throw new PilotError('Expected INPUTS FOUR_CPUS SCENE');
    console.log(JSON.stringify(await pilot(...process.argv.slice(2))));
  } catch (error) {
    // Browser errors can contain profile records, paths or startup arguments.
    console.error(error instanceof PilotError ? error.message : 'Tier pilot unavailable. Check fixtures and replay.');
    process.exitCode = 1;
  }
}
