// SPDX-License-Identifier: GPL-2.0-or-later
// Print only approved labels, counts and measurements. Neither kind of
// import authenticates a machine, application, checkpoint or recording.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {readClient,validateClient} from './observe/devtools.mjs';
import {readClockGrid} from './observe/clock-grid.mjs';
import {active,check,count,examine,finite,number,positive,table} from './records.mjs';
import {enduranceSummary,enduranceTable} from './endurance.mjs';
import {compareSteering,steeringTable} from './steering.mjs';
import {directLabel,directPair,directTable} from './direct.mjs';
import {comparePlacement,placementTable} from './placement.mjs';
import {samePreparation} from './romd/warmup.mjs';

const order = ['baseline','rust','rust','baseline'];

function evidence({row:r},index,assembly) {
  const {ack,compiler,report:w} = r;
  const regions = w.regions;
  return r.level === 'performance' && r.position === index && r.variant === (assembly ? 'rust' : order[index]) &&
    r.profile === 'reference' && r.seconds >= 20 && r.seconds <= 300 &&
    !r.diagnostics && r.steering == null && r.comparison == null && r.startup == null && r.firstRestore == null && !w.motion && !w.worker &&
    !w.raf && !w.longTasks && !w.audio && !w.capabilities && !w.input && active(w) && r.restored && ack?.pausedAtAck === true &&
    ack.silentAtAck === true && count(ack.epoch) && ack.epoch > 0 && ack.epoch === ack.appliedEpoch &&
    regions?.ready === true && !regions.fallback && count(regions.modules) && regions.modules > 0 &&
    count(regions.chained) && count(r.chainedDelta) && r.chainedDelta > 0 && r.chainedDelta <= regions.chained &&
    w.guest.xfbOutputs > 0 && w.elapsedMs === w.guest.elapsedMs && w.guest.elapsedMs >= r.seconds*1000 &&
    positive(r.cpuMs) && r.clockIssue == null &&
    (r.variant === 'rust' ?
      count(compiler?.changed) && compiler.changed > 0 && typeof r.worker === 'string' && /^[0-9a-f]{64}$/.test(r.worker) :
      compiler == null && r.worker == null);
}

// The optimizer reports the installed group count on both paths. Only
// the threaded transport also reports its own completion counter. Check
// that acknowledgement against the optimizer before comparing pipelines.
function sameAssembly(control,row) {
  const {compiled,...pipeline} = row.compiler;
  const {compiled:reference,...expected} = control.compiler;
  const groups = row.regions?.compiled;
  return count(groups) && groups > 0 && groups === control.regions.compiled &&
    groups === row.regions.modules && groups === row.report.regions.modules &&
    (row.assembly === 'worker' ? compiled === groups : compiled === undefined) &&
    reference === undefined && count(row.regions.codeBytes) && row.regions.codeBytes > 0 &&
    row.regions.codeBytes === control.regions.codeBytes && same(pipeline,expected);
}

function compare(runs) {
  if (runs.length !== order.length || runs.some(({row}) => row.placement != null)) return null;
  const [a,b,c,d] = runs.map(run => run.row);
  const assembly = a.variant === 'rust';
  if (!runs.every((run,i) => evidence(run,i,assembly))) return null;
  if (assembly && (a.assembly !== 'inline' || d.assembly !== 'inline' || b.assembly !== 'worker' ||
      a.worker !== b.worker || a.worker !== d.worker || !runs.every(({row}) => sameAssembly(a,row)))) return null;
  if (b.assembly !== c.assembly || (b.assembly != null && !['worker','inline'].includes(b.assembly)) ||
      a.identity === b.identity || a.identity !== d.identity || b.identity !== c.identity || b.worker !== c.worker ||
      !runs.every(({row:r,plan}) => r.suite === a.suite && r.browser === a.browser &&
        r.seconds === a.seconds && same(plan,runs[0].plan))) return null;
  const direct = runs.some(({row}) => row.direct != null);
  // Full batch counters always include refusals. Removing every direct
  // receipt must not turn a direct compiler into an ordinary batch.
  if (!direct && [b,c].some(r => r.compiler.fragments != null && !count(r.compiler.refused))) return null;
  const pairing = direct && !assembly && directPair([a,b,c,d]);
  if (direct && !pairing) return null;
  function difference(control,rust) {
    const baseline = control.cpuPerGuestSecond, candidate = rust.cpuPerGuestSecond;
    return {baseline,rust:candidate,delta:candidate-baseline,percent:100*(candidate/baseline-1)};
  }
  return {assembly,clean:runs.every(run => run.clean),orders:[difference(a,b),difference(d,c)],
    ...(direct && {direct:pairing})};
}

