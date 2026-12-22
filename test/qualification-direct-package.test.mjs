// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {digest,requiredRuntime,verifyPackage} from '../scripts/player-package.mjs';
import {directFiles,directHooks} from '../scripts/qualification/direct-package.mjs';
import {extra,gpu,planner,snapshot,worker} from '../scripts/qualification/snapshot.mjs';
import {directInterval,directSelection} from './qualification/romd/direct-input.mjs';
import {verifySelection} from './qualification/run.mjs';

const compiler = directFiles.get('paired-worker.wasm');
const source = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
const optimizer = gpu+'devices/aot-optimizer.js';
const translator = gpu+'devices/aot-orchestrator.js';
const present = existsSync(source+'aot-optimizer.js');

test('the direct adapter consumes the padded trailer on translation and lowers only claimed owners',
  {skip:!present},() => {
    const input = readFileSync(source+'aot-optimizer.js','utf8');
    const engine = readFileSync(source+'aot-orchestrator.js','utf8');
    const [plan,translate] = directHooks(input,engine);
    assert.ok(translate.includes('direct.capture(m,f,result.fragment,at+4*Math.ceil(codeLength/4));'));
    assert.ok(plan.indexOf('direct.remember(') > 0 &&
      plan.indexOf('direct.remember(') < plan.indexOf('fragments.push(r.fragment'));
    assert.ok(plan.indexOf('claimEntries(result.fragments)') > 0 &&
      plan.indexOf('claimEntries(result.fragments)') < plan.indexOf('direct.lower(fragments)'));
    assert.throws(() => directHooks(input+input,engine));
    assert.throws(() => directHooks(input,engine.replace('codeLength), relocs','codeLength), other')));
  });

test('a direct lab shares the pinned implementation and isolates the choice from other labs',
  {skip:!present || !existsSync(compiler)},t => {
    const root = mkdtempSync(join(tmpdir(),'direct-pair-'));
    t.after(() => rmSync(root,{recursive:true,force:true}));
    const assets = new Map(requiredRuntime.map(name => [name,Buffer.from(name)]));
    assets.set(planner,readFileSync('browser/regions.js'));
    assets.set(optimizer,readFileSync(source+'aot-optimizer.js'));
    assets.set(translator,readFileSync(source+'aot-orchestrator.js'));
    assets.set('licenses/example.txt',Buffer.from('notice'));
    assets.set('sources.json',Buffer.from('{}'));
    const additions = new Map([[worker,Buffer.from('batch')]]);
    for (const name of ['adapter.js','pipeline.js','lower.js','relocations.js','swap.js'])
      additions.set(extra+name,Buffer.from(name));
    const files = new Map([...directFiles].map(([name,path]) => [name,readFileSync(path)]));
    const build = () => snapshot(root,assets,additions,undefined,files);
    const pair = build();
    assert.equal(pair.direct.sha256,digest(readFileSync(compiler)));
    assert.notEqual(pair.baseline.directory,pair.rust.directory);
    for (const variant of ['baseline','rust']) {
      const entry = pair[variant], dir = join(root,entry.directory);
      assert.equal(verifyPackage(dir).manifestSha256,entry.manifestSha256);
      assert.deepEqual(readFileSync(join(dir,pair.direct.file)),readFileSync(compiler));
      const text = readFileSync(join(dir,planner),'utf8');
      assert.ok(text.includes("'"+pair.direct.sha256+"', "+(variant === 'rust')+");"));
      assert.ok(!text.includes('attachQualification'));
      const selected = verifySelection(variant,{variant,identity:entry.manifestSha256,diagnostics:true},
        {variant,pair,diagnostics:true},pair);
      assert.equal(selected.direct.apply,variant === 'rust');
      assert.equal(selected.worker,variant === 'rust' ? pair.direct.sha256 : undefined);
    }
    assert.throws(() => snapshot(root,assets,additions),/separate lab/);
    assert.throws(() => snapshot(root,assets,additions,new Map(),files));
    files.set('paired-worker.wasm',Buffer.from('0061736d01000000','hex'));
    assert.throws(build,/ABI/);
    assert.deepEqual(JSON.parse(readFileSync(join(root,'qualification.json'))),pair);
  });

test('a direct selection requires its own module, LAB1 and exclusive control',() => {
  const direct = {abi:'paired_v1',trailer:'LAB1',file:gpu+'direct/paired-worker.wasm',sha256:'a'.repeat(64)};
  const base = {direct,worker:{sha256:'b'.repeat(64)}};
  for (const bad of [{abi:'region.batch_v1'},{trailer:null},{file:worker},{sha256:'bad'},
    {sha256:base.worker.sha256}]) assert.throws(() => directSelection({...base,direct:{...direct,...bad}},'rust'));
  for (const other of [{placement:true},{assembly:'worker'}])
    assert.throws(() => directSelection({...base,...other},'baseline'));
  const start = {hot:95,cold:4,fallback:120,interpreted:1};
  assert.deepEqual(directInterval(start,{...start,hot:99}),{hot:4,cold:0,fallback:0,interpreted:0});
  for (const bad of [0,NaN,Number.MAX_SAFE_INTEGER+1,undefined])
    assert.throws(() => directInterval(start,{...start,hot:bad}));
});
