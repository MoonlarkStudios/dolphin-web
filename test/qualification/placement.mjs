// SPDX-License-Identifier: GPL-2.0-or-later
// Original (A) versus grouped (B) or grouped with Rust lowering (D).
// A dispatch comparison instead holds D fixed in both arms.
// Receipts and rows stay private. Expose only fixed fields of the study.
import {isDeepStrictEqual as same} from 'node:util';
import {checkCompiler,checkLowering} from '../rust-regions/gameplay.mjs';
import {placementPair} from './romd/placement-input.mjs';
import {compareWindows,guestWindow} from './romd/window.mjs';
import {clientReport} from './observe/client-report.mjs';
import {active,examine,number,table} from './records.mjs';

const check = ok => { if (!ok) throw Error('Invalid placement comparison'); };
const digest = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const count = n => Number.isSafeInteger(n) && n >= 0;
const totals = ['clusters','moved','gained','lost','indirectGained','indirectLost','cpuUs'];
const batchFields = ['fragments','changed','refused','inputBytes','outputBytes'];
const dispatchOrder = ['control','timing','timing','control'];

function receipt(value,keys) {
  check(digest(value?.digest) && keys.every(k => count(value[k])) &&
    Object.keys(value).every(k => k === 'digest' || count(value[k])));
}

function proposal({plan,proof,tables,audit,profileDigest,originalDigest}) {
  check(digest(tables?.digest) && count(tables.fres) && count(tables.frsqrte) &&
    count(audit?.continuations) && audit.continuations <= proof?.continuations &&
    ['gained','lost','indirectGained','indirectLost','cpuUs'].every(k => count(audit[k])) &&
    audit.net === audit.gained+audit.indirectGained-audit.lost-audit.indirectLost);
  check(digest(profileDigest) && digest(originalDigest));
  receipt(plan,totals);
  receipt(proof,['members','refused','fragments','continuations','claimed','entries','bytes','relocations']);
  check(tables.fres || tables.frsqrte || tables.digest === proof.digest);
  check(proof.members <= 65536 && proof.fragments <= 65536 && proof.refused < proof.members &&
    proof.members-proof.refused+proof.continuations === proof.fragments && proof.claimed <= proof.fragments &&
    proof.entries >= proof.claimed && proof.entries <= 64*proof.claimed &&
    proof.bytes >= proof.fragments && proof.bytes <= 256*1024*1024 && proof.relocations <= 4*1024*1024);
  const gain = plan.gained+plan.indirectGained, loss = plan.lost+plan.indirectLost;
  check(count(gain) && count(loss) && gain > loss && plan.clusters > 0 &&
    plan.moved >= 2*plan.clusters && plan.moved <= 24*plan.clusters && plan.moved <= proof.claimed);
  return Object.fromEntries(totals.map(k => [k,plan[k]]));
}

// Bind the deployed compiler's summary to the post-claim receipt. The
// input proof can include dropped fragments that Rust never receives.
function compilerSignature({variant,identity,assembly,worker,compiler,placement},arm) {
  if (arm !== 'D') {
    check(variant === 'baseline' && compiler == null && worker == null && assembly == null &&
      !Object.hasOwn(placement,'batch') && !Object.hasOwn(placement,'outputTables'));
    return [identity];
  }
  const {batch,outputTables,proof} = placement;
  check(variant === 'rust' && assembly === 'inline' && digest(worker) && compiler &&
    Object.keys(compiler).length === batchFields.length+3);
  checkCompiler({version:compiler.compilerVersion,mask:compiler.codegenMask,layout:compiler.layout});
  check(digest(batch?.digest) && Array.isArray(batch.stages) &&
    Object.keys(batch).length === batchFields.length+2 &&
    batchFields.every(k => count(batch[k]) && compiler[k] === batch[k]) &&
    batch.fragments === proof.claimed && batch.inputBytes <= proof.bytes &&
    (proof.claimed !== proof.fragments || batch.inputBytes === proof.bytes));
  checkLowering('rust',{...batch,mode:'timing',pass:'batch'},'batch');
  receipt(outputTables,['fres','frsqrte']);
  check(Object.keys(outputTables).length === 3 &&
    (outputTables.fres || outputTables.frsqrte || outputTables.digest === batch.digest));
  return [identity,worker,compiler,batch,outputTables];
}

