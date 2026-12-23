// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {gzipSync} from 'node:zlib';
import {digest} from '../scripts/player-package.mjs';
import {packageCore} from '../scripts/release-frontend.mjs';
import {RawDisc,unpackCore} from '../emulatorjs/release-core.mjs';

test('the embedded release loader recovers only the five checked build inputs',async () => {
  const files = {'dolphin_libretro.js':Buffer.from('boot'), 'dolphin_libretro.wasm':Buffer.from([0,97,115,109]),
    'license.txt':Buffer.from('notice'), 'core.json':Buffer.from('{}'), 'build.json':Buffer.from('42')};
  const {script,data,buildStart} = packageCore({...files,private:Buffer.from('excluded')});
  assert.deepEqual(packageCore(files),{script,data,buildStart});
  assert.throws(() => packageCore({...files,'dolphin_libretro.wasm':Buffer.alloc(0)}));
  const window = {};
  runInNewContext(script.toString(),{window,crypto,Response,DecompressionStream});
  const unpacked = await window.EJS_unpackDolphin(data);
  assert.deepEqual(Object.keys(unpacked).sort(),Object.keys(files).sort());
  for (const key of Object.keys(files)) {
    assert.deepEqual(Buffer.from(unpacked[key]),files[key]);
    assert.equal(unpacked[key].buffer.byteLength,files[key].length);
  }
  data[0] ^= 1;
  await assert.rejects(window.EJS_unpackDolphin(data),/Unexpected/);
  const payload = gzipSync(Buffer.from('ab'));
  await assert.rejects(unpackCore(payload,digest(payload),[['a',1]]),/Oversized/);
  await assert.rejects(unpackCore(payload,digest(payload),[['a',3]]),/Truncated/);
});

test('the disc callback never decodes or copies media',async () => {
  const media = new RawDisc();
  const image = Uint8Array.of(82,86,90,1);
  let received;
  assert.equal((await media.decompress(image,null,(name,data) => {
    assert.equal(name,'!!notCompressedData');
    received = data;
  }))['!!notCompressedData'],image);
  assert.equal(received,image);
  for (const prefix of [[80,75,3,4],[55,122,188,175,39,28],[82,97,114,33,26,7]])
    await assert.rejects(media.decompress(Uint8Array.from(prefix)),/unpacked/);
});
