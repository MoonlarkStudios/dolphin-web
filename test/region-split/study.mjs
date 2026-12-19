// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync, statSync, writeFileSync} from 'node:fs';
import {digest} from '../../scripts/player-package.mjs';
import {checkedPlan} from './selection.mjs';

export function splitStudy({record, plan, policy}, {split, dispatchProfile, segments}) {
  if (record !== undefined) {
    if (!record || plan !== undefined || policy !== undefined || split !== '0' ||
        !dispatchProfile || segments !== 1)
      throw Error('ENDURANCE_SPLIT_RECORD requires a single profiled unsplit control');
    return {mode:'record', record};
  }
  if (plan !== undefined || policy !== undefined) {
    const mode = policy ?? 'sampled';
    if (!plan || !Number(split) || !['none', 'sampled', 'all'].includes(mode))
      throw Error('ENDURANCE_SPLIT_PLAN requires a positive split target and a valid policy');
    return {mode, input:plan};
  }
}

const maxBytes = 1024 * 1024;

export function studyInput(study) {
  if (!study) return;
  if (study.mode === 'record') return {mode:'record'};
  const stat = statSync(study.input);
  if (!stat.isFile() || stat.size > maxBytes) throw Error('Invalid split plan file');
  const plan = checkedPlan(JSON.parse(readFileSync(study.input, 'utf8')));
  return {mode:study.mode, plan};
}

export function planDigest(plan) {
  return digest(Buffer.from(JSON.stringify(checkedPlan(plan))));
}

export function savePlan(path, plan) {
  const text = JSON.stringify(checkedPlan(plan)) + '\n';
  if (text.length > maxBytes) throw Error('Oversized split plan');
  writeFileSync(path, text, {mode:0o600, flag:'wx'});
}
