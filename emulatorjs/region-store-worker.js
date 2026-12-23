// SPDX-License-Identifier: GPL-2.0-or-later
// One file per disc in this origin's private file system:
//   SHA-256 of the rest | index length | gzip index | gzip modules
// The browser swaps in a finished file on close. An interrupted write leaves
// the previous one. The digest catches damage before any module is queued.
const folder = 'regions';
const budget = 256 * 1024 * 1024;
const prefix = 36;

const through = (data, stream) => new Response(new Blob([data]).stream().pipeThrough(stream)).arrayBuffer();
const pack = data => through(data, new CompressionStream('gzip'));
const unpack = data => through(data, new DecompressionStream('gzip'));
const sha256 = async data => new Uint8Array(await crypto.subtle.digest('SHA-256', data));

// The game is already running. Rest three times as long as each module took
// so compression uses about a quarter of one core.
export async function encode(identity, summary, regions) {
  const modules = [], bodies = [];
  for (const {bytes, ...region} of regions) {
    const start = performance.now();
    const body = await pack(bytes);
    await new Promise(resolve => setTimeout(resolve, 3 * (performance.now() - start)));
    modules.push({...region, size:body.byteLength});
    bodies.push(body);
  }
  const index = await pack(JSON.stringify({identity, summary, modules}));
  const length = Uint32Array.of(index.byteLength);
  const rest = await new Blob([length, index, ...bodies]).arrayBuffer();
  return new Blob([await sha256(rest), rest]);
}

// Returns null unless every byte is intact and the identity matches exactly.
export async function decode(file, identity) {
  const data = await file.arrayBuffer();
  if (data.byteLength < prefix) return null;
  const actual = await sha256(new Uint8Array(data, 32));
  if (new Uint8Array(data, 0, 32).some((byte, i) => byte !== actual[i])) return null;
  const [length] = new Uint32Array(data, 32, 1);
  const index = JSON.parse(await new Response(await unpack(new Uint8Array(data, prefix, length))).text());
  if (index.identity !== identity) return null;
  let offset = prefix + length;
  const modules = index.modules.map(({size, ...region}) => {
    const body = new Uint8Array(data, offset, size);
    offset += size;
    return {region, body};
  });
  return {
    summary:index.summary, count:modules.length,
    read:async i => ({...modules[i].region, bytes:new Uint8Array(await unpack(modules[i].body))})
  };
}

// Remove the oldest saves first. A removed game is prepared again and saved.
export async function prune(directory, keep, limit = budget) {
  const files = [];
  for await (const [name, handle] of directory.entries()) {
    const {size, lastModified} = await handle.getFile();
    files.push({name, size, lastModified});
  }
  let total = files.reduce((sum, {size}) => sum + size, 0);
  for (const {name, size} of files.sort((a, b) => a.lastModified - b.lastModified)) {
    if (total <= limit) break;
    if (name === keep) continue;
    await directory.removeEntry(name);
    total -= size;
  }
}

export function installRegionStore(scope, root = () => navigator.storage.getDirectory(), limit = budget) {
  let directory, name, identity, saved, cursor = 0, ahead;
  const read = () => {
    ahead = cursor < saved.count ? saved.read(cursor++) : undefined;
    ahead?.catch(() => {});
  };
  const actions = {
    async find(message) {
      name = message.slot + '.bin';
      identity = message.identity;
      directory = await (await root()).getDirectoryHandle(folder, {create:true});
      try {
        saved = await decode(await (await directory.getFileHandle(name)).getFile(), identity);
      } catch {
        // Absent, replaced by another tab during the read, or unreadable.
        saved = null;
      }
      if (!saved) return null;
      read();
      return {...saved.summary, count:saved.count};
    },
    async next() {
      const region = await ahead;
      read();
      return region;
    },
    async save({summary, regions}) {
      const file = await encode(identity, summary, regions);
      if (file.size > limit) return false;
      const output = await (await directory.getFileHandle(name, {create:true})).createWritable();
      try {
        await output.write(file);
        await output.close();
      } catch (error) {
        await output.abort().catch(() => {});
        throw error;
      }
      await prune(directory, name, limit);
      return true;
    },
    async discard() {
      await directory.removeEntry(name);
      return true;
    }
  };
  scope.onmessage = async ({data}) => {
    try {
      const reply = await actions[data.type](data);
      scope.postMessage(reply, reply?.bytes ? [reply.bytes.buffer] : []);
    } catch {
      // The page treats a stopped store as a miss.
      scope.postMessage(null);
    }
  };
}

if (globalThis.WorkerGlobalScope && self instanceof WorkerGlobalScope) installRegionStore(self);
