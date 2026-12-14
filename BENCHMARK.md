# GameCube gameplay comparison

Choose **WebGPU** in the [EmulatorJS demo](emulatorjs/README.md) to try hardware rendering. RetroArch still presents the resulting frames through WebGL 2. Software remains the default for compatibility. The standalone WebGPU player provides a reference for the same game, checkpoint and controller sequence.

## Phase 3F results

The linked WebGPU core showed **7.7 times as many visible changes per second** as EmulatorJS software in the same saved room. Motion was less consistent than in standalone WebGPU. The median 95th percentile gap between changes was twice as long.

| Player and renderer | Guest speed | Changed images/s | Range of changed images/s | 95th percentile gap between changes |
| --- | ---: | ---: | ---: | ---: |
| EmulatorJS WebGPU | 98.84% | 25.75 | 24.49–29.15 | 66.68 ms |
| EmulatorJS software | 94.64% | 3.33 | 3.33–3.83 | 450.00 ms |
| Standalone WebGPU | 100.60% | 29.83 | 29.75–29.92 | 33.38 ms |

These are medians of three fresh runs per target. All nine used the Phase 3E disc and checkpoint on the same Linux machine with Chromium 145.0.7632.6, a Ryzen 9 9900X and a GeForce RTX 5080. Each 12-second sample used the same stick sequence, 640 × 480 canvas and active audio. The target order rotated each round. Guest speed can exceed 100% over a short sample.

The linked worker reported 300,149–304,251 draws and 355–361 completed frame transfers per sample, with zero skipped draws, missing pipelines or missing bind groups. The sampler missed 24–90 video callbacks on EmulatorJS WebGPU, 4–8 on EmulatorJS software and 0–4 on standalone WebGPU. A missed callback can hide a change, so the sampled rates describe observable motion under this test. They cannot establish the exact number of frames a monitor displayed.

The [adapter](libretro/core.cpp) allows one guest field to run between browser callbacks in WebGPU mode. The [worker](emulatorjs/gpu-worker.js) replays commands independently, skips duplicate guest frame tags, and reads back images for RetroArch. The comparison includes these scheduling and transfer differences. A useful next experiment is to measure time from each completed readback to the RetroArch canvas and compare with direct presentation while retaining screenshot support.

## Phase 3E baseline

These are medians of three 12-second samples per target on Linux with Chromium 145.0.7632.6, a Ryzen 9 9900X and a GeForce RTX 5080. The order rotated between samples. All nine runs used one NTSC GameCube RVZ and the same saved room with audio enabled.

| Player and renderer | Guest speed | Changed images/s | Range of changed images/s | 95th percentile gap between changes |
| --- | ---: | ---: | ---: | ---: |
| Standalone WebGPU | 99.5% | 29.92 | 29.83–29.92 | 33 ms |
| Standalone software | 99.7% | 6.33 | 6.25–6.33 | 183 ms |
| EmulatorJS with software rendering | 95.1% | 3.42 | 3.42–4.08 | 433 ms |

EmulatorJS missed 5–12 video callbacks per sample. Neither standalone path missed any. The comparison covers complete players. It cannot attribute all the difference between software paths to RetroArch. The standalone player and Libretro adapter also differ in scheduling and presentation.

## Reproduce locally

1. Build the [standalone library](README.md#start-the-local-player) and [EmulatorJS package](emulatorjs/README.md#build-and-play) from the same pinned sources. Install Chromium with `npx playwright install chromium`.
2. Run `npm run demo`, open a local GameCube disc, enter an animated scene where the character can move left and right, and choose **Export state**. Keep the checkpoint private. Use this raw Dolphin save from the same game and build. The EmulatorJS toolbar downloads a different container format.
3. Stop other emulators and builds. Set the two paths below. On a Linux host configured for headless ANGLE/Vulkan, set `DOLPHIN_LINUX_GPU=1` to use the browser test flags. The library leaves the browser's GPU settings alone.

```sh
export GAMECUBE_DISC=/absolute/path/to/disc.rvz
export GAMECUBE_STATE=/absolute/path/to/dolphin.sav
npm run bench:gamecube -- emulatorjs-webgpu webgpu emulatorjs
npm run bench:gamecube -- webgpu emulatorjs emulatorjs-webgpu
npm run bench:gamecube -- emulatorjs emulatorjs-webgpu webgpu
```

The [driver](test/benchmark.mjs) runs the requested targets serially in fresh, sandboxed Chromium processes restricted to the loopback server. Each run prints one JSON record. Use `emulatorjs-webgpu` and `emulatorjs` for the linked hardware and software renderers. Use `webgpu` and `software` for the standalone player. Omitting targets keeps the Phase 3E default of `emulatorjs webgpu`. Both hardware paths require accelerated WebGPU. All targets require hardware compositing. A missing optional prebuilt JIT cache on the standalone host is recorded. Other HTTP errors fail the run.

For `emulatorjs-webgpu`, the driver takes differences in worker counters across the timed interval. It requires an active renderer, a stable post-restore generation, new draw calls, presents and completed readbacks. Missing pipelines, missing bind groups or skipped draws fail the trial. The worker can render the same guest picture more than once. The canvas measurement below is independent of those counters.

The driver checks the raw save's six-byte game ID, restores it with the standalone API or wraps it in the Libretro adapter's state header for GameManager, and waits for a successful restore. After five seconds of warmup it repeats right, left and right movement three times over 12 seconds. Each cycle holds the stick for 650, 1300 and 650 milliseconds. The EmulatorJS path checks the actual GameCube stick position from Dolphin's controller polls.

## Reading the results

The [canvas sampler](test/measure-canvas.mjs) compares consecutive 96 × 72 images. A change requires at least eight pixels with a summed absolute RGB difference above six. A camera cut, character movement and a menu animation can all count. The sampler reports changes per wall second, the 95th percentile interval between changes, video callbacks per second and missed callbacks. Sampling can itself add load or miss brief changes. The guest speed is elapsed GameCube ticks at 486 MHz divided by elapsed wall time. The test requires a running audio context. It does not grade audio quality or visual accuracy.

## Disc memory

The local EmulatorJS loader previously kept its downloaded bytes and allocated another full copy when writing to MEMFS. The [staged frontend](scripts/stage-emulatorjs.mjs) allows MEMFS to own the original typed array for a local Dolphin blob with caching disabled. Cached downloads and extracted files keep their existing behavior.

In a separate test with the 150 MiB RVZ, three launches before and three after the change showed a drop in Chromium's main page backing storage at startup from 316 MiB to 166 MiB. Median filesystem write time fell from 25.25 ms to 0.11 ms. The [write observer](test/observe-disc.mjs) compares the actual buffers, offsets and lengths. The driver reads `Runtime.getHeapUsage` before checkpoint import. This metric excludes much of the browser's memory use, including GPU resources. The module still reserves 1.5 GiB of WASM linear memory, and the player still needs one complete disc buffer. Full-size images and network delivery need separate qualification.
