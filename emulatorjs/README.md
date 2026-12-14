# Run Dolphin in EmulatorJS

This private Phase 3D prototype builds a threaded EmulatorJS package from the [Dolphin Libretro adapter](../libretro/core.cpp) and the [EmulatorJS RetroArch fork](https://github.com/EmulatorJS/RetroArch/tree/6dd4353937ef48b6ec0bfbdbb15d1c5992d86927). EmulatorJS 4.2.3 loads the package using its standard core loader and GameManager.

## Build and play

Use Linux x86-64, Node 22 or newer, npm, Git, GNU Make, Python 3 and 7-Zip (`7z`). Start with the [Libretro source build prerequisites](../libretro/README.md#build-on-linux-x86-64). Complete the pinned Dolphin checkout, upstream reproducible source build, npm setup and header download. Keep `DOLPHIN_SOURCE` set if using a checkout outside `vendor/wasm-dolphin`. The build uses the fork's Emscripten 5.0.7 toolchain.

From the project root, run the following commands.

```sh
npm run fetch:emulatorjs
npm run build:emulatorjs
npm run demo:emulatorjs
```

Open [the local player](http://127.0.0.1:8082/) in Chromium. Use **Open disc** to select a GameCube RVZ, ISO or GCM. The EmulatorJS toolbar provides controller settings, pause, restart and state controls. **Close** reloads the document, releasing the emulation threads and session filesystem. Export any state you want to keep before closing.

The fetch command creates missing [pinned checkouts](revisions.json) under ignored `vendor/`. It refuses mismatched revisions and tracked edits. The build regenerates the standalone Libretro pair, builds RetroArch separately, checks both interfaces and creates the following files under ignored `emulatorjs-build/`.

| Local output | EmulatorJS location |
| --- | --- |
| `dolphin-thread-wasm.data` | `data/cores/dolphin-thread-wasm.data` |
| `report.json` | `data/cores/reports/dolphin.json` |

The archive contains the classic-script runtime, linked WASM, core and build metadata, and license text. The [demo configuration](player.js) selects `dolphin`, threads and WebGL 2, disables cue generation and uses a local blob URL. The [server](../scripts/serve-emulatorjs.mjs) binds to loopback, enables cross-origin isolation and allows the loader's blob script. The staged demo skips the CDN update ping and calls the 7z extractor with Emscripten's `ccall` to avoid dynamic code evaluation. Neither change touches the vendor checkout or GameManager.

## Verify with a local game

```sh
npx playwright install chromium
npm test
npm run inspect:retroarch
GAMECUBE_DISC=/absolute/path/to/disc.rvz npm run test:emulatorjs
```

The inspector verifies that all 29 functions bound by the pinned GameManager and all 25 Libretro entry points resolve through the JS glue to exported WASM functions. The [browser test](../test/emulatorjs-browser.mjs) runs a fresh Chromium profile with requests restricted to the local server. It checks invalid input, the actual threaded archive request, PowerPC JIT execution, changing RetroArch screenshots, nonzero Web Audio buffers, pause, resume, state restoration, reset and closing. It sends Start and A using GameManager. Its timing assumes an animated opening with sound in the first 1,020 emulated fields. No game-specific images or states are stored by the test.

## How it works

- [The build script](../scripts/build-emulatorjs.py) uses the pinned `Makefile.emulatorjs` and [Make overlay](dolphin.mk) for RetroArch objects and exports. It reads the Dolphin Ninja link plan to preserve its exact archives, SIMD, embedded system files, JIT helpers and pthread configuration. The frontend and core share one module and zlib implementation. Updating the toolchain or moving the checkout requires a fresh build tree.
- RetroArch registers its animation loop before loading content. [The package startup adapter](startup.js) holds the first resume until the JSPI main entry point finishes. WebAssembly-native long jumps let this entry point suspend through RetroArch initialization. The core supplies no configurable variables, so the generated copy of the RetroArch run loop guards the missing option manager and returns an empty option string with static lifetime.
- Dolphin renders in software. RetroArch presents through WebGL 2 and submits audio through OpenAL. The frontend uses nonblocking audio and synchronous frame callbacks. Browser-thread state operations pump Emscripten's proxy queue while they wait. The dedicated-worker Libretro player keeps its asynchronous lifecycle.

## Limits

Only one NTSC GameCube RVZ has been exercised on Linux Chromium. JSPI is experimental in this compiler. The browser requires WebGL 2, cross-origin isolation, SharedArrayBuffer and JSPI. The module reserves 1.5 GiB of linear memory. EmulatorJS buffers the disc in its virtual filesystem and a state needs about 64 MiB. Large images, suspended audio and synchronous operations can put pressure on memory or responsiveness. Test them before deploying.

This experiment does not qualify WebGPU, Wii, multiplayer, durable memory cards, other browser engines or the ROMD player. A frame counter includes duplicates. Use independently measured game images and audio pacing for performance comparisons. Keep builds private and see the [upstream license and source references](../README.md#verify).
