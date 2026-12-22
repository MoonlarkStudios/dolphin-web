// SPDX-License-Identifier: GPL-2.0-or-later
// Private first-restore probe. Patch only the pinned compiler wrapper.
// Neither guest data nor emitted bytes are published to the harness.
export function batchObservation(sliced,now,yieldTurn) {
  let fragments = 0, batches = 0;
  const rows = [];
  function record(kind,start) {
    if (rows.length >= 65536) throw Error('Batch observation overflow');
    const end = now();
    if (!(end >= start)) throw Error('Invalid batch clock');
    rows.push({kind,start,end});
  }
  function timed(kind,fn) {
    const start = now();
    try { return fn(); }
    finally { record(kind,start); }
  }
  function ready(start,index,count) {
    return now()-start >= 2 && sliced && index+1 < count;
  }
  async function interrupt(signal) {
    const start = now();
    await yieldTurn();
    record('wait',start);
    signal.throwIfAborted();
  }
  function report(ack) {
    if (!Number.isFinite(ack) || !batches || !fragments) throw Error('Missing batch exposure');
    const round = ms => Math.round(ms*100)/100;
    function stage(kind) {
      let count = 0, total = 0, early = 0, earlyStarts = 0, longest = 0;
      for (const r of rows) {
        if (r.kind !== kind) continue;
        ++count;
        if (r.start >= ack && r.start < ack+5000) ++earlyStarts;
        total += r.end-r.start;
        longest = Math.max(longest,r.end-r.start);
        early += Math.max(0,Math.min(r.end,ack+5000)-Math.max(r.start,ack));
      }
      return {count,ms:round(total),earlyStarts,earlyMs:round(early),longestMs:round(longest)};
    }
    const batch = stage('batch'), wait = stage('wait');
    if (batch.count !== batches+wait.count) throw Error('Missing batch slices');
    return {sliced,batches,fragments,batch,wait,directAttempts:stage('direct'),
      changedAssembly:stage('assembly'),validation:stage('validation')};
  }
  function begin(size) {
    ++batches;
    fragments += size;
    return now();
  }
  return {record,timed,ready,interrupt,report,begin};
}

export function verifyBatchStages(first,stages,sliced) {
  if (first.assemblyFallback !== false || !stages || stages.sliced !== sliced ||
      !Number.isSafeInteger(stages.fragments) || stages.fragments < first.compiler.rewritten ||
      stages.batches !== first.modules || !(stages.batch.earlyMs > 0) ||
      stages.directAttempts.count !== stages.batches || !(stages.validation.count > 0) ||
      stages.validation.count !== stages.changedAssembly.count ||
      stages.validation.count > stages.batches ||
      (sliced ? !(stages.wait.earlyStarts > 0 && stages.wait.earlyMs > 0) : stages.wait.count !== 0))
    throw Error('Unverified batch scheduling');
}

export function batchSource(source,sliced) {
  if (typeof sliced !== 'boolean') throw Error('Invalid batch treatment');
  function patch(anchor,replacement) {
    const parts = source.split(anchor);
    if (parts.length !== 2) throw Error('Unexpected batch compiler source');
    source = parts.join(replacement);
  }
  patch('const rewritten = claims.map(lower);',`
        const rewritten = new Array(claims.length);
        let start = probe.begin(claims.length);
        for (let i=0;i<claims.length;++i) {
          rewritten[i] = lower(claims[i]);
          if (probe.ready(start,i,claims.length)) {
            probe.record('batch',start);
            await probe.interrupt(signal);
            start = performance.now();
          }
        }
        probe.record('batch',start);`);
  patch('direct?.lower(claims,rewritten) ?? rewritten',
    "probe.timed('direct',() => direct?.lower(claims,rewritten) ?? rewritten)");
  patch('const bytes = await assemble(final);',`
          const assembly = performance.now();
          const bytes = await assemble(final);
          probe.record('assembly',assembly);`);
  patch('!WebAssembly.validate(bytes)',"!probe.timed('validation',() => WebAssembly.validate(bytes))");
  return `import {yieldToEventLoop} from '../devices/aot-orchestrator.js';
const probe = (${batchObservation})(${sliced},() => performance.now(),yieldToEventLoop);
if (window.batchReport) throw Error('Repeated batch probe');
window.batchReport = probe.report;
`+source;
}