export function pairedPerformance(records) {
  check(Array.isArray(records));
  return compare(records.map(examine));
}

const yes = b => b === true ? 'yes' : b === false ? 'no' : '-';
const bytes = v => count(v) ? number(v,0) : '-';
const audioGap = audio => audio?.valid === true && audio.running === true ?
  number(audio.uncoveredMs) : audio ? 'invalid' : '-';

function pictureTable(records) {
  const rows = records.filter(r => r.pipeline);
  if (!rows.length) return [];
  const stage = s => number(s.count,0)+'/'+number(s.silentMs);
  const jobs = [], waits = [], samples = [], compiler = [], modes = [];
  for (const {position,pipeline:p} of rows) {
    if (p.compilation) modes.push([number(position,0),p.compilation]);
    if (p.compiler) {
      for (const [label,s] of [['Before',p.compiler.preceding],['Gap',p.compiler.gap]]) {
        const coverage = s.coveredUs.map(n => number(n/1000)).join('..');
        for (const kind of ['compile','instantiate','lazy','top','otherTop']) {
          const t = s.tasks[kind];
          compiler.push([number(position,0),label,coverage,kind,number(t.complete,0),
            number(t.edge,0),number(t.instant,0),t.complete ? number(t.wallUs/1000,2) : '-',
            t.complete && t.cpuUs !== null ? number(t.cpuUs/1000,2) : '-',number(t.missing,0)]);
        }
      }
    }
    if (p.stacks) {
      for (const [label,s] of [['Before',p.stacks.preceding],['Gap',p.stacks.gap]]) {
        const top = Object.entries(s.groups).filter(([,n]) => n).sort((a,b) => b[1]-a[1]).slice(0,4)
          .map(([k,n]) => k+' '+number(n,0)).join(', ');
        samples.push([number(position,0),label,number(p.stacks.resetUs/1000),number(s.total,0),
          number(s.maxSilenceUs/1000),number(s.idle,0),number(s.program,0),top]);
      }
    }
    for (const [label,c] of [['Before',p.preceding],['Gap',p.copies]]) {
      if (!c?.work) continue;
      const range = (k,scale = 1000) => c.work[k].map(n => number(n/scale,scale === 1 ? 0 : 1)).join('..');
      jobs.push([number(position,0),label,c.min+'..'+c.max,range('shaders',1),range('pipelines',1),
        range('pipelineUs'),range('decodeUs'),range('uploadUs'),range('flushWaitUs'),
        range('consumerWaitUs'),range('guestTicks',486000)]);
      if (p.version === 3) waits.push([number(position,0),label,
        c.cpu ? number(c.cpu.minMs)+'..'+number(c.cpu.maxMs) : '-',number(c.cpu?.uncertaintyMs),
        range('discReads',1),range('discReadUs'),range('discWaits',1),range('discWaitUs'),range('efbWaitUs')]);
    }
  }
  return [table(['Run','End','Gap','VI','Swap','Fresh','Held','Late','Unknown','Max lag','Copies','Bounds ms'],
    rows.map(({position,pipeline:p}) => {
      const c = p.copies;
      return [number(position,0),number(p.endMs),number(p.ms),stage(p.vi),stage(p.swaps),stage(p.fresh),
        number(p.held,0),number(p.delayed,0),number(p.unknown,0),number(p.maxLagMs),
        c ? c.min+'..'+c.max : '-',c ? number(c.innerMs)+'..'+number(c.outerMs) : '-'];
    })),
    'During the longest worker gap, VI, Swap and Fresh show event count / longest silence in ms. '+
    'Late counts positive FIFO backlog. Max lag measures VI to swap pull. Copy commands precede completion. '+
    'Instrumented diagnostics cannot establish display latency or score a CPU comparison.',
    ...(jobs.length ? [
      table(['Run','Window','Copies','Shaders','Misses','Pipeline','Decode','Upload','CPU flush','GPU wait','Guest ms'],jobs),
      'Before covers the preceding interval of equal length. Ranges bound posted counter increments. '+
      'Durations can overlap and include work started before the interval. GPU wait measures waiting for the replay worker.'
    ] : []),
    ...(waits.length ? [
      table(['Run','Window','Thread CPU','Reset span','Disc reads','Read ms','Disc waits','Wait ms','EFB RAM copy/flush ms'],waits),
      'Thread CPU uses the verified emulator task clock. Bounds include reset round-trip uncertainty. '+
      'Disc read time and CPU wait time can overlap. EFB time includes active work.'
    ] : []),
    ...(modes.length ? [
      table(['Run','V8 compilation request'],modes),
      'Eager requests --no-wasm-lazy-compilation for the entire browser. Compare only against this diagnostic control.'
    ] : []),
    ...(compiler.length ? [
      table(['Run','Window','Guest Wasm span ms','Wasm','Complete','Edge','Instant','Wall ms','CPU ms','No clock'],compiler),
      'Guest Wasm span merges selected wall durations on the emulator thread only. OtherTop covers top-tier work on '+
      'other threads of the same renderer. Times by kind omit edges and instants. Nested times can overlap.'
    ] : []),
    ...(samples.length ? [
      table(['Run','Window','Reset span','Samples','Max silence','Idle','Program','Leading stack groups'],samples),
      'Samples use the wall clock and exclude uncertain edges. Idle and program samples also appear in the groups. '+
      'Counts cannot establish the CPU cost of a function.'
    ] : [])];
}

