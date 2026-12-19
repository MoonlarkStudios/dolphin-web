// The EmulatorJS 4.2.3 loader resumes immediately after callMain. The
// Emscripten frontend has registered its loop by then, but Dolphin's boot
// can still be suspended for pthread messages. Hold that first resume until
// JSPI resolves. Worker instances must retain the original factory.
if (typeof document !== 'undefined') {
  const createRuntime = EJS_Runtime;
  EJS_Runtime = async function(options) {
    const runtime = await createRuntime(options);
    const { callMain, resumeMainLoop, pauseMainLoop } = runtime;
    let ready = false;
    let play = false;
    // GameManager can pause RetroArch without calling runtime.pauseMainLoop.
    // A stopped OpenAL source alone can also mean an ordinary underrun.
    let menuPaused = false;
    let retired = false;
    let cancelBoot;
    if (!runtime._DolphinWeb_BindFrontend()) throw Error('Could not attach the browser frontend');
    const worker = globalThis.EJS_dolphinWebGPU?.worker === true;
    const resetClock = () => {
      if (worker && ready) runtime._DolphinWeb_Loop(2);
    };
    if (worker) document.addEventListener('visibilitychange', resetClock);

    // Only the regular worker has the mounted-volume reader and the
    // CPU-published progress hook. Probe workers own a separate session.
    let regions;
    if (worker && runtime._DolphinWeb_RegionTransfers) {
      runtime.dolphinRegions = () => ({
        ...(regions?.metrics() ?? {state:retired ? 'closed' : 'preparing'}),
        chained:retired ? 0 : runtime._DolphinWeb_RegionTransfers()
      });
    }
    async function prepareRegions() {
      if (!runtime.dolphinRegions) return;
      try {
        const data = new URL(globalThis.EJS_pathtodata, document.baseURI);
        const path = new URL('cores/dolphin-webgpu/mounted-regions.js', data);
        const {beginMountedRegions} = await import(path.href);
        if (!retired) regions = beginMountedRegions(runtime, () => play && !menuPaused);
      } catch {
        // Local policy or planner unavailable. Keep playing cached blocks.
        if (!retired) regions = {metrics:() => ({state:'fallback'})};
      }
    }
    // Neither a lost renderer nor a stalled RetroArch worker can safely
    // service a field or proxy. Only a fresh page can boot after retirement.
    runtime.retireDolphin = () => {
      if (retired) return;
      retired = true;
      regions?.close?.();
      regions = undefined;
      cancelBoot?.(Error('Dolphin instance retired'));
      ready = play = false;
      document.removeEventListener('visibilitychange', resetClock);
      pauseMainLoop();
      runtime.PThread.terminateAllThreads();
      runtime.presentation?.stop();
      const al = runtime.AL?.currentCtx;
      if (al) {
        clearInterval(al.interval);
        al.audioCtx.close().catch(console.error);
      }
    };
    // GameManager binds cwrap before boot. Serialize its synchronous calls
    // with RetroArch, including state serialization and pause/resume. The
    // browser is the only source of new ticks, so the remainder of the JS
    // task can safely read guest diagnostics after SyncField.
    function fence() {
      if (worker && ready && !runtime._DolphinWeb_Loop(0)) {
        runtime.retireDolphin();
        throw Error('RetroArch worker did not finish its iteration');
      }
    }
    const sync = runtime._DolphinWeb_SyncField;
    const loaded = runtime._DolphinWeb_Ready;
    function drain() {
      fence();
      // A completed RetroArch tick may have left two fields in flight.
      // Skip the uninitialized and already unloaded paths.
      if (worker && ready && loaded() && !sync()) throw Error('Dolphin failed to pause');
      if (ready) runtime._DolphinWeb_ClearAudio();
      resetClock();
    }
    const guarded = fn => (...args) => {
      if (retired) return;
      fence();
      return fn(...args);
    };
    const bind = runtime.cwrap;
    runtime.cwrap = (name, ...args) => {
      const fn = bind(name, ...args);
      if (name === 'toggleMainLoop') return playing => {
        if (retired) return;
        if (playing) fence();
        else drain();
        const result = fn(playing);
        menuPaused = !playing;
        return result;
      };
      // A held stick can generate several atomic updates per tick.
      if (!worker || name === 'simulate_input') return (...args) => retired ? undefined : fn(...args);
      return guarded(fn);
    };
    if (worker) {
      for (const key of ['_DolphinWeb_SyncField', '_DolphinWeb_Profile', '_DolphinWeb_ResetPressed',
                         '_retro_set_input_poll', '_retro_serialize_size', '_GetLastLoadedCheckpointGeneration'])
        runtime[key] = guarded(runtime[key]);
    }
    runtime.callMain = args => {
      if (retired) throw Error('Dolphin instance retired');
      runtime.dolphinReady = (async () => {
        let boot;
        try {
          boot = callMain(args);
        } finally {
          pauseMainLoop();
        }
        // A lost renderer cannot complete a pending JSPI boot.
        const cancellation = new Promise((_, reject) => { cancelBoot = reject; });
        const result = await Promise.race([boot, cancellation]).finally(() => { cancelBoot = undefined; });
        if (retired) throw Error('Dolphin instance retired');
        // The pinned frontend returns zero even when rarch_main fails.
        // Readiness is independent of save state support.
        if (result || !loaded()) throw Error('Dolphin could not load the disc');
        if (worker && !runtime._DolphinWeb_Loop(1)) {
          runtime.retireDolphin();
          throw Error('Could not start the RetroArch worker');
        }
        ready = true;
        // Neither planning nor installation may hold up first gameplay.
        void prepareRegions();
        if (play) resumeMainLoop();
        return result;
      })();
      return runtime.dolphinReady;
    };
    runtime.resumeMainLoop = () => {
      if (retired) return;
      play = true;
      if (ready) resumeMainLoop();
    };
    runtime.pauseMainLoop = () => {
      if (retired) return;
      play = false;
      pauseMainLoop();
      drain();
    };
    return runtime;
  };
}
