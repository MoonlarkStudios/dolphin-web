// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {framePatchInventory} from './frame-patches.mjs';

const write = '0x80000000:byte:0x00000001';
const fixture = '[OnFrame]\n$unused\n' + write + '\n$chosen\n' + write + ':0x00000000\n[OnFrame_Enabled]\n$chosen\n';
const inspect = text => framePatchInventory(new Map([['GXXE00.ini', text]]));

test('only active definitions count, including a zero comparand and a later disable', () => {
  const result = inspect(fixture);
  assert.equal(result.byte, 1);
  assert.equal(result.conditional, 1);
  assert.equal(result.mixed, 1);
  assert.equal(inspect(fixture.replace('$unused', '$optional')).digest, result.digest);
  assert.notEqual(inspect(fixture.replace(':0x00000000', ':0x00000002')).digest, result.digest);
  assert.equal(inspect(fixture + '[OnFrame_Disabled]\n$chosen\n').byte, 0);
});

test('sibling revisions remain separate and inherited definitions require review', () => {
  const profiles = new Map([['GXXE00r0.ini', fixture], ['GXXE00r1.ini', fixture]]);
  assert.equal(framePatchInventory(profiles).revision, 2);
  assert.equal(framePatchInventory(profiles, new Set(['GXX'])).singleCore, 2);
  assert.equal(framePatchInventory(profiles, new Set(['GXY'])).singleCore, 0);
  profiles.set('GXX.ini', fixture);
  assert.throws(() => framePatchInventory(profiles), /Review/);
});

test('ambiguous names and malformed or oversized writes cannot silently change totals', () => {
  for (const text of [fixture.replace('$unused', '$chosen'), fixture.replace('$chosen', '$other'),
    fixture + '$chosen\n', fixture + '$unused\n', fixture + '[OnFrame_Enabled]\n',
    fixture.replace(write, write + ' # key=value'), fixture.replace(':0x00000000', ':bad'),
    fixture.replace(':0x00000000', ':0x00000100'), fixture.replaceAll('80000000', '81800000')])
    assert.throws(() => inspect(text), /Review/);
});
