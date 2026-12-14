# EmulatorJS compatibility

**Keep a native EmulatorJS core as a separate feasibility project.** A player can already choose between two engines at launch. Its UI can map pause, resume, input, sound and state operations onto each engine's API. This preserves the WebGPU path while leaving room for a future port. The library has no dependency on a particular player or game catalog.

## What the current build provides

The [browser fork](https://github.com/Remenby31/wasm-dolphin/tree/aff2fd53b0a5d28c6615c83607978d6e80bcd54f) owns its own emulation worker, asynchronous lifecycle, input bridge, file mount, audio producer and GPU command replay. Its [worker adapter](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/src/upstream-worker-adapter.js) coordinates those parts. Loading its WASM alone would leave the host responsibilities unresolved.

[EmulatorJS 4.2.3 GameManager](https://github.com/EmulatorJS/EmulatorJS/blob/v4.2.3/data/src/GameManager.js) calls into an Emscripten module. The [EmulatorJS build project](https://github.com/EmulatorJS/build) builds RetroArch core packages. [Libretro's API](https://docs.libretro.com/development/cores/developing-cores/) defines a different boundary between a frontend and its core.

After building, run `npm run inspect:emulatorjs`. This resolves names through the pinned Emscripten glue and checks them against actual WASM functions. It found the following results on the pinned pair.

| Boundary | Sample | Present |
| --- | --- | ---: |
| Dolphin browser runtime | Disc boot, stop, pause, pad and two state file operations | 6 / 6 |
| Libretro | Initialization, game load, frame execution, video and audio callback registration | 0 / 5 |
| EmulatorJS frontend | Restart, input, main loop, state load and save-file flush | 0 / 5 |

This is a minimum interface check for this exact artifact. Libretro symbols may be internal to a statically linked RetroArch build. Their absence from exports alone would say little about that kind of artifact. Here the required frontend bindings are also absent. `npm run inspect:emulatorjs -- --require-emulatorjs` deliberately fails on this version. Passing the sample would still require a real unmodified frontend launch test.

## What would justify a core port

1. Compare [Libretro's Dolphin fork](https://github.com/libretro/dolphin) with this browser port. Identify what must be carried over for the PowerPC-to-WASM JIT, thread scheduling, disc reads and WebGPU replay. Keep the working library as a control.
2. Boot a freely distributable homebrew disc in an unmodified EmulatorJS build. Demonstrate actual video, audio, controller input, pause, reset, save and reload through GameManager. Resolve frame ownership between RetroArch and the browser worker before expanding compatibility.
3. Compare time to first image, distinct game images per second, drift, audio interruptions and memory with the same workload in both hosts. Include an ordinary browser profile and integrated graphics. Compare rendered scenes with a trusted reference.

Only register a GameCube system in a player after these integration tests pass. Changing a name or packaging the current files as a core archive cannot supply missing functions.
