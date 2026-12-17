import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { read, modules } from './host-sources.mjs';
import { stageReplay } from './stage-replay.mjs';
import { regionAssets } from './region-assets.mjs';

execFileSync('python3', ['-B', 'scripts/stage_sources.py', 'browser'], {stdio:'inherit'});

// Reuse the pinned renderer and its dependencies without booting the
// standalone disc worker or a second copy of Dolphin.
const out = 'emulatorjs-build/dolphin-webgpu/';
const worker = 'src/upstream-discio-worker.js';
for (const path of modules) {
  if (path === worker) continue;
  const dst = out + path.slice('src/'.length);
  mkdirSync(dirname(dst), {recursive:true});
  writeFileSync(dst, read(path));
}
stageReplay(out);
for (const [path, bytes] of regionAssets()) {
  mkdirSync(dirname(out + path), {recursive:true});
  writeFileSync(out + path, bytes);
}
