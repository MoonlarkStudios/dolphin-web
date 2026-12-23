// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRegionStore} from '../emulatorjs/region-store.js';
import {installRegionStore} from '../emulatorjs/region-store-worker.js';

const disc = 'disc-v1:' + 'a'.repeat(64);
const other = 'disc-v1:' + 'b'.repeat(64);
const key = [1, 2, 3, 1024, 64, true];
const summary = {rewritten:7, direct:1, done:{total:2, compiled:2, refused:0, deferred:0}};
const modules = () => [4, 8].map(entry => ({bytes:new Uint8Array(5000).fill(entry), entries:[entry], layout:3,
  members:[{ranges:[[entry, entry + 4]], hash:'12345678aaaabbbb'}]}));

const regions = modules();

// The browser publishes a writable's contents only when it closes.
function fileSystem() {
  const files = new Map();
  let clock = 0;
  const missing = () => { throw new DOMException('missing', 'NotFoundError'); };
  const handle = name => ({
    async getFile() {
      const {body, lastModified} = files.get(name) ?? missing();
      return Object.assign(new Blob([body]), {lastModified});
    },
    async createWritable() {
      let next;
      return {
        async write(blob) {
          if (fs.full) throw new DOMException('full', 'QuotaExceededError');
          next = await blob.arrayBuffer();
        },
        async close() {
          if (fs.interrupt) throw Error('interrupted');
          files.set(name, {body:next, lastModified:++clock});
        },
        async abort() {}
      };
    }
  });
  const directory = {
    async getFileHandle(name, {create = false} = {}) {
      return create || files.has(name) ? handle(name) : missing();
    },
    async removeEntry(name) { files.delete(name) || missing(); },
    async *entries() { for (const name of files.keys()) yield [name, handle(name)]; }
  };
  const fs = {files, root:async () => ({getDirectoryHandle:async () => directory})};
  return fs;
}

// Run the real worker code. Each message crosses a structured clone.
function open(fs, {signal = new AbortController().signal, limit, ...options} = {}) {
  let stopped = 0;
  const spawn = () => {
    const worker = {
      postMessage(data, transfer) {
        const message = structuredClone(data, {transfer});
        queueMicrotask(() => scope.onmessage({data:message}));
      },
      terminate() { ++stopped; }
    };
    const scope = {postMessage(data, transfer) {
      const reply = structuredClone(data, {transfer});
      if (!stopped) queueMicrotask(() => worker.onmessage({data:reply}));
    }};
    installRegionStore(scope, fs.root, limit);
    return worker;
  };
  return {...createRegionStore(signal, {identity:'build', spawn, ...options}), stopped:() => stopped};
}

async function save(fs, discKey = disc, options) {
  const store = open(fs, options);
  assert.equal(await store.find(discKey, key), null);
  for (const region of modules()) store.add(region);
  const result = await store.save(summary);
  assert.equal(store.stopped(), 1);
  return result;
}

test('a later launch reads back identical modules in order', async () => {
  const fs = fileSystem();
  assert.equal(await save(fs), true);
  const store = open(fs);
  assert.deepEqual(await store.find(disc, key), {...summary, count:2});
  store.add(regions[0]);
  for (const region of regions) assert.deepEqual(await store.next(), region);
  store.close();
  store.close();
  assert.equal(store.stopped(), 1);
  await assert.rejects(store.next(), /closed/);
});

test('another disc, build, compiler choice or engine layout never matches', async () => {
  const fs = fileSystem();
  await save(fs);
  assert.equal(await open(fs).find(other, key), null);
  assert.equal(await open(fs, {identity:'next'}).find(disc, key), null);
  for (let i = 0; i < key.length; ++i)
    assert.equal(await open(fs).find(disc, key.with(i, 99)), null);
  assert.equal(await open(fs).find('unknown', key), null);
  assert.equal(createRegionStore(new AbortController().signal), undefined);
  // The new build takes over the slot.
  assert.equal(await save(fs, disc, {identity:'next'}), true);
  assert.equal(fs.files.size, 1);
  assert.equal(await open(fs).find(disc, key), null);
});

test('one damaged byte or a short file is a miss and the next save repairs it', async () => {
  const fs = fileSystem();
  await save(fs);
  const [[name, {body}]] = fs.files;
  for (const at of [0, 33, 40, body.byteLength - 1]) {
    const damaged = new Uint8Array(body.slice());
    damaged[at] ^= 1;
    fs.files.set(name, {body:damaged.buffer, lastModified:1});
    assert.equal(await open(fs).find(disc, key), null, 'byte ' + at);
  }
  for (const length of [0, 35, 60, body.byteLength - 1]) {
    fs.files.set(name, {body:body.slice(0, length), lastModified:1});
    assert.equal(await open(fs).find(disc, key), null, 'length ' + length);
  }
  assert.equal(await save(fs), true);
  assert.ok(await open(fs).find(disc, key));
});

test('an interrupted or refused write leaves the previous save intact', async () => {
  const fs = fileSystem();
  await save(fs);
  for (const fault of ['interrupt', 'full']) {
    fs[fault] = true;
    assert.equal(await save(fs, disc, {identity:'next'}), false);
    fs[fault] = false;
    assert.ok(await open(fs).find(disc, key), fault);
  }
});

test('two tabs can save the same disc and the last complete file wins', async () => {
  const fs = fileSystem();
  assert.deepEqual(await Promise.all([save(fs), save(fs)]), [true, true]);
  assert.equal(fs.files.size, 1);
  assert.ok(await open(fs).find(disc, key));
});

test('the size limit removes the oldest disc and refuses an oversized one', async () => {
  const fs = fileSystem();
  await save(fs);
  const [{body}] = fs.files.values();
  const limit = body.byteLength + 10;
  assert.equal(await save(fs, other, {limit}), true);
  assert.deepEqual([...fs.files.keys()], ['b'.repeat(64) + '.bin']);
  assert.equal(await save(fs, disc, {limit:body.byteLength - 1}), false);
  assert.deepEqual([...fs.files.keys()], ['b'.repeat(64) + '.bin']);
});

test('a discarded save is not offered again', async () => {
  const fs = fileSystem();
  await save(fs);
  const store = open(fs);
  await store.find(disc, key);
  await store.discard();
  assert.equal(store.stopped(), 1);
  assert.equal(fs.files.size, 0);
});

test('blocked, silent or cancelled storage never holds up preparation', async () => {
  const blocked = {root:async () => { throw new DOMException('blocked', 'SecurityError'); }};
  assert.equal(await open(blocked).find(disc, key), null);
  const refused = open(blocked, {spawn() { throw Error('no worker'); }});
  assert.equal(await refused.find(disc, key), null);
  refused.add(regions[0]);
  assert.equal(await refused.save(summary), false);
  const silent = {postMessage() {}, terminate() {}};
  assert.equal(await open(blocked, {spawn:() => silent, timeoutMs:5}).find(disc, key), null);
  const controller = new AbortController();
  const pending = open(blocked, {signal:controller.signal, spawn:() => silent}).find(disc, key);
  controller.abort();
  assert.equal(await pending, null);
});

test('closing waits for a write in progress but retirement stops it', async () => {
  const fs = fileSystem();
  for (const retire of [false, true]) {
    const controller = new AbortController();
    const store = open(fs, {signal:controller.signal, identity:String(retire)});
    await store.find(disc, key);
    store.add(modules()[0]);
    const saved = store.save(summary);
    store.close();
    assert.equal(store.stopped(), 0);
    if (retire) controller.abort();
    assert.equal(await saved, !retire);
    assert.equal(store.stopped(), 1);
  }
});
