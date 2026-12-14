# GameCube gameplay comparison

Choose **WebGPU · Direct** in the [EmulatorJS demo](emulatorjs/README.md) to present from the worker. **WebGPU · Readback** sends the images back to RetroArch for display through WebGL 2. Software remains the default for compatibility. The standalone WebGPU player provides a reference for the same game, checkpoint and controller sequence.

## Phase 3G results

Direct presentation recorded a median of **28.91 changed images per second**, compared with 24.13 for the same build using readback. The standalone player reached 29.50. Direct mode removed all full-frame transfers from the worker to the browser thread. The readback path transferred a median of 323 images per sample, about 379 MiB at 640 × 480 × 4 bytes.

| Player and renderer | Guest speed | Changed images/s | Range of changed images/s | 95th percentile gap between changes |
| --- | ---: | ---: | ---: | ---: |
| EmulatorJS WebGPU direct | 99.12% | 28.91 | 12.16–29.66 | 49.98 ms |
| EmulatorJS WebGPU readback | 88.96% | 24.13 | 11.00–27.72 | 83.36 ms |
| Standalone WebGPU | 99.00% | 29.50 | 26.92–29.92 | 49.99 ms |

Each row shows medians across five 12-second trials on Linux Chromium 145.0.7632.6 with a Ryzen 9 9900X and GeForce RTX 5080. All 15 runs used the same Phase 3E/3F game and saved room, stick sequence, 640 × 480 canvas and active audio. The first three rounds rotated the target order. Host CPU pressure varied during the runs, so we ran two more rounds and kept every sample. Both linked paths fell to about half guest speed in their slowest run. Standalone was more consistent.

The direct path also allows a second video field to be queued behind the running field. The medians capture the combined effects of presentation, scheduling and variable machine load. More controlled trials would be needed to isolate the cost of readback. The sampler missed 4–46 callbacks per direct run, 23–72 per readback run and 0–4 per standalone run. Neither linked path reported skipped draws, missing pipelines or missing bind groups.

## Phase 3F baseline

The linked WebGPU core showed **7.7 times as many visible changes per second** as EmulatorJS software in the same saved room. Motion was less consistent than in standalone WebGPU. The median 95th percentile gap between changes was twice as long.

| Player and renderer | Guest speed | Changed images/s | Range of changed images/s | 95th percentile gap between changes |
| --- | ---: | ---: | ---: | ---: |
| EmulatorJS WebGPU | 98.84% | 25.75 | 24.49–29.15 | 66.68 ms |
| EmulatorJS software | 94.64% | 3.33 | 3.33–3.83 | 450.00 ms |
| Standalone WebGPU | 100.60% | 29.83 | 29.75–29.92 | 33.38 ms |

These are medians of three fresh runs per target. All nine used the Phase 3E disc and checkpoint on the same Linux machine with Chromium 145.0.7632.6, a Ryzen 9 9900X and a GeForce RTX 5080. Each 12-second sample used the same stick sequence, 640 × 480 canvas and active audio. The target order rotated each round. Guest speed can exceed 100% over a short sample.

The linked worker reported 300,149–304,251 draws and 355–361 completed frame transfers per sample, with zero skipped draws, missing pipelines or missing bind groups. The sampler missed 24–90 video callbacks on EmulatorJS WebGPU, 4–8 on EmulatorJS software and 0–4 on standalone WebGPU. A missed callback can hide a change, so the sampled rates describe observable motion under this test. They cannot establish the exact number of frames a monitor displayed.

