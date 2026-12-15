import {readFileSync} from 'node:fs';

const path = '/data/cores/dolphin-webgpu/replay.js';

// Append to the staged worker only in Playwright's loopback route. The
// pinned decoder already implements this soft budget between render passes.
// The player needs no new flag, message or per-swap telemetry.
export function installReplayBudget(assets, read = readFileSync) {
  const source = read('emulatorjs-build/dolphin-webgpu/replay.js', 'utf8');
  const body = source + `
wgpuReplayBudgetMs = 4;
globalThis.readReplayBudget = () => ({
  budgetMs:wgpuReplayBudgetMs,
  yields:webGpuCausalStats.replayBudgetYieldCount,
  deadlines:webGpuCausalStats.replayBudgetDeadlineReachedCount,
  overruns:webGpuCausalStats.replayBudgetAtomicOverrunCount
});
`;
  assets.set(path, {body, contentType:'text/javascript', headers:{
    'Cross-Origin-Embedder-Policy':'require-corp',
    'Cross-Origin-Opener-Policy':'same-origin', 'Cache-Control':'no-store'
  }});
}

export async function beginReplayBudget(page) {
  const workers = page.workers().filter(worker => new URL(worker.url()).pathname === path);
  if (workers.length !== 1) throw Error('Expected one WebGPU replay worker');
  const snapshot = () => workers[0].evaluate(() => globalThis.readReplayBudget());
  const before = await snapshot();
  return async () => {
    const after = await snapshot();
    if (before.budgetMs !== 4 || after.budgetMs !== 4) throw Error('Inactive replay budget');
    const delta = {budgetMs:4};
    for (const key of ['yields', 'deadlines', 'overruns']) {
      if (![before[key], after[key]].every(Number.isSafeInteger) || before[key] < 0 || after[key] < before[key])
        throw Error('Invalid replay counter ' + key);
      delta[key] = after[key] - before[key];
    }
    return delta;
  };
}