// No verification counters or private targets belong in the timed quartet.
// Both arms bind the same predictions, including the control that omits them.
function dispatch(rows) {
  if (!rows.some(({placement:p}) => p && (Object.hasOwn(p,'exit') || Object.hasOwn(p,'baselineIdentity'))))
    return;
  const {placement:{baselineIdentity,combined,pairDigest},identity,worker} = rows[0];
  check(combined === true && pairDigest === placementPair(baselineIdentity,identity,worker));
  const added = rows[1].placement?.exit?.added;
  check(count(added) && added > 0);
  let expected;
  for (const [i,{placement:p,regions,report,direct}] of rows.entries()) {
    const d = p?.exit;
    check(p?.baselineIdentity === baselineIdentity && direct == null && !report.probe &&
      d && !Array.isArray(d) && Object.keys(d).length === 11 &&
      [d.roster,d.sources,d.candidate,d.recipe].every(digest) &&
      [d.sites,d.skipped,d.local,d.external].every(count) &&
      d.modules === regions?.modules && d.sites+d.skipped === p.proof?.claimed &&
      d.local+d.external > 0 && d.local+d.external <= d.sites);
    const {mode,added:growth,...binding} = d;
    check(mode === dispatchOrder[i] && growth === (mode === 'control' ? 0 : added));
    if (expected) check(same(binding,expected));
    expected = binding;
  }
  const {modules,sites,skipped,local,external} = expected;
  return {modules,sites,skipped,local,external,added};
}

// Compare the proposed decision and normalized translations across all
// launches. Only dispatch prefixes can change the installed sizes within D.
function installation(row,original,arm,growth = 0) {
  const {placement:p,regions:r} = row;
  check(p?.applied === (arm !== 'A') && digest(p.planDigest) &&
    (p.planDigest !== p.originalDigest) === p.applied &&
    ['combined','pairDigest','profileDigest','originalDigest','plan','proof','tables','audit']
      .every(k => same(p[k],original[k])));
  const keys = ['total','compiled','modules','entries','refused','deferred','codeBytes','bytes'];
  check(keys.every(k => count(r?.[k])) && count(r.ms) &&
    r.total === r.compiled+r.refused+r.deferred && r.compiled === r.modules && r.modules > 0 &&
    r.declined === 0 && r.invalid === 0 && r.stale === 0 &&
    r.entries === p.proof.entries && r.codeBytes-growth >= r.modules && r.bytes > r.codeBytes &&
    r.modules === row.report.regions?.modules);
  const base = {...r,codeBytes:r.codeBytes-growth,bytes:r.bytes-growth};
  return [p.planDigest,...keys.map(k => base[k]),...compilerSignature(row,arm)];
}

function gap(audio) {
  if (audio?.valid !== true || audio.running !== true) return null;
  check(Number.isFinite(audio.clockMs) && Number.isFinite(audio.uncoveredMs) &&
    audio.uncoveredMs >= 0 && audio.uncoveredMs <= audio.clockMs+1e-6);
  return audio.uncoveredMs;
}

// Use the observer's public projection to drop nulls, then apply its
// complete-window checks. Boot and restore are shorter, separate windows.
function quality(row,motionEnabled) {
  const raw = row.report;
  check(row.startup && row.firstRestore && !raw.probe);
  const view = clientReport(clientReport({...raw,overlay:false,complete:true,
    syncEnabled:true,motionEnabled},true));
  const {worker,audio,motion,memory,raf} = view;
  check(worker && !worker.invalidFrames && count(worker.dropped) && worker.new > 1 &&
    worker.fresh.hz === worker.new*1000/view.elapsedMs &&
    raf.frames > 1 && audio?.running && audio.valid && audio.clockMs > 0 &&
    (!motionEnabled || (motion && !motion.failed && motion.samples > 0)));
  return {
    freshHz:worker.fresh.hz,freshP99Ms:worker.fresh.p99Ms,freshP999Ms:worker.fresh.p999Ms,
    rafP99Ms:raf.p99Ms,near435:audio.near435 ?? null,
    repeats:worker.repeat,drops:worker.dropped,motionChanges:motion?.changes ?? null,
    motionSamples:motion?.samples ?? null,staticMs:motion?.maxUnchangedMs ?? null,
    bootGapMs:gap(row.startup.audio),restoreGapMs:gap(row.firstRestore.audio),
    gapMs:gap(audio),worstGapMs:audio.worstGapMs,wasmBytes:memory.wasmBytes ?? null,
    jsBytes:memory.jsBytes ?? null,jsGrowth:memory.jsGrowth ?? null
  };
}

