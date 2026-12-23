// SPDX-License-Identifier: GPL-2.0-or-later
// These functions are embedded in the release frontend. No entry names,
// lengths or paths are decoded from the download. Only the inspector's
// five fixed members are eligible. Game data takes a separate path.
export async function unpackCore(data, expected, members) {
  const hash = await crypto.subtle.digest('SHA-256',data);
  const digest = Array.from(new Uint8Array(hash),byte => byte.toString(16).padStart(2,'0')).join('');
  if (digest !== expected) throw Error('Unexpected Dolphin core download');
  const stream = new Response(data).body.pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const output = new Uint8Array(members.reduce((sum,[,size]) => sum+size,0));
  let offset = 0;
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      if (value.length > output.length-offset) throw Error('Oversized Dolphin core');
      output.set(value,offset);
      offset += value.length;
    }
    if (offset !== output.length) throw Error('Truncated Dolphin core');
  } finally {
    await reader.cancel();
  }
  const files = Object.create(null);
  offset = 0;
  for (const [name,size] of members) {
    files[name] = output.slice(offset,offset+size);
    offset += size;
  }
  return files;
}

// Preserve the EmulatorJS raw-file callback and the original disc view.
// Never send user media to the executable loader or an archive decoder.
export class RawDisc {
  isCompressed(data) {
    const prefix = (...bytes) => bytes.every((byte,i) => data[i] === byte);
    if (prefix(80,75,3,4) || prefix(80,75,5,6) || prefix(80,75,7,8)) return 'zip';
    if (prefix(82,97,114,33,26,7)) return 'rar';
    if (prefix(55,122,188,175,39,28)) return '7z';
    return null;
  }
  async decompress(data, _progress, callback) {
    if (this.isCompressed(data)) throw Error('Expected an unpacked Dolphin disc');
    callback?.('!!notCompressedData',data);
    return {'!!notCompressedData':data};
  }
}
