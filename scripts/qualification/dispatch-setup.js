// SPDX-License-Identifier: GPL-2.0-or-later
// Only the inline placement adapter can publish the returned binding.
// Keep data out of asset paths, log messages and persistent storage.
const expected = 'DISPATCH_EMITTER_SHA256';
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;

export async function prepareDispatch(exit) {
  const {mode,recipe} = exit ?? {};
  if ('dispatchStudy' in window || !['verify','timing','control'].includes(mode) ||
      Object.keys(exit).length !== 2 || !Array.isArray(recipe) || !recipe.length || recipe.length > 65536)
    throw Error('Invalid dispatch selection');
  let prior = -1;
  for (const pair of recipe) {
    if (!Array.isArray(pair) || pair.length !== 2 || !u32(pair[0]) || !u32(pair[1]) ||
        (pair[0]&3) || pair[0] <= prior) throw Error('Invalid dispatch selection');
    prior = pair[0];
  }
  const url = new URL('./dispatch_exit.wasm',import.meta.url);
  const response = await fetch(url,{mode:'same-origin',credentials:'omit',redirect:'error',cache:'no-store'});
  if (!response.ok) throw Error('Missing dispatch compiler');
  const bytes = await response.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  if (Array.from(hash,b => b.toString(16).padStart(2,'0')).join('') !== expected)
    throw Error('Dispatch compiler mismatch');
  const [{bindDispatch},compiler] = await Promise.all([
    import('./dispatch-exit.js'),WebAssembly.compile(bytes)
  ]);
  return core => bindDispatch(core,mode,compiler,recipe);
}
