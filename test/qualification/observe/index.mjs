// SPDX-License-Identifier: GPL-2.0-or-later
// Playwright serializes this entire function into the player frame.
// Install before loading EmulatorJS. Reset after boot or restore. Only
// fence() drains guest work. No native profiler, file access or uploads.
export function installObserver({origin, overlay = false, motion = false, probe = false} = {}) {
  const w = window;
  if (origin !== undefined && w.location.origin !== origin) return null;
  const now = () => w.performance.now();
  const emulator = () => w.EJS_emulator;
  const core = () => emulator()?.Module;
  const context = () => core()?.AL?.currentCtx?.audioCtx;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const delta = (n, start) => count(n) && count(start) ? n-start : null;
  // Validate without instantiating memory, threads or a renderer. The
  // joint probe splats the value of an atomic load in shared memory.
  function supports(simd,threads) {
    const body = [0,0x41,0,...(threads ? [0xfe,0x10,2,0] : []),...(simd ? [0xfd,15] : []),0x1a,11];
    try {
      return w.WebAssembly.validate(new Uint8Array([
        0,97,115,109,1,0,0,0, 1,4,1,96,0,0, 3,2,1,0,
        ...(threads ? [5,4,1,3,1,1] : []), 10,body.length+2,1,body.length,...body
      ])) === true;
    } catch { return false; }
  }
  function tailCalls() {
    // (func (return_call 0)), the same validation as the region planner.
    try {
      return w.WebAssembly.validate(new Uint8Array([
        0,97,115,109,1,0,0,0, 1,4,1,96,0,0, 3,2,1,0, 10,6,1,4,0,0x12,0,11
      ])) === true;
    } catch { return false; }
  }
  const canFence = c => ['_DolphinWeb_SyncField','_GetCoreTicksHigh','_GetCoreTicksLow','_GetFrame']
    .every(name => typeof c?.[name] === 'function');
  // Policy can deny access to an API even when its property exists.
  function exposed(test) {
    try { return test() === true; }
    catch { return false; }
  }
  const capabilities = {
    secureContext:exposed(() => w.isSecureContext),
    crossOriginIsolated:exposed(() => w.crossOriginIsolated),
    sharedArrayBuffer:exposed(() => typeof w.SharedArrayBuffer === 'function'),
    wasmTailCalls:tailCalls(),
    wasmSimd:supports(true,false),
    wasmThreads:supports(false,true),
    wasmSimdThreads:supports(true,true),
    webgpu:exposed(() => !!w.navigator?.gpu),
    jspi:exposed(() => typeof w.WebAssembly?.Suspending === 'function'),
    webgl2:exposed(() => typeof w.WebGL2RenderingContext === 'function'),
    offscreen:exposed(() => typeof w.HTMLCanvasElement?.prototype?.transferControlToOffscreen === 'function')
  };
  // The portal can run this before a player exists. Do not touch the DOM,
  // emulator, animation loop, audio prototypes or observation state.
  if (probe === true) return {version:1,probe:true,capabilities};
  if (w.dolphinQualification) throw Error('Dolphin observer already installed');
  const doc = w.document;

  // Percentiles cover the last 4096 complete gaps. Counts and maxima
  // cover the window. Leading and trailing partial gaps stay separate.
  function cadence(from,onLongest) {
    const gaps = new Float64Array(4096);
    let frames = 0, last, first, over50Ms = 0, maxMs = 0, maxEndMs = null;
    return {
      mark(at,delay) {
        if (!Number.isFinite(at) || at < from || at < last) return false;
        if (frames) {
          const gap = at-last;
          gaps[(frames-1) % gaps.length] = gap;
          if (maxEndMs === null || gap > maxMs) {
            maxMs = gap;
            maxEndMs = at-start;
            onLongest?.(delay);
          }
          if (gap > 50) ++over50Ms;
        } else first = at;
        ++frames;
        last = at;
        return true;
      },
      result(to) {
        const recent = gaps.slice(0,Math.max(0,frames-1)).sort();
        const p = q => recent[Math.ceil(q*recent.length)-1] ?? null;
        return {frames,hz:to > from ? frames*1000/(to-from) : null, intervals:recent.length,
          p50Ms:p(.50),p95Ms:p(.95),p99Ms:p(.99),p999Ms:p(.999),maxEndMs,maxMs:frames > 1 ? maxMs : null,
          firstMs:frames ? first-from : null,ageMs:frames ? Math.max(0,to-last) : null,over50Ms};
      }
    };
  }

  // Local diagnostics only. Packet metadata comes from starts in this
  // window. The GCD describes observed clock advances, which can skip
  // render quanta. Neither quantity describes physical device output.
  function packetClock(audio,from) {
    const positive = n => count(n) && n > 0 && n <= 0xffffffff;
    function rate() {
      try {
        const hz = audio?.sampleRate;
        return positive(hz) ? hz : null;
      } catch { return null; }
    }
    let fixed = null, sourceFrames, sourceRate, contextRate = rate();
    let last = from, advances = contextRate ? 0 : null, advanceGcdFrames = null;
    function step(at) {
      if (contextRate !== rate()) contextRate = advances = advanceGcdFrames = null;
      if (advances === null || last === at) return;
      const frames = (at-last)*contextRate;
      let n = Math.round(frames);
      // Allow floating-point subtraction noise but reject fractional
      // advances, including clocks rounded to a coarser time unit.
      if (!count(n) || !n || Math.abs(frames-n) > 1e-5 || !count(advances+1)) {
        advances = advanceGcdFrames = null;
        return;
      }
      last = at;
      ++advances;
      let d = advanceGcdFrames ?? n;
      while (n) [d,n] = [n,d%n];
      advanceGcdFrames = d;
    }
    function packet(buffer,duration,whole,first) {
      if (!whole) fixed = false;
      if (fixed === false || (!first && fixed === null)) return;
      try {
        const {length,sampleRate} = buffer;
        if (!positive(length) || !positive(sampleRate) ||
            !(Math.abs(sampleRate*duration-length) <= 1e-5)) fixed = null;
        else if (first) {
          sourceFrames = length;
          sourceRate = sampleRate;
          fixed = true;
        } else if (length !== sourceFrames || sampleRate !== sourceRate) fixed = false;
      } catch { fixed = null; }
    }
    return {step,packet,clip() { fixed = false; },result() {
      return {fixed,sourceFrames:fixed ? sourceFrames : null,sourceRate:fixed ? sourceRate : null,
        contextRate,advanceGcdFrames,advances};
    }};
  }

  // Follow the pinned OpenAL driver's non-looping buffer schedules as in
  // test/audio-schedule.mjs. Clip stops and merge overlaps on the context
  // clock. Keep only pending intervals and never inspect source samples.
  function audioObserver() {
    const proto = w.AudioBufferSourceNode?.prototype;
    if (!proto?.start || !proto.stop) return null;
    const {start,stop} = proto;
    const ownStart = Object.hasOwn(proto,'start'), ownStop = Object.hasOwn(proto,'stop');
    const nodes = new WeakMap();
    let current, pending = [], from, cursor, buffers, gap, worst, uncovered, invalid, changes = 0;
    let covered, interiorGaps, near435, worstEndMs, largestInterior, firstNear435;
    let packets, windowId = 0;
    function reset() {
      const audio = context();
      if (current !== audio) pending = [];
      current = audio;
      from = cursor = audio?.currentTime;
      packets = packetClock(audio,from);
      ++windowId;
      buffers = gap = worst = uncovered = changes = interiorGaps = near435 = 0;
      worstEndMs = null;
      largestInterior = firstNear435 = null;
      covered = false;
      invalid = false;
    }
    function advance(before) {
      if (current !== context()) {
        const previous = changes + Number(!!current);
        reset();
        changes = previous;
        before = undefined;
      }
      if (!current || invalid) return;
      const to = current.currentTime;
      if (!Number.isFinite(cursor) || !Number.isFinite(to) || to < cursor) {
        invalid = true;
        return;
      }
      if (before !== undefined) packets.step(before);
      packets.step(to);
      function hole(end) {
        if (end <= cursor) return;
        gap += end-cursor;
        uncovered += end-cursor;
        if (gap > worst) {
          worst = gap;
          // Keep the audio clock independent. A suspended audio context
          // cannot be aligned with the page clock by elapsed time alone.
          worstEndMs = 1000*(end-from);
        }
        cursor = end;
      }
      let keep = 0;
      for (const item of pending) {
        if (item.end > to) pending[keep++] = item;
        if (item.end <= cursor || item.at >= to || item.at >= item.end) continue;
        hole(item.at);
        // Only a completed hole bounded by scheduled samples on both
        // sides can test for the previously observed 4.35 ms interval.
        if (covered && gap >= 1e-6) {
          ++interiorGaps;
          const near = gap >= 0.00430 && gap < 0.00440;
          if (near) ++near435;
          if (!largestInterior || 1000*gap > largestInterior.gapMs || (near && !firstNear435)) {
            // Bound the start() call on the audio clock, relative to
            // the end of prior coverage. A positive lower bound means
            // the next packet was scheduled after coverage ran out.
            const prior = item.at-gap;
            const detail = {gapMs:1000*gap,endMs:1000*(item.at-from),
              beforeMs:1000*(item.before-prior),afterMs:1000*(item.after-prior)};
            if (near && !firstNear435) firstNear435 = detail;
            if (!largestInterior || detail.gapMs > largestInterior.gapMs) largestInterior = detail;
          }
        }
        covered = true;
        gap = 0;
        cursor = Math.min(to,item.end);
      }
      pending.length = keep;
      hole(to);
    }
    function onStart(when = 0, offset = 0, duration) {
      let before;
      try { before = this.context.currentTime; } catch { /* Preserve the original call. */ }
      const value = start.apply(this,arguments);
      try {
        if (this.context !== context()) return value;
        advance(before);
        const rate = this.playbackRate.value;
        const buffer = this.buffer, size = buffer.duration;
        const length = Math.min(duration ?? Infinity,size-offset)/rate;
        const at = Math.max(cursor,when);
        if (!Number.isFinite(before) || before > cursor ||
            this.loop || this.detune?.value || !(rate > 0) || !(length >= 0) ||
            !Number.isFinite(at+length) || pending.length >= 512) invalid = true;
        if (!invalid) {
          packets.packet(buffer,size,rate === 1 && offset === 0 && length === size,!buffers);
          const item = {at,end:at+length,before,after:cursor,windowId};
          nodes.set(this,item);
          pending.push(item);
          pending.sort((a,b) => a.at-b.at);
          ++buffers;
        }
      } catch { invalid = true; }
      return value;
    }
    function onStop(when = 0) {
      const value = stop.apply(this,arguments);
      const item = nodes.get(this);
      if (item) {
        try {
          const at = this.context.currentTime;
          if (this.context === current) packets.step(at);
          const end = Math.min(item.end,Math.max(at,when));
          if (item.windowId === windowId && end < item.end) packets.clip();
          item.end = end;
        }
        catch { invalid = true; }
      }
      return value;
    }
    function release() {
      if (proto.start === onStart) {
        if (ownStart) proto.start = start;
        else delete proto.start;
      }
      if (proto.stop === onStop) {
        if (ownStop) proto.stop = stop;
        else delete proto.stop;
      }
      pending = [];
    }
    try {
      proto.start = onStart;
      proto.stop = onStop;
      if (proto.start !== onStart || proto.stop !== onStop) throw Error();
    } catch {
      release();
      return null;
    }
    return {reset,release,result() {
      advance();
      if (!current) return null;
      const valid = !invalid && !changes;
      return {running:current.state === 'running',buffers,changes,valid,
        packetClock:valid ? packets.result() : null,
        clockMs:valid ? 1000*(cursor-from) : null,uncoveredMs:valid ? 1000*uncovered : null,
        worstGapMs:valid ? 1000*worst : null,worstEndMs:valid ? worstEndMs : null,
        interiorGaps:valid ? interiorGaps : null,near435:valid ? near435 : null,
        largestInterior:valid ? largestInterior : null,firstNear435:valid ? firstNear435 : null};
    }};
  }

  // Same tolerance as test/endurance-session.mjs. Sample the visible
  // transferred canvas, never RetroArch's hidden WebGL surface. Only the
  // previous downsample remains in memory between observations.
  function picture() {
    let maxUnchangedMs = 0, maxReadMs = 0, maxReadEndMs = null, belowThreshold = 0;
    let ctx, previous, attempt, last, changed, samples = 0, changes = 0, transparent = 0, failed = false;
    return {
      poll(at) {
        const e = emulator(), canvas = e?.canvas;
        if (failed || !canvas || !e.started || e.paused || doc.hidden ||
            !canvas.isConnected || !canvas.width || !canvas.height ||
            !e.Module?.presentation?.stats?.active || at-attempt < 1000) return;
        attempt = at;
        const readStart = now();
        try {
          ctx ??= new w.OffscreenCanvas(80,60).getContext('2d',{willReadFrequently:true});
          ctx.clearRect(0,0,80,60);
          ctx.drawImage(canvas,0,0,80,60);
          const pixels = ctx.getImageData(0,0,80,60).data;
          let differing = 0, visible = false, anyDifference = false;
          for (let i = 0; i < pixels.length; i += 4) {
            if (!pixels[i+3]) continue;
            visible = true;
            if (!previous) continue;
            const distance = Math.abs(previous[i]-pixels[i]) + Math.abs(previous[i+1]-pixels[i+1]) +
              Math.abs(previous[i+2]-pixels[i+2]);
            if (distance) anyDifference = true;
            if (distance > 6) ++differing;
          }
          if (!visible) {
            ++transparent;
            return;
          }
          last = at;
          if (!previous || differing >= 8) {
            if (previous) ++changes;
            changed = at;
          } else if (anyDifference) ++belowThreshold;
          maxUnchangedMs = Math.max(maxUnchangedMs,at-changed);
          previous = pixels;
          ++samples;
        } catch { failed = true; }
        finally {
          const end = now();
          if (end-readStart > maxReadMs) {
            maxReadMs = end-readStart;
            maxReadEndMs = end-start;
          }
        }
      },
      result:() => ({samples,changes,belowThreshold,transparent,maxReadMs,maxReadEndMs,unchangedMs:previous ? last-changed : null,
        maxUnchangedMs:previous ? maxUnchangedMs : null,failed})
    };
  }

  let session, detach, attempted, epoch, drops, renderStart, start, raf, fresh, tags, image, input, invalidFrames;
  let before, guest, fenceFailures, hidden, resets, wasm, js, running = true;
  const audio = audioObserver();

  // Long tasks can include work from other frames on the same thread.
  // Keep only aggregate timings for tasks entirely within this window.
  let tasks, longTasks;
  function observeTasks(entries, at = now()) {
    for (const {duration,startTime} of entries) {
      const end = startTime+duration;
      if (!(duration >= 50 && startTime >= start && end <= at)) continue;
      ++longTasks.count;
      longTasks.totalMs += duration;
      if (duration > longTasks.maxMs) {
        longTasks.maxMs = duration;
        longTasks.maxEndMs = end-start;
      }
    }
  }
  if (w.PerformanceObserver?.supportedEntryTypes?.includes('longtask')) {
    try {
      tasks = new w.PerformanceObserver(list => observeTasks(list.getEntries()));
      tasks.observe({type:'longtask'});
    } catch { tasks = undefined; }
  }
  // The presenter already copies cumulative counters to the page with
  // each report. Use differences between those messages, without a
  // readback, extra message or guest synchronization.
  const renderKeys = ['draws','presents','missPipe','missBg','skipDraw'];
  function renderCounts(stats,baseline) {
    const result = {};
    for (const key of renderKeys) {
      const value = baseline ? delta(stats?.[key],baseline[key]) : stats?.[key];
      if (!count(value)) return null;
      result[key] = value;
    }
    return result;
  }
  function submissionClock(at) {
    // Reuse one snapshot. The first largest interval wins ties, as it
    // does in cadence(). Include the terminating submission's work.
    const prior = {};
    let span = null;
    const clock = cadence(at,delay => {
      const stats = session.stats;
      const render = renderCounts(stats,prior);
      const dropped = delta(stats.dropped,prior.dropped);
      span = render && count(dropped) ? {...render,dropped,repeat:tags.repeat-prior.repeat,
        older:tags.older-prior.older,unknown:tags.unknown-prior.unknown,
        startDeliveryMs:prior.delay,endDeliveryMs:delay} : null;
    });
    return {
      mark(when,delay) {
        if (!clock.mark(when,delay)) return false;
        const stats = session.stats;
        for (const key of renderKeys) prior[key] = stats[key];
        prior.dropped = stats.dropped;
        prior.repeat = tags.repeat;
        prior.older = tags.older;
        prior.unknown = tags.unknown;
        prior.delay = delay;
        return true;
      },
      result:clock.result,
      longest:() => resets || invalidFrames ? null : span
    };
  }
  function timing(at) {
    fresh = submissionClock(at);
    tags = {new:0,repeat:0,older:0,unknown:0};
    drops = session?.stats?.dropped ?? 0;
    renderStart = renderCounts(session?.stats);
    invalidFrames = 0;
  }
  function watch(at) {
    const current = core()?.presentation;
    if (session !== current) {
      if (session) ++resets;
      epoch = undefined;
      detach?.();
      session = current;
      detach = undefined;
      attempted = false;
      timing(at);
    }
    const stats = session?.stats;
    if (!stats) return;
    if (epoch !== undefined && epoch !== stats.epoch) ++resets;
    epoch = stats.epoch;
    if (attempted || !stats.active || !stats.direct || !session.observe) return;
    attempted = true;
    timing(at);
    try {
      detach = session.observe((kind,stamp) => {
        const when = stamp-w.performance.timeOrigin;
        if (when < at || when < start) return;
        const delay = now()-when;
        if (!Number.isFinite(when) || delay < -1 || !Object.hasOwn(tags,kind) ||
            (kind === 'new' && !fresh.mark(when,Math.max(0,delay)))) {
          ++invalidFrames;
          return;
        }
        ++tags[kind];
      });
    } catch { /* Ordinary playback deliberately omits per-frame events. */ }
  }

  // This accessor reads a CPU-published counter. It does not synchronize
  // with either worker. Pass through no names or arbitrary planner state.
  function regions() {
    try {
      const status = core()?.dolphinRegions?.();
      return status ? {ready:status.state === 'ready',fallback:status.state === 'fallback',
        modules:count(status.modules) ? status.modules : null,
        chained:count(status.chained) ? status.chained : null} : null;
    } catch { return null; }
  }

  function memory() {
    const capacity = core()?.HEAPU8?.byteLength;
    const used = w.performance.memory?.usedJSHeapSize;
    if (count(capacity)) wasm ??= capacity;
    if (count(used)) js ??= used;
    return {wasmBytes:count(capacity) ? capacity : null,wasmGrowth:delta(capacity,wasm),
      jsBytes:count(used) ? used : null,jsGrowth:delta(used,js)};
  }

  // Call explicitly, at long intervals only. Synchronizing an active
  // field stalls the worker. Core ticks are 486 MHz on GameCube.
  function fence(capture = false) {
    let boundary;
    const c = core(), stats = c?.presentation?.stats;
    watch(now());
    try {
      if (!emulator()?.started || !stats?.active || resets || !canFence(c) || !c._DolphinWeb_SyncField())
        throw Error();
      const ticks = (c._GetCoreTicksHigh() >>> 0)*2**32 + (c._GetCoreTicksLow() >>> 0);
      const outputs = c._GetFrame() >>> 0;
      const at = now();
      if (!count(ticks) || (before && (before.core !== c || ticks < before.ticks))) throw Error();
      // A local steering diagnostic can reuse these two synchronized
      // samples. Never issue additional field drains inside its input loop.
      if (capture === true) boundary = {ticks,atMs:at-start,epoch:stats.epoch,
        generation:c._GetLastLoadedCheckpointGeneration() >>> 0};
      // The optional release diagnostic aligns core clocks inside this
      // frame. No absolute timestamp is included in a report.
      if (typeof capture === 'function') capture(start);
      before ??= {core:c,ticks,outputs,at};
      const seconds = (ticks-before.ticks)/486000000;
      guest ??= {fences:0,inputSamples:0,inputChanges:0};
      ++guest.fences;
      guest.elapsedMs = at-before.at;
      guest.guestSeconds = seconds;
      guest.speedPercent = at > before.at ? 100000*seconds/(at-before.at) : null;
      guest.xfbOutputs = (outputs-before.outputs) >>> 0;
      if (c._GetVideoStats && c.UTF8ToString) {
        const video = c.UTF8ToString(c._GetVideoStats());
        const buttons = / buttons:([0-9a-f]+)/i.exec(video);
        const stick = / stick:(\d+),(\d+)/.exec(video);
        if (buttons && stick) {
          const state = [buttons[1],stick[1],stick[2]].join('/');
          if (guest.inputSamples && before.pad !== state) ++guest.inputChanges;
          before.pad = state;
          ++guest.inputSamples;
        }
      }
    } catch { ++fenceFailures; }
    const report = sample();
    return boundary ? {...report,boundary} : report;
  }

  function sample() {
    const at = now(), e = emulator();
    watch(at);
    const stats = session?.stats;
    if (tasks) observeTasks(tasks.takeRecords(),at);
    const worker = !detach ? null : {...tags,invalidFrames,dropped:delta(stats.dropped ?? 0,drops),
      render:renderStart && !resets ? renderCounts(stats,renderStart) : null,
      longest:fresh.longest(),fresh:fresh.result(at)};
    return {version:1,elapsedMs:at-start,started:e?.started === true,active:stats?.active === true,
      paused:e?.paused === true,visible:!doc.hidden,hidden,resets,fenceFailures,
      capabilities:{...capabilities,presentation:!!detach,audioSchedule:!!audio,
        fence:canFence(core())},
      longTasks:tasks ? {...longTasks} : null,raf:raf.result(at),worker,regions:regions(),guest:guest && !resets && !fenceFailures ? {...guest} : null,
      audio:audio?.result() ?? null,motion:image?.result() ?? null,memory:memory(),input:{...input}};
  }
  function reset() {
    start = now();
    longTasks = {count:0,totalMs:0,maxMs:0,maxEndMs:null};
    watch(start);
    timing(start);
    raf = cadence(start);
    image = motion ? picture() : null;
    before = guest = wasm = js = undefined;
    fenceFailures = hidden = resets = 0;
    input = {keyDown:0,keyUp:0,pointerDown:0,pointerUp:0};
    audio?.reset();
    return sample();
  }

  const events = {keydown:'keyDown',keyup:'keyUp',pointerdown:'pointerDown',pointerup:'pointerUp'};
  const activity = event => {
    if (!doc.hidden && emulator()?.started && !event.repeat && !emulator().paused)
      ++input[events[event.type]];
  };
  const visibility = () => { if (doc.hidden) ++hidden; };
  let request, panel, refresh = 0;
  function tick() {
    if (!running) return;
    const at = now();
    raf.mark(at);
    watch(at);
    image?.poll(at);
    if (overlay && at >= refresh && doc.body) {
      if (!panel) {
        panel = doc.createElement('output');
        panel.style.cssText = 'position:fixed;top:8px;left:8px;z-index:2147483647;pointer-events:none;' +
          'background:#101820e0;color:white;padding:6px;font:12px monospace';
        panel.setAttribute('aria-hidden','true');
        doc.body.append(panel);
      }
      const f = fresh.result(at);
      panel.textContent = 'rAF ' + (raf.result(at).hz?.toFixed(1) ?? '–') +
        (detach ? '  fresh XFB ' + (f.hz?.toFixed(1) ?? '–') : '') +
        (guest?.speedPercent != null && !resets ? '  last guest ' + guest.speedPercent.toFixed(1)+'%' : '');
      refresh = at+1000;
    }
    request = w.requestAnimationFrame(tick);
  }
  function stop() {
    const report = sample();
    running = false;
    w.cancelAnimationFrame(request);
    for (const name of Object.keys(events)) w.removeEventListener(name,activity,true);
    doc.removeEventListener('visibilitychange',visibility);
    w.removeEventListener('pagehide',stop);
    detach?.();
    tasks?.disconnect();
    audio?.release();
    image = before = null;
    panel?.remove();
    delete w.dolphinQualification;
    return report;
  }
  for (const name of Object.keys(events)) w.addEventListener(name,activity,{capture:true,passive:true});
  doc.addEventListener('visibilitychange',visibility);
  w.addEventListener('pagehide',stop);
  w.dolphinQualification = {sample,reset,fence,stop};
  request = w.requestAnimationFrame(tick);
  return reset();
}