// Every endurance window has a fresh memory baseline. Use the first
// baseline and last reading, including changes between windows.
function memoryTable(runs) {
  const rows = runs.map(({row:r,windows}) => {
    const first = windows[0].memory, last = windows.at(-1).memory;
    function change(key) {
      const before = first?.[key+'Bytes'], delta = first?.[key+'Growth'], end = last?.[key+'Bytes'];
      if (!count(before) || !Number.isSafeInteger(delta) || !count(before-delta) || !count(end)) return '-';
      return number(end-(before-delta),0);
    }
    return [r ? number(r.position,0) : 'Client',bytes(last?.wasmBytes),change('wasm'),
      bytes(r?.startup?.memory?.jsBytes),bytes(r?.firstRestore?.memory?.jsBytes),
      bytes(last?.jsBytes),change('js')];
  });
  return table(['Run','Wasm bytes','Wasm change','Boot JS','Load JS','JS bytes','JS change'],rows) +
    '\nWasm is backing capacity. JS is estimated heap use in bytes. Changes span all play windows. Process and GPU totals are unavailable.';
}

function observations(windows) {
  const rows = windows.map(([name,w]) => {
    const g = w.guest, motion = w.motion, audio = w.audio;
    const activity = motion ? motion.failed ? 'failed' :
      number(motion.changes,0)+'/'+number(motion.samples,0) : '-';
    const elapsed = g?.elapsedMs ?? w.elapsedMs;
    const wall = positive(elapsed) ? elapsed/1000 : undefined;
    return [name,yes(active(w)),yes(w.regions?.ready),number(wall),number(g?.guestSeconds,2),
      number(g?.speedPercent),count(g?.xfbOutputs) && wall ? number(g.xfbOutputs/wall) : '-',number(w.raf?.hz),
      number(w.worker?.fresh?.hz),number(w.worker?.repeat,0),number(w.worker?.dropped,0),activity,
      audioGap(audio),
      number(audio?.worstGapMs,2),number(audio?.near435,0),number(audio?.interiorGaps,0),
      number(motion?.maxUnchangedMs,0)];
  });
  const details = windows.flatMap(([name,w]) => [
    ['rAF',w.raf],['fresh',w.worker?.fresh]
  ].filter(([,c]) => c).map(([kind,c]) => [
    name,kind,number(c.intervals,0),number(c.p50Ms),number(c.p95Ms),number(c.p99Ms),
    number(c.p999Ms),number(c.maxMs),number(c.over50Ms,0)
  ]));
  const summary = table(['Window','Live','AOT','Wall s','Guest s','Speed %','XFB/s','rAF Hz',
    'Fresh Hz','Repeats','Drops','Moves/samples','Audio gap ms','Worst','~4.35','Interior','Static ms'],rows);
  if (!details.length) return summary;
  const timings = windows.filter(([,w]) => w.longTasks || finite(w.raf?.maxEndMs))
    .map(([name,w]) => [name,number(w.longTasks?.count,0),number(w.longTasks?.maxMs),
      number(w.longTasks?.maxEndMs),number(w.raf?.maxEndMs),number(w.worker?.fresh?.maxEndMs),
      number(w.audio?.worstEndMs),number(w.audio?.clockMs),number(w.motion?.maxReadMs),number(w.motion?.maxReadEndMs)]);
  const notice = timings.length ? [table(['Window','Tasks','Max task','Task end','rAF end','Fresh end',
    'Audio end','Audio span','Max read','Read end'],timings),
    'Ends locate the largest gaps or task in ms from reset. Audio uses its own clock. Read covers canvas sampling.'] : [];
  const packets = windows.flatMap(([name,{audio}]) => [
    ['Largest',audio?.largestInterior],['First ~4.35',audio?.firstNear435]
  ].filter(([,gap]) => gap).map(([kind,gap]) => [
    name,kind,...[gap.gapMs,gap.endMs,gap.beforeMs,gap.afterMs].map(n => number(n,4))
  ]));
  const clocks = windows.flatMap(([name,{audio}]) => {
    const p = audio?.packetClock;
    if (!audio?.valid || !p) return [];
    const fixed = p.fixed === true;
    return [[name,fixed ? 'Yes' : p.fixed === false ? 'No' : '-',
      ...[fixed && p.sourceFrames,fixed && p.sourceRate,p.contextRate,p.advances,p.advanceGcdFrames]
        .map(n => count(n) ? number(n,0) : '-')]];
  });
  const renderer = windows.flatMap(([name,{worker,motion}]) => {
    const r = worker?.render;
    return r || count(motion?.belowThreshold) ? [[name,...[r?.draws,r?.presents,r?.missPipe,
      r?.missBg,r?.skipDraw,motion?.belowThreshold].map(n => count(n) ? number(n,0) : '-')]] : [];
  });
  const spans = windows.flatMap(([name,{worker}]) => {
    const s = worker?.longest, f = worker?.fresh;
    if (!s || !f) return [];
    return [[name,number(f.maxEndMs-f.maxMs,2),number(f.maxEndMs,2),
      ...[s.repeat,s.older,s.unknown,s.dropped,s.draws,s.presents,s.missPipe,s.missBg,s.skipDraw]
        .map(n => count(n) ? number(n,0) : '-'),
      number(s.startDeliveryMs,2),number(s.endDeliveryMs,2)]];
  });
  return [summary,table(['Window','Clock','Gaps','p50 ms','p95','p99','p99.9','Max','>50 ms'],details),...notice,
    ...(renderer.length ? [table(['Window','Draws','Presents','Miss pipe','Miss group','Skipped draws','Below threshold'],renderer),
      'Renderer counters arrive with worker messages. Below threshold counts small RGB changes in sampled image pairs.'] : []),
    ...(spans.length ? [table(['Window','Gap start','Gap end','Repeat','Older','Unknown','Drops','Draws','Presents',
      'Miss pipe','Miss group','Skipped','Start delay','End delay'],spans),
      'Longest fresh interval. Replay counters can include work for other frames. Delays estimate worker-to-page delivery.'] : []),
    ...(packets.length ? [table(['Window','Interior','Gap ms','End ms','Before ms','After ms'],packets),
      'Before and after bracket the next start() relative to prior coverage. Positive before means late scheduling.'] : []),
    ...(clocks.length ? [table(['Window','Fixed packets','Frames','Source Hz','Context Hz','Advances','GCD frames'],clocks),
      'Clock advances use existing observations. Their greatest common divisor can span multiple audio callbacks.'] : []),
    'Fresh counts new worker submissions. Motion counts changed canvas samples. Audio gaps use scheduling time.',
    'Static ms estimates the longest unchanged span between one-second canvas samples in a window.',
    'Interior counts complete scheduled gaps of at least one microsecond. ~4.35 counts 4.30 to under 4.40 ms.',
    'Percentiles use up to 4096 recent gaps. Maxima cover each window. Physical presentation is unverified.'].join('\n');
}

