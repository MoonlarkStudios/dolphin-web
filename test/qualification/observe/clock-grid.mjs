// SPDX-License-Identifier: GPL-2.0-or-later
// Offline hypothesis test on local qualification aggregates. A grid match
// alone identifies neither the device clock nor the cause of a late start.
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {check,count,examine,finite,positive} from '../records.mjs';

// vendor/ejs-retroarch/audio/drivers/openal.c queues OPENAL_BUFSIZE
// bytes as AL_FORMAT_STEREO16. config.def.h sets the Emscripten default.
// The 512/48000 s clock step is a candidate tested against the spans and
// endpoints below. It is independent of Dolphin's internal mixer rate.
const sourceFrames = 1024/4, sourceRate = 44100;
const tickFrames = 512, contextRate = 48000;
const gcd = (a,b) => b ? gcd(b,a%b) : a;
const tickMs = 1000*tickFrames/contextRate, packetMs = 1000*sourceFrames/sourceRate;
// If starts land on ticks and previous coverage comprises whole packets,
// k ticks - n packets is an integer multiple of this step.
const gridMs = 1000*gcd(tickFrames*sourceRate,sourceFrames*contextRate)/(sourceRate*contextRate);
const nearMs = Math.ceil(4.30/gridMs)*gridMs;
const toleranceMs = 1e-5; // 10 ns allows accumulated floating-point roundoff.
const time = n => finite(n) && n >= 0;
const close = (a,b) => Math.abs(a-b) <= toleranceMs;

function fit() {
  return {samples:0,offGrid:0,maxErrorMs:0};
}

function measure(summary,ms,step) {
  const error = Math.abs(ms-Math.round(ms/step)*step);
  ++summary.samples;
  if (error > toleranceMs) ++summary.offGrid;
  summary.maxErrorMs = Math.max(summary.maxErrorMs,error);
}

function phase() {
  return {valid:0,unsupported:0,noCounters:0,interiorGaps:0,near435:0,
    byVariant:{release:0,baseline:0,rust:0},bracketed:0,unbracketed:0,
    nearOnGrid:0,lateBeforeStart:0,alreadyLateByFullGap:0};
}

// Keep direct evidence separate from a numerical fit on old windows.
// Larger multiples may mean the observer simply missed some clock steps.
function packetEvidence(out,a) {
  const p = a.packetClock;
  if (p == null) {
    ++out.missing;
    return;
  }
  const {fixed,contextRate:rate,advances,advanceGcdFrames:d} = p;
  const integer = n => count(n) && n > 0;
  check([true,false,null].includes(fixed) && (rate === null || integer(rate)) &&
    (fixed ? a.buffers > 0 && integer(p.sourceFrames) && integer(p.sourceRate) :
      p.sourceFrames === null && p.sourceRate === null) &&
    (advances === null || (rate && count(advances))) && (advances ? integer(d) : d === null));
  if (fixed === false || (fixed && (p.sourceFrames !== sourceFrames || p.sourceRate !== sourceRate)) ||
      (rate && rate !== contextRate) || (d && d%tickFrames)) ++out.incompatible;
  else if (!fixed || !d) ++out.incomplete;
  else if (d === tickFrames) ++out.match;
  else ++out.largerMultiple;
}

