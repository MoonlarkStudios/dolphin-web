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
    const worker = globalThis.EJS_dolphinWebGPU?.worker === true;
    // GameManager binds cwrap before boot. Serialize its synchronous calls
    // with RetroArch, including state serialization and pause/resume. The
    // browser is the only source of new ticks, so the remainder of the JS
    // task can safely read guest diagnostics after SyncField.
    function fence() {
      if (worker && ready && !runtime._DolphinWeb_Loop(0)) {
        pauseMainLoop();
        throw Error('RetroArch worker did not finish its iteration');
      }
    }
    const sync = runtime._DolphinWeb_SyncField;
    const capacity = runtime._retro_serialize_size;
    function drain() {
      fence();
      // A completed RetroArch tick may have left two fields in flight.
      // Skip the uninitialized and already unloaded paths.
      if (worker && ready && capacity() && !sync()) throw Error('Dolphin failed to pause');
    }
    if (worker) {
      const guarded = fn => (...args) => {
        fence();
        return fn(...args);
      };
      const bind = runtime.cwrap;
      // The input driver publishes controller values atomically. A held
      // stick can generate several updates per tick and must never wait.
      runtime.cwrap = (name, ...args) => {
        const fn = bind(name, ...args);
        if (name === 'toggleMainLoop') return playing => {
          if (playing) fence();
          else drain();
          return fn(playing);
        };
        return name === 'simulate_input' ? fn : guarded(fn);
      };
      for (const key of ['_DolphinWeb_SyncField', '_DolphinWeb_Profile', '_DolphinWeb_ResetPressed',
                         '_retro_set_input_poll', '_retro_serialize_size', '_GetLastLoadedCheckpointGeneration'])
        runtime[key] = guarded(runtime[key]);
    }
    runtime.callMain = args => {
      runtime.dolphinReady = (async () => {
        let boot;
        try {
          boot = callMain(args);
        } finally {
          pauseMainLoop();
        }
        const result = await boot;
        // The pinned frontend returns zero even when rarch_main fails.
        // Dolphin exposes state capacity only for a successfully loaded game.
        if (result || !runtime._retro_serialize_size()) throw Error('Dolphin could not load the disc');
        if (worker && !runtime._DolphinWeb_Loop(1)) throw Error('Could not start the RetroArch worker');
        ready = true;
        if (play) resumeMainLoop();
        return result;
      })();
      return runtime.dolphinReady;
    };
    runtime.resumeMainLoop = () => {
      play = true;
      if (ready) resumeMainLoop();
    };
    runtime.pauseMainLoop = () => {
      play = false;
      pauseMainLoop();
      drain();
    };
    return runtime;
  };
}
