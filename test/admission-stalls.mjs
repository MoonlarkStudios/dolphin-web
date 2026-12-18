// SPDX-License-Identifier: GPL-2.0-or-later
// Serialized into the experimental direct runtime. The host owns the scratch
// words. All concurrent measurements come from atomic counters in the probe.
export function admissionStalls(core) {
  const keys = ['waitUs', 'jitUs', 'dvdUs', 'pipelineUs', 'translationUs'];
  const bucket = () => ({count:0, waitUs:0, jitUs:0, dvdUs:0, pipelineUs:0, translationUs:0});
  let scratch, load, first, report, done;

  function stop() {
    if (!scratch) return;
    core._DolphinWeb_HarnessLoadStatsEnable(0);
    core._free(scratch.byteOffset);
    scratch = load = first = undefined;
  }

  function begin() {
    stop();
    done = undefined;
    core._DolphinWeb_HarnessLoadStatsEnable(1);
    const ptr = core._DolphinWeb_HarnessLoadStats() >>> 0;
    if (!ptr || core._DolphinWeb_HarnessLoadStatsWords() !== 16)
      throw Error('Missing load counters');
    load = new Uint32Array(core.HEAPU8.buffer, ptr, 16);
    if (Atomics.load(load, 0) !== 2) throw Error('Unexpected load counter version');
    const address = core._malloc(14 * 4) >>> 0;
    if (!address) throw Error('Missing admission scratch');
    scratch = new Uint32Array(core.HEAPU8.buffer, address, 14);
    report = {admissions:0, engagedAt:null, peak:null,
      opening:bucket(), before:bucket(), crossing:bucket(), after:bucket()};
  }

  // JIT and DVD expose cumulative 64-bit microseconds as low/high u32s.
  // The producer's pipeline miss time includes shader translation. These
  // counters may overlap or finish in a later interval. Never add them.
  function snapshot() {
    core._DolphinWeb_JitTimeStats(scratch.byteOffset);
    core._DolphinWeb_DiscReadStats(scratch.byteOffset + 16);
    const engaged = core._GetPpcWasmJitEngagedFrame();
    if (!Number.isSafeInteger(engaged) || engaged < -1) throw Error('Invalid guarded JIT state');
    return {engaged:engaged >= 0, jit:scratch[1] + scratch[2] * 2 ** 32,
      dvd:scratch[11] + scratch[12] * 2 ** 32, pipeline:Atomics.load(load, 9),
      glslang:Atomics.load(load, 10), naga:Atomics.load(load, 11)};
  }

  function delta(a, b) {
    const jitUs = b.jit - a.jit, dvdUs = b.dvd - a.dvd;
    if (jitUs < 0 || dvdUs < 0) throw Error('Admission counter reset');
    return {jitUs, dvdUs, pipelineUs:(b.pipeline - a.pipeline) >>> 0,
      translationUs:((b.glslang - a.glslang) >>> 0) + ((b.naga - a.naga) >>> 0)};
  }

  function finish(a, from, to) {
    const b = snapshot();
    const index = report.admissions++;
    if (!index) first = {...a, from};
    // The first two credits can be granted before the CPU has acted on
    // restore. Wait 2 must have released at least one post-restore credit.
    if (index >= 2 && b.engaged) report.engagedAt ??= index;
    if (index > 2 && (a.engaged && !b.engaged ||
        report.engagedAt !== null && report.engagedAt < index && !a.engaged))
      throw Error('Guarded JIT disengaged during warmup');
    const phase = index <= 2 ? 'opening' : a.engaged ? 'after' : b.engaged ? 'crossing' : 'before';
    const sample = {waitUs:Math.round((to - from) * 1000), ...delta(a, b)};
    ++report[phase].count;
    for (const key of keys) report[phase][key] += sample[key];
    if (!report.peak || sample.waitUs > report.peak.waitUs) report.peak = {index, phase, ...sample};
    if (report.admissions === 300) {
      if (report.engagedAt === null) throw Error('Guarded JIT did not engage');
      report.span = {wallUs:Math.round((to - first.from) * 1000), ...delta(first, b)};
      done = report;
      stop();
    }
  }

  return {begin, stop, before:() => scratch && snapshot(), finish,
    sample:startup => done && startup ? {...startup, stalls:done} : startup};
}

