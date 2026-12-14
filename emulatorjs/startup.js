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
    };
    return runtime;
  };
}
