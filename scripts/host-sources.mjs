import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { revision } from './runtime.mjs';

const checkout = resolve(process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin');
const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { maxBuffer:32 << 20 });
if (git('rev-parse', 'HEAD').toString().trim() !== revision) {
  throw new Error('Unexpected wasm-dolphin revision. See scripts/runtime.json.');
}

export const read = file => git('show', revision + ':' + file);
export const modules = git('ls-tree', '-r', '--name-only', revision, 'src').toString().split('\n')
  .filter(path => path.endsWith('.js') && path !== 'src/app.js');
