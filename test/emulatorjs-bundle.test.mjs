// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import {version as releaseVersion} from '../scripts/player-package.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {bundle} from '../scripts/bundle-emulatorjs.mjs';
import {buildRecord, verifiedOutputs} from '../scripts/player-build.mjs';
import {frontendData} from '../scripts/serve-emulatorjs.mjs';

test('a clean link binds the exact staged resources to its integration revision', t => {
  const root = mkdtempSync(join(tmpdir(), 'player-link-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const file = join(root, 'worker.js');
  writeFileSync(file, 'initial');
  const inputs = new Map([['/data/worker.js', file], ['/disc.js', Buffer.from('disc')]]);
  const source = 'sha256:' + 'a'.repeat(64);
  const record = buildRecord(source, inputs);
  assert.throws(() => buildRecord('', inputs), /committed/);
  assert.throws(() => verifiedOutputs('sha256:' + 'b'.repeat(64), inputs, record), /changed/);
  const snapshot = verifiedOutputs(source, new Map([...inputs].reverse()), record);
  inputs.delete('/disc.js');
  assert.throws(() => verifiedOutputs(source, inputs, record), /changed/);
  inputs.set('/disc.js', Buffer.from('disc'));
  writeFileSync(file, 'other');
  assert.throws(() => verifiedOutputs(source, inputs, record), /changed/);
  assert.equal(snapshot.get('/data/worker.js').toString(), 'initial');
});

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
    version:releaseVersion, files:{'data/loader.js':'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'}
  });
  assert.equal(readFileSync(join(out, 'data/loader.js'), 'utf8'), 'abc');
  assert.throws(() => bundle(out, assets), /EEXIST/);
  const invalid = join(root, 'invalid');
  assert.throws(() => bundle(invalid, [['/data/../../escape.js',source]]), /route/);
  assert.equal(existsSync(join(root, 'escape.js')), false);
  assert.equal(existsSync(join(invalid, 'manifest.json')), false);
});

test('source and license entries are hashed in stable order and paths stay flat', t => {
  const root = mkdtempSync(join(tmpdir(), 'dolphin-license-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const entries = [['/sources.json', Buffer.from('{}')], ['/licenses/dolphin.txt', Buffer.from('abc')]];
  const manifests = [entries, [...entries].reverse()].map((assets, index) => {
    const out = join(root, String(index));
    bundle(out, assets);
    return readFileSync(join(out, 'manifest.json'), 'utf8');
  });
  assert.equal(manifests[0], manifests[1]);
  const items = JSON.parse(manifests[0]).files;
  assert.deepEqual(Object.keys(items), ['licenses/dolphin.txt', 'sources.json']);
  assert.equal(items['licenses/dolphin.txt'], 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  for (const [index, name] of ['/licenses/a/b.txt', '/licenses/../data.txt', '/sources.txt'].entries())
    assert.throws(() => bundle(join(root, 'bad' + index), [[name, Buffer.from('')]]), /route/);
});

test('release inputs reject linked files, linked directories and non-files before publishing', t => {
  const root = mkdtempSync(join(tmpdir(), 'dolphin-links-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const source = join(root, 'private');
  mkdirSync(source);
  writeFileSync(join(source, 'file.js'), 'private');
  symlinkSync(source, join(root, 'dir'));
  symlinkSync(join(source, 'file.js'), join(root, 'link.js'));
  for (const [i, path] of ['dir/file.js', 'link.js', 'private'].entries()) {
    const out = join(root, String(i));
    assert.throws(() => bundle(out, [['/data/loader.js', join(root, path)]]), /regular release input/);
    assert.equal(existsSync(join(out, 'manifest.json')), false);
    assert.equal(existsSync(join(out, 'data/loader.js')), false);
  }
  assert.throws(() => indexCall('notice', join(root, 'dir/file.js')), /Invalid release input/);
});

const env = {...process.env, GIT_ALLOW_PROTOCOL:'file', GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_CONFIG_NOSYSTEM:'1', GIT_DEFAULT_HASH:'sha1'};
const git = (folder, ...args) => execFileSync('git', ['-C', folder, ...args], {env});
function repository(t) {
  const root = mkdtempSync(join(tmpdir(), 'dolphin-pins-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  git(root, 'init', '-q', '-b', 'main');
  return root;
}
function commit(root) {
  git(root, 'add', '--all');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', 'fixture');
  return git(root, 'rev-parse', 'HEAD').toString().trim();
}
function indexCall(name, root, ...args) {
  const program = `
import json, runpy, sys
from pathlib import Path
fn = runpy.run_path('scripts/emulatorjs-sources.py')[sys.argv[1]]
print(json.dumps(fn(Path(sys.argv[2]), *sys.argv[3:])))
`;
  return JSON.parse(execFileSync('python3', ['-B', '-c', program, name, root, ...args],
    {env, stdio:'pipe'}));
}

test('only pinned frontend assets are routed and source metadata rejects local additions', t => {
  const root = repository(t);
  mkdirSync(join(root, 'data/cores'), {recursive:true});
  for (const file of ['loader.js', 'style.css', 'cores/unrelated.js', 'emulator.min.js', 'notes.txt'])
    writeFileSync(join(root, 'data', file), file);
  writeFileSync(join(root, '.gitignore'), 'ignored.js\n');
  const pin = commit(root);
  assert.equal(indexCall('check_pin', root, pin), null);
  writeFileSync(join(root, 'data/ignored.js'), 'ignored');
  writeFileSync(join(root, 'data/local.json'), 'untracked');
  assert.deepEqual(frontendData(root, pin), ['data/loader.js','data/style.css']);
  assert.throws(() => indexCall('check_pin', root, pin), /Unexpected source checkout/);
  symlinkSync('loader.js', join(root, 'data/linked.js'));
  assert.throws(() => frontendData(root, commit(root)), /regular tracked/);
  assert.throws(() => indexCall('check_pin', root, pin), /Unexpected source checkout/);
});

test('integration identity survives a depth-one clone and ignores non-runtime history', t => {
  const root = repository(t);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/entry.js'), 'first');
  commit(root);
  const identity = () => indexCall('integration_identity', root);
  const first = identity();
  const raw = git(root, 'ls-tree', '-r', '-z', 'HEAD', '--', 'src/entry.js');
  assert.equal(first.revision, 'sha256:' + createHash('sha256').update(raw).digest('hex'));
  writeFileSync(join(root, 'src/README.md'), 'docs');
  writeFileSync(join(root, 'test.mjs'), 'unrelated');
  commit(root);
  assert.deepEqual(identity(), first);
  const clone = mkdtempSync(join(tmpdir(), 'dolphin-shallow-'));
  t.after(() => rmSync(clone, {recursive:true, force:true}));
  git(root, 'clone', '-q', '--depth=1', pathToFileURL(root).href, clone);
  assert.equal(git(clone, 'rev-parse', '--is-shallow-repository').toString().trim(), 'true');
  assert.deepEqual(indexCall('integration_identity', clone), first);
  writeFileSync(join(root, 'src/new.js'), 'local');
  assert.throws(identity, /Commit the integration inputs/);
  commit(root);
  assert.notEqual(identity().revision, first.revision);
  writeFileSync(join(root, 'src/entry.js'), 'changed');
  assert.throws(identity, /Commit the integration inputs/);
});
