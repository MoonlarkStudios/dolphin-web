// SPDX-License-Identifier: GPL-2.0-or-later
// All browser arms use the same grouped placement. The original studies
// vary direct compilation and batch lowering. In pairedCalls every arm
// uses the batch. L adds the direct callee, D inlines it, R forwards GPRs.
import {playbackScenes} from '../compare-playback.mjs';
import {parseCpus} from '../compare-scheduler.mjs';
import {scoreFactorial} from './placement-factorial.mjs';

const cadence = new Map(playbackScenes);
const pairedKeys = ['hot','cold','interpreted','fallback','inlineHot','inlineCold','refused'];
const probeKeys = {
  placedCalls:{
    D:['hot','nested','exhausted','flat'],
    E:['hot','second','continuation','fallback','budget','mismatch','direct']
  },
  registerSave:{D:['hot','fallback']},
  registerRestore:{D:['hot','fallback']},
  pairedCalls:{A:pairedKeys,B:pairedKeys}
};
const probeIds = design => design === 'pairedCalls' ? 'HPU' : 'HP';

export function placedScenes(design) {
  check(typeof design === 'string' && Object.hasOwn(probeKeys,design));
  return Object.keys(probeKeys[design]);
}
const square = ['BLNDR','LDBRN','DRLNB','RNDBL','NBRLD'];

function check(ok) {
  if (!ok) throw Error('Invalid placed call study');
}

// Each rotation mirrors the entire two-scene opening. Over five rotations
// each arm occupies each position twice in each scene, and each ordered
// pair of neighbors occurs twice. The probe launches are separate.
export function schedule(cpus,repetitions = 1,design = 'placedCalls') {
  const scenes = placedScenes(design);
  parseCpus(cpus,4);
  check(Number.isSafeInteger(repetitions) && repetitions > 0 && repetitions <= square.length);
  const trials = [];
  function append(scene,pass,order) {
    for (const id of order) trials.push({scene,cadence:cadence.get(scene),pass,id,cpus,
      arm:'continue',refill:'normal',target:id === 'N' ? 'desktop' : 'emulatorjs-worker',
      file:[scene,pass,id].join('-')+'.json'});
  }
  for (const scene of scenes) append(scene,0,probeIds(design));
  for (let i = 0; i < repetitions; ++i) {
    const opening = scenes.map((scene,j) => [scene,square[(2*i+j)%square.length]]);
    if (i%2) opening.reverse();
    for (const [scene,order] of opening) append(scene,2*i+1,order);
    for (const [scene,order] of opening.toReversed()) append(scene,2*i+2,[...order].reverse());
  }
  return trials;
}

// Reuse the placement scorer's validated measurements and matched ratios.
const slot = {B:'A',L:'B',D:'C',R:'D',N:'N'};
const arm = {A:'B',B:'L',C:'D',D:'R',N:'N'};
const label = key => [...key].map(c => arm[c]).join('');
const relabel = fields => Object.fromEntries(Object.entries(fields).map(([k,v]) => [label(k),v]));

function metrics({delta,cpuChangePercent,nativeMultiples,interaction},ordered) {
  const common = {delta:relabel(delta),cpuChangePercent:relabel(cpuChangePercent),
    nativeMultiples:relabel(nativeMultiples)};
  if (ordered) return common;
  const {groupingPoints,...rest} = interaction;
  return {...common,interaction:{...rest,directPoints:groupingPoints}};
}

// D vs L isolates the added caller path. R vs D already measures forwarding.
// Compute ratios against the matching L before averaging the two orders.
function compareInline(orders,mean) {
  for (const {arms:{D,L},delta,cpuChangePercent} of orders) {
    delta.DL = D.cpu-L.cpu;
    cpuChangePercent.DL = 100*(D.cpu/L.cpu-1);
    check(Number.isFinite(cpuChangePercent.DL));
  }
  for (const key of ['delta','cpuChangePercent']) mean[key].DL = average(orders.map(o => o[key].DL));
  mean.changes.DL = Object.fromEntries(Object.keys(mean.changes.DB).map(k =>
    [k,average(orders.map(({arms:{D,L}}) => D[k]-L[k]))]));
}

function scorePair(rows,trials,offset,ordered) {
  const cells = list => list.map(r => ({...r,id:slot[r.id],pass:r.pass-offset}));
  const {scenes:[pair]} = scoreFactorial(cells(rows),cells(trials));
  const orders = pair.orders.map(o => ({
    pass:offset+o.pass,order:label(o.order),arms:relabel(o.arms),...metrics(o,ordered)
  }));
  const mean = {cpu:relabel(pair.mean.cpu),changes:relabel(pair.mean.changes),...metrics(pair.mean,ordered)};
  if (ordered) compareInline(orders,mean);
  return {orders,mean,sameFreshPictures:pair.sameFreshPictures};
}

// Equal weight per complete pair. Ratios already use the matching order's
// denominator, including its own native observation. Never pool scenes.
function average(values) {
  if (typeof values[0] === 'number') return values.reduce((n,v) => n+v/values.length,0);
  return Object.fromEntries(Object.keys(values[0]).map(k => [k,average(values.map(v => v[k]))]));
}

function counts({scene,id,counts},design) {
  if (design === 'pairedCalls') {
    check(counts && Object.keys(counts).length === pairedKeys.length &&
      (id === 'H' ? counts.hot > 0 && pairedKeys.slice(4).every(k => counts[k] === 0) :
        counts.inlineHot > 0));
  } else {
    check(counts?.hot > 0);
    if (design !== 'placedCalls') check(Object.keys(counts).length === 2);
  }
  return Object.fromEntries(probeKeys[design][scene].map(k => {
    check(Number.isSafeInteger(counts[k]) && counts[k] >= 0);
    return [k,counts[k]];
  }));
}

export function scorePlacedCalls(rows,trials,design = 'placedCalls') {
  const scenes = placedScenes(design);
  check(Array.isArray(rows) && Array.isArray(trials) && rows.length === trials.length);
  const repetitions = (trials.length/scenes.length-probeIds(design).length)/10;
  const expected = schedule(trials[0]?.cpus,repetitions,design);
  for (const [i,t] of expected.entries()) {
    const r = rows[i];
    check(Object.keys(t).every(k => trials[i]?.[k] === t[k]) &&
      r?.scene === t.scene && r.id === t.id && r.pass === t.pass);
    if (design !== 'placedCalls' && t.pass) check(!Object.hasOwn(r,'counts'));
  }
  return {repetitions,scenes:scenes.map(scene => {
    const probes = Object.fromEntries(rows.filter(r => r.scene === scene && !r.pass)
      .map(r => [r.id,counts(r,design)]));
    const pairs = [];
    for (let offset = 0; offset < 2*repetitions; offset += 2) {
      const select = r => r.scene === scene && (r.pass === offset+1 || r.pass === offset+2);
      pairs.push(scorePair(rows.filter(select),trials.filter(select),offset,design === 'pairedCalls'));
    }
    return {scene,probes,orders:pairs.flatMap(p => p.orders),
      mean:average(pairs.map(p => p.mean)),sameFreshPictures:pairs.every(p => p.sameFreshPictures)};
  })};
}
