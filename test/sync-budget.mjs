// The batch runner and the single-player probe share the same opt-in range.
export function parseSyncBudget(text) {
  if (typeof text !== 'string' || !/^[1-9]\d{0,3}$/.test(text) || Number(text) > 1500)
    throw Error('Expected a synchronization budget of 1 to 1500 whole microseconds');
  return Number(text);
}

// The guest emits one summary after the measured fields. The budget limits
// deliberate waits. Browser wakeups can be late, including on a successful
// final slice. Check actual time separately from requested time.
export function checkSyncStats(stats, budgetUs, fields, wallMs) {
  if (!stats || stats.budgetUs !== budgetUs)
    throw Error('Guest synchronization budget mismatch. Rebuild the direct probe.');
  const {waits, reached, interrupted, timeouts, pauses, requestedUs, elapsedUs,
    overshootUs, maxFieldUs, waitedFields, spentFields, clockErrors} = stats;
  const counters = [waits, reached, interrupted, timeouts, pauses, requestedUs, waitedFields, spentFields];
  const times = [elapsedUs, overshootUs, maxFieldUs];
  if (clockErrors !== 0 || !counters.every(n => Number.isSafeInteger(n) && n >= 0) ||
      !times.every(n => Number.isFinite(n) && n >= 0))
    throw Error('Invalid synchronization counters or clock');
  if (!budgetUs) {
    if ([...counters, ...times].some(n => n !== 0)) throw Error('Unexpected bounded FIFO waits');
    return;
  }
  if (!waits) throw Error('Bounded FIFO probe did not wait');
  if (waits !== reached + interrupted + timeouts || waits > pauses ||
      waitedFields > fields || waitedFields > waits || spentFields > waitedFields ||
      timeouts > spentFields || pauses > waitedFields * 32 || requestedUs < pauses ||
      requestedUs < waitedFields * Math.min(50, budgetUs) ||
      requestedUs > pauses * 50 || requestedUs > waitedFields * budgetUs)
    throw Error('Inconsistent bounded FIFO wait counts');
  const epsilon = 0.001; // accumulated floating point error, in microseconds
  if (elapsedUs > wallMs * 1000 + epsilon ||
      maxFieldUs > elapsedUs + epsilon || elapsedUs > waitedFields * maxFieldUs + epsilon ||
      overshootUs > elapsedUs + epsilon || maxFieldUs > budgetUs + overshootUs + epsilon ||
      elapsedUs > waitedFields * budgetUs + overshootUs + epsilon ||
      overshootUs > spentFields * Math.max(0, maxFieldUs - budgetUs) + epsilon)
    throw Error('Inconsistent bounded FIFO wait times');
}
