// SPDX-License-Identifier: GPL-2.0-or-later
// One row without load/store instructions, one with them. An edge
// belongs to the latter class when either of its two blocks does.
function sum(rows, keys, valid) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (!Array.isArray(rows) || rows.length !== 2 || rows.some(row =>
    !row || Object.keys(row).length !== keys.length || !keys.every(k => count(row[k])) || !valid(row)))
    throw Error('Invalid GPR traffic counters');
  const totals = Object.fromEntries(keys.map(k => [k, rows[0][k] + rows[1][k]]));
  if (!Object.values(totals).every(count)) throw Error('GPR traffic overflow');
  return totals;
}

export function checkTraffic(raw) {
  if (!raw || Object.keys(raw).length !== 2) throw Error('Missing GPR traffic');
  const entries = sum(raw.entries, ['count','loads','firstWrite','proven'],
    r => r.proven <= r.firstWrite && r.firstWrite <= r.loads && r.loads <= 32 * r.count);
  const edges = sum(raw.edges, ['count','dirty','reloads','overwritten'],
    r => r.reloads + r.overwritten <= r.dirty && r.dirty <= 32 * r.count);
  // Each forward edge reaches one counted prologue. Its potential
  // input reads and proven overwrites are distinct loaded registers.
  const fits = (a, b) => b.count <= a.count && b.overwritten <= a.proven &&
    b.reloads <= a.loads - a.firstWrite;
  // A memory edge may end in either class. An edge with no memory
  // operations always ends in a block in the first row.
  if (!entries.count || !fits(entries, edges) || !fits(raw.entries[0], raw.edges[0]))
    throw Error('Inconsistent GPR entry and fallthrough counters');
  return {entries, edges};
}

export function trafficReport(raw, fields) {
  const {entries, edges} = checkTraffic(raw);
  if (!Number.isSafeInteger(fields) || fields < 1 || !entries.loads)
    throw Error('Missing gameplay GPR loads or field count');
  const percent = n => 100 * n / entries.loads;
  return {entries, edges, loadsPerField:entries.loads / fields,
    firstWritePercent:percent(entries.firstWrite), provenPercent:percent(entries.proven),
    reloadPercent:percent(edges.reloads), memoryReloadPercent:percent(raw.edges[1].reloads),
    overwrittenPerField:edges.overwritten / fields, byMemory:raw};
}
