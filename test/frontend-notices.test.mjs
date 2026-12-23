// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const asset = 'data/src/nipplejs.js';
const distribution = '/* synthetic touch controller */';
const license = 'notices/nipplejs-LICENSE';

// The unit job runs before fetching EmulatorJS. Pin a miniature script in
// this process only. The real license and all package metadata stay pinned.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'frontend-notices-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  for (const name of ['data/src','notices']) mkdirSync(join(dir,name),{recursive:true});
  for (const file of ['frontend_notices.py',license]) copyFileSync('scripts/'+file,join(dir,file));
  const write = (path,text) => writeFileSync(join(dir,path),text);
  write('package.json',JSON.stringify({dependencies:{nipplejs:'^0.10.2'}}));
  write(asset,distribution+'\n');
  const program = `
import json
from pathlib import Path
import frontend_notices
assert frontend_notices.DIST_SHA256 == 'b6a612a11381a67a0f0c16166448183e1c160609d370713a1aa5625d1c087253'
frontend_notices.DIST_SHA256 = '${sha256(distribution)}'
print(json.dumps(frontend_notices.nipplejs_notice(Path("."))))
`;
  const read = () => JSON.parse(execFileSync('python3',['-B','-c',program],{cwd:dir,stdio:'pipe'}));
  return {dir,write,read};
}

test('the source index records the npm archive, exact MIT notice and runtime change', t => {
  const [pin,text] = fixture(t).read();
  assert.equal(pin.license,'MIT');
  assert.equal(pin.version,'0.10.2');
  assert.equal(pin.revision,'9fca6e72bb99318d69092075015140179f4e32bf');
  assert.equal(pin.archive.source,'https://registry.npmjs.org/nipplejs/-/nipplejs-0.10.2.tgz');
  assert.equal(pin.archive.integrity,'sha512-XGxFY8C2DOtobf1fK+MXINTzkkXJLjZDDpfQhOUZf4TSytbc9s4bmA0lB9eKKM8iDivdr9NQkO7DpIQfsST+9g==');
  assert.deepEqual(pin.archive.distribution,{file:'package/dist/nipplejs.js',sha256:sha256(distribution)});
  assert.deepEqual(pin.archive.notice,{file:'package/LICENSE',sha256:sha256(text)});
  assert.equal(sha256(text),'c2b08e655eae157edbeced89a20f684ff83b588f05813332440f7ccde09a3e33');
  assert.equal(text,readFileSync('scripts/'+license,'utf8')+'\n');
  assert.equal(pin.runtime.file,asset);
  assert.equal(pin.runtime.sha256,sha256(distribution+'\n'));
});

test('the dependency range and every runtime byte including the final LF must match', t => {
  const {read,write} = fixture(t);
  for (const value of [distribution,distribution+'\r\n',distribution+'\n\n','other\n']) {
    write(asset,value);
    assert.throws(read,/Unexpected EmulatorJS nipplejs script/);
  }
  write(asset,distribution+'\n');
  write('package.json',JSON.stringify({dependencies:{nipplejs:'^0.10.3'}}));
  assert.throws(read,/Unexpected EmulatorJS nipplejs dependency/);
});

test('a changed, missing or redirected notice aborts packaging', t => {
  const {dir,read,write} = fixture(t);
  write(license,'changed');
  assert.throws(read,/Mismatched nipplejs license/);
  rmSync(join(dir,license));
  assert.throws(read,/FileNotFoundError/);
  write('copy',readFileSync('scripts/'+license));
  symlinkSync('../copy',join(dir,license));
  assert.throws(read,/Invalid nipplejs input/);
});
