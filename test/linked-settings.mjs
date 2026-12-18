// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {settingsDigest} from '../scripts/game-settings.mjs';

// Review the policy and its upstream inputs together when changing the pin.
// The aggregate covers names and contents without listing any game IDs here.
const digest = '213cbac36858f8d5eec4fc6a7fa5f55954f08054257a93c013e8e7348d4f237c';

export const settingsDirectory = 'libretro-build/gamesettings-' + digest;

export function checkLinkedSettings(wasm) {
  const dir = settingsDirectory;
  assert.equal(settingsDigest(dir), digest);
  const files = readdirSync(dir);
  assert.equal(files.length, 194);
  const prefix = '/dolphin-sys/GameSettings/';
  let count = 0, culled = 0;
  for (let at = wasm.indexOf(prefix); at !== -1; at = wasm.indexOf(prefix, at + prefix.length)) ++count;
  assert.equal(count, files.length, 'Unexpected embedded settings count');
  for (const file of files) {
    const body = readFileSync(join(dir, file), 'utf8');
    if (body.includes('CPUCull = True\n')) ++culled;
    assert.ok(wasm.includes(prefix + file + '\0' + body), 'Missing or stale embedded profile ' + file);
  }
  assert.equal(culled, 8);
}
