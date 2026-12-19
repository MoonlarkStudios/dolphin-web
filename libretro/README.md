# Dolphin Web Libretro prototype

This optional WebAssembly build links [the adapter](core.cpp) into the pinned browser port of Dolphin. The adapter implements the [Libretro v1 C API](https://docs.libretro.com/development/cores/developing-cores/). A small [browser frontend](worker.js) runs the software renderer in a dedicated worker. The TypeScript player and its WebGPU runtime remain independent.

## Build on Linux x86-64

Follow the [checkout and npm setup](../README.md#start-the-local-player). Use a trusted local checkout and toolchain. The upstream reproducible build downloads its dependencies, applies its Dolphin patches, then writes an absolute-path CMake configuration. Run it once at the final checkout location. Skip that step if the pinned checkout already has a successful source build.

```sh
export DOLPHIN_SOURCE="$PWD/vendor/wasm-dolphin"
(cd "$DOLPHIN_SOURCE" && npm run build:core:repro)
mkdir -p vendor/libretro-common/include
curl -fL https://raw.githubusercontent.com/libretro/libretro-common/ae22debd425c33fe355ac2e51d9a140d7e8b3fa6/include/libretro.h \
  -o vendor/libretro-common/include/libretro.h
npm run build:libretro
npm run inspect:libretro
npm run demo:libretro
```

The build checks the two Git revisions, tracked browser port files, the port's locked Dolphin snapshot including submodules, and the [header](https://github.com/libretro/libretro-common/blob/ae22debd425c33fe355ac2e51d9a140d7e8b3fa6/include/libretro.h) SHA-256. It reuses the fork's patched sources, settings filter and compiler configuration. The [game settings audit](game-settings.md) describes the per-game culling policy shared by the linked players. Set `JOBS` to control parallel compilation (default 6). The separate CMake tree, intermediate link, and JS/WASM pair are under ignored `libretro-build/`. Keep the two files in `libretro-build/runtime/` together.

Open [the demo](http://127.0.0.1:8081/) in Chromium and choose a local GameCube ISO, GCM or RVZ. The player starts muted. It uses keyboard input on port 1 and discards session data on stop. The server binds to loopback and serves only the demo and the built module. The browser uses WORKERFS for file reads. No game or firmware goes into the build.

## Verify

```sh
npx playwright install chromium
npm run test:libretro
GAMECUBE_DISC=/absolute/path/to/disc.rvz FRAMES=960 npm run test:libretro
```

The first test inspects all 25 entry points and boots the module in isolated Chromium. It checks v1 metadata, initialization, malformed content rejection and deinitialization. The second adds a real disc to a separate [test frontend](../test/libretro-probe.js). It requires changing XRGB8888 pixels and nonzero stereo samples. Choose a game that reaches an animated, audible scene within the requested field count (default 360).

The probe verifies one video callback and input poll per run, controller connection changes, aggregate audio cadence, pause by withholding calls, save and load, invalid state headers, reset followed by another field, clean unload, and a second boot using per-sample audio. It reads the fork's guest clock and connected pad mask only for assertions. It also drives the interactive demo.

The default `unlimited` loop requests fields as quickly as possible. If a run has audio and very few distinct pictures, compare both controls with the same disc and field count.

```sh
LIBRETRO_PACING=demo FRAMES=960 npm run test:libretro
LIBRETRO_PACING=sync-idle FRAMES=960 npm run test:libretro
```

Export `GAMECUBE_DISC` first. The `demo` probe mirrors the interactive frontend's field cadence. The `sync-idle` probe keeps requests uncapped and asks Dolphin to synchronize GPU work on idle skips. It can be substantially slower. All three modes require changing nonblank images and nonzero audio. Their field counts include repeated pictures and cannot measure gameplay FPS.

## Engine boundary

Both builds link the same [engine](../engine/engine.h) into the module.
The adapter keeps the Libretro state header, input mapping, frame conversion
and callback ordering. The [command layer](../engine/engine.cpp) owns
execution, shutdown and raw state operations. Only the [Dolphin binding](../engine/dolphin.cpp)
registers the video hook and calls the upstream CPU and mixer interfaces.
The C contract is internal to the module. No new JavaScript imports or
exports are needed. Run `node --test test/native.mjs` to exercise it with a
controlled guest, including boot failure and commands that finish late.

## Optional linked frontend

The browser package attaches [host callbacks](frontend.h) before initialization. The adapter borrows a synchronous dispatch context for the duration of a call. Its host can request a variable audio batch, handle a reset or successful restore, and retire the renderer on unload. These are local extensions for a statically linked build. A regular Libretro frontend supplies only the standard callbacks. It receives the rational sample count per field, with input, video and audio on the calling thread. The [browser platform](../emulatorjs/README.md#ownership-and-extension-points) owns all browser queues and presentation resources.

## Frontend contract

- Use an isolated module worker with SharedArrayBuffer, Emscripten pthreads and WebAssembly JavaScript Promise Integration (JSPI). The demo also needs OffscreenCanvas. [The server](../scripts/serve.mjs) sets COOP and COEP. The pinned Emscripten toolchain flags JSPI as experimental.
- Import `dolphin_libretro.js`, await the default factory, and register callbacks using `addFunction`. Use wasm32 pointers and accept `RETRO_PIXEL_FORMAT_XRGB8888`. Mount the local file and pass its absolute virtual path to `retro_load_game`. The frontend owns pacing.
- Await the JS bindings for `retro_load_game`, `retro_serialize`, `retro_unserialize`, `retro_unload_game` and `retro_deinit`. Serialize all calls. This lets browser worker messages run during lifecycle operations. A frontend linked in C would need a suspension-capable outer entry point for those paths.
- `retro_run()` is synchronous. It polls controls, advances Dolphin to the next video field, waits for the CPU to stop, and delivers pixels plus 48 kHz interleaved stereo. Pausing stops calls. Resuming restarts them. Nominal timing is 60000/1001 Hz for NTSC and 50 Hz for PAL. Reset taps the emulated console reset button.
- Four ports accept joypad or analog devices. Buttons A, B, X, Y, Start and the D-pad map by name. The left stick drives the main stick and the right stick drives the C-stick. L2 and R2 apply full trigger pressure. Right shoulder maps to Z.
- States use a fixed 64 MiB buffer with a build tag, game ID and payload length. Only load trusted states made by the same build and game. The temporary file lives in MEMFS. The demo has no durable memory card or save-state storage. After shutdown, unload, deinitialize and terminate the owning worker to release the pthread pool.

## Scope

Tested with one NTSC GameCube RVZ on Linux Chromium. Other games, regions, formats and browsers need qualification. The optional cheat and memory interfaces are empty and special loads are rejected. Wii controls, hardware rendering, disc swaps and native shared-library builds are outside this prototype. See [the separate EmulatorJS build](../emulatorjs/README.md) for RetroArch integration. Keep binaries private and follow the [upstream build and source notices](../README.md#verify).