function measure({row:r,clean},arm,motion) {
  const {report:w,ack,regions:q,hardware:h} = r;
  const {guest:g,regions} = w;
  check(r.comparison == null && r.listenerActive === true && r.restored && ack?.pausedAtAck === true && ack.silentAtAck === true &&
    count(ack.epoch) && ack.epoch > 0 && ack.epoch === ack.appliedEpoch && active(w) &&
    regions.ready === true && !regions.fallback && count(regions.chained) &&
    count(r.chainedDelta) && r.chainedDelta > 0 && r.chainedDelta <= regions.chained &&
    g.xfbOutputs > 0 && g.elapsedMs >= 1000*r.seconds &&
    r.clockIssue == null && r.cpuMs > 0 && r.cpuMs <= g.elapsedMs+1);
  if (!r.diagnostics) {
    check(r.startup == null && r.firstRestore == null && !motion && w.elapsedMs === g.elapsedMs &&
      !w.raf && !w.worker && !w.audio && !w.motion && !w.input && !w.longTasks && !w.capabilities &&
      count(r.startTicks) && count(r.endTicks) && (r.endTicks-r.startTicks)/486000000 === g.guestSeconds);
  }
  return {arm,clean,beforePercent:h.before.percent,afterPercent:h.after.percent,
    guestSeconds:g.guestSeconds,wallMs:g.elapsedMs,speedPercent:g.speedPercent,xfbOutputs:g.xfbOutputs,
    cpuMs:r.cpuMs,cpuPerGuestSecond:r.cpuPerGuestSecond,chained:r.chainedDelta,
    launchMs:r.launchMs,readyMs:r.readyMs,restoreMs:r.restoreMs,prepMs:q.ms,
    modules:q.modules,entries:q.entries,codeBytes:q.codeBytes,queueBytes:q.bytes,
    quality:r.diagnostics ? quality(r,motion) : null};
}

function difference(control,weighted,first) {
  const delta = key => weighted[key]-control[key];
  const cpuChangePercent = 100*(weighted.cpuPerGuestSecond/control.cpuPerGuestSecond-1);
  check(Number.isFinite(cpuChangePercent));
  return {first,cpuChangePercent,cpuDelta:delta('cpuPerGuestSecond'),
    speedPoints:delta('speedPercent'),prepMs:delta('prepMs'),codeBytes:delta('codeBytes'),
    queueBytes:delta('queueBytes')};
}

export function comparePlacement(rows) {
  check(Array.isArray(rows) && rows.length === 4);
  const trials = rows.map(examine);
  const {level,profile,seconds,placement} = rows[0];
  const diagnostics = level === 'compatibility';
  const motion = !!rows[0].report.motion;
  check((diagnostics || level === 'performance') && seconds >= 20 && seconds <= 300 && placement);
  const combined = placement.combined === true;
  check(placement.combined === undefined || typeof placement.combined === 'boolean');
  const exit = dispatch(rows);
  if (!exit) {
    check(combined
      ? placement.pairDigest === placementPair(rows[0].identity,rows[1].identity,rows[1].worker)
      : placement.pairDigest === undefined);
    check((rows[0].identity !== rows[1].identity) === combined);
  }
  const order = exit ? dispatchOrder : combined ? 'ADDA' : 'ABBA';
  const plan = proposal(placement);
  const installed = new Map();
  const runs = trials.map((trial,i) => {
    const {row:r} = trial, arm = order[i];
    check(r.steering == null && r.position === i && r.diagnostics === diagnostics && !!r.report.motion === motion &&
      ['level','profile','seconds','suite','browser'].every(k => r[k] === rows[0][k]) &&
      same(trial.plan,trials[0].plan));
    const key = exit ? 'D' : arm;
    const signature = installation(r,placement,key,exit ? r.placement.exit.added : 0);
    if (installed.has(key)) check(same(signature,installed.get(key)));
    installed.set(key,signature);
    return measure(trial,arm,motion);
  });
  const clean = runs.every(r => r.clean), scored = clean && !diagnostics;
  const orders = [difference(runs[0],runs[1],order[0]),difference(runs[3],runs[2],order[1])];
  if (!diagnostics && (combined || rows.some(r => r.coverage))) {
    const windows = rows.map(r => guestWindow(r,rows[0].coverage?.loadedTicks));
    orders[0].window = compareWindows(windows[0],windows[1]);
    orders[1].window = compareWindows(windows[3],windows[2]);
  }
  const meanCpuChangePercent = scored ? (orders[0].cpuChangePercent+orders[1].cpuChangePercent)/2 : null;
  const summary = {level,profile,seconds,motion,plan,runs,orders,clean,scored,meanCpuChangePercent};
  if (combined) summary.batch = Object.fromEntries(batchFields.map(k => [k,rows[1].compiler[k]]));
  if (exit) summary.exit = exit;
  return summary;
}

