// The EmulatorJS 4.2.3 loader resumes immediately after callMain. The
// Emscripten frontend has registered its loop by then, but Dolphin's boot
// can still be suspended for pthread messages. Hold that first resume until
// JSPI resolves. Worker instances must retain the original factory.
if (typeof document !== 'undefined') {
  const createRuntime = EJS_Runtime;
  EJS_Runtime = async function(options) {
    const runtime = await createRuntime(options);
    const { callMain, resumeMainLoop, pauseMainLoop } = runtime;
    let starting = false;
    let play = false;
    runtime.callMain = args => {
      const boot = callMain(args);
      pauseMainLoop();
      starting = true;
      runtime.dolphinReady = Promise.resolve(boot).then(result => {
        if (play) resumeMainLoop();
        return result;
      }).finally(() => { starting = false; });
      return runtime.dolphinReady;
    };
    runtime.resumeMainLoop = () => {
      play = true;
      if (!starting) resumeMainLoop();
    };
    runtime.pauseMainLoop = () => {
      play = false;
      pauseMainLoop();
    };
    return runtime;
  };
}
