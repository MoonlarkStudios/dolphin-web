# EmulatorJS compatibility

The [EmulatorJS prototype](emulatorjs/README.md) runs the GameCube adapter through the EmulatorJS fork of RetroArch. The three builds have separate entry points.

| Build | Inspect with | Verified interface |
| --- | --- | --- |
| Standalone TypeScript player | `npm run inspect:emulatorjs` | Six sampled Dolphin host functions |
| Libretro browser worker | `npm run inspect:libretro` | All 25 Libretro v1 entry points |
| Threaded EmulatorJS package | `npm run inspect:retroarch` | 25 Libretro entry points, 29 GameManager bindings and three Dolphin hooks |

The [browser fork](https://github.com/Remenby31/wasm-dolphin/tree/aff2fd53b0a5d28c6615c83607978d6e80bcd54f) normally owns emulation, input, audio and GPU replay. The [Libretro API](https://docs.libretro.com/development/cores/developing-cores/) puts frame pacing and output callbacks under frontend control. Our [adapter](libretro/core.cpp) provides software rendering in both Libretro builds. The threaded EmulatorJS build also supports [WebGPU replay](emulatorjs/gpu-worker.js) through the staged frontend.

Software and WebGPU readback send XRGB8888 images through RetroArch. Direct WebGPU presents to the EmulatorJS canvas from the worker. RetroArch still owns input, timing and audio. The staged player handles GameManager screenshots from the displayed canvas. RetroArch video filters and overlays applied to its private WebGL surface are invisible in direct mode. Optional cheats, special content loads and memory interfaces remain unsupported.

The [EmulatorJS build](https://github.com/EmulatorJS/build/tree/b24e5b535034dc7c3428d76f236d4793881969b6) and [RetroArch makefile](https://github.com/EmulatorJS/RetroArch/blob/6dd4353937ef48b6ec0bfbdbb15d1c5992d86927/Makefile.emulatorjs) are pinned for [EmulatorJS 4.2.3 GameManager](https://github.com/EmulatorJS/EmulatorJS/blob/v4.2.3/data/src/GameManager.js). Only the linked package supplies its full API. The first two inspectors still support `--require-emulatorjs`, which deliberately fails for those artifacts.

The [browser test](test/emulatorjs-browser.mjs) exercises the actual package through the loader. The [gameplay benchmark](BENCHMARK.md) compares motion from a shared checkpoint and measures the local disc write. Before registering GameCube in ROMD, qualify full-size discs, persistent saves, browser compatibility and audio pacing.
