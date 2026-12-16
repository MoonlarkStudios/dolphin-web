// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {bundle} from '../scripts/bundle-emulatorjs.mjs';

test('player package covers only declared frontend files and refuses replacement', t => {
  const root = mkdtempSync(join(tmpdir(), 'dolphin-bundle-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const source = join(root, 'input.js');
  const out = join(root, 'package');
  writeFileSync(source, 'abc');
  writeFileSync(join(root, 'unrelated.js'), 'unrelated');
  const assets = new Map([['/data/loader.js',source]]);
  bundle(out, assets);
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'manifest.json'))), {
    version:'4.2.3-1', files:{'data/loader.js':'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'}
  });
  assert.equal(readFileSync(join(out, 'data/loader.js'), 'utf8'), 'abc');
  assert.throws(() => bundle(out, assets), /EEXIST/);
  const invalid = join(root, 'invalid');
  assert.throws(() => bundle(invalid, [['/data/../../escape.js',source]]), /route/);
  assert.equal(existsSync(join(root, 'escape.js')), false);
  assert.equal(existsSync(join(invalid, 'manifest.json')), false);
});