function observe(out,phase,variant,a) {
  if (a?.running !== true || a.valid !== true || a.changes !== 0 || !positive(a.clockMs)) {
    ++phase.unsupported;
    return;
  }
  check(count(a.buffers) && time(a.uncoveredMs) && time(a.worstGapMs) &&
    a.worstGapMs <= a.uncoveredMs+1e-6 && a.uncoveredMs <= a.clockMs+1e-6);
  ++phase.valid;
  packetEvidence(out.packetClock,a);
  measure(out.spans,a.clockMs,tickMs);
  if (a.worstEndMs != null) {
    check(positive(a.worstGapMs) && positive(a.worstEndMs) &&
      a.worstGapMs <= a.worstEndMs+1e-6 && a.worstEndMs <= a.clockMs+1e-6);
    measure(out.ends,a.worstEndMs,tickMs);
  }
  if (a.worstGapMs > 0) measure(out.worst,a.worstGapMs,gridMs);
  if (a.interiorGaps == null && a.near435 == null) {
    check(a.firstNear435 == null && a.largestInterior == null);
    ++phase.noCounters;
    return;
  }
  check(count(a.interiorGaps) && count(a.near435) && a.near435 <= a.interiorGaps &&
    a.interiorGaps <= a.buffers && (!a.near435 || a.worstGapMs >= 4.30));
  phase.interiorGaps += a.interiorGaps;
  phase.near435 += a.near435;
  phase.byVariant[variant] += a.near435;
  for (const d of [a.largestInterior,a.firstNear435]) {
    if (d == null) continue;
    check(a.interiorGaps && positive(d.gapMs) && d.gapMs <= a.worstGapMs+1e-6 &&
      positive(d.endMs) && d.gapMs <= d.endMs+1e-6 && d.endMs <= a.clockMs+1e-6 &&
      finite(d.beforeMs) && finite(d.afterMs) && d.beforeMs <= d.afterMs && d.afterMs <= d.gapMs+1e-6);
  }
  if (a.largestInterior) measure(out.largestInterior,a.largestInterior.gapMs,gridMs);
  // The observer brackets only the first event in this band. The largest
  // interior gap may describe that same start. Never count it a second time.
  const first = a.firstNear435;
  phase.unbracketed += a.near435-Number(first != null);
  if (first == null) return;
  const {gapMs,beforeMs,afterMs} = first;
  check(a.near435 > 0 && gapMs >= 4.30 && gapMs < 4.40 &&
    (!a.largestInterior || a.largestInterior.gapMs >= gapMs));
  ++phase.bracketed;
  if (close(gapMs,nearMs)) ++phase.nearOnGrid;
  if (beforeMs > 0) ++phase.lateBeforeStart;
  if (close(beforeMs,gapMs) && close(afterMs,gapMs)) ++phase.alreadyLateByFullGap;
}

export function clockGrid(records) {
  check(Array.isArray(records) && records.length);
  const out = {model:{sourceFrames,sourceRate,packetMs,tickFrames,contextRate,tickMs,gridMs,nearMs,toleranceMs},
    launches:records.length,duplicateReports:0,spans:fit(),ends:fit(),worst:fit(),largestInterior:fit(),
    packetClock:{missing:0,incomplete:0,incompatible:0,match:0,largerMultiple:0},
    startup:phase(),firstRestore:phase(),play:phase()};
  const seen = new Set();
  for (const r of records) {
    // Earlier five-second checkpoint seeds retained a copy in windows.
    // Standard endurance repeats are checked and collapsed by examine().
    const seed = r?.level === 'smoke' && r.position === -1 && r.seconds === 5 &&
      Array.isArray(r.windows) && r.windows.length === 1 && same(r.report,r.windows[0]);
    const {row,windows} = examine(seed ? {...r,windows:[]} : r);
    const key = row.suite.toLowerCase()+'/'+row.position;
    check(!seen.has(key));
    seen.add(key);
    if (r.windows.length) ++out.duplicateReports;
    observe(out,out.startup,row.variant,row.startup?.audio);
    observe(out,out.firstRestore,row.variant,row.firstRestore?.audio);
    for (const w of windows) observe(out,out.play,row.variant,w.audio);
  }
  return out;
}

// Read only the runner's suite and seed arrays. Exclude verification files,
// raw traces, subdirectories and links. Never echo a filename or parser error.
export function readClockGrid(directory) {
  try {
    const pattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:\.seed)?\.json$/i;
    const files = readdirSync(directory,{withFileTypes:true}).filter(f => f.isFile() && pattern.test(f.name));
    const records = files.flatMap(f => {
      const rows = JSON.parse(readFileSync(join(directory,f.name),'utf8'));
      check(Array.isArray(rows) && rows.length);
      return rows;
    });
    return {files:files.length,...clockGrid(records)};
  } catch { throw Error('Invalid local qualification aggregates'); }
}
