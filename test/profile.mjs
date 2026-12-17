// Microseconds spent looking for work by Dolphin's emulated GPU thread.
// The browser's WebGPU presenter has a different thread and clock.
export const gpuBudgets = new Map([['gpu-spin', 200], ['gpu-sleep', 0], ['gpu-default', -1]]);

export function setGpuBudget(microseconds) {
  const runtime = window.EJS_emulator.Module;
  runtime._DolphinWeb_SetGpuSpinBudget(microseconds);
}

// Run only in the standalone player's iframe, before the host creates its
// worker. Read the pinned worker's existing replies without sending extra RPCs
// or exposing fork-specific counters on the public player API.
export function observeStandalone(control) {
  if (window === window.top || location.pathname !== '/player/frame.html') return;
  const display = control?.display;
  const split = control?.split;
  if (display) control = control.control;
  const inline = control === 'inline-jit';
  const unlimited = control === 'unlimited';
  const sync = unlimited || control === 'sync-idle';
  if (inline || sync) {
    const url = new URL(location.href);
    if (inline) url.searchParams.set('jitoffthread', '0');
    if (unlimited) url.searchParams.set('speed', 'unlimited');
    // Let the GPU finish outstanding work before the CPU skips idle time.
    if (sync) url.searchParams.set('synconidle', '1');
    history.replaceState(history.state, '', url);
  }
  window.Worker = class extends Worker {
    postMessage(message, ...args) {
      if (message?.type === 'load') {
        const {jitOffThread, noJitCache} = message.payload;
        if (jitOffThread !== !inline || noJitCache) throw Error('Unexpected worker JIT settings');
        if (sync && (message.payload.emulationSpeed !== (unlimited ? 0 : 1) || !message.payload.syncOnSkipIdle))
          throw Error('Unexpected worker speed limit or GPU synchronization');
        window.jitOffThread = jitOffThread;
      }
      super.postMessage(message, ...args);
    }
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({data}) => {
        if (data?.metrics?.mixerStartup) window.mixerStartup = data.metrics.mixerStartup;
        if (data?.type === 'ready' && data.direct) {
          if (split) window.replayWorker = this;
          window.directStats = {direct:true, active:true, frames:0, readbacks:0, epoch:0};
          window.swaps = [];
        }
        if (window.directStats && data?.type === 'frame') ++window.directStats.readbacks;
        if (window.directStats && data?.type === 'presented') {
          window.swaps.push(display ? {kind:data.kind, at:data.at, dropped:data.dropped, queue:data.queue} :
            {kind:data.kind, at:data.at});
          Object.assign(window.directStats, data, {frames:window.directStats.frames + 1});
        }
        if (!Number.isFinite(data?.presentationLifetimeFrameCount) ||
            !Number.isFinite(data.ppcWasmBlockRunCount)) return;
        window.workerSample = {
          blocks:data.ppcWasmBlockRunCount,
          presentations:data.presentationLifetimeFrameCount
        };
      });
    }
  };
}

