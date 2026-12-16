// SPDX-License-Identifier: GPL-2.0-or-later
const groups = new Map([['rfi','rfi']]);
for (const op of ['mfmsr','mfcr','mtcrf','mcrxr','sync','sc','other']) groups.set(op, 'other');
for (const reg of ['xer','lr','ctr','srr0','srr1','sprg','gqr','hid','dec','tb','wpar','dma','other'])
  for (const op of ['mfspr_', 'mtspr_']) groups.set(op + reg, 'spr');

const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = n => Number.isSafeInteger(n) && n >= 0;

function checkBucket(row, exit) {
  const {sites,total,top1,top8} = row ?? {};
  if (!record(row) || Object.keys(row).length !== 4 ||
      ![sites,total,top1,top8].every(n => count(n) && n > 0) ||
      top1 > 0xffffffff || top1 > exit.top1 || top8 > exit.top8)
    throw Error('Invalid region boundaries');

  // At ranks 2–8, the smallest count cannot exceed the band's mean.
  // Every remaining site needs at least one hit and at most that many.
  const band = Math.min(8, sites) - 1, hits = top8 - top1;
  const tail = sites - band - 1, rest = total - top8;
  if (hits < band || hits > band * top1 || rest < tail ||
      (tail ? Math.ceil(rest / tail) > Math.floor(hits / band) : rest !== 0))
    throw Error('Invalid region boundaries');
}

// Called after validating the full exit histogram. Only three classes are
// subdivided. Each destination appears in at most one nonempty bucket.
export function checkBoundaries(boundaries, exit) {
  if (!record(boundaries) || !record(exit?.classes) ||
      ![exit.sites,exit.total,exit.top1,exit.top8].every(count))
    throw Error('Invalid region boundaries');
  const sums = {rfi:0, spr:0, other:0};
  let sites = exit.sites, hits = exit.total, largest = 0, top8 = 0;
  for (const [key, row] of Object.entries(boundaries)) {
    const group = groups.get(key);
    if (!group) throw Error('Invalid region boundaries');
    checkBucket(row, exit);
    sums[group] += row.total;
    sites -= row.sites;
    hits -= row.total;
    largest = Math.max(largest, row.top1);
    top8 += row.top8;
  }
  // Sites outside this breakdown must accommodate any missing hits and,
  // if necessary, the largest individual exit in the full histogram.
  if (Object.keys(sums).some(k => sums[k] !== exit.classes[k]) ||
      sites < 0 || hits < sites || (sites ? Math.ceil(hits / sites) > exit.top1 : hits !== 0) ||
      (largest < exit.top1 && (!sites || hits - sites + 1 < exit.top1)) || top8 + hits < exit.top8)
    throw Error('Invalid region boundaries');
}
