// SPDX-License-Identifier: GPL-2.0-or-later
// A source belongs to one class. Adding a guard at a new source is
// distinct from adding a runner-up at an already optimized exit.
export function dualArm(id) {
  if (!['P','H','A','B','C','D'].includes(id)) throw Error('Invalid dual dispatch arm');
  const mode = {P:'train',H:'verify',A:'control'}[id] ?? 'timing';
  const selection = {B:'single',C:'double'}[id] ?? 'all';
  const probe = id === 'P' || id === 'H';
  return {mode,selection,probe,pair:probe ? 'hits' : 'timing'};
}

export function dualSelection(env) {
  const id = env.BENCH_DUAL_DISPATCH;
  if (id === undefined) return;
  const arm = dualArm(id);
  if (['PUBLIC_PAIR','GATHER_STORE','DISPATCH_EXIT','PLACEMENT_PROBE','PRIVATE_RETURN',
    'REGISTER_RUN','CUMULATIVE_LOAD','LOAD_GROUP','ENDIAN','LANES','BIAS','SCALAR_RUN',
    'PLACEMENT_AUDIT','FALLBACK_STUDY'].some(k => env['BENCH_'+k] !== undefined) ||
    (id === 'P' ? env.BENCH_DISPATCH_TRAINING !== undefined : !env.BENCH_DISPATCH_TRAINING))
    throw Error('Expected isolated dual dispatch study');
  return {id,...arm};
}

// Keep the measurement channels separate until the final sum. A hit
// here is a counter increment, not necessarily a successful prediction.
export function dualHits(pairs,rows) {
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  if (!Array.isArray(pairs) || pairs.length !== 4 || !pairs[0] || !Array.from(pairs).every(valid) ||
      !Array.isArray(rows) || !rows.length || !Array.from(rows).every(r =>
        Array.isArray(r) && r.length === 7 && Array.from(r).every(valid) && r[1] === r[3]+r[5]+r[6]))
    throw Error('Invalid dual dispatch counters');
  const visits = rows.reduce((sum,r) => sum+r[1],0);
  const hits = pairs.reduce((sum,n) => sum+n,visits);
  if (!visits || !valid(hits)) throw Error('Invalid dual dispatch total');
  return hits;
}

export function dualChannels(row,id,probe) {
  const arm = dualArm(id), p = row.preparation?.prepared;
  const d = p?.dispatchExit;
  const diagnostics = Object.keys(row).filter(k => k.startsWith('rust'));
  return probe === arm.probe && d?.mode === arm.mode && (d.selection ?? 'all') === arm.selection &&
    p?.gather?.mode === 'timing' && p.gather.link === 1 && p.publicPair?.mode === arm.pair &&
    Number.isSafeInteger(p.publicPair.marked) && (probe ? p.publicPair.marked > 0 : !p.publicPair.marked) &&
    !['rust','call','chainStub','registerRun','privateReturn','loadGroup','study','outline','scalar','endian']
      .some(k => k in p) &&
    (probe ? diagnostics.length === 3 && dualHits(row.rustPairCalls,row.rustDispatch) === row.rustHits :
      diagnostics.length === 0);
}