function smokeSummary(records) {
  const tests = records.filter(r => r.level === 'smoke' && (r.resumeSave || r.comparison));
  if (!tests.length) return [];
  const results = tests.map(({position,resumeSave:s,comparison:c}) => {
    const {restore} = s ?? {};
    const coverage = c?.coverage;
    const restored = restore && restore.pausedAtAck && restore.silentAtAck &&
      count(restore.epoch) && restore.epoch > 0 && restore.epoch === restore.appliedEpoch;
    return [number(position,0),yes(s?.preparingBefore),yes(s?.preparingAfter),yes(restored),
      yes(c?.matched),bytes(c?.compared),bytes(c?.bytes),bytes(coverage?.owners),
      bytes(coverage?.found),bytes(coverage?.exact),yes(coverage?.duplicate),bytes(coverage?.groups)];
  });
  return [table(['Run','Prep before','Prep after','Restored','Match','Groups','Bytes',
    'Targets','Found','Exact','Duplicate','Exact groups'],results),
    'Prep flags bracket a second-slot save after Resume. Entry matches do not establish executed coverage.',
    ...(tests.some(t => t.comparison) ?
      ['Smoke replay duplicates assembly. Exclude these timings from performance and playback comparisons.'] : [])];
}

export function qualificationTable(records) {
  check(Array.isArray(records) && records.length > 0);
  const direct = records.some(r => r?.direct != null);
  if (records.some(r => r?.placement != null)) {
    check(!direct);
    return placementTable(records);
  }
  const runs = records.map(examine);
  const lines = ['ROMD local records (file supplied). A dash means unavailable. Times in ms unless labeled.',
    table(['Run','Level','Build','Assembly','Profile','Plan s','Diag','Canvas','Select','Launch','Ready','Restore'],
      records.map(r => [number(r.position,0),r.level,r.variant,
        r.variant === 'rust' ? r.assembly === 'worker' ? 'worker' : 'inline' : '-',r.profile,number(r.seconds,0),yes(r.diagnostics),yes(r.motionEnabled ?? (r.report.motion != null)),
        ...[r.selectMs,r.launchMs,r.readyMs,r.restoreMs].map(t => number(t,0))])),
    table(['Run','Package','Manifest SHA-256 prefix','Worker SHA-256 prefix'],
      records.map(r => [number(r.position,0),r.version,r.identity.slice(0,12),
        typeof r.worker === 'string' && /^[0-9a-f]{64}$/.test(r.worker) ? r.worker.slice(0,12) : '-'])),
    ...(direct ? directTable(runs) : []),
    ...smokeSummary(records),
    ...pictureTable(records),
    ...(records.some(r => r.warmup) ? [
      table(['Run','Scratch worker','Requests','Warmed','Queued'],records.filter(r => r.warmup)
        .map(r => [number(r.position,0),r.warmup.mode,number(r.warmup.requests,0),
          number(r.regions.warmed,0),number(r.regions.modules,0)])),
      samePreparation(records) ? 'Manifest and reported region totals match across the four arms.' :
        'Incomplete or different preparation. Do not isolate the effect of warming from these results.',
      'Both arms route the optional worker request. A completed warmup cannot establish browser code reuse.'
    ] : []),
    ...(records.some(r => r.steering != null) ? steeringTable(records) : []),
    table(['Run','Cores','Target %','Pre %','Post %','Drift %','Residual %','SMT %','Quota','Clean'],
      runs.map(({row:r,residual,sibling,clean}) => {
        const h = r.hardware;
        return [number(r.position,0),number(h.cores,0),number(h.target,0),number(h.before.percent),
          number(h.after.percent),number(h.baselineDrift),number(residual),number(sibling),yes(!h.noQuota),yes(clean)];
      })),
    'Pre/post use a serial Wasm worker. Residual and sibling activity are maxima across calibration and play.',
    table(['Run','Restored','Modules','Chains','Rust edits','Guest s','Guest CPU ms','CPU ms/guest s'],
      runs.map(({row:r,guest}) => [number(r.position,0),yes(r.restored),number(r.report.regions?.modules,0),
        number(r.chainedDelta,0),number(r.compiler?.changed,0),number(guest,2),number(r.cpuMs),number(r.cpuPerGuestSecond)])),
    table(['Run','Prep ms','Code bytes','Queue bytes','Boot gap ms','Load gap ms','Resume','Gain','Pad','Pad median ms'],
      runs.map(({row:r}) => [number(r.position,0),number(r.regions?.ms,0),bytes(r.regions?.codeBytes),
        bytes(r.regions?.bytes),audioGap(r.startup?.audio),audioGap(r.firstRestore?.audio),
        yes(r.resumeVerified || undefined),yes(r.listenerActive),yes(r.inputProbe?.available),
        number(r.inputProbe?.dispatchToSnapshotMs?.median)])),
    'Prep measures region preparation. Queue bytes include Wasm code and metadata.',
    'Boot starts after the first reported picture and ends at region readiness. Load covers about 2.5 s after restore.',
    'Gaps measure time without scheduled audio.',
    'Pad timing includes synchronization. Gain checks the listener after restore.',
    memoryTable(runs),
    ...enduranceTable(runs),
    observations(runs.flatMap(({row:r,windows}) => {
      const id = number(r.position,0);
      return [[id+'/boot',r.startup],[id+'/load',r.firstRestore],
        ...windows.map((w,i) => [id+'/play'+(i+1),w])].filter(([,w]) => w);
    }))];
  const comparison = compare(runs);
  if (comparison) {
    const [control,candidate] = comparison.assembly ? ['Inline','Worker'] :
      ['Baseline',comparison.direct ? 'Rust direct' : 'Rust'];
    if (comparison.direct) {
      const {abi,fragmentGrowth,codeGrowth} = comparison.direct;
      lines.push('One '+directLabel(abi)+' replacement in each order. Fragment growth '+fragmentGrowth+
        ' bytes, queued Wasm growth '+codeGrowth+' bytes. No execution counters in timing.');
    } else if (!comparison.assembly) lines.push('Rust batch lowering.');
    lines.push(comparison.clean ? 'Paired performance. Negative deltas mean lower candidate guest-thread CPU.' :
      'Descriptive only. Calibration or isolation checks failed. No performance conclusion.',
      table(['Order',control+' ms/guest s',candidate+' ms/guest s','Delta ms/guest s','Delta %'],
        comparison.orders.map((d,i) => [(i ? candidate : control)+' first',number(d.baseline),
          number(d.rust),number(d.delta),number(d.percent,2)])),
      'One suite and restored slot with wall-timed inputs. Matching guest paths and statistical significance are unverified.');
  } else lines.push('No comparable performance pairs in these records.');
  return lines.join('\n');
}

