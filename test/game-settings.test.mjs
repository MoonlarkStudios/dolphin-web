// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {playerPolicy, settingsIndex, stageSettings} from '../scripts/game-settings.mjs';
import {fixture} from './build-fixture.mjs';

test('CPU culling extends the existing group without mutating the reference policy', () => {
  const policy = {discIds:'^G', keys:[
    {section:'Core', key:'MMU'}, {section:'Video_Settings', key:'SafeTextureCacheColorSamples'},
    {section:'Video_Hacks', key:'BBoxEnable'}
  ]};
  const result = playerPolicy(policy);
  assert.equal(result.discIds, policy.discIds);
  assert.deepEqual(result.keys.map(({section, key}) => section + '.' + key),
    ['Core.MMU', 'Video_Settings.CPUCull', 'Video_Settings.SafeTextureCacheColorSamples', 'Video_Hacks.BBoxEnable']);
  assert.equal(policy.keys.length, 3);
  assert.throws(() => playerPolicy(result), /Review/);
  assert.throws(() => playerPolicy({keys:[]}), /Review/);
});

test('the build replaces only the single expected upstream settings directory', t => {
  const root = fixture(t);
  const option = '-DDOLPHIN_WEB_GAMESETTINGS_DIR=' + join(root, 'gamesettings');
  assert.equal(settingsIndex(['-B', root, option], root), 2);
  for (const args of [[], [option, option], [option + '-other'], [option, option.replace('=', ':PATH=')]])
    assert.throws(() => settingsIndex(args, root), /Review/);
});

test('game settings are immutable, insensitive to file order and isolated by content', t => {
  const root = fixture(t);
  const stage = (names, value = 'a') => stageSettings(root, dir => {
    mkdirSync(dir);
    for (const name of names) writeFileSync(join(dir, name), value);
  });
  const names = ['GAA.ini', 'GBB.ini'];
  const first = stage(names);
  const original = statSync(first);
  assert.equal(stage([...names].reverse()), first);
  assert.equal(statSync(first).ino, original.ino);
  assert.notEqual(stage(names, 'b'), first);
  assert.notEqual(stage(names.slice(1)), first);
  assert.throws(() => stage([]), /No Dolphin/);
  assert.throws(() => stageSettings(root, () => { throw Error('interrupted'); }), /interrupted/);
  assert.equal(stage(names), first);
  writeFileSync(join(first, names[0]), 'changed');
  assert.throws(() => stage(names), /Modified/);
  assert.equal(readFileSync(join(first, names[0]), 'utf8'), 'changed');
  symlinkSync(join(first, names[0]), join(first, 'extra.ini'));
  assert.throws(() => stage(names), /Unexpected/);
  assert.equal(readdirSync(root).length, 3);
});
