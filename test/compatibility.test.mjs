import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {discList, survey, verdict} from './compatibility.mjs';

function emptyDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'disc-list-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return dir;
}

test('disc numbering is stable and includes each disc of a multi-disc title', t => {
  const dir = emptyDirectory(t);
  mkdirSync(join(dir, 'directory.iso'));
  for (const name of ['Title 2.rvz', 'Other.GCM', 'Title 1.RVZ', 'Box.iso', 'Archive.7z', 'slot.sav'])
    writeFileSync(join(dir, name), '');
  assert.deepEqual(discList(dir), ['Box.iso', 'Other.GCM', 'Title 1.RVZ', 'Title 2.rvz'].map(f => join(dir, f)));
});

test('a missing directory, empty selection or invalid duration cannot qualify a run', async t => {
  const dir = emptyDirectory(t);
  await assert.rejects(survey('', [], 8), /GAMECUBE_DIR/);
  await assert.rejects(survey(dir, [], 8), /No matching/);
  writeFileSync(join(dir, 'disc.iso'), '');
  await assert.rejects(survey(dir, [0], 8), /No matching/);
  await assert.rejects(survey(dir, [1], 0), /seconds/);
});

const sample = {active:true, fields:400, progress:true, guestSeconds:6.7, skipped:0, missing:0,
  readbacks:0, frames:350, draws:300, visible:true, audible:false, images:6};

test('a silent intro, a static prompt and a blank display are distinct observations', () => {
  assert.equal(verdict(sample), 'changing');
  assert.equal(verdict({...sample, images:1}), 'static');
  assert.equal(verdict({...sample, visible:false, images:0}), 'no-picture');
  assert.equal(verdict({...sample, draws:0}), 'no-picture');
});

test('earlier motion cannot hide a stopped guest, a stalled clock or missing GPU work', () => {
  assert.equal(verdict({...sample, active:false}), 'stopped');
  for (const patch of [{fields:0}, {progress:false}, {guestSeconds:NaN}])
    assert.equal(verdict({...sample, ...patch}), 'stalled');
  for (const patch of [{skipped:1}, {missing:2}, {readbacks:3}, {missing:NaN}])
    assert.equal(verdict({...sample, ...patch}), 'renderer-error');
});