In readback mode the [adapter](libretro/core.cpp) allows one guest field to run between browser callbacks. The [worker](emulatorjs/gpu-worker.js) replays commands independently, skips duplicate guest frame tags, and reads back images for RetroArch.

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
npm run bench:gamecube -- emulatorjs-webgpu webgpu emulatorjs-readback
npm run bench:gamecube -- webgpu emulatorjs-readback emulatorjs-webgpu
npm run bench:gamecube -- emulatorjs-readback emulatorjs-webgpu webgpu
npm run bench:gamecube -- emulatorjs-readback webgpu emulatorjs-webgpu
npm run bench:gamecube -- emulatorjs-webgpu emulatorjs-readback webgpu
```

The [driver](test/benchmark.mjs) runs the requested targets serially in fresh, sandboxed Chromium processes restricted to the loopback server. Each run prints one JSON record. Omitting targets keeps the Phase 3E default of `emulatorjs webgpu`. All targets require hardware compositing. The three WebGPU modes also require an accelerated WebGPU adapter. A missing optional prebuilt JIT cache on the standalone host is recorded. Other HTTP errors fail the run.

| Target | Player and presentation |
| --- | --- |
| `emulatorjs-webgpu` | EmulatorJS direct WebGPU since Phase 3G |
| `emulatorjs-readback` | EmulatorJS WebGPU with Phase 3F readback |
| `emulatorjs` | EmulatorJS software |
| `webgpu` | Standalone WebGPU |
| `software` | Standalone software |

For the two EmulatorJS WebGPU modes the driver measures changes in worker counters across the timed interval. It requires the requested renderer, a stable post-restore generation, new draw calls, presents and frames. Direct mode must transfer zero frame buffers back to the host. Readback mode must transfer at least one. Missing pipelines, missing bind groups or skipped draws fail the trial. Direct mode counts submissions to the WebGPU canvas, including repeated images. Readback counts completed frames delivered to the host. Use the independent canvas measurement below to compare visible motion.

The driver checks the raw save's six-byte game ID, restores it with the standalone API or wraps it in the Libretro adapter's state header for GameManager, and waits for a successful restore. After five seconds of warmup it repeats right, left and right movement three times over 12 seconds. Each cycle holds the stick for 650, 1300 and 650 milliseconds. The EmulatorJS path checks the actual GameCube stick position from Dolphin's controller polls.

### Longer gameplay samples

Use `BENCH_SECONDS` for a multiple of four seconds from 4 through 600. The default is 12. For a scene that needs continuous acceleration, set `BENCH_HOLD_A=1`. This adds A to the repeated stick sequence from its first input onward. The linked player verifies the held button and steering through Dolphin's input poll. For example, with a matching raw checkpoint at a starting line, run the following.

```sh
BENCH_SECONDS=60 BENCH_HOLD_A=1 npm run bench:gamecube -- emulatorjs-webgpu webgpu
```

Confirm the scene and appropriate controls before interpreting the results. Scripted steering can lead to different paths or collisions. The benchmark measures guest speed and visible changes throughout the sample, including any transitions.

## Reading the results

The [canvas sampler](test/measure-canvas.mjs) compares consecutive 96 × 72 images. A change requires at least eight pixels with a summed absolute RGB difference above six. A camera cut, character movement and a menu animation can all count. The sampler reports changes per wall second, the 95th percentile interval between changes, video callbacks per second and missed callbacks. Sampling can itself add load or miss brief changes. The guest speed is elapsed GameCube ticks at 486 MHz divided by elapsed wall time. The test requires a running audio context. It does not grade audio quality or visual accuracy.

## Disc memory

The local EmulatorJS loader previously kept its downloaded bytes and allocated another full copy when writing to MEMFS. The [staged frontend](scripts/stage-emulatorjs.mjs) allows MEMFS to own the original typed array for a local Dolphin blob with caching disabled. Cached downloads and extracted files keep their existing behavior.

In a separate test with the 150 MiB RVZ, three launches before and three after the change showed a drop in Chromium's main page backing storage at startup from 316 MiB to 166 MiB. Median filesystem write time fell from 25.25 ms to 0.11 ms. The [write observer](test/observe-disc.mjs) compares the actual buffers, offsets and lengths. The driver reads `Runtime.getHeapUsage` before checkpoint import. This metric excludes much of the browser's memory use, including GPU resources. The module still reserves 1.5 GiB of WASM linear memory, and the player still needs one complete disc buffer. Full-size images and network delivery need separate qualification.
