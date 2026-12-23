// SPDX-License-Identifier: GPL-2.0-or-later
import {readDiscKeyFromFile} from './devices/aot-cache.js';
import {planDisc} from './devices/aot-recomp.js';

const ask = message => new Promise(resolve => {
  self.onmessage = ({data}) => resolve(data);
  self.postMessage(message);
});

// Both pinned readers await each range before requesting another. Retain
// the key inputs only for this job so compressed DOL/FST bytes are decoded
// once. Terminating this worker releases the executable data after discovery.
self.onmessage = async ({data:{size}}) => {
  const cache = new Map();
  function read(offset, length) {
    const key = offset + '/' + length;
    if (!cache.has(key)) {
      cache.set(key, ask({type:'read', offset, length}));
    }
    return cache.get(key);
  }
  const disc = {size, slice:(start, end) => ({
    arrayBuffer:async () => (await read(start, end - start)).buffer
  })};
  try {
    const discKey = await readDiscKeyFromFile(disc);
    // Saved modules make the plan unnecessary.
    const reuse = discKey && await ask({type:'key', discKey});
    const result = discKey ? {discKey, plan:reuse ? undefined : await planDisc(read)} : undefined;
    self.postMessage({type:'done', result});
  } catch {
    self.postMessage({type:'done'});
  }
};