export function traceStalls(source) {
  function replace(needle, replacement) {
    if (source.split(needle).length !== 2) throw Error('Unexpected admission source: ' + needle);
    source = source.replace(needle, () => replacement);
  }
  replace('const startup = mixerWindow(', 'const stalls = admissionStalls(core);\n  const startup = mixerWindow(');
  replace('restored = true;', 'restored = true; stalls.begin();');
  replace('field() {', 'field() {\n      const counters = stalls.before();');
  const wait = 'startup.field("waitMs", from);';
  replace(wait, wait + ' if (counters) stalls.finish(counters, from, performance.now());');
  replace('mixerStartup:startup.sample(),', 'mixerStartup:stalls.sample(startup.sample()),');
  replace("case 'stop':", "case 'stop': stalls.stop();");
  return source + '\n' + admissionStalls.toString() + '\n';
}

// Validate the compact report without assuming CPU, disc and producer work
// are disjoint, or that a completed operation began in the sampled wait.
export function checkStalls(s) {
  const work = ['jitUs', 'dvdUs', 'pipelineUs', 'translationUs'];
  const metrics = ['waitUs', ...work];
  const phases = ['opening', 'before', 'crossing', 'after'];
  function check(obj, counters, extra = []) {
    const keys = [...counters, ...extra];
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
        Object.keys(obj).length !== keys.length || keys.some(k => !Object.hasOwn(obj, k)) ||
        counters.some(k => !Number.isSafeInteger(obj[k]) || obj[k] < 0))
      throw Error('Invalid admission report');
  }
  check(s, ['admissions', 'engagedAt'], [...phases, 'peak', 'span']);
  check(s.span, ['wallUs', ...work]);
  check(s.peak, ['index', ...metrics], ['phase']);
  for (const phase of phases) check(s[phase], ['count', ...metrics]);
  const {engagedAt, peak, span} = s;
  if (s.admissions !== 300 || engagedAt < 2 || engagedAt >= 300 || peak.index >= 300 ||
      s.opening.count !== 3 || s.before.count !== Math.max(0, engagedAt - 3) ||
      s.crossing.count > (engagedAt === 2 ? 0 : 1) ||
      s.after.count !== 300 - Math.max(3, engagedAt) - s.crossing.count)
    throw Error('Inconsistent admission phases');

  let start = 0;
  for (const phase of phases) {
    const bucket = s[phase];
    const end = start + bucket.count;
    // The recorder retains the first maximum. Each earlier integral wait
    // must be at least one microsecond shorter than that maximum.
    const earlier = Math.max(0, Math.min(end, peak.index) - start);
    const limit = bucket.count * peak.waitUs;
    if (!Number.isSafeInteger(limit) || bucket.waitUs > limit - earlier ||
        (!bucket.count && metrics.some(k => bucket[k] !== 0)))
      throw Error('Inconsistent admission totals');
    if (peak.index >= start && peak.index < end &&
        (peak.phase !== phase || metrics.some(k => peak[k] > bucket[k] ||
          (bucket.count === 1 && peak[k] !== bucket[k]))))
      throw Error('Inconsistent peak admission');
    start = end;
  }

  // Each wait and the overall span are rounded independently to the nearest
  // microsecond. The cumulative native counters do not require a tolerance.
  const sum = k => phases.reduce((n, phase) => n + s[phase][k], 0);
  if (!span.wallUs || sum('waitUs') - span.wallUs > 150 || work.some(k => sum(k) > span[k]))
    throw Error('Inconsistent admission span');
}
