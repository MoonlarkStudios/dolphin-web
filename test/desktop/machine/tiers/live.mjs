// SPDX-License-Identifier: GPL-2.0-or-later
// DOLPHIN_LINUX_GPU=1 node ... INPUTS NATIVE_DIR PROFILES_DIR SCENE HOST [STATIC_DIR]
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {topology} from '../../../desktop/matched-hosts.mjs';
import {paired, readSelection} from '../../../desktop/machine/compare.mjs';
import {matchTiming} from '../../../desktop/machine/direct-code.mjs';
import {readRegion} from '../../../desktop/machine/fallback-census.mjs';
import {validate, verifyBrowserBuild} from '../../../desktop/machine/record.mjs';
import {pairedKernel} from '../../../desktop/machine/weights.mjs';
import {fixtures, playbackEnv, snapshot} from '../../../playback-suite.mjs';
import {now} from '../../../rust-regions/tier-log.mjs';
import {check, moduleTotals, signatures, trace} from './events.mjs';

const passes = new Map([['browser', undefined], ['bridge', 'pairedBridge'], ['merged', 'pairedMerged'],
  ['split', 'pairedSplit'], ['direct', 'pairedBody']]);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function reference(native, profiles, scene, host, out) {
  check(passes.has(host) && /^[A-E]$/.test(scene));
  const pair = paired(native, profiles, scene, host);
  verifyBrowserBuild(pair.source);
  const rows = pair.rows.filter(row => row.exact.length === 1 && pairedKernel(row.body.ops));
  check(rows.length === 1);
  const {body} = rows[0];
  check(body.direct === (host === 'browser' ? undefined : true));
  const bytes = readFileSync(join(pair.folder, body.digest + '.wasm'));
  check(hash(bytes) === body.digest);
  const module = readRegion(bytes);
  const isolated = new Map();
  function add(body, path) {
    const {evidence} = readSelection(pair, body, path);
    check(!evidence.noInline);
    isolated.set(body.index, evidence.codeBytes);
  }
  if (out) {
    add(body, join(out, host));
    if (body.privateIndex !== undefined)
      add({digest:body.digest, name:'paired_cold_' + body.privateOwner,
        index:body.privateIndex, wasmBytes:body.privateBytes}, join(out, host, 'private'));
  }
  return {pair, body, module, isolated};
}

async function launch({pair, body}, inputs) {
  const {host, cpus, siblings} = pair.source;
  const source = fixtures(inputs).get(pair.scene);
  check(hash(JSON.stringify(source().map(snapshot))) === pair.source.inputs);
  check(same(topology(cpus), siblings) && process.env.DOLPHIN_LINUX_GPU === '1');
  const env = {...playbackEnv(process.env, 'continue', ...source()),
    BENCH_SCHEDULER:'1', BENCH_REFILL:'normal', BENCH_GPR_PLAN:'1', BENCH_CPU:'1',
    BENCH_RUST_REGIONS:'machine', BENCH_MACHINE_DIR:'', TIER_STUDY_OWNER:String(body.id),
    ...(passes.get(host) && {BENCH_RUST_PASS:passes.get(host)}),
    DEBUG:'pw:browser', DEBUG_COLORS:'0', DEBUG_FILE:'', VERBOSE:''};
  const hook = new URL('./hook.mjs', import.meta.url).href;
  const start = now(), log = trace();
  const child = spawn('taskset', ['-c', cpus, process.execPath, '--import', hook,
    'test/benchmark.mjs', 'emulatorjs-worker'],
    {env, timeout:600000, stdio:['ignore','pipe','pipe','ipc']});
  let data, invalid = false, json = '';
  child.on('message', message => {
    if (data) invalid = true;
    data = message;
  });
  child.stdout.setEncoding('utf8').on('data', text => {
    if (json.length + text.length > (32 << 20)) invalid = true;
    else json += text;
  });
  createInterface({input:child.stderr}).on('line', text => {
    if (invalid) return;
    try { log.line(text); } catch { invalid = true; }
  });
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  check(status === 0 && !invalid && data && start < data.times[0] && data.times.at(-1) < now());
  source();
  verifyBrowserBuild(pair.source);
  return {data, result:JSON.parse(json), log};
}

// A V8 codesize event is a compiler receipt. It is not the active tier
// at a sampled instruction, nor does an equal byte count prove code identity.
export function report({pair, body, module, isolated}, {data, result, log}) {
  const {host} = pair.source;
  validate({...pair.source, result});
  matchTiming(pair.source.result, result, host !== 'browser');
  const {times, owner, roster, rows} = data;
  check(['digest','name','entry','entries','ops','direct','index','wasmBytes','privateIndex',
    'privateOwner','privateBytes'].every(k => same(owner[k], body[k])));
  const {thread, guestSeconds} = result.guest;
  check(times.length === 7 && thread.periods.length === 6 && thread.periods.every(({all}, i) =>
    Math.abs((times[i+1] - times[i])/1000 - all.wallMs) < 0.001));
  check(rows.every(row => roster[row.id] && row.periodMs.length === 6));
  const selected = rows.find(r => r.id === body.id);
  check(selected && roster[body.id][0] === body.name);
  const shapes = signatures(roster, module, body.id, result.preparation.prepared.modules);
  const {proof, events} = log.finish(shapes);
  const summary = {host, scene:pair.scene, moduleVerified:true, proof,
    sampledPublicMsPerGuestSecond:selected.ms/guestSeconds,
    sampledPublicShare:selected.ms/thread.all.cpuMs};
  if (!events) return {...summary, matched:false};
  function describe(index) {
    const event = events.get(index);
    function receipt(item) {
      if (!item) return null;
      const period = times.findIndex(time => item.at < time);
      return {codeBytes:item.bytes, beforeBoundary:period < 0 ? null : period};
    }
    const replay = isolated.get(index);
    return {wasmBytes:event.length, liftoff:receipt(event.Liftoff), turboFan:receipt(event.TurboFan),
      ...(replay && {isolatedCodeBytes:replay, sameCodeSize:event.TurboFan ? event.TurboFan.bytes === replay : null})};
  }
  const neighbors = [];
  for (const [i, row] of rows.entries()) {
    const index = shapes.group.ids.get(row.id);
    if (index === undefined || row.id === body.id) continue;
    const event = events.get(index);
    neighbors.push({rank:i+1, msPerGuestSecond:row.ms/guestSeconds, wasmBytes:event.length,
      turboFanBytes:event.TurboFan?.bytes ?? null});
  }
  const at = events.get(body.index).TurboFan?.at;
  return {...summary, matched:true, module:moduleTotals(events,times[0]),
    public:describe(body.index), dispatcher:describe(module.inner),
    ...(body.privateIndex !== undefined && {private:describe(body.privateIndex)}),
    sampledPublicMsPerGuestSecondAfterPriorTurboFanReceipt:selected.periodMs.reduce((n,v,i) =>
      n + (at < times[i] ? v : 0), 0)/guestSeconds,
    sameModule:{otherSampled:neighbors.length, msPerGuestSecond:neighbors.reduce((s,r) => s+r.msPerGuestSecond,0),
      top:neighbors.slice(0,5)}, gameplayExecutionTier:null};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let stage = 'reference';
  try {
    check([7,8].includes(process.argv.length));
    const ref = reference(...process.argv.slice(3));
    stage = 'private replay';
    const received = await launch(ref, process.argv[2]);
    stage = 'validation';
    const result = report(ref, received);
    console.log(JSON.stringify(result));
    if (!result.matched) process.exitCode = 2;
  } catch {
    console.error('Unscored tier study failed at ' + stage);
    process.exitCode = 1;
  }
}
