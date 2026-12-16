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
}
