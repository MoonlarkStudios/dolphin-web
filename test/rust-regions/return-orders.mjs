// SPDX-License-Identifier: GPL-2.0-or-later
// Reuse placement's private ledger, machine lock (in the caller), native
// adapter and within-order contrasts. No clock from the probe is scored.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {isDeepStrictEqual as same} from 'node:util';
import {topology} from '../desktop/matched-hosts.mjs';
import {executeArm,matchedComparison,scoreNested} from './gather-study.mjs';
import {ledger,restartOrder,schedule} from './placement-study.mjs';
import {loadEvidence,returnEvidence} from './return-evidence.mjs';
import {scoreFactorial} from './placement-factorial.mjs';
import {cumulativeLoadEvidence} from './cumulative-load-evidence.mjs';

const design = 'privateReturn';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function check(ok,where) {
  if (!ok) throw Error('Return orders failed at '+where);
}

export function returnSchedule(rotation,expected = design) {
  return (cpus,repetitions,kind,selection) => {
    check(['privateReturn','loadGroup','cumulativeLoad'].includes(expected) && kind === expected &&
      selection === 'D' && repetitions === 1,'design');
    return schedule(cpus,'D','factorial',rotation);
  };
}

export function scoreReturns(rows,cpus,rotation) {
  const trials = returnSchedule(rotation)(cpus,1,design,'D');
  return {rotation,...scoreNested(rows,trials,'returnSetupMs')};
}

export async function returnOrders({out,rotation,interrupted,scoreOnly,design},pilot,marked) {
  const {reference,profile,proof,stamp,measured,verify} = pilot;
  const {cpus,siblings} = profile;
  const identity = {design,selection:'D',repetitions:1,rotation,cpus,siblings,build:measured,
    training:hash(JSON.stringify([stamp,marked.digest])),profiles:{D:profile}};
  const order = returnSchedule(rotation,design);
  const evidence = {loadGroup:loadEvidence,privateReturn:returnEvidence,cumulativeLoad:cumulativeLoadEvidence}[design];
  const verifier = () => {
    const checkRow = evidence(reference,proof,marked.result,profile.publicPair);
    const compare = matchedComparison({D:reference},{D:checkRow},reference.study,design);
    return (trial,row) => {
      if (design === 'cumulativeLoad' && trial.id !== 'N')
        check(row.gpu?.adapterDigest === marked.result.gpu.adapterDigest,'adapter');
      return compare(trial,row);
    };
  };
  const score = () => {
    const completed = ledger(out,undefined,order);
    const {recipes,...saved} = completed.identity;
    check(same({...saved,profiles:completed.profiles},identity),'recording');
    const compare = verifier();
    const rows = completed.prior.map((row,i) => compare(completed.trials[i],row));
    if (design === 'loadGroup') return {rotation,...scoreFactorial(rows,completed.trials,'loadSetupMs')};
    if (design === 'cumulativeLoad') return {rotation,...scoreNested(rows,completed.trials,'loadSetupMs')};
    return scoreReturns(rows,cpus,rotation);
  };
  if (scoreOnly) return score();
  check(process.env.DOLPHIN_LINUX_GPU === '1' && same(topology(cpus),siblings),'hardware');
  const study = interrupted ? restartOrder(out,identity,order,interrupted) : ledger(out,identity,order);
  const compare = verifier();
  for (const [i,row] of study.prior.entries()) compare(study.trials[i],row);
  const done = study.prior.length;
  check(!done || study.trials[done]?.pass !== study.trials[done-1].pass,'interrupted order');
  function fixtures() {
    check(hash(readFileSync(study.profile('D'))) === study.identity.recipes.D,'selection');
    return verify();
  }
  for (const trial of study.trials.slice(done)) {
    const row = await executeArm(trial,fixtures(),study.profile('D'),design);
    fixtures();
    const result = compare(trial,row);
    study.append(trial,row);
    console.error('D',rotation,trial.pass,trial.id,result.cpu.toFixed(3));
  }
  return score();
}