// Installed via Playwright. Neither this probe nor the native timers run
// during normal gameplay. Sample the JIT counter only at drained boundaries.
export function installProfile(mode) {
  const core = window.EJS_emulator?.Module;
  const player = document.querySelector('#view iframe')?.contentWindow;
  if (player?.directStats) {
    window.scene.startProfile = () => {
      const start = window.scene.audioUnderruns();
      const now = () => performance.timeOrigin + performance.now();
      const from = now();
      let early;
      setTimeout(() => { early = window.scene.audioUnderruns() - start; }, 5000);
      return {stop:() => ({audioUnderruns:window.scene.audioUnderruns() - start,
        firstFiveSeconds:early, from, to:now()})};
    };
    return;
  }
  // Guest-timed and sustained trials do not drain the CPU at input changes.
  // Never sample its plain block counter there. Guest mode has its own
  // on-thread block measurements and stability measures the output instead.
  const readBlocks = !core || (mode !== 'guest' && mode !== 'stability');
  const sample = () => core ? {blocks:readBlocks ? core._GetPpcWasmBlockRunCount() : 0} : player.workerSample;
  window.scene.startProfile = () => {
    const underruns = window.scene.audioUnderruns?.();
    let early;
    if (underruns !== undefined && mode === 'guest')
      setTimeout(() => { early = window.scene.audioUnderruns() - underruns; }, 5000);
    const first = sample();
    const armed = window.scene.armedProfile;
    if (armed !== undefined && (!core || armed !== core || mode !== 'guest'))
      throw Error('Unexpected worker profile');
    delete window.scene.armedProfile;
    if (!first || (core ? !armed && !core._DolphinWeb_Profile(1) : typeof player.jitOffThread !== 'boolean'))
      throw Error('Profile unavailable');
    let last = first.blocks, blocks = 0;
    function count(current) {
      // The pinned JIT exposes a wrapping 32-bit counter.
      blocks += (current - last) >>> 0;
      last = current;
    }
    const gaps = [];
    let previous, request, inputMs = 0;
    function pulse() {
      const now = performance.now();
      if (previous !== undefined) gaps.push(now - previous);
      previous = now;
      request = requestAnimationFrame(pulse);
    }
    request = requestAnimationFrame(pulse);
    return {
      stick(x) {
        const start = performance.now();
        window.scene.stick(x);
        inputMs += performance.now() - start;
        // Returning to neutral follows a held direction, so the linked
        // benchmark has already fenced the guest for input verification.
        if (readBlocks && x === 0) count(sample().blocks);
      },
      stop() {
        cancelAnimationFrame(request);
        const end = sample();
        count(end.blocks);
        const run = core && JSON.parse(core.UTF8ToString(core._DolphinWeb_Profile(0)));
        const presentations = end.presentations - first.presentations;
        if (!gaps.length || (readBlocks && !blocks) || !(core ? run?.calls > 0 : presentations > 0))
          throw Error('Missing profiling samples');
        gaps.sort((a, b) => a - b);
        return {
          ...(readBlocks && {blocks}), inputMs, animationCallbacks:gaps.length + 1,
          ...(underruns !== undefined && {audioUnderruns:window.scene.audioUnderruns() - underruns,
            firstFiveSeconds:early}),
          animationGapP95Ms:gaps[Math.ceil(gaps.length * 0.95) - 1],
          animationGapsOver25Ms:gaps.filter(ms => ms > 25).length,
          ...(armed && {nativeProfileBeforeLoad:true}),
          ...(core ? {run} : {presentations, jitOffThread:player.jitOffThread})
        };
      }
    };
  };
}

// CDP times are in seconds. The renderer includes its main thread, workers
// and helper threads. The GPU process measures CPU usage only.
export async function beginBrowserProfile(browser, pageSession) {
  const browserSession = await browser.newBrowserCDPSession();
  await pageSession.send('Performance.enable');
  async function snapshot() {
    const [{metrics}, {processInfo}] = await Promise.all([
      pageSession.send('Performance.getMetrics'), browserSession.send('SystemInfo.getProcessInfo')
    ]);
    return {times:Object.fromEntries(metrics.map(m => [m.name, m.value])), processInfo};
  }
  const before = await snapshot();
  return async () => {
    const after = await snapshot();
    await pageSession.send('Performance.disable');
    await browserSession.detach();
    return browserDelta(before, after);
  };
}

export function browserDelta(before, after) {
  const delta = key => after.times[key] - before.times[key];
  const seconds = delta('Timestamp');
  const cpu = type => {
    const start = before.processInfo.filter(p => p.type === type);
    const end = after.processInfo.filter(p => p.type === type);
    if (!start.length || start.length !== end.length) throw Error('Unstable process counts for ' + type);
    return start.reduce((sum, p) => sum + (end.find(q => q.id === p.id)?.cpuTime - p.cpuTime), 0);
  };
  const totals = {seconds, mainTask:delta('TaskDuration'), mainCpu:delta('ThreadTime'),
    rendererCpu:cpu('renderer'), gpuProcessCpu:cpu('GPU')};
  if (!(seconds > 0) || Object.values(totals).some(n => !Number.isFinite(n) || n < 0))
    throw Error('Invalid browser performance counters');
  return totals;
}
