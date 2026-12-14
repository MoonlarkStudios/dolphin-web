# EmulatorJS compatibility

The [Libretro prototype](libretro/README.md) now boots a GameCube disc in a separate browser frontend. The standalone TypeScript player keeps its WebGPU path. Loading an unmodified EmulatorJS frontend remains a separate integration step.

## What the two builds provide

The [browser fork](https://github.com/Remenby31/wasm-dolphin/tree/aff2fd53b0a5d28c6615c83607978d6e80bcd54f) owns its own emulation worker, asynchronous lifecycle, input bridge, file mount, audio producer and GPU command replay. Its [worker adapter](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/src/upstream-worker-adapter.js) coordinates those parts. Loading its WASM alone would leave the host responsibilities unresolved.

[EmulatorJS 4.2.3 GameManager](https://github.com/EmulatorJS/EmulatorJS/blob/v4.2.3/data/src/GameManager.js) calls into an Emscripten module. The [EmulatorJS build project](https://github.com/EmulatorJS/build) builds RetroArch core packages. [Libretro's API](https://docs.libretro.com/development/cores/developing-cores/) defines a different boundary between a frontend and its core.

Run `npm run inspect:emulatorjs` after the standalone build and `npm run inspect:libretro` after the prototype build. Both checks resolve the Emscripten bindings against actual WASM functions.

| Boundary | Standalone player | Libretro prototype |
| --- | ---: | ---: |
| Dolphin browser runtime sample | 6 / 6 | 6 / 6 |
| Libretro v1 entry points | 0 / 25 | 25 / 25 |
| EmulatorJS frontend sample | 0 / 5 | 0 / 5 |

The prototype adds a field boundary to the browser port and uses its existing CPU, disc, audio, input and save-state code. It shares the API of [Libretro's Dolphin core](https://github.com/libretro/dolphin) but builds from the browser fork. The [independent test frontend](test/libretro-probe.js) checks live callback delivery and guest clock behavior. Several optional interfaces return unsupported results.

These are artifact checks. A statically linked RetroArch build can keep Libretro functions internal. The two standalone modules lack the sampled GameManager bindings for restart, input, main loop, state load and save-file flush. The `--require-emulatorjs` flag deliberately fails for both.

## Next integration experiment

1. Link an Emscripten RetroArch frontend to this adapter. Ensure the outer lifecycle calls can suspend for JSPI, keep `retro_run` on a worker, preserve WORKERFS disc reads and test the generated GameManager bindings. Start with software frames. WebGPU command replay has its own worker scheduling requirements.
2. Boot a freely distributable homebrew disc in an unmodified EmulatorJS build. Demonstrate actual video, audio, controller input, pause, reset, save and reload through GameManager. Resolve frame ownership between RetroArch and the browser worker before expanding compatibility.
3. Compare time to first image, distinct game images per second, drift, audio interruptions and memory with the same workload in both hosts. Include an ordinary browser profile and integrated graphics. Compare rendered scenes with a trusted reference.

Only register a GameCube system in a player after these integration tests pass. Changing a name or packaging the current files as a core archive cannot supply missing functions.
