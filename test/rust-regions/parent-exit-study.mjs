// SPDX-License-Identifier: GPL-2.0-or-later
// One unscored replay of a completed parent study. A separate harness
// build is expected. Match the actual lowering to that study's Q probe.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {hostComparison} from '../compare-hosts.mjs';
import {topology} from '../desktop/matched-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {fixtures, playbackEnv, snapshot} from '../playback-suite.mjs';
import {checkHits, checkStudy, readRecord, schedule} from './call-study.mjs';
import {build, checkBlockProbes, checkCompiler, checkLowering} from './gameplay.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const count = n => Number.isSafeInteger(n) && n >= 0;

// Exactly one exit per commit. Each snapshot may split an invocation
// between the inner continuation and its final branch.
export function parentOutcomes(row) {
  const {hot,second,continuation,fallback} = checkHits(row);
  const exits = row.rustParentExits;
  const {budget,mismatch,direct} = exits ?? {};
  const total = budget+mismatch+direct;
  if (!exits || Object.keys(exits).length !== 3 || ![budget,mismatch,direct,total].every(count) ||
      Math.abs(continuation-total) > 1 || Math.abs(hot-total) > 1)
    throw Error('Unaccounted parent exits');
  return {hot,second,continuation,fallback,budget,mismatch,direct};
}

function baseline(dir) {
  const bytes = readFileSync(join(dir,'suite.json'));
  const manifest = JSON.parse(bytes);
  const {scene,cpus,plan} = manifest;
  if (!['parent','parentRepeat'].includes(plan)) throw Error('Expected a parent ledger');
  checkStudy(dir);
  const trials = schedule(cpus,plan,scene);
  const i = trials.findIndex(t => t.id === 'Q');
  const trial = trials[i];
  const probe = readRecord(manifest,trial,i,readFileSync(join(dir,trial.file)));
  return {manifest,trial,probe,study:hash(bytes)};
}

export function checkParentReplay(probe,row) {
  const a = probe.preparation.prepared, b = row.preparation.prepared;
  if (row.browser !== probe.browser || b.chainStub || b.study || b.outline || b.blockSelection ||
      Object.keys(row).some(k => k.startsWith('rust') &&
        !['rustCall','rustHits','rustParentExits'].includes(k)) ||
      ['planDigest','modules','entries','compiled','deferred','total','call','blockInputs','rust']
        .some(k => !same(a[k],b[k])) || a.bytes-a.codeBytes !== b.bytes-b.codeBytes)
    throw Error('Changed parent diagnostic');
  checkBlockProbes(b.codeBytes,a.codeBytes,3);
  return parentOutcomes(row);
}

function check(dir,file) {
  const {trial,probe,study} = baseline(dir);
  const report = JSON.parse(readFileSync(file));
  const {result} = report;
  if (report.study !== study || !/^[0-9a-f]{64}$/.test(report.build) ||
      report.digest !== hash(JSON.stringify(result))) throw Error('Changed parent evidence');
  hostComparison()(trial,result,{rustHits:true});
  compareGuest(probe.guest,result.guest);
  const p = result.preparation.prepared;
  checkCompiler(p.regionCompiler);
  checkLowering('hits',p.rust,'parentInline');
  return {scene:trial.scene,...checkParentReplay(probe,result)};
}

function run(dir,file,inputs) {
  const {manifest,trial,study} = baseline(dir);
  const {scene,cpus} = trial;
  const source = fixtures(inputs).get(scene);
  const recipe = resolve(dir,'recipe.json');
  const revision = build('parentInline');
  function verify() {
    if (hash(JSON.stringify(source().map(snapshot))) !== manifest.inputs ||
        hash(readFileSync(recipe)) !== manifest.recipe || !same(topology(cpus),manifest.siblings))
      throw Error('Changed parent replay inputs');
  }
  verify();
  const env = {...playbackEnv(process.env,'continue',...source()),BENCH_SCHEDULER:'1',
    BENCH_REFILL:'normal',BENCH_GPR_PLAN:'1',BENCH_RUST_REGIONS:'hits',BENCH_RUST_PASS:'parentInline',
    BENCH_CALL_RECIPE:recipe,BENCH_PARENT_EXITS:'1'};
  const result = JSON.parse(execFileSync('taskset',
    ['-c',cpus,process.execPath,'test/benchmark.mjs',trial.target],
    {env,timeout:600000,stdio:['ignore','pipe','pipe']}));
  verify();
  if (revision !== build('parentInline')) throw Error('Changed parent diagnostic build');
  const digest = hash(JSON.stringify(result));
  writeFileSync(file,JSON.stringify({study,build:revision,digest,result}),{flag:'wx',mode:0o600});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd,dir,file,inputs] = process.argv.slice(2);
  try {
    if (cmd === 'run' && process.argv.length === 6 && process.env.DOLPHIN_LINUX_GPU === '1')
      run(dir,file,inputs);
    else if (cmd !== 'check' || process.argv.length !== 5) throw Error('Expected a diagnostic command');
    console.log(JSON.stringify(check(dir,file)));
  } catch {
    console.error('Parent exit diagnostic failed. Expected run STUDY NEW_PRIVATE_JSON INPUTS or check STUDY PRIVATE_JSON');
    process.exitCode = 1;
  }
}
