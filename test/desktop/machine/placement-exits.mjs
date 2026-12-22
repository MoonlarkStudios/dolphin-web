// SPDX-License-Identifier: GPL-2.0-or-later
// Machine profiles only. CPU leaves and exit counts come from separate
// launches. Never allocate a helper's CPU to exit kinds by their frequency.
const check = ok => { if (!ok) throw Error('Inconsistent placement exit evidence'); };
const count = n => Number.isSafeInteger(n) && n >= 0;
const close = (a,b) => Math.abs(a-b) < 0.001;
const parts = {regionControl:['dispatch','inner','exit'],chain:['helper','next','slow','lookup','runner']};

function controlCosts({all,periods}) {
  function window({cpuProfile:p}) {
    const result = {};
    const record = p.controlParts;
    check(record && Object.keys(record).length === Object.keys(parts).length);
    let samples = 0;
    for (const [group,labels] of Object.entries(parts)) {
      check(record[group] && Object.keys(record[group]).length === labels.length);
      let ms = 0;
      for (const label of labels) {
        const cell = record[group][label];
        check(count(cell?.samples) && Number.isFinite(cell.ms) && cell.ms >= 0 &&
          (cell.samples || !cell.ms));
        samples += cell.samples;
        ms += cell.ms;
        result[label] = {samples:cell.samples,ms:cell.ms};
      }
      check(close(ms,p.estimatedMs[group]));
    }
    check(samples <= p.samples);
    return result;
  }
  const totals = window(all), slices = periods.map(p => window(p.all));
  for (const [label,cell] of Object.entries(totals)) {
    check(slices.reduce((n,s) => n+s[label].samples,0) === cell.samples &&
      close(slices.reduce((n,s) => n+s[label].ms,0),cell.ms));
    cell.percent = 100*cell.ms/all.cpuMs;
  }
  return totals;
}

// Six adjacent global counters track actual calls to the chaining helper.
// Per-site samples are read sequentially from a much larger range. Keep
// the difference visible. It can include unrecognized sites and window skew.
export function placementExits(thread,{profile,row},{external}) {
  const {channels} = profile;
  const marker = row.result.preparation.prepared.rust.channels;
  const parts = thread.all.cpuProfile.controlParts;
  if (marker === undefined && channels === undefined && parts === undefined &&
      thread.periods.every(p => p.all.cpuProfile.controlParts === undefined)) return;
  check(marker === true && channels && Object.keys(channels).length === 3);
  const exits = {};
  for (const kind of ['dispatch','jump','call']) {
    const cell = channels[kind];
    check(count(cell?.chained) && count(cell.refused) && count(cell.chained+cell.refused));
    const {chained,refused} = cell;
    exits[kind] = {chained,refused,attempts:chained+refused};
  }
  const {call,dispatch,jump} = exits;
  const attempts = call.attempts+dispatch.attempts+jump.attempts;
  check(count(attempts) && attempts > 0);
  const difference = {chained:call.chained-external.chained,refused:call.refused-external.refused};
  return {cpu:controlCosts(thread),exits,attempts,difference};
}