export function placementTable(rows) {
  const {level,profile,seconds,plan,runs,orders,clean,scored,meanCpuChangePercent,batch,exit} = comparePlacement(rows);
  const control = runs[0].arm, candidate = runs[1].arm;
  const n = v => number(v,0);
  const lines = [
    'ROMD '+level+' / '+profile+' / '+seconds+' s. '+
      (exit ? 'Both arms use the same weighted inline Rust batch. Only timing adds dispatch predictions.' :
        'A original, '+(batch ? 'D weighted with the inline Rust batch.' : 'B weighted. Both use the same baseline.')),
    ...(exit ? ['Dispatch predictions cover '+exit.local+' local and '+exit.external+' external sites out of '+
      exit.sites+' eligible sites. '+exit.skipped+' skipped. Timing adds '+exit.added+' bytes.'] : []),
    ...(batch ? ['Rust changed '+batch.changed+' of '+batch.fragments+' fragments ('+
      batch.inputBytes+' to '+batch.outputBytes+' bytes).'+(exit ? '' : ' This comparison measures the combined effect.')] : []),
    'Training proposed '+plan.clusters+' clusters and '+plan.moved+' moves. Estimated local calls gained/lost '+
      plan.gained+'/'+plan.lost+', indirect '+plan.indirectGained+'/'+plan.indirectLost+'.',
    table(['Arm','Pre %','Post %','Clean','Speed %','Guest s','CPU ms/guest s','Prep ms','Ready ms','Modules','Code B','Queue B'],
      runs.map(r => [r.arm,number(r.beforePercent),number(r.afterPercent),r.clean ? 'yes' : 'no',
        number(r.speedPercent),number(r.guestSeconds,2),number(r.cpuPerGuestSecond),n(r.prepMs),
        n(r.readyMs),n(r.modules),n(r.codeBytes),n(r.queueBytes)]))
  ];
  if (orders[0].window) lines.push(
    table(['First','Guest overlap %','Start delta ms','End delta ms','CPU lower %','CPU upper %'],
      orders.map(({first,window:w}) => [first,number(w.overlapPercent,2),number(w.startDeltaMs),
        number(w.endDeltaMs),number(w.lowPercent,2),number(w.highPercent,2)])),
    'CPU bounds cover the clock reads around both field drains. They exclude run-to-run noise.');
  if (level === 'compatibility') lines.push(
    table(['Arm','Fresh Hz','P99 ms','P99.9 ms','Repeats','Drops','Boot gap','Load gap','Play gap','Worst','~4.35 ms','Motion','Wasm B','JS B','JS change'],
      runs.map(({arm,quality:q}) => [arm,number(q.freshHz),number(q.freshP99Ms),number(q.freshP999Ms),n(q.repeats),n(q.drops),
        number(q.bootGapMs),number(q.restoreGapMs),number(q.gapMs),number(q.worstGapMs),n(q.near435),
        q.motionSamples == null ? '-' : n(q.motionChanges)+'/'+n(q.motionSamples),
        n(q.wasmBytes),n(q.jsBytes),n(q.jsGrowth)])),
    'Fresh submissions and audio schedule gaps in ms cannot establish physical output.',
    'Wasm bytes are capacity. JS bytes estimate heap use. A dash means unavailable.');
  lines.push(table(['First','CPU delta %','CPU ms/guest s delta','Speed points','Prep ms delta','Code B delta'],
    orders.map(o => [o.first,number(o.cpuChangePercent,2),number(o.cpuDelta),number(o.speedPoints),
      n(o.prepMs),n(o.codeBytes)])),
    scored ? 'Mean paired CPU change '+number(meanCpuChangePercent,2)+'% ('+candidate+' relative to '+control+').' :
      'Descriptive only. '+(!clean ? 'Calibration or isolation missed.' : 'Playback diagnostics enabled.'),
    'Deltas are '+candidate+' minus '+control+'. Two orders with wall-timed input cannot prove equivalent guest paths or significance.');
  return lines.join('\n');
}
