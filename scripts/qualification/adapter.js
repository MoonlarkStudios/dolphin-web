// SPDX-License-Identifier: GPL-2.0-or-later
// This module is copied only into the private Rust package. The regular
// planner still owns translation, entry claims, warmup and installation.
export async function attachQualification(core, optimizer, BatchPipeline, key, signal, sha256, combine) {
  const {compilerVersion, codegenMask, layout} = key;
  let state = 'loading', pipeline;
  core.dolphinQualification = () => ({
    state, pass:'batch', sha256, compilerVersion, codegenMask, layout,
    ...(state === 'ready' ? pipeline.report() : {})
  });
  try {
    // Both tested layout hashes include the fused multiply-add flag.
    if (compilerVersion !== 0x72c00025 ||
        !((codegenMask === 0x48270000 && layout === 0x225b3795) ||
          (codegenMask === 0xc8270000 && layout === 0x9ad4b883)))
      throw Error('Unsupported qualification compiler');
    const url = new URL('./region-worker.wasm', import.meta.url);
    const response = await fetch(url, {signal, cache:'no-store', redirect:'error'});
    if (!response.ok) throw Error('Qualification worker unavailable');
    const bytes = await response.arrayBuffer();
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('') !== sha256)
      throw Error('Qualification worker mismatch');
    const module = await WebAssembly.compile(bytes);
    signal.throwIfAborted();
    pipeline = new BatchPipeline(module);
    const lower = combine === undefined ? fragments => fragments.map(f => pipeline.lower(f)) : combine(pipeline);
    if (typeof lower !== 'function') throw Error('Invalid qualification composition');
    const assemble = optimizer.assemble.bind(optimizer);
    optimizer.assemble = fragments => {
      try {
        if (state !== 'ready' || signal.aborted || fragments.some(f => f.layout !== layout))
          throw Error('Stale qualification fragments');
        return assemble(lower(fragments));
      } catch (error) {
        // AotOptimizer can catch an assembly failure and continue. Never
        // report this composition as qualified, or mix in a C++ retry.
        state = 'failed';
        throw error;
      }
    };
    state = 'ready';
  } catch (error) {
    state = 'failed';
    throw error;
  }
}
