// SPDX-License-Identifier: GPL-2.0-or-later
// Local test server only. Time the existing background worker's synchronous
// module constructor separately from its synthetic warmup calls. Do not
// wait for pending work or change selection at the end of preparation.
import {readFileSync} from 'node:fs';

function replace(body, from, to) {
  const parts = body.toString().split(from);
  if (parts.length !== 2) throw Error('Unexpected warmup worker');
  return parts.join(to);
}

export function studyRoutes(transform) {
  return (path, bytes) => {
    if (path === '/player/region-compiler.js') {
      const body = replace(bytes, 'const module = new WebAssembly.Module(data);',
        `const start = performance.now();
    const module = new WebAssembly.Module(data);
    const compiled = performance.now();`);
      return replace(body, 'self.postMessage(warmer.warm(module, data).warmed);',
        `const ok = warmer.warm(module, data).warmed;
    self.postMessage({ok, compile:compiled-start, warm:performance.now()-compiled});`);
    }
    if (path === '/player/region-warmup.js') {
      const body = replace(bytes, 'let bytes = 0, warmed = 0;',
        'let bytes = 0, warmed = 0; const totals = globalThis.fallbackTotals = {compile:0,warm:0,workers:0};');
      return replace(body, 'if (!pending.length || data !== true) return close();',
        `if (!pending.length || data?.ok !== true) return close();
    totals.compile += data.compile;
    totals.warm += data.warm;
    ++totals.workers;`);
    }
    return transform(path, bytes);
  };
}

// One snapshot after the timed interval. Sum Linux renderer RSS. Shared
// pages can occur in several processes. This is neither peak nor Wasm-only.
export async function rendererMemory(browser) {
  const session = await browser.newBrowserCDPSession();
  try {
    const {processInfo} = await session.send('SystemInfo.getProcessInfo');
    const ids = processInfo.filter(p => p.type === 'renderer').map(p => p.id);
    let kib = 0;
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id < 1) throw Error('Invalid renderer identity');
      const text = readFileSync('/proc/' + id + '/status', 'utf8');
      kib += Number(/^VmRSS:\s+(\d+) kB$/m.exec(text)?.[1]);
    }
    if (!Number.isSafeInteger(kib) || kib < 1) throw Error('Missing renderer RSS');
    return {renderers:ids.length, rssMiB:kib / 1024};
  } finally {
    await session.detach();
  }
}

export function exitCounts(before, after) {
  if (![before,after].every(a => a.length === 12 && a.every(n => Number.isSafeInteger(n) && n >= 0)))
    throw Error('Invalid private counter window');
  function read(i) {
    const completed = after[i] - before[i], handoffs = after[i+1] - before[i+1];
    if (completed < 0 || handoffs < completed) throw Error('Inconsistent private counter window');
    return {completed, handoffs};
  }
  return {small:read(8), large:read(10)};
}
