// SPDX-License-Identifier: GPL-2.0-or-later
// Reuse prepared modules on later launches of the same disc. Packaging
// replaces this with a digest of the core and every region asset. Modules
// from any other build never match. Unpackaged sources have no store.
const build = /* region build */ '';
const spawnStore = () => new Worker(new URL('./region-store-worker.js', import.meta.url), {type:'module'});

// Storage is optional. A missing, blocked, slow or damaged store reads as a
// miss. The worker keeps file access and compression off the page.
export function createRegionStore(signal, {identity = build, spawn = spawnStore, timeoutMs = 5000} = {}) {
  if (!identity) return;
  const added = [];
  let worker, waiting, found = false, saving = false;

  function stop() {
    signal.removeEventListener('abort', stop);
    worker?.terminate();
    worker = undefined;
    waiting?.reject(Error('Region store closed'));
    waiting = undefined;
  }
  function ask(message, limit, transfer = []) {
    return new Promise((resolve, reject) => {
      const timer = limit && setTimeout(stop, limit);
      const settle = finish => value => { clearTimeout(timer); finish(value); };
      waiting = {resolve:settle(resolve), reject:settle(reject)};
      worker.postMessage(message, transfer);
    });
  }
  return {
    // Resolves to the saved summary or null. Later calls refer to this disc.
    async find(discKey, key) {
      const slot = /[0-9a-f]{64}$/.exec(discKey)?.[0];
      if (!slot || signal.aborted) return null;
      try {
        worker = spawn();
        signal.addEventListener('abort', stop, {once:true});
        worker.onmessage = ({data}) => {
          const {resolve} = waiting ?? {};
          waiting = undefined;
          resolve?.(data);
        };
        worker.onerror = event => { event.preventDefault(); stop(); };
        worker.onmessageerror = stop;
        const saved = await ask({type:'find', slot, identity:JSON.stringify([identity, key])}, timeoutMs);
        found = Boolean(saved);
        return saved;
      } catch {
        stop();
        return null;
      }
    },
    // One module at a time in saved order. Rejects if the store stops.
    next:() => worker ? ask({type:'next'}, timeoutMs) : Promise.reject(Error('Region store closed')),
    // Hold a reference only. Preparation competes with a restored game, so
    // no copy or message happens before it ends.
    add({bytes, entries, members, layout}) {
      if (worker && !found) added.push({bytes, entries, members, layout});
    },
    // Takes ownership of every added buffer. Settles after the write.
    // Nothing is visible to a reader before then.
    async save(summary) {
      saving = true;
      try {
        const regions = added.splice(0);
        return Boolean(worker) && await ask({type:'save', summary, regions}, 0,
          regions.map(({bytes}) => bytes.buffer)) === true;
      } catch {
        return false;
      } finally {
        stop();
      }
    },
    async discard() {
      try {
        if (worker) await ask({type:'discard'}, timeoutMs);
      } catch {
        // The next launch replaces a slot that could not be removed.
      } finally {
        stop();
      }
    },
    // A write already in progress finishes in the background and then stops.
    close() { if (!saving) stop(); }
  };
}
