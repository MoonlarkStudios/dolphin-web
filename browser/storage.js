import {acquireWriterLock, createRecordStore, createUserDataMirror, openOpfsPrimitives,
  USER_DATA_ROOT} from './devices/user-data-store.js';
import {checkSaveState, validateSaveStateData} from './devices/memcard.js';

import {capacity, checkBudget, stopAndPersist} from './checkpoint.js';

export async function openStorage(core, mode, id, check) {
  const {FS} = core;
  let mirror, stopping = false, pending, nextSync = 0;
  if (mode === 'browser') {
    const lock = await acquireWriterLock();
    if (!lock.granted) throw Error('Browser saves unavailable: ' + lock.reason);
    mirror = createUserDataMirror({fs:FS, store:createRecordStore(await openOpfsPrimitives()),
      flushNative:() => stopping ? -1 : core._FlushMemoryCards()});
    await mirror.restore();
  }
  const slots = USER_DATA_ROOT + '/StateSaves';
  function slotPath(slot) {
    if (!/^[A-Za-z0-9]{6}$/.test(id) || !Number.isInteger(slot) || slot < 1 || slot > 9)
      throw Error('Invalid game or slot');
    return slots + '/' + id + '.s0' + slot;
  }
  async function flush() {
    await mirror?.flush();
    return !!mirror;
  }
  async function buffer(size, job) {
    if (!size || size > capacity) throw Error('Invalid state length');
    const address = core._malloc(size) >>> 0;
    if (!address) throw Error('Insufficient state memory');
    try { return await job(address); }
    finally { core._free(address); }
  }
  function validate(bytes) {
    checkBudget(bytes);
    checkSaveState(bytes, id);
    validateSaveStateData(bytes);
  }
  function snapshot() {
    return buffer(capacity, async address => {
      check(await core._browser_save(address, capacity));
      const length = core._browser_count() >>> 0;
      if (!length || length > capacity) throw Error('Invalid state returned');
      // slice() on a shared WASM heap would retain a SharedArrayBuffer.
      const bytes = new Uint8Array(length);
      bytes.set(core.HEAPU8.subarray(address, address + length));
      validate(bytes);
      return bytes;
    });
  }
  return {
    flush,
    sync(now, report) {
      if (!mirror || pending || now < nextSync) return;
      nextSync = now + 1000;
      pending = mirror.sync().catch(error => report(error.message)).finally(() => { pending = undefined; });
    },
    settle:() => pending,
    stop:() => stopAndPersist(flush, async () => {
      stopping = true;
      check(await core._browser_stop());
    }, flush),
    async save(slot) {
      const path = slotPath(slot);
      const bytes = await snapshot();
      FS.mkdirTree(slots);
      FS.writeFile(path + '.tmp', bytes);
      FS.rename(path + '.tmp', path);
      return flush();
    },
    async exportState() { return (await snapshot()).buffer; },
    async restore({slot, bytes}) {
      const data = slot === undefined ? new Uint8Array(bytes) : FS.readFile(slotPath(slot));
      validate(data);
      await buffer(data.length, async address => {
        core.HEAPU8.set(data, address);
        check(await core._browser_load(address, data.length));
      });
    }
  };
}
