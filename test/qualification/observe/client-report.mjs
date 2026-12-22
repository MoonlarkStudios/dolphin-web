// SPDX-License-Identifier: GPL-2.0-or-later
// One allowlist for projecting live observations and reading a saved run.
// No free text, URLs, page keys or opaque extensions. This validates the
// report format and its arithmetic, not provenance or performance.
export function clientReport(value, project = false) {
  const check = ok => { if (!ok) throw Error('Invalid client observation'); };
  const bool = v => typeof v === 'boolean';
  const integer = Number.isSafeInteger;
  const count = v => integer(v) && v >= 0;
  const metric = v => Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
  function group(input, fields) {
    check(input && typeof input === 'object' && !Array.isArray(input));
    const result = {};
    for (const [names,test] of fields) {
      for (const field of names.split(' ')) {
        const optional = field.startsWith('?'), key = optional ? field.slice(1) : field;
        const present = Object.prototype.hasOwnProperty.call(input,key);
        const x = present ? input[key] : undefined;
        if (optional && (project ? x == null : !present)) continue;
        if (Array.isArray(test)) result[key] = group(x,test);
        else {
          check(test(x));
          result[key] = x;
        }
      }
    }
    // Never forward unknowns. Reject them at the import boundary.
    if (!project) check(Object.keys(result).length === Object.keys(input).length);
    return result;
  }
  const features = [
    ['secureContext crossOriginIsolated sharedArrayBuffer webgpu jspi webgl2 offscreen',bool],
    ['wasmSimd wasmThreads wasmSimdThreads',bool]
  ];
  // Probes have no player state. Older gameplay files predate the
  // tail-call check, but every capability-only report must include it.
  if (value?.probe === true) return group(value,[
    ['version',v => v === 1],['probe',v => v === true],
    ['capabilities',[...features,['wasmTailCalls',bool]]]
  ]);
  const cadence = [
    ['frames intervals over50Ms',count],
    ['?hz ?firstMs ?ageMs ?p50Ms ?p95Ms ?p99Ms ?p999Ms ?maxMs ?maxEndMs',metric]
  ];
  const report = group(value,[
    ['version',v => v === 1],['elapsedMs',metric],['hidden resets fenceFailures',count],
    ['started active paused visible complete overlay motionEnabled syncEnabled',bool],
    ['capabilities',[...features,['?wasmTailCalls presentation audioSchedule fence',bool]]],
    ['raf',cadence],
    ['?longTasks',[['count',count],['totalMs maxMs ?maxEndMs',metric]]],
    ['?worker',[
      ['new repeat older unknown invalidFrames',count],['?dropped',integer],['fresh',cadence],
      ['?render',[['draws presents missPipe missBg skipDraw',count]]]
    ]],
    ['?regions',[['ready fallback',bool],['?modules ?chained',count]]],
    ['?guest',[
      ['fences inputSamples inputChanges xfbOutputs',count],['elapsedMs guestSeconds ?speedPercent',metric]
    ]],
    ['?audio',[
      ['running valid',bool],['buffers changes ?near435 ?interiorGaps',count],['?clockMs ?uncoveredMs ?worstGapMs ?worstEndMs',metric]
    ]],
    ['?motion',[['failed',bool],['samples changes transparent ?belowThreshold',count],['?unchangedMs ?maxUnchangedMs ?maxReadMs ?maxReadEndMs',metric]]],
    ['memory',[['?wasmBytes ?jsBytes',count],['?wasmGrowth ?jsGrowth',integer]]],
    ['input',[['keyDown keyUp pointerDown pointerUp',count]]]
  ]);
  if (project) return report;
  check(report.complete && report.elapsedMs > 0);
  const {capabilities,worker,guest,motion,audio} = report;
  check(!!worker === capabilities.presentation && !!motion === report.motionEnabled);
  check(!!guest === (report.syncEnabled && capabilities.fence && !report.fenceFailures && !report.resets));
  if (worker) check(worker.new === worker.fresh.frames);
  for (const c of worker ? [report.raf,worker.fresh] : [report.raf]) {
    check(c.intervals === Math.min(4096,Math.max(c.frames-1,0)) && c.over50Ms < Math.max(1,c.frames));
    check((c.firstMs !== undefined) === !!c.frames && (c.ageMs !== undefined) === !!c.frames);
    if (c.maxEndMs !== undefined)
      check(c.maxMs <= c.maxEndMs+1e-6 && c.maxEndMs <= report.elapsedMs+1);
    const gaps = [c.p50Ms,c.p95Ms,c.p99Ms,c.p999Ms,c.maxMs];
    check(c.intervals ? gaps.every((v,i) => metric(v) && (!i || v >= gaps[i-1])) :
      gaps.every(v => v === undefined));
  }
  if (report.longTasks) {
    const {count:n,totalMs,maxMs,maxEndMs} = report.longTasks;
    check(n ? maxMs >= 50 && maxMs <= totalMs && totalMs >= n*50 &&
      maxMs <= maxEndMs+1e-6 && maxEndMs <= report.elapsedMs :
      !maxMs && !totalMs && maxEndMs === undefined);
  }
  if (guest) {
    check(guest.fences === 2 && guest.elapsedMs > 0 && guest.elapsedMs <= report.elapsedMs);
    check(guest.inputSamples <= guest.fences && guest.inputChanges < Math.max(1,guest.inputSamples));
    check(guest.speedPercent === 100000*guest.guestSeconds/guest.elapsedMs);
  }
  if (motion) {
    check(motion.changes+(motion.belowThreshold ?? 0) < Math.max(1,motion.samples));
    if (motion.maxReadEndMs !== undefined)
      check(motion.maxReadMs <= motion.maxReadEndMs+1e-6 && motion.maxReadEndMs <= report.elapsedMs);
    if (motion.maxUnchangedMs !== undefined)
      check(motion.maxUnchangedMs >= motion.unchangedMs && motion.maxUnchangedMs <= report.elapsedMs);
  }
  if (audio) {
    check(capabilities.audioSchedule);
    if (audio.worstEndMs !== undefined)
      check(audio.valid && audio.worstGapMs > 0 && audio.worstGapMs <= audio.worstEndMs+1e-6 &&
        audio.worstEndMs <= audio.clockMs+1e-6);
    if (audio.near435 !== undefined || audio.interiorGaps !== undefined)
      check(audio.valid && audio.near435 <= audio.interiorGaps);
    if (audio.valid) check(!audio.changes && audio.worstGapMs <= audio.uncoveredMs &&
      audio.uncoveredMs <= audio.clockMs+1e-6);
    else check(audio.clockMs === undefined && audio.uncoveredMs === undefined && audio.worstGapMs === undefined);
  }
  return report;
}
