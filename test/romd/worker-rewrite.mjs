// SPDX-License-Identifier: GPL-2.0-or-later
// Local test only. Compare rewriting on the page with rewriting in
// the existing assembler. A direct proof must stay with its owner.
export const workerFiles = ['compiler/index.js','compiler/direct/index.js',
  'devices/aot-assembler-worker.js'];

function check(ok) {
  if (!ok) throw Error('Unverified worker rewrite diagnostic');
}

export function workerSource(name,source,arm) {
  check(workerFiles.includes(name) && ['same','move','check'].includes(arm));
  function patch(anchor,replacement) {
    const parts = source.split(anchor);
    check(parts.length === 2);
    source = parts.join(replacement);
  }
  if (name === 'compiler/direct/index.js') {
    patch('get supported() {',`hasDraft:claims => claims.some(f => drafts.has(f.code)),
    get supported() {`);
  } else if (name === 'compiler/index.js') {
    patch('direct || undefined,options);','direct || undefined,options,batch);');
    patch('lower,direct,{signal,assemble,stats})','lower,direct,{signal,assemble,stats},batch)');
    patch('const pending = new WeakMap();',`
      const pending = new WeakMap();
      if (window.workerReport) throw Error('Repeated rewrite study');
      const audit = {arm:'${arm}',page:0,moved:0,rewritten:0,matched:0,bytes:0};
      window.workerReport = () => ({...audit});`);
    patch('const rewritten = claims.map(lower);',`
        if (audit.arm !== 'same' && !direct?.hasDraft(claims)) {
          const {bytes,rewritten} = await assemble(claims,batch);
          signal.throwIfAborted();
          if (!(bytes instanceof Uint8Array) || !Number.isSafeInteger(rewritten) ||
              rewritten < 0 || rewritten > claims.length ||
              (rewritten && !WebAssembly.validate(bytes))) throw Error('Invalid moved group');
          ++audit.moved;
          audit.rewritten += rewritten;
          audit.bytes += bytes.length;
          if (audit.arm === 'check') {
            const baseline = claims.map(lower);
            const expected = await assemble(baseline);
            signal.throwIfAborted();
            if (baseline.filter((f,i) => f !== claims[i]).length !== rewritten ||
                expected.length !== bytes.length || !expected.every((v,i) => v === bytes[i]))
              throw Error('Unequal group');
            ++audit.matched;
          }
          if (rewritten) pending.set(bytes,{rewritten,direct:0});
          return bytes;
        }
        ++audit.page;
        const rewritten = claims.map(lower);`);
  } else {
    // The transport still owns failure and termination. A plain byte
    // array after a worker failure cannot satisfy the moved-group check.
    source = "import {createBatch} from '../compiler/batch.js';\nlet processBatch;\n"+source;
    patch('assemble(fragments) {','assemble(fragments,batch) {');
    patch('const p = { fragments, resolve','const p = { moved:Boolean(batch), fragments, resolve');
    patch('w.postMessage({ id: n, fragments, options });','w.postMessage({ id: n, fragments, options, batch });');
    patch('if (e.data.ok) p.resolve(new Uint8Array(e.data.bytes));',`
      if (e.data.ok) p.resolve(p.moved ?
        {bytes:new Uint8Array(e.data.bytes),rewritten:e.data.rewritten} : new Uint8Array(e.data.bytes));`);
    patch('const { bytes } = assembleRegion(fragments, options);',`
      const {batch} = e.data;
      if (batch) processBatch ??= createBatch(batch);
      const final = batch ? fragments.map(processBatch) : fragments;
      const rewritten = batch ? final.filter((f,i) => f !== fragments[i]).length : 0;
      const {bytes} = assembleRegion(final,options);`);
    patch('id, ok: true, bytes:','id, ok: true, rewritten, bytes:');
  }
  return source;
}

export function verifyWorker(first,arm,audit) {
  check(audit?.arm === arm && ['same','move','check'].includes(arm));
  const {page,moved,rewritten,matched,bytes} = audit;
  check([page,moved,rewritten,matched,bytes].every(n => Number.isSafeInteger(n) && n >= 0));
  check(first.assemblyFallback === false && first.rejected === 0 && first.refused === 0 &&
    first.compiler.fallbacks === 0 && first.compiler.rewritten > 0 && page+moved === first.modules &&
    (page > 0 || first.compiler.direct === 0) && rewritten <= first.compiler.rewritten);
  if (arm === 'same') check(moved === 0 && rewritten === 0 && bytes === 0);
  else check(moved > 0 && rewritten > 0 && bytes > 0);
  check(matched === (arm === 'check' ? moved : 0));
  return {arm,page,moved,rewritten,matched,bytes};
}
