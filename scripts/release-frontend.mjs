// SPDX-License-Identifier: GPL-2.0-or-later
import {gzipSync} from 'node:zlib';
import {unpackCore, RawDisc} from '../emulatorjs/release-core.mjs';
import {core,digest} from './player-package.mjs';

function replace(text,anchor,replacement) {
  const parts = text.split(anchor);
  if (parts.length !== 2) throw Error('Unexpected pinned EmulatorJS frontend');
  return parts.join(replacement);
}

// Development and differential tools retain their original 7z inputs.
// Only the five independently inspected members enter the release payload.
export function packageCore(files) {
  const names = ['dolphin_libretro.js','dolphin_libretro.wasm','core.json','build.json','license.txt'];
  const members = names.map(name => {
    const bytes = files[name];
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw Error('Missing Dolphin core member');
    return [name,bytes.length];
  });
  const raw = Buffer.concat(names.map(name => files[name]));
  if (raw.length > 64*1024*1024) throw Error('Oversized Dolphin core');
  const data = gzipSync(raw,{level:6});
  const hash = digest(data);
  const script = '// SPDX-License-Identifier: GPL-2.0-or-later\n' +
    'window.EJS_COMPRESSION = ' + RawDisc + ';\n' +
    'window.EJS_unpackDolphin = data => (' + unpackCore + ')(data,"' + hash + '",' +
    JSON.stringify(members) + ');\n';
  return {data,script:Buffer.from(script),buildStart:1+Number.parseInt(hash.slice(0,12),16)};
}

export function prepareFrontend(assets,files) {
  const {data,script,buildStart} = packageCore(files);
  const report = '/data/cores/reports/dolphin.json';
  const source = name => assets.get(name).toString('utf8');
  let loader = source('/data/loader.js');
  for (const file of ['shaders.js','socket.io.min.js']) {
    loader = replace(loader,'        "' + file + '",\n','');
    if (!assets.delete('/data/src/'+file)) throw Error('Unexpected frontend input');
  }
  loader = replace(loader,
    'config.shaders = Object.assign({}, window.EJS_SHADERS, window.EJS_shaders ? window.EJS_shaders : {});',
    'config.shaders = null;');
  let emulator = source('/data/src/emulator.js');
  emulator = replace(emulator,
    'this.netplayEnabled = (window.EJS_DEBUG_XX === true) && (window.EJS_EXPERIMENTAL_NETPLAY === true);',
    'this.netplayEnabled = false;');
  emulator = replace(emulator,'["zip", "rar"].includes(this.compression.isCompressed(data))',
    'this.compression.isCompressed(data)');
  emulator = replace(emulator,
    'this.checkCompression(new Uint8Array(data), this.localization("Decompress Game Core")).then((data) => {',
    'window.EJS_unpackDolphin(new Uint8Array(data)).then((data) => {');
  emulator = replace(emulator,'this.initGameCore(js, wasm, thread);\n            });',
    'this.initGameCore(js, wasm, thread);\n            }, () => this.startGameError("Invalid Dolphin core package"));');
  if (!assets.delete('/data/compression/extract7z.js')) throw Error('Unexpected decoder inputs');
  assets.set('/data/loader.js',Buffer.from(loader));
  assets.set('/data/src/emulator.js',Buffer.from(emulator));
  assets.set('/data/src/compression.js',script);
  assets.set('/'+core,data);
  assets.set(report,Buffer.from(JSON.stringify({...JSON.parse(source(report)),buildStart})));
}
