// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {test} from 'node:test';
import {config, source} from '../scripts/check-dolphin.mjs';
import {playerPolicy} from '../scripts/game-settings.mjs';
import {framePatchInventory} from './frame-patches.mjs';
import {settingsDirectory} from './linked-settings.mjs';

// Inventory only. The pinned filter owns parsing and writing the linked
// files. Never interpret patch text or optional cheat codes as settings.
function inventory(name, text, counts, single) {
  let section;
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (line.startsWith('[')) {
      section = line.slice(1, line.indexOf(']'));
      continue;
    }
    if (!section || /^[#$+*]/.test(line) || !line.includes('=')) continue;
    const key = section + '.' + line.slice(0, line.indexOf('=')).trim();
    if (key === 'Core.CPUThread') {
      assert.match(name, /^[A-Z0-9]{3}\.ini$/);
      assert.equal(line, 'CPUThread = False');
      single.add(name.slice(0, 3));
    }
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
}

test('the player retains all upstream overrides and adds only requested CPU culling', async t => {
  const {filterIni, loadAllowlist} =
    await import(pathToFileURL(join(source, 'tools/gamesettings-filter.mjs')));
  const reference = loadAllowlist();
  const selected = playerPolicy(reference);
  const eligible = new RegExp(reference.discIds);
  const profiles = join(config.sourceDir, 'Data/Sys/GameSettings');
  const counts = new Map(), single = new Set();
  const expected = [];
  const inputs = new Map();
  let retained = 0, changes = 0;
  for (const name of readdirSync(profiles).sort()) {
    if (!name.endsWith('.ini') || !eligible.test(name)) continue;
    const text = readFileSync(join(profiles, name), 'utf8');
    inputs.set(name, text);
    inventory(name, text, counts, single);
    const before = filterIni(text, reference, name);
    const after = filterIni(text, selected, name);
    if (before) ++retained;
    if (after !== before) {
      ++changes;
      const section = '[Video_Settings]\n';
      const addition = section + 'CPUCull = True\n';
      assert.ok(after?.includes(addition), name);
      // Removing the new entry must recover every existing byte, except
      // for a section header if this was its only setting.
      const restored = after.replace(addition, before?.includes(section) ? section : '');
      assert.equal(restored, before ?? '', name);
    }
    if (after) {
      assert.ok(!/^\[OnFrame/im.test(after), 'Frame patches must stay out of the player');
      expected.push(name);
      assert.ok(readFileSync(join(settingsDirectory, name), 'utf8') === after, 'Unexpected linked profile');
    }
  }
  assert.deepEqual(readdirSync(settingsDirectory).sort(), expected);
  const assignments = [...counts.values()].reduce((a, b) => a + b, 0);
  assert.deepEqual({examined:inputs.size, keys:counts.size, assignments, retained, changes},
    {examined:596, keys:43, assignments:512, retained:193, changes:8});
  assert.equal(counts.get('Core.CPUThread'), 44);
  assert.equal(single.size, 44);
  const {digest, ...patches} = framePatchInventory(inputs, single);
  assert.deepEqual(patches, {definitions:97, disabled:0, enabled:74, singleCore:29, mixed:1, shared:1, disc:71,
    revision:2, files:87, families:31, labels:15, writes:190, byte:12, word:3, dword:175,
    conditional:25, conditionalFiles:9});
  // Bind each enabled definition to its source filename and ordered writes.
  assert.equal(digest, 'd246e63535c3ddf6cde380e438568d9026a0f27b4314def102421d2dcb8da546');
  t.diagnostic('omitted frame patches ' + JSON.stringify(patches));
  const included = new Set(selected.keys.map(k => k.section + '.' + k.key));
  for (const key of [...counts.keys()].sort())
    t.diagnostic(`${included.has(key) ? 'linked' : 'omitted'} ${key} ${counts.get(key)}`);
});
