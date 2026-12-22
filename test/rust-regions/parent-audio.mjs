// SPDX-License-Identifier: GPL-2.0-or-later
// Repeat only the browser cells of a verified frame comparison. Reuse the
// measured plan but keep the new OpenAL context out of all CPU scores.
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {hostComparison} from '../compare-hosts.mjs';
import {matchTiming} from '../desktop/machine/direct-code.mjs';
import {topology} from '../desktop/matched-hosts.mjs';
import {fixtures, snapshot} from '../playback-suite.mjs';
import {checkStudy, execute, readRecord, schedule} from './call-study.mjs';
import {build} from './gameplay.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function audioContext(trial, result, timed) {
  hostComparison()(trial,result);
  matchTiming(result,timed,trial.id !== 'T');
  const a = result.preparation.prepared, b = timed.preparation.prepared;
  if (!same(a.call,b.call) || !same(a.blockInputs,b.blockInputs) ||
      result.guest.thread.all.cpuProfile || Object.keys(result).some(k => k.startsWith('rust')))
    throw Error('Changed audio replay');
  const {uncoveredMs} = result.profile.continuity.gameplay;
  return {id:trial.id, pass:trial.pass, uncoveredMs, maxMs:result.guest.fieldMaxMs,
    gaps:checkGaps(result.profile.continuity)};
}

export function checkGaps({source,gaps,gameplay}) {
  if (source !== 'openal' || !Array.isArray(gaps) ||
      gaps.filter(g => g.durationMs > 1).length !== gameplay.gapsOver1Ms ||
      gaps.reduce((sum,g) => sum + g.durationMs,0) > gameplay.uncoveredMs+0.0051 ||
      Math.abs(gaps.reduce((max,g) => Math.max(max,g.durationMs),0)-gameplay.worstGapMs) > 0.0051 ||
      gaps.some((g,i) => !Number.isFinite(g.durationMs) || g.durationMs <= 0 ||
        (i && g.atMs < gaps[i-1].atMs + gaps[i-1].durationMs - 1e-6) ||
        !Number.isFinite(g.clockSpanMs) || g.clockSpanMs < 0 ||
        (g.resumeLeadMs !== null && (!Number.isFinite(g.resumeLeadMs) || g.resumeLeadMs < 0)) ||
        !Number.isFinite(g.nearbyCpuMs) || !Number.isFinite(g.nearbyMaxMs) ||
        g.nearbyCpuMs < 0 || g.nearbyMaxMs <= 0 || g.nearbyCpuMs > g.nearbyMaxMs+1 ||
        !Number.isFinite(g.atMs) || g.atMs < 0 ||
        g.atMs+g.durationMs > gameplay.seconds*1000+5.01))
    throw Error('Incomplete OpenAL context');
  return gaps.filter(g => g.durationMs > 1);
}

async function replay(dir,file,inputs) {
  checkStudy(dir);
  const suite = readFileSync(join(dir,'suite.json'));
  const manifest = JSON.parse(suite);
  const {plan,scene,cpus} = manifest;
  if (scene !== 'E' || !['frame','frameRepeat'].includes(plan)) throw Error('Expected frame study');
  const order = [...schedule(cpus,plan,scene).entries()].filter(([,t]) => 'TLR'.includes(t.id));
  const source = inputs && fixtures(inputs).get(scene);
  const recipe = resolve(dir,'recipe.json');
  const record = source ? {study:hash(suite),build:build('parentInline'),rows:[]} :
    JSON.parse(readFileSync(file));
  function verify() {
    if (record.study !== hash(suite) || !/^[a-f0-9]{64}$/.test(record.build) ||
        (source && (record.build !== build('parentInline') ||
          hash(JSON.stringify(source().map(snapshot))) !== manifest.inputs ||
          hash(readFileSync(recipe)) !== manifest.recipe || !same(topology(cpus),manifest.siblings))))
      throw Error('Changed audio evidence');
  }
  verify();
  const seen = new Set(), summary = [];
  for (const [i,trial] of order) {
    const timed = readRecord(manifest,trial,i,readFileSync(join(dir,trial.file)));
    if (source) {
      const result = await execute(trial,source(),recipe);
      verify();
      record.rows.push({file:trial.file,result,digest:hash(JSON.stringify(result))});
    }
    const row = record.rows[summary.length];
    if (row.file !== trial.file || row.digest !== hash(JSON.stringify(row.result)) ||
        seen.has(row.digest) || same(row.result.guest,timed.guest)) throw Error('Reused audio replay');
    seen.add(row.digest);
    summary.push(audioContext(trial,row.result,timed));
    if (source) console.error(summary.length+'/'+order.length,trial.file);
  }
  if (record.rows.length !== order.length) throw Error('Wrong replay count');
  if (source) writeFileSync(file,JSON.stringify(record),{mode:0o600,flag:'wx'});
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd,dir,file,inputs] = process.argv.slice(2);
  try {
    const run = cmd === 'run' && process.env.DOLPHIN_LINUX_GPU === '1' && inputs;
    if (!(run && process.argv.length === 6 || cmd === 'check' && process.argv.length === 5))
      throw Error('Expected audio replay settings');
    console.log(JSON.stringify(await replay(dir,file,inputs)));
  } catch {
    console.error('Audio replay failed. Expected run STUDY NEW_PRIVATE_JSON INPUTS or check STUDY PRIVATE_JSON');
    process.exitCode = 1;
  }
}
