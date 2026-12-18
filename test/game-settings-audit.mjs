// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {test} from 'node:test';
import {config, source} from '../scripts/check-dolphin.mjs';
import {playerPolicy} from '../scripts/game-settings.mjs';
import {settingsDirectory} from './linked-settings.mjs';

// Inventory only. The pinned filter owns parsing and writing the linked
// files. Never interpret patch text or optional cheat codes as settings.
function inventory(text, counts) {
  let section, patches = 0;
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (line.startsWith('[')) {
      section = line.slice(1, line.indexOf(']'));
      continue;
    }
    if (section === 'OnFrame_Enabled' && line.startsWith('$')) ++patches;
    if (!section || /^[#$+*]/.test(line) || !line.includes('=')) continue;
    const key = section + '.' + line.slice(0, line.indexOf('=')).trim();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return patches;
}

test('the player retains all upstream overrides and adds only requested CPU culling', async t => {
  const {filterIni, loadAllowlist} =
    await import(pathToFileURL(join(source, 'tools/gamesettings-filter.mjs')));
  const reference = loadAllowlist();
  const selected = playerPolicy(reference);
  const eligible = new RegExp(reference.discIds);
  const profiles = join(config.sourceDir, 'Data/Sys/GameSettings');
  const counts = new Map();
  const expected = [];
  let examined = 0, retained = 0, changes = 0, patches = 0;
  for (const name of readdirSync(profiles).sort()) {
    if (!name.endsWith('.ini') || !eligible.test(name)) continue;
    ++examined;
    const text = readFileSync(join(profiles, name), 'utf8');
    patches += inventory(text, counts);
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
      expected.push(name);
      assert.equal(readFileSync(join(settingsDirectory, name), 'utf8'), after, name);
    }
  }
  assert.deepEqual(readdirSync(settingsDirectory).sort(), expected);
  const assignments = [...counts.values()].reduce((a, b) => a + b, 0);
  assert.deepEqual({examined, keys:counts.size, assignments, retained, changes, patches},
    {examined:596, keys:43, assignments:512, retained:193, changes:8, patches:74});
  const included = new Set(selected.keys.map(k => k.section + '.' + k.key));
  for (const key of [...counts.keys()].sort())
    t.diagnostic(`${included.has(key) ? 'linked' : 'omitted'} ${key} ${counts.get(key)}`);
});
