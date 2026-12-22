// SPDX-License-Identifier: GPL-2.0-or-later
// Pass only the chosen PC pairs through private runner IPC. Require
// a complete scored study with both orders and independent verification.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {selectDispatch} from '../rust-regions/dispatch-evidence.mjs';
import {gatherSchedule,gatherStudy} from '../rust-regions/gather-study.mjs';
import {ledger} from '../rust-regions/placement-study.mjs';

export async function dispatchInput(directory,reference,scene) {
  if (!directory || !reference || !/^[ABCDE]$/.test(scene))
    throw Error('Missing private dispatch comparison');
  const suite = () => readFileSync(join(directory,'suite.json'));
  const frozen = suite();
  const {probes} = await gatherStudy(directory,reference,undefined,'all',false,undefined,'dispatch');
  const {trials,prior} = ledger(directory,undefined,gatherSchedule);
  if (!frozen.equals(suite()) || !probes[scene]?.H?.hits)
    throw Error('Unverified dispatch scene');
  const row = id => prior[trials.findIndex(t => t.scene === scene && t.id === id)];
  const recipe = selectDispatch(row('P').rustDispatch);
  const {mode,added,...expected} = row('H').preparation.prepared.dispatchExit;
  if (mode !== 'verify' || !added || !recipe.length ||
      recipe.length !== probes[scene].H.predictions)
    throw Error('Missing verified targets');
  return {recipe,expected};
}
