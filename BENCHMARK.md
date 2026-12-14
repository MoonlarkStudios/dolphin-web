# Phase 3E gameplay comparison

Use the standalone WebGPU player for the next gameplay experiments. The current EmulatorJS package can boot a game, control it and restore states, but animation in the tested room was visibly slow. Its WebGL 2 canvas displays images rendered by Dolphin in software.

## Results

These are medians of three 12-second samples per target on Linux with Chromium 145.0.7632.6, a Ryzen 9 9900X and a GeForce RTX 5080. The order rotated between samples. All nine runs used one NTSC GameCube RVZ and the same saved room with audio enabled.

| Player and renderer | Guest speed | Changed images/s | Range of changed images/s | 95th percentile gap between changes |
| --- | ---: | ---: | ---: | ---: |
| Standalone WebGPU | 99.5% | 29.92 | 29.83–29.92 | 33 ms |
| Standalone software | 99.7% | 6.33 | 6.25–6.33 | 183 ms |
| EmulatorJS with software rendering | 95.1% | 3.42 | 3.42–4.08 | 433 ms |

EmulatorJS missed 5–12 video callbacks per sample. Neither standalone path missed any. The comparison covers complete players. It cannot attribute all the difference between software paths to RetroArch. The standalone player and Libretro adapter also differ in scheduling and presentation.

The next rendering experiment should test whether the fork's WebGPU worker can drain graphics commands while RetroArch owns frame timing. The [current adapter](libretro/core.cpp) waits for a video field and reads pixels from the software framebuffer. The [pinned WebGPU backend](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/core/upstream/dolphin_web_core.cpp) can keep those images on the GPU. A prototype needs an explicit path to present them, service the worker during state operations and preserve GameManager screenshots. Repeat this measurement before choosing a browser default for ROMD.

## Reproduce locally

1. Build the [standalone library](README.md#start-the-local-player) and [EmulatorJS package](emulatorjs/README.md#build-and-play) from the same pinned sources. Install Chromium with `npx playwright install chromium`.
2. Run `npm run demo`, open a local GameCube disc, enter an animated scene where the character can move left and right, and choose **Export state**. Keep the checkpoint private. Use this raw Dolphin save from the same game and build. The EmulatorJS toolbar downloads a different container format.
3. Stop other emulators and builds. Set the two paths below. On a Linux host configured for headless ANGLE/Vulkan, set `DOLPHIN_LINUX_GPU=1` to use the browser test flags. The library leaves the browser's GPU settings alone.

```sh
export GAMECUBE_DISC=/absolute/path/to/disc.rvz
export GAMECUBE_STATE=/absolute/path/to/dolphin.sav
npm run bench:gamecube -- emulatorjs webgpu software
npm run bench:gamecube -- webgpu software emulatorjs
npm run bench:gamecube -- software emulatorjs webgpu
```

The [driver](test/benchmark.mjs) runs the requested targets serially in fresh, sandboxed Chromium processes restricted to the loopback server. Each run prints one JSON record. With no targets, the command compares EmulatorJS and standalone WebGPU. It checks hardware compositing and requires hardware WebGPU for that target. A missing optional prebuilt JIT cache on the standalone host is recorded. Other HTTP errors fail the run.

The driver checks the raw save's six-byte game ID, restores it with the standalone API or wraps it in the Libretro adapter's state header for GameManager, and waits for a successful restore. After five seconds of warmup it repeats right, left and right movement three times over 12 seconds. Each cycle holds the stick for 650, 1300 and 650 milliseconds. The EmulatorJS path checks the actual GameCube stick position from Dolphin's controller polls.

## Reading the results

The [canvas sampler](test/measure-canvas.mjs) compares consecutive 96 × 72 images. A change requires at least eight pixels with a summed absolute RGB difference above six. A camera cut, character movement and a menu animation can all count. The sampler reports changes per wall second, the 95th percentile interval between changes, video callbacks per second and missed callbacks. Sampling can itself add load or miss brief changes. The guest speed is elapsed GameCube ticks at 486 MHz divided by elapsed wall time. The test requires a running audio context. It does not grade audio quality or visual accuracy.

## Disc memory

The local EmulatorJS loader previously kept its downloaded bytes and allocated another full copy when writing to MEMFS. The [staged frontend](scripts/stage-emulatorjs.mjs) allows MEMFS to own the original typed array for a local Dolphin blob with caching disabled. Cached downloads and extracted files keep their existing behavior.

In a separate test with the 150 MiB RVZ, three launches before and three after the change showed a drop in Chromium's main page backing storage at startup from 316 MiB to 166 MiB. Median filesystem write time fell from 25.25 ms to 0.11 ms. The [write observer](test/observe-disc.mjs) compares the actual buffers, offsets and lengths. The driver reads `Runtime.getHeapUsage` before checkpoint import. This metric excludes much of the browser's memory use, including GPU resources. The module still reserves 1.5 GiB of WASM linear memory, and the player still needs one complete disc buffer. Full-size images and network delivery need separate qualification.
