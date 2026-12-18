import { read, modules } from './host-sources.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { digests, revision, upstream } from './runtime.mjs';

const write = (file, bytes) => {
  const target = resolve('dist', file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
};
const lock = JSON.parse(read('cores/dolphin/core.lock.json'));
if (lock.sha256 !== digests.wasm) throw new Error('Core lock mismatch');

// Never copy the working tree. Only tracked runtime files and a verified binary pair.
const artifacts = Object.entries(digests).map(([ext, expected]) => {
  const name = 'dolphin-core-upstream.' + ext;
  const file = 'cores/dolphin/' + name;
  const bytes = process.env.DOLPHIN_BUILD
    ? readFileSync(resolve(process.env.DOLPHIN_BUILD, name))
    : read(file);
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('Digest mismatch for ' + name);
  }
  return [file, bytes];
});
for (const path of modules) write(path, read(path));
for (const [file, bytes] of artifacts) write(file, bytes);
write('cores/dolphin/core.lock.json', read('cores/dolphin/core.lock.json'));
write('DOLPHIN-LICENSE', read('LICENSE'));
write('runtime.json', JSON.stringify({ upstream, revision, digests }, null, 2));
write('frame.html', readFileSync('src/frame.html'));
console.log('Staged', revision, process.env.DOLPHIN_BUILD ? 'from verified local build' : 'from pinned Git objects');
