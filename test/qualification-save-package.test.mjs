// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {digest,requiredRuntime,verifyPackage} from '../scripts/player-package.mjs';
import {directArtifact,directAssets,directFiles} from '../scripts/qualification/direct-package.mjs';
import {packageOptions,packageQualification} from '../scripts/qualification/package.mjs';
import {extra,gpu,planner,snapshot,worker} from '../scripts/qualification/snapshot.mjs';

const abi = 'register_save_v1';
const save = directArtifact(abi);
const compiler = save.files.get(save.file);
const source = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
const read = paths => new Map([...paths].map(([name,path]) => [name,readFileSync(path)]));

test('register save requires an explicit, exclusive direct lab selection',async () => {
  assert.equal(packageOptions(['out']).at(-1),false);
  assert.equal(packageOptions(['out','--direct']).at(-1),true);
  assert.deepEqual(packageOptions(['out','--direct=register-save','--build-worker']),
    ['out',true,false,false,abi]);
  for (const bad of ['--direct','--direct=register-save','--direct=other'])
    assert.throws(() => packageOptions(['out','--direct=register-save',bad]),/Usage/);
  for (const bad of ['--placement','--isolate-assembly'])
    await assert.rejects(packageQualification(...packageOptions(['out','--direct=register-save',bad])),/isolated/);
  assert.throws(() => directArtifact('constructor'),/ABI/);
  assert.deepEqual(save.build,['-p','wasm-emitter','--example','register_save']);
  assert.equal(compiler,'compiler/target/wasm32-unknown-unknown/release/examples/register_save.wasm');
  assert.equal(save.files.get('backend.js'),'scripts/qualification/save-adapter.js');
  assert.equal(directFiles.get('backend.js'),'scripts/qualification/paired-adapter.js');
  assert.ok(save.files.has('register-save.js') && !save.files.has('paired-body.js'));
});

test('register save rejects a mismatched backend, extra bindings and an empty Wasm ABI',() => {
  const paths = new Map(save.files);
  paths.delete(save.file);
  const files = read(paths).set(save.file,Buffer.from('0061736d01000000','hex'));
  const check = input => directAssets(new Map(),gpu,input,abi);
  assert.throws(() => check(files),/ABI/);
  assert.throws(() => check(new Map(files).set('backend.js',readFileSync(directFiles.get('backend.js')))),/assets/);
  assert.throws(() => check(new Map(files).set('paired-body.js',Buffer.alloc(0))),/assets/);
  assert.throws(() => directAssets(new Map(),gpu,files),/assets/);
});

test('both arms share a verified register-save module and a lab cannot change direct ABI',
  {skip:!existsSync(compiler) || !existsSync(source+'aot-optimizer.js')},t => {
    const root = mkdtempSync(join(tmpdir(),'direct-save-'));
    t.after(() => rmSync(root,{recursive:true,force:true}));
    const assets = new Map(requiredRuntime.map(name => [name,Buffer.from(name)]));
    assets.set(planner,readFileSync('browser/regions.js'));
    for (const name of ['aot-optimizer.js','aot-orchestrator.js'])
      assets.set(gpu+'devices/'+name,readFileSync(source+name));
    assets.set('licenses/example.txt',Buffer.from('notice'));
    assets.set('sources.json',Buffer.from('{}'));
    const additions = new Map([[worker,Buffer.from('batch')]]);
    for (const name of ['adapter.js','pipeline.js','lower.js','relocations.js','swap.js'])
      additions.set(extra+name,Buffer.from(name));
    const files = read(save.files);
    const build = () => snapshot(root,assets,additions,undefined,files,abi);
    const pair = build();
    assert.deepEqual(pair.direct,{abi,trailer:'LAB1',file:gpu+'direct/register-save.wasm',
      sha256:digest(files.get(save.file))});
    assert.deepEqual(build(),pair);
    for (const variant of ['baseline','rust']) {
      const entry = pair[variant], dir = join(root,entry.directory);
      const checked = verifyPackage(dir);
      assert.equal(checked.manifestSha256,entry.manifestSha256);
      for (const [name,bytes] of files) assert.deepEqual(readFileSync(join(dir,gpu+'direct/'+name)),bytes);
      for (const name of ['paired-body.js','paired-worker.wasm'])
        assert.ok(!checked.routes.has('/'+gpu+'direct/'+name));
      const text = readFileSync(join(dir,planner),'utf8');
      assert.ok(text.includes("'"+pair.direct.sha256+"', "+(variant === 'rust')+");"));
      assert.ok(!text.includes('attachQualification'));
    }
    for (const name of ['region','register_save_slot_v1','__heap_base']) {
      const bytes = Buffer.from(files.get(save.file));
      const at = bytes.indexOf(name);
      assert.ok(at > 0);
      bytes[at] = 120;
      assert.throws(() => directAssets(assets,gpu,new Map(files).set(save.file,bytes),abi),/ABI/);
    }
    if (existsSync(directFiles.get('paired-worker.wasm')))
      assert.throws(() => snapshot(root,assets,additions,undefined,read(directFiles)),/separate lab/);
    assert.deepEqual(JSON.parse(readFileSync(join(root,'qualification.json'))),pair);
  });
