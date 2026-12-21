// SPDX-License-Identifier: GPL-2.0-or-later
// Recreate the two crates whose notices only ship at the workspace root.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

// Blob IDs from the upstream Git trees, independent of the package hashes.
const crates = [
  {
    name:'naga', version:'26.0.0', license:'MIT OR Apache-2.0', repository:'gfx-rs/wgpu',
    checksum:'916cbc7cb27db60be930a4e2da243cf4bc39569195f22fd8ee419cd31d5b662c',
    commit:'03f1b535ca2356d4d490540e76480b0116cf7d7f',
    files:{
      'LICENSE.APACHE':'d9a10c0d8e868ebf8da0b3dc95bb0be634c34bfe',
      'LICENSE.MIT':'4699691b8ed37738afcbcd591c91f7759472c3d0'
    }
  },
  {
    name:'spirv', version:'0.3.0+sdk-1.3.268.0', license:'Apache-2.0', repository:'gfx-rs/rspirv',
    checksum:'eda41003dc44290527a59b13432d4a0379379fa074b70174882adfbdfd917844',
    commit:'e91a5debc10c395b36db7721dfff6326d697a1e2',
    files:{LICENSE:'d645695673349e3947e8e5ae42332d0ac3164cd7'}
  }
];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'dolphin-notices-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const bridge = join(root,'tools/naga-spirv-wgsl');
  const vendor = join(bridge,'vendor');
  const notices = join(root,'notices');
  cpSync('scripts/notices',notices,{recursive:true});
  copyFileSync('scripts/emulatorjs-sources.py',join(root,'collector.py'));
  let lock = '';
  for (const {name,version,checksum,license,repository,commit} of crates) {
    const folder = join(vendor,name);
    mkdirSync(folder,{recursive:true});
    const identity = `name = "${name}"\nversion = "${version}"\n`;
    lock += `[[package]]\n${identity}checksum = "${checksum}"\n`;
    writeFileSync(join(folder,'Cargo.toml'),
      `[package]\n${identity}license = "${license}"\nrepository = "https://github.com/${repository}"\n`);
    writeFileSync(join(folder,'.cargo_vcs_info.json'),JSON.stringify({git:{sha1:commit},path_in_vcs:name}));
  }
  writeFileSync(join(bridge,'Cargo.lock'),lock);
  const program = `
import json, runpy
from pathlib import Path
collect = runpy.run_path("collector.py")["crate_notices"]
print(json.dumps(collect(Path("."), {"useVendoredCrates":True})))
`;
  const read = () => JSON.parse(execFileSync('python3',['-B','-c',program],{cwd:root,stdio:'pipe'}));
  return {read,notices,vendor,bridge,lock};
}

test('offline notice bodies match the pinned workspace blobs and source index', t => {
  const {read,notices} = fixture(t);
  const [index,text] = read();
  assert.equal(index.length,crates.length);
  for (const {name,files,repository,commit} of crates) {
    const expected = Object.entries(files).map(([file,blob]) => {
      const body = readFileSync(join(notices,name+'-'+file));
      const source = `https://github.com/${repository}/blob/${commit}/${file}`;
      assert.equal(createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex'),blob);
      assert.ok(text.includes(source+'\n\n'+body.toString()));
      return {source,sha256:createHash('sha256').update(body).digest('hex')};
    });
    assert.deepEqual(index.find(crate => crate.name === name).notices,expected);
  }
});

test('a new checksum or source commit cannot inherit the old notices', t => {
  const {read,bridge,lock,vendor} = fixture(t);
  writeFileSync(join(bridge,'Cargo.lock'),lock.replace(crates[0].checksum,'a'.repeat(64)));
  assert.throws(read,/Mismatched notice source for naga/);
  writeFileSync(join(bridge,'Cargo.lock'),lock);
  writeFileSync(join(vendor,'spirv/.cargo_vcs_info.json'),
    JSON.stringify({git:{sha1:'a'.repeat(40)},path_in_vcs:'spirv'}));
  assert.throws(read,/Mismatched notice source for spirv/);
});

test('missing or modified workspace notices fail before packaging', t => {
  const {read,notices} = fixture(t);
  const file = join(notices,'naga-LICENSE.MIT');
  writeFileSync(file,'replacement text');
  assert.throws(read,/Mismatched naga notice LICENSE.MIT/);
  rmSync(file);
  assert.throws(read,/FileNotFoundError/);
});
