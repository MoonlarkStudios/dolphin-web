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
}
