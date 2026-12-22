// SPDX-License-Identifier: GPL-2.0-or-later
// Use the existing OpenAL and field traces after capture. Keep the
// preceding and following clock samples as a conservative time window.
// Timer jitter and the render quantum prevent exact field attribution.
export function gapContext({clocks,intervals,start}, marks, {from,to}, gameplay) {
  const boundaries = [];
  for (const {name,ts,tts} of marks) {
    const index = /^dolphin\.(?:field|break)\.(\d+)$/.exec(name)?.[1];
    if (index !== undefined) boundaries[+index] = {ts,tts};
  }
  const fields = [];
  for (let i=1; i<boundaries.length; ++i) {
    const b = boundaries[i], a = boundaries[i-1];
    const elapsed = (b.ts-a.ts)/1000, cpu = (b.tts-a.tts)/1000;
    if (!(elapsed > 0 && cpu >= 0)) throw Error('Invalid gap field');
    fields.push({start:(a.ts-boundaries[0].ts)/1000,end:(b.ts-boundaries[0].ts)/1000,elapsed,cpu});
  }
  if (fields.length !== 1440) throw Error('Incomplete audio comparison');
  const pageStart = marks.find(m=>m.name === 'dolphin.audio.start').ts;
  const offset = start + (boundaries[0].ts-pageStart)/1000;
  const gaps = [];
  function gap(begin,end,after) {
    const before = clocks.findLast(([ms,time])=>time <= begin);
    const next = clocks.find(([ms,time])=>time >= end);
    if (!before || !next) throw Error('Unbracketed gap');
    const neighborhood = fields.filter(f => f.end >= before[0]-offset-50 && f.start <= next[0]-offset);
    if (!neighborhood.length) throw Error('Gap outside trace');
    const longest = neighborhood.reduce((a,b) => a.elapsed>b.elapsed ? a : b);
    gaps.push({atMs:1000*(begin-from),durationMs:1000*(end-begin),
      resumeLeadMs:after ? 1000*(after.at-after.queued) : null,
      clockSpanMs:next[0]-before[0], nearbyMaxMs:longest.elapsed, nearbyCpuMs:longest.cpu});
  }
  let at = from;
  for (const item of intervals.toSorted((a,b)=>a.at-b.at)) {
    if (item.end <= at || item.end <= item.at || item.at >= to) continue;
    if (item.at > at) gap(at,item.at,item);
    at = item.end;
  }
  if (at < to) gap(at,to);
  const total = gaps.reduce((n,g)=>n+g.durationMs,0);
  if (Math.abs(total-gameplay.uncoveredMs)>.0051 ||
      gaps.filter(g=>g.durationMs>1).length !== gameplay.gapsOver1Ms)
    throw Error('Inconsistent gap duration');
  return gaps.filter(g=>g.durationMs>=.005);
}