export function clientTable(report) {
  const r = validateClient(report), c = r.capabilities;
  const header = ['Secure','WebGL2','Offscreen','JSPI','WebGPU','SAB','Isolated','SIMD','Threads','Joint','Tail calls'];
  const flags = [c.secureContext,c.webgl2,c.offscreen,c.jspi,c.webgpu,c.sharedArrayBuffer,
    c.crossOriginIsolated,c.wasmSimd,c.wasmThreads,c.wasmSimdThreads,c.wasmTailCalls];
  if (r.probe) return ['Operator-reported capabilities only. No gameplay observed.',
    table(header,[flags.map(yes)]),
    'API exposure and Wasm validation apply to the selected frame. GPU operation and playback remain unverified.'].join('\n');
  return ['Operator-reported client. No verified build, calibration, guest CPU clock or comparison.',
    table([...header,'Fence','Overlay'],[[...flags,c.fence,r.overlay].map(yes)]),
    memoryTable([{windows:[r]}]),observations([['Client',r]])].join('\n');
}

export function reportFile(args) {
  try {
    if (args.length === 2 && args[0] === '--client') return clientTable(readClient(args[1]));
    if (args.length === 2 && args[0] === '--audio-grid-json') return JSON.stringify(readClockGrid(args[1]));
    if (args.length === 2 && args[0] === '--endurance-json')
      return JSON.stringify(enduranceSummary(JSON.parse(readFileSync(args[1],'utf8'))));
    if (args.length === 2 && args[0] === '--steering-json')
      return JSON.stringify(compareSteering(JSON.parse(readFileSync(args[1],'utf8'))));
    if (args.length === 2 && args[0] === '--placement-json')
      return JSON.stringify(comparePlacement(JSON.parse(readFileSync(args[1],'utf8'))));
    if (args.length === 2 && args[0] === '--performance-json') {
      const comparison = pairedPerformance(JSON.parse(readFileSync(args[1],'utf8')));
      check(comparison);
      return JSON.stringify(comparison);
    }
    check(args.length === 1);
    return qualificationTable(JSON.parse(readFileSync(args[0],'utf8')));
  } catch {
    // File paths and JSON parser diagnostics can contain private text.
    if (args[0] === '--audio-grid-json') throw Error('Invalid audio qualification directory.');
    if (args[0] === '--endurance-json') throw Error('Invalid endurance qualification file.');
    if (args[0] === '--steering-json') throw Error('Invalid steering comparison file.');
    if (args[0] === '--placement-json') throw Error('Invalid placement comparison file.');
    if (args[0] === '--performance-json') throw Error('Invalid performance comparison file.');
    throw Error('Invalid qualification input. Expected FILE.json or --client FILE.json.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(reportFile(process.argv.slice(2))); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
