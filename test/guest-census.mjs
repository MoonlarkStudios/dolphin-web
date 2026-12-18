// The census weights compiled block shapes by entries, including entries
// to blocks installed before the measurement window. Never report its speed.
export function checkCensus(data, blocks) {
  if (!data) throw Error('Missing block census');
  const {entries, ops, locals, present, loaded, skipped, shortBlocks, hottest, active, errors} = data;
  const counters = [entries, ops, locals, present, loaded, skipped, shortBlocks, hottest, active];
  if (errors !== 0 || !counters.every(n => Number.isSafeInteger(n) && n >= 0) ||
      !entries || entries !== blocks || !active || active > entries ||
      !hottest || hottest + active - 1 > entries || active * hottest < entries ||
      shortBlocks > entries || ops < shortBlocks + 9 * (entries - shortBlocks) ||
      locals > 27 * entries + present || locals < 7 * entries + present ||
      present > 32 * entries || loaded > present || skipped > entries ||
      present - loaded < skipped || present - loaded > 32 * skipped)
    throw Error('Inconsistent block census');

  const {linked, self, returns, noCalls, simple, selfNoCalls, trained, untracked,
    predicted, disjoint, disjointNoCalls, disjointSimple} = data.pairs ?? {};
  const pairs = [linked, self, returns, noCalls, simple, selfNoCalls, trained, untracked,
    predicted, disjoint, disjointNoCalls, disjointSimple];
  if (!pairs.every(n => Number.isSafeInteger(n) && n >= 0) ||
      !linked || linked >= entries || returns >= linked || self + returns > linked ||
      simple > linked || noCalls > simple ||
      selfNoCalls > Math.min(self, noCalls) || self + noCalls - selfNoCalls > linked ||
      !trained || trained > 256 || predicted > trained * hottest ||
      predicted > linked || disjoint > predicted ||
      2 * disjoint < predicted || 2 * disjoint > entries ||
      disjointNoCalls > Math.min(noCalls, disjointSimple) || disjointSimple > Math.min(simple, disjoint) ||
      disjointSimple - disjointNoCalls > simple - noCalls || disjoint - disjointSimple > linked - simple)
    throw Error('Inconsistent block pair census');
  checkPaths(data);
  checkFallthrough(data);
}

function checkFallthrough({entries, loaded, present, pairs, paths, fallthrough}) {
  const {complete, branches, control, memory, fp, other, eligible, taken, fall,
    budget, stopped, unsafe, unlinked, partial, complex, continued, disjoint,
    writes, forwarded, overwritten} = fallthrough ?? {};
  const values = [complete, branches, control, memory, fp, other, eligible, taken, fall,
    budget, stopped, unsafe, unlinked, partial, complex, continued, disjoint,
    writes, forwarded, overwritten];
  if (!values.every(n => Number.isSafeInteger(n) && n >= 0) ||
      branches > complete || pairs.linked > complete || complete > entries ||
      branches !== control + memory + fp + other + eligible || eligible !== taken + fall ||
      fall !== budget + stopped + unsafe + unlinked + partial + complex + continued ||
      continued + complex > paths.admitted || disjoint > continued || 2 * disjoint < continued ||
      2 * disjoint > entries || writes > Math.min(32 * continued, present) ||
      forwarded + overwritten > writes || forwarded > loaded || overwritten > present - loaded)
    throw Error('Inconsistent conditional fallthrough census');
}

function checkPaths({entries, loaded, pairs, paths}) {
  const {linked, memory, other, fma, stateful, mode, pending, cold, admitted, emittedMemory,
    emittedStateful, hit, any8, two, four, eight, starts, reach4, reach8, loads,
    adjacent, forwarded, retained, trainedWide, wideHit, wide4, wide8, any4} = paths ?? {};
  const values = [linked, memory, other, fma, stateful, mode, pending, cold, admitted,
    emittedMemory, emittedStateful, hit, any8, two, four, eight, starts, reach4, reach8,
    loads, adjacent, forwarded, retained, trainedWide, wideHit, wide4, wide8, any4];
  if (!values.every(n => Number.isSafeInteger(n) && n >= 0) || linked !== pairs.linked ||
      memory > emittedMemory || emittedMemory > emittedStateful ||
      other > linked - pairs.simple || fma > linked - pairs.noCalls ||
      stateful < Math.max(memory, other) || stateful > memory + other ||
      stateful + mode + pending + admitted !== linked || cold > admitted ||
      linked - pairs.simple > emittedStateful || emittedStateful > emittedMemory + linked - pairs.simple ||
      emittedStateful > linked - pairs.noCalls || emittedStateful < stateful + cold ||
      emittedStateful > stateful + cold + mode + pending ||
      hit > Math.min(pairs.predicted, admitted) || pairs.predicted - hit > linked - admitted)
    throw Error('Inconsistent helper path census');
  // Each run of N eligible edges yields N - floor(N / cap) internal edges.
  // An eight-block chunk contains 1–2, 3–6 or 7 internal edges.
  if (Math.min(256, trainedWide) !== pairs.trained || trainedWide > 1024 ||
      wideHit < hit || wideHit > admitted || (trainedWide === pairs.trained && wideHit !== hit) ||
      wide4 < four || wide4 > Math.min(any4, wide8) || wide4 * 4 < wideHit * 3 ||
      wide8 < eight || wide8 > Math.min(wideHit, any8) || wide8 * 8 < wideHit * 7 ||
      any4 > any8 || any4 * 4 < admitted * 3 || any8 > admitted || any8 * 8 < admitted * 7 ||
      two > Math.min(pairs.disjoint, four) || two * 2 < hit || four > eight || four * 4 < hit * 3 ||
      eight > Math.min(hit, any8) || eight * 8 < hit * 7 || starts + eight > entries ||
      reach8 > reach4 || reach4 > starts || hit - eight > reach8 ||
      eight - four < reach8 || eight - four > reach4 ||
      eight < starts + 2 * reach4 + 4 * reach8 || eight > 2 * starts + 4 * reach4 + reach8 ||
      forwarded > adjacent || adjacent > retained || retained > loads || loads > Math.min(loaded, 32 * eight))
    throw Error('Inconsistent bounded path census');
}
