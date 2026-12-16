// Run all players from one process so every invocation receives the same
// disc and raw checkpoint. Never infer file identity from the controller hash.
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {browserPlayer, checkPictures, comparePlayers, compareTimers, desktopMetrics, players, timerTarget} from './metrics.mjs';
import {browserDirectory, timerScripts} from '../../scripts/browser-engine.mjs';

const [mode, order = 'forward', ...variants] = process.argv.slice(2);
if (!['paced', 'unlimited', 'timers'].includes(mode) || !['forward', 'reverse'].includes(order))
  throw Error('Expected paced|unlimited|timers [forward|reverse] [trace|cpu] [--direct] [variants...]');
const timers = mode === 'timers';
const probe = ['trace', 'cpu'].includes(variants[0]) ? variants.shift() : undefined;
const trace = timers || probe !== undefined;
const sampleCpu = probe === 'cpu';
const unlimited = mode === 'unlimited';
const direct = timers || variants[0] === '--direct';
if (variants[0] === '--direct') variants.shift();
if (timers && sampleCpu) throw Error('Timer comparisons require tracing without CPU sampling');
const targets = timers ? [timerTarget(variants)] : players(unlimited, variants, direct);
const dir = 'emulatorjs-build/desktop';
const exe = join(dir, 'runtime/dolphin-emu-nogui');
const env = {...process.env};
for (const key of Object.keys(env)) if (key.startsWith('BENCH_')) delete env[key];
const sources = ['GAMECUBE_DISC', 'GAMECUBE_STATE'].map(key => {
  if (!env[key]) throw Error('Set GAMECUBE_DISC and GAMECUBE_STATE to a matching disc and raw save');
  const path = realpathSync(env[key]);
  env[key] = path;
  const {dev, ino, size, mtimeNs} = statSync(path, {bigint:true});
  return () => {
    const current = statSync(path, {bigint:true});
    if (!current.isFile() || dev !== current.dev || ino !== current.ino ||
        size !== current.size || mtimeNs !== current.mtimeNs) throw Error('Replay inputs changed');
  };
});

// Each browser verifies its own assets. Also reject switching to a different
// guest build between players, even if both builds have valid manifests.
const inputs = timers ? [] : ['emulatorjs-build/guest/digests.json'];
if (direct) inputs.push(...timerScripts.map(name => 'libretro-build/host/' + name));
for (const {player, candidate} of targets.map(browserPlayer)) {
  if (player === 'direct') inputs.push(browserDirectory(true, candidate) + 'engine.json');
}
for (const path of inputs) {
  const build = readFileSync(path);
  sources.push(() => {
    if (!build.equals(readFileSync(path))) throw Error('Guest or host changed during comparison');
  });
}

function launch(executable, args, overrides, timeout) {
  const child = spawnSync(executable, args, {env:{...env, ...overrides}, stdio:['ignore', 'pipe', 'inherit'],
    encoding:'utf8', timeout, killSignal:'SIGKILL'});
  if (child.error) throw child.error;
  if (child.status !== 0) throw Error('Replay failed with ' + (child.signal || child.status));
  return child.stdout;
}

function desktop() {
  const user = mkdtempSync(join(dir, 'session-'));
  try {
    const config = join(user, 'Config');
    mkdirSync(config);
    writeFileSync(join(config, 'Dolphin.ini'), `[Core]
CPUCore = 1
CPUThread = True
SyncOnSkipIdle = ${unlimited ? 'True' : 'False'}
FastDiscSpeed = True
AccurateFmadds = False
PrecisionFrameTiming = False
OverclockEnable = True
Overclock = 1
SIDevice0 = 6
SIDevice1 = 6
SIDevice2 = 6
SIDevice3 = 6
EmulationSpeed = ${unlimited ? 0 : 1}
DSPHLE = True
SkipIPL = True
[DSP]
DSPThread = False
Backend = Cubeb
Volume = 0
[Display]
RenderWindowWidth = 640
RenderWindowHeight = 480
`);
    writeFileSync(join(config, 'GFX.ini'), `[Hardware]
VSync = False
[Settings]
InternalResolution = 1
AspectRatio = 3
ShaderCompilationMode = 0
ShaderCompilerThreads = 0
ShaderPrecompilerThreads = 0
[Hacks]
SkipDuplicateXFBs = False
`);
    const output = launch(exe, ['--user', realpathSync(user), '--platform', 'x11', '-v', 'Vulkan',
      '-e', env.GAMECUBE_DISC, '-s', env.GAMECUBE_STATE], {DOLPHIN_DESKTOP_REPLAY:'1'}, 90000);
    return desktopMetrics(output, unlimited);
  } finally {
    rmSync(user, {recursive:true, force:true});
  }
}

function browser(target, recovery) {
  const {player, candidate} = browserPlayer(target);
  const output = launch(process.execPath, ['test/benchmark.mjs', player],
    {BENCH_PROFILE:'guest', BENCH_HOLD_A:'1', ...(unlimited && {BENCH_CONTROL:'unlimited'}),
      ...(candidate && {BENCH_VARIANT:candidate}), ...(trace && {BENCH_TRACE:'1'}),
      ...(recovery && {BENCH_RECOVERY:'1'}), ...(sampleCpu && {BENCH_CPU:'1'})}, 200000);
  const row = JSON.parse(output);
  if (row.target !== player || row.variant !== candidate || !!row.guest?.thread !== trace)
    throw Error('Unexpected browser replay or trace');
  return {...row, target};
}

const verify = () => launch('python3', ['-B', 'test/desktop/build.py', '--verify'], {}, 15000);
if (!timers) verify();
const trials = timers ? [false, true].map(recovery => ({target:targets[0], recovery})) :
  targets.map(target => ({target}));
if (order === 'reverse') trials.reverse();
const results = [];
for (const {target, recovery} of trials) {
  for (const check of sources) check();
  console.error('Measuring', mode, target, timers ? (recovery ? 'recovery' : 'regular') : '');
  const result = target === 'desktop' ? desktop() : browser(target, recovery);
  checkPictures(result, unlimited);
  results.push(result);
}
for (const check of sources) check();
if (timers) compareTimers(results, targets[0], order === 'reverse');
else {
  verify();
  comparePlayers(results, unlimited, {variants, sampleCpu, direct});
}
console.log(JSON.stringify({mode, order, trace, sampleCpu, results}));
