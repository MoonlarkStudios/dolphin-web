// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {options} from './endurance.mjs';
import {checkedPlan, splitSelection} from './region-split/selection.mjs';
import {planDigest, savePlan, studyInput} from './region-split/study.mjs';
import {physicalBodies} from './region-split/translator.mjs';

const first = {entry:12, entries:[12,16], code:[0], pieces:[{entries:[12]}, {entries:[16]}]};
const second = {entry:4, entries:[4,8], code:[0], pieces:[{entries:[4]}, {entries:[8]}]};
const last = {entry:20, entries:[20], code:[0]};
const groups = [[first, second], [last]];
const frame = 'r00000004_f0000000c';

async function run(mode, plan, modules = groups, archive = 'worker', member = 'one') {
  const selector = splitSelection({mode, plan}, archive, 'disc');
  const stats = {expanded:0, trimmed:0, logical:0, physical:0, largestModule:0};
  const bodies = modules.map(group => {
    const result = physicalBodies(group, stats, selector.select(group));
    selector.admit({members:[{hash:member}]});
    return result;
  });
  return {bodies, ...await selector.finish({modules:modules.length}, stats)};
}

test('recording keeps only ordered ordinals and a worker-specific roster digest', async () => {
  const capture = await run('record');
  const plan = checkedPlan(capture.record(['r00000014_f00000014', frame]));
  assert.deepEqual(plan.owners, [0,2]);
  assert.deepEqual(Object.keys(plan), ['version', 'count', 'identity', 'owners']);
  assert.ok(!JSON.stringify(plan).includes(frame));
  assert.throws(() => capture.record([frame]), /Unresolved/);
  const missing = await run('record');
  for (const name of ['r0000000c_f0000000c', 'r00000004_dispatch'])
    assert.throws(() => missing.record([name]), /Unresolved/);
  const duplicate = await run('record', undefined, [groups[0], groups[0]]);
  assert.throws(() => duplicate.record([frame]), /Unresolved/);
  for (const owners of [[], [3], [-1], [0,0], [1,0], [1.1], ['0']])
    assert.throws(() => checkedPlan({...plan, owners}), /Invalid/);
  for (const key of ['count', 'identity', 'version'])
    assert.throws(() => checkedPlan({...plan, [key]:null}), /Invalid/);
});

test('only the sampled owner expands, with matching none and all controls', async () => {
  const plan = (await run('record')).record([frame]);
  const hit = await run('sampled', plan);
  assert.deepEqual(hit.summary, {mode:'sampled', eligible:2, sampled:1, requested:1});
  assert.deepEqual(hit.bodies[0].map(f => f.entries), [[12],[16],[4,8]]);
  const all = await run('all', plan);
  assert.deepEqual(all.bodies[0].map(f => f.entries), [[12],[16],[4],[8]]);
  const none = await run('none', plan);
  assert.deepEqual(none.bodies[0].map(f => f.entries), [[12,16],[4,8]]);
  await assert.rejects(run('sampled', {...plan, owners:[2]}), /Unconfirmed/);
});

test('ownership trimmed after translation is ineligible under every policy', async () => {
  const mixed = [[first, {...second, entries:[4]}], [last]];
  const plan = (await run('record', undefined, mixed)).record([frame]);
  for (const mode of ['none', 'all', 'sampled']) {
    const {bodies, summary} = await run(mode, plan, mixed);
    assert.equal(summary.eligible, 1);
    assert.deepEqual(bodies[0].at(-1).entries, [4]);
  }
});

test('replay rejects changed modules, entry ownership, members or worker even with equal counts', async () => {
  const plan = (await run('record')).record([frame]);
  for (const modules of [
    [[first], [second,last]], [[second,first], [last]],
    [[{...first, entries:[12]}, {...second, entries:[16,4,8]}], [last]],
    [groups[0], [{...last, code:[1,2]}]]
  ]) await assert.rejects(run('sampled', plan, modules), /roster/);
  await assert.rejects(run('sampled', plan, groups, 'other'), /roster/);
  await assert.rejects(run('none', plan, groups, 'worker', 'two'), /roster/);
  const incomplete = splitSelection({mode:'record'});
  incomplete.select([last]);
  await assert.rejects(incomplete.finish({modules:1}, {logical:1}), /Incomplete/);
});

test('plans require a fresh private file and explicit compatible experiment settings', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'selection-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const path = join(dir, 'restore.plan');
  const base = {GAMECUBE_DISC:'disc.iso', GAMECUBE_STATE:'save', ENDURANCE_BUNDLE:'bundle'};
  const record = {...base, ENDURANCE_SPLIT_RECORD:path, ENDURANCE_SPLIT_BYTES:'0',
    ENDURANCE_AUDIO_TRACE:'fields', ENDURANCE_RESTORE_PROFILE:'1', ENDURANCE_DISPATCH_PROFILE:'1'};
  assert.deepEqual(studyInput(options(record).study), {mode:'record'});
  for (const change of [{ENDURANCE_SPLIT_PLAN:path}, {ENDURANCE_SPLIT_BYTES:'24000'},
    {ENDURANCE_DISPATCH_PROFILE:'0'}, {ENDURANCE_SEGMENT_SECONDS:'30'}])
    assert.throws(() => options({...record, ...change}), /SPLIT_RECORD/);
  const plan = (await run('record')).record([frame]);
  savePlan(path, plan);
  assert.equal(statSync(path).mode & 0o077, 0);
  assert.throws(() => savePlan(path, plan), /EEXIST/);
  const arm = {...base, ENDURANCE_SPLIT_PLAN:path, ENDURANCE_SPLIT_BYTES:'24000'};
  assert.deepEqual(studyInput(options(arm).study), {mode:'sampled', plan});
  for (const mode of ['none', 'sampled', 'all']) {
    const input = studyInput(options({...arm, ENDURANCE_SPLIT_POLICY:mode}).study);
    assert.equal(planDigest(input.plan), planDigest(plan));
  }
  assert.notEqual(planDigest({...plan, owners:[1]}), planDigest(plan));
  for (const change of [{ENDURANCE_SPLIT_PLAN:undefined, ENDURANCE_SPLIT_POLICY:'none'},
    {ENDURANCE_SPLIT_BYTES:'0'}, {ENDURANCE_SPLIT_POLICY:'unknown'}])
    assert.throws(() => options({...arm, ...change}), /SPLIT_PLAN/);
});
