// SPDX-License-Identifier: GPL-2.0-or-later
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './build-fixture.mjs';
import { archiveCore } from '../scripts/core-archive.mjs';

test('archive and loader cache key ignore paths and mtimes but track core changes', t => {
  function pack(time, payload, mode = 0o644) {
    const directory = fixture(t);
    const out = join(directory, 'core.data');
    for (const file of ['dolphin_libretro.js', 'dolphin_libretro.wasm', 'core.json', 'build.json', 'license.txt']) {
      const target = join(directory, file);
      writeFileSync(target, file === 'dolphin_libretro.js' ? payload : file);
      chmodSync(target, mode);
      utimesSync(target, time, time);
    }
    const key = archiveCore(directory, out);
    assert.ok(Number.isSafeInteger(key) && key > 0);
    return {key, bytes:readFileSync(out)};
  }
  const first = pack(1500000000, 'code');
  assert.deepEqual(first, pack(1700000000, 'code', 0o700));
  assert.throws(() => pack(1500000000, process.cwd() + '/private'), /Local path/);
  assert.notEqual(first.key, pack(1500000000, 'other').key);
});
