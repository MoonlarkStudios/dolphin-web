import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { read, modules } from './host-sources.mjs';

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
const replay = readFileSync('emulatorjs-build/replay-base.js', 'utf8');
writeFileSync(out + 'replay.js', replay + '\n' + readFileSync('emulatorjs/gpu-worker.js', 'utf8'));
writeFileSync(out + 'host.js', readFileSync('emulatorjs/gpu.js'));
