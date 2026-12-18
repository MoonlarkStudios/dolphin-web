import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

export function stageReplay(out) {
  execFileSync('python3', ['-B', 'scripts/stage_sources.py', 'replay'], {stdio:'inherit'});
  const detector = 'wgpu-stale-present.js';
  writeFileSync(join(out, detector), readFileSync(join('emulatorjs-build', detector)));
  const replay = readFileSync('emulatorjs-build/replay-base.js', 'utf8');
  writeFileSync(join(out, 'replay.js'), replay + '\n' + readFileSync('emulatorjs/gpu-worker.js', 'utf8'));
  writeFileSync(join(out, 'host.js'), readFileSync('emulatorjs/gpu.js'));
}
