# Dolphin Web

An experimental TypeScript library for running local GameCube discs in the browser. It wraps a pinned [wasm-dolphin revision](https://github.com/Remenby31/wasm-dolphin/tree/aff2fd53b0a5d28c6615c83607978d6e80bcd54f). It has no catalog, user account, backend or ROMD dependency.

The [browser host design](ARCHITECTURE.md) describes how Dolphin's execution and state handling are shared between a direct browser player and Libretro.

**Phase 5M** — [Both browser hosts](BENCHMARK.md#phase-5m-matched-host-replays) delivered every expected guest picture on four cores. Bounded continuation reduced CPU time in 10 of 24 pairs and remains opt-in. The [live ROMD demo](https://github.com/MoonlarkStudios/romd/pull/278) resumed an ISO save using a smaller stored RVZ. [Run the paired suite](test/desktop/README.md#compare-direct-and-emulatorjs-region-playback).

**Phase 5L** — [All five scenes](BENCHMARK.md#phase-5l-unmatched-returns-and-repeated-pictures) returned to verified code on every observed unmatched return. Of 25 two-core stress repeats, 23 followed a CPU interval with no video copy. See the [replay protocol](test/desktop/README.md#trace-unmatched-returns-and-repeated-pictures) and the [ROMD demo](https://github.com/MoonlarkStudios/romd/pull/278) using the [versioned EmulatorJS package](emulatorjs/README.md#stage-a-versioned-local-player-package).

**Phase 5K** — [Guarded return from interrupt](ARCHITECTURE.md#phase-5k-guarded-return-from-interrupt) saved 4.9–5.6% of emulation-thread CPU time in the four-core stress scene. Across the two-core runs repeats rose from 11 to 24. The compiler stays opt-in. [Five-scene comparison](BENCHMARK.md#phase-5k-guarded-rfi) and [reproduction steps](test/desktop/README.md#compare-guarded-return-from-interrupt).

**Phase 5J** — [Dispatch counters](BENCHMARK.md#phase-5j-dispatch-returns) attributed 0.015% of stress-scene returns to the XER guard and 28.16% to missing successors beginning with `rfi`. The [diagnostics](test/desktop/README.md#trace-region-dispatch-returns) leave ordinary players unchanged. The [first ROMD demo](ARCHITECTURE.md#first-romd-integration-checkpoint) uses the EmulatorJS package.

**Phase 5I** — [Guarded XER writes](ARCHITECTURE.md#phase-5i-guarded-xer-writes) reduced stress-scene CPU time by 2.1–4.1%. Two-core repeats persisted and one four-core scene used more CPU in both orders. The compiler stays opt-in. [Five-scene results](BENCHMARK.md#phase-5i-guarded-mtxer) and [reproduction steps](test/desktop/README.md#compare-guarded-xer-writes).

**Phase 5H** — The [scheduler experiment](BENCHMARK.md#phase-5h-scheduler-waits-and-repeated-pictures) traced about 94% of the guarded compiler's off-CPU time on the two-core stress checkpoint to runnable wait. On four cores it averaged 16.68 ms per field with no repeats in either order. [Reproduce the five-scene comparison](test/desktop/README.md#trace-runnable-waits-and-picture-repeats).

**Phase 5G** — The [guarded mtmsr compiler](ARCHITECTURE.md#phase-5g-guarded-machine-state-writes) reduced emulation-thread CPU time by 11.1–12.1% on the stress checkpoint. That scene repeated more pictures in both orders. The probe stays opt-in. [Results for all five scenes](BENCHMARK.md#phase-5g-guarded-mtmsr) and [reproduction steps](test/desktop/README.md#compare-guarded-machine-state-writes).

**Phase 5F** — [Five-scene replays](BENCHMARK.md#phase-5f-mixer-and-execution-diagnostics) showed how an uninterrupted audio stream can contain repeated input. A 40 ms reserve reduced skips but did not improve overall freshness. On the CPU side, [eight destinations](BENCHMARK.md#repeated-exits-on-d) accounted for 99.1% of unmapped exits in the stress scene. [Run the probes](test/desktop/README.md#compare-mixer-input-after-restore) with private inputs.

**Phase 5E** — In two passes over [five direct replay scenes](BENCHMARK.md#phase-5e-playback), the combined [playback probes](ARCHITECTURE.md#phase-5e-playback-probes) recovered all 381 eligible presentations and eliminated startup worklet underruns. Mixer fills increased and one scene took longer to produce nonzero output. The changes remain opt-in. [Run the suite](test/desktop/README.md#compare-direct-playback) with private inputs.

**Phase 5D** — In [three direct replays](BENCHMARK.md#phase-5d-guarded-floating-point-regions), the [guarded compiler](ARCHITECTURE.md#phase-5d-floating-point-exception-modes) brought B to real time and cut emulation-thread CPU time by 52%. A used slightly more CPU and C showed no consistent change. The experiment runs only in the benchmark. Early audio underruns and presentation losses remain open.

**Phase 5C** — The [experimental direct host](browser/README.md#experimental-region-compilation) compiles regions per session with a Rust limit on queue transfers. In [matched WebGPU replays](BENCHMARK.md#phase-5c-direct-region-execution), A reached real time with 49% less emulation-thread CPU time but dropped more pictures. B saw little change. Ordinary direct and EmulatorJS builds keep block dispatch.

**Phase 5B** — In [standalone WebGPU replays](BENCHMARK.md#phase-5b-region-execution-and-conditional-branches), warm regions cut emulation-thread CPU time by 52.8–53.3% in A. B showed no consistent improvement. The [conditional branch census](BENCHMARK.md#could-one-conditional-fallthrough-cover-enough-work) found fewer than three eligible non-overlapping pairs per thousand entries in either scene.

**Phase 5A** — The [compiler audit](compiler/README.md) compares JIT64, JITArm64, the browser block JIT and ahead-of-time regions. The [Rust prototype](compiler/src/lib.rs) bounds storage per compilation job. Both players still use the pinned compiler.

**Phase 4O** — The [new compiled-block entry path](ARCHITECTURE.md#phase-4o-compiled-block-entry) reduced CPU time by 2.37% against the previous four-block experiment in A. B showed no consistent gain. [Ordinary dispatch remained faster in both scenes](BENCHMARK.md#phase-4o-compiled-block-entry) and stays enabled.

**Phase 4N** — The [same-binary comparison](BENCHMARK.md#phase-4n-four-block-dispatch-costs) separated helper tracking, lookup and guarded execution. Lookup and execution each added CPU time in both scenes and both orders. Helper tracking alone showed no consistent penalty across scenes. Four-block execution remains experimental.

**Phase 4M** — The [experimental direct build](test/desktop/README.md#run-the-four-block-gameplay-probe) now runs four-block paths in live gameplay. Both scenes delivered every picture, but guest CPU time [increased by 5.39% in A and 5.83% in B](BENCHMARK.md#phase-4m-four-block-gameplay). The ordinary player keeps individual block dispatch.

**Phase 4L** — A [four-block compiler prototype](ARCHITECTURE.md#joining-generated-blocks-in-the-oracle) reuses registers and a checked RAM offset in synthetic tests. [Gameplay measurements](BENCHMARK.md#phase-4l-bounded-execution-paths) put 35.65% of compiled entries in A and 27.85% in B within reach of a four-block path with 1,024 predicted successors. The ordinary player still executes individual blocks.

**Phase 4K** — The [execution census](ARCHITECTURE.md#counting-execution-and-pairing-opportunities) found that 65–68% of compiled entries covered eight or fewer guest operations. [Sixteen matched trials](BENCHMARK.md#phase-4k-generated-blocks-and-linked-pairs) showed small, inconsistent gains from smaller local frames, fewer register loads and a dedicated dispatch loop. All three remain opt-in.

**Phase 4J** — The [matched comparison](test/desktop/README.md#compare-guest-cpu-time-at-matched-picture-counts) requires every guest picture in both saves. Checking the live block cache after an unresolved static link [reduced guest CPU time by 0.52–1.87%](BENCHMARK.md#phase-4j-guest-cpu-time-at-matched-picture-counts) over four comparisons. The experiment remains opt-in.

**Phase 4I** — A [bounded wait](ARCHITECTURE.md#phase-4i-bounded-idle-synchronization) lets the video thread catch up before an idle skip. On two cores, 1 ms per field [recovered 338–351 pictures](BENCHMARK.md#phase-4i-bounded-idle-synchronization) in scene A. Full synchronization still ran faster in both trials. The new policy stays in the [direct profiling build](test/desktop/README.md#compare-bounded-idle-synchronization).

**Phase 4H** — The [picture trace](test/desktop/README.md#trace-repeated-pictures) connects guest CPU work to the picture selected for each video output. On two cores, synchronizing graphics before idle skips [restored all 1,440 pictures](BENCHMARK.md#phase-4h-guest-work-and-repeated-pictures) in scene A at 80–82% of real time. The setting stays experimental.

**Phase 4G** — A [shared field clock](platform/field-clock.h) separates timing policy from worker scheduling and guest execution. Native and WASM decisions are checked in CI. [Paired browser trials](BENCHMARK.md#phase-4g-field-scheduling) found that catching up after late turns helped one scene under contention and hurt another. Recovery stays in the profiling build.

**Phase 4F** — The [direct browser probes](test/desktop/README.md#compare-direct-dispatch-and-block-exits) test direct block dispatch and faster block exits separately and together. The [combined build](BENCHMARK.md#phase-4f-direct-dispatch-and-block-exits) reached 97.59–98.12% of real time in scene A and 100% in B. Slow fields increased in A, so both changes remain experimental.

**Phase 4E** — The [opt-in WebGPU host](browser/README.md) runs the shared engine on a dedicated worker. The window starts a second worker for GPU replay. Use `npm run build:direct` with a prepared source checkout and `npm run demo:direct` to try it. [Matched replays](BENCHMARK.md#phase-4e-direct-browser-host) found similar speeds to the EmulatorJS worker. The standard player remains the default.

**Phase 4D** — The [fallback experiment](BENCHMARK.md#phase-4d-floating-point-checks-on-fallback) defers additional floating-point checks until Dolphin's normal fast path declines an operation. The [comparison runner](test/desktop/README.md) tests it alongside the eager guard and the unmodified standalone player. Both guards remain opt-in.

**Phase 4C** — [Generated WASM profiles and benchmarks](BENCHMARK.md#phase-4c-generated-wasm-and-floating-point-fallbacks) compare byte swapping, direct floating-point dispatch and [guarded arithmetic](BENCHMARK.md#guarded-single-precision-arithmetic). [Differential tests](test/guest-oracle.mjs) check compiled blocks against Dolphin's PowerPC interpreter. All three experiments stay off in production.

**Phase 4B** — Both Libretro builds use the [same engine](engine/engine.h) for lifecycle, guest execution and raw states. The [local comparison runner](test/desktop/README.md) can profile the standalone guest CPU and test a block-exit optimization without changing production builds.

**Phase 4A** — The Libretro builds now use a [frontend-independent field controller](engine/field-control.h) to coordinate guest execution and CPU stops. The [desktop comparison](BENCHMARK.md#phase-4a-desktop-comparison) pairs native JIT64 and browser replays using the same checkpoint, controller sequence and emulated time window.

**Phase 3N** — The [browser platform](emulatorjs/README.md#retroarch-worker) adapts its audio reserve to late callbacks and smooths field requests near the display rate. The [stability benchmark](BENCHMARK.md#measuring-audio-and-presentation) breaks down audio coverage, frame intervals and visible changes over time.

**Phase 3M** — The [browser platform](emulatorjs/README.md#ownership-and-extension-points) handles worker timing, frontend calls and audio. The [upgrade checks](emulatorjs/README.md#qualify-an-upstream-change) verify the patched Dolphin snapshot, pinned sources and integration patches before packaging.

**Phase 3L** — The [RetroArch worker](emulatorjs/README.md#retroarch-worker) paces the guest at the console's field rate and adjusts audio to the available output queue. The [stability benchmark](BENCHMARK.md#measuring-audio-and-presentation) measures gaps in scheduled audio and new pictures during playback.

**Phase 3K** — The Libretro adapter follows the standalone compiler policy. EmulatorJS WebGPU also uses the fork's rounding probe before enabling fused multiply-add. The [guest profiler](BENCHMARK.md#profiling-by-emulated-field) replays input inside Dolphin and compares CPU work over the same number of emulated video fields.

**Phase 3J** — Choose **WebGPU · Direct (worker)** in the [EmulatorJS player](emulatorjs/README.md#retroarch-worker) to run RetroArch's loop on a dedicated thread. The [profiler](BENCHMARK.md#profiling-direct-webgpu) checks which thread ran each field and compares guest speed, browser load and visible changes against the original direct mode.

**Phase 3H** — The [local disc survey](emulatorjs/README.md#check-a-directory-of-discs) checks direct WebGPU startup across a directory of games. The [gameplay benchmark](BENCHMARK.md) also supports longer samples and a held A button.

**Phase 3G** — Choose **WebGPU · Direct** in the [EmulatorJS player](emulatorjs/README.md) to present game frames from Dolphin's GPU worker directly to the visible canvas. **WebGPU · Readback** keeps the Phase 3F path available for comparison. Software remains the default. See the [same-save comparison](BENCHMARK.md) for visible motion and frame timing on one GameCube RVZ in Linux Chromium.

**Phase 3E** — The [gameplay benchmark](BENCHMARK.md) measures visible motion from the same checkpoint. The standalone demo can export that checkpoint. The local EmulatorJS player reuses the disc buffer in its virtual filesystem. See [EmulatorJS compatibility](EMULATORJS.md) for the three build targets.

**Phase 3D** — The [threaded EmulatorJS core](emulatorjs/README.md) links Dolphin with RetroArch 1.21.0 for EmulatorJS 4.2.3. It includes a local player and a real-disc browser test. Use `npm run demo:emulatorjs` after the source build.

**Phase 3C** — The optional [Libretro prototype](libretro/README.md) builds a second WASM module from the same Dolphin sources. It has a small keyboard-driven player, a Libretro ABI check and a Chromium test with local discs. Use `npm run demo:libretro` after that build. The usual player still uses the standalone browser runtime.

## Start the local player

Use Node 22 or later, npm and Git. From the root of this checkout, run the following once to fetch the pinned fork and build against its verified JS and WASM pair.

```sh
npm ci
git init vendor/wasm-dolphin
git -C vendor/wasm-dolphin fetch --depth=1 https://github.com/Remenby31/wasm-dolphin.git aff2fd53b0a5d28c6615c83607978d6e80bcd54f
git -C vendor/wasm-dolphin checkout --detach FETCH_HEAD
npm run build
npm run demo
```

Open [the local player](http://127.0.0.1:8080/). Choose a renderer and a save location, then select **Open disc**. The browser reads the selected file locally. Click **Enable sound** to start audio. Browser saves share one origin and need write access. Session saves are temporary and are the default. **Export state** downloads a raw Dolphin snapshot for the same game and build in either mode. The fork skips the IPL for this boot path.

To use the [reproducible source build](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/docs/repro-build.md) instead, build the pinned fork, then point the staging script at the result. On Linux x86-64, for example, use the following commands.

```sh
(cd vendor/wasm-dolphin && npm run build:core:repro)
DOLPHIN_BUILD=vendor/wasm-dolphin/build/repro/linux-x64/core npm run build
```

Set `DOLPHIN_SOURCE` to use a different checkout of the same revision. The stage script reads tracked host modules directly from that commit and verifies both artifact hashes against [the pin](scripts/runtime.json). The runtime, fork checkout, discs, memory cards and save states stay out of Git.

## Embed

Serve the entire built `dist/` tree unchanged at a same-origin path such as `/player/`. Serve the host page and runtime over HTTPS or loopback with the following response headers. The app needs a cross-origin isolated context, SharedArrayBuffer, module workers, WASM, HEAD requests for runtime assets, and the correct JavaScript, JSON and WebAssembly MIME types. See [the local server](scripts/serve.mjs) for a working example.

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Give the mount point a size. Import the browser entry as a native ES module, preserving its URL. The frame and worker modules resolve relative to that URL. The example expects an input named `disc`, a container named `screen`, and buttons named `sound` and `stop`.

```js
import { openGameCube } from '/player/index.js';

const input = document.querySelector('#disc');
const screen = document.querySelector('#screen');
input.onchange = async () => {
  const [file] = input.files;
  if (!file) return;
  input.disabled = true;
  try {
    const game = await openGameCube(screen, file, {
      renderer: 'webgpu',
      storage: 'session',
      onError: error => console.error(error.message)
    });
    document.querySelector('#sound').onclick = () => game.setMuted(false);
    document.querySelector('#stop').onclick = async () => {
      try { await game.close(); }
      finally { input.value = ''; input.disabled = false; }
    };
  } catch (error) {
    input.disabled = false;
    throw error;
  }
};
```

The [interactive demo](demo/demo.js) also implements keyboard and gamepad input. The parent controls the UI and chooses when to save. Each session owns a same-origin frame, canvas, audio context and workers. The frame isolates page-scoped runtime settings and listeners. It shares browser storage with the embedding origin.

| API | Behavior |
| --- | --- |
| `openGameCube(container, file, options)` | Checks ISO, GCM or RVZ headers and waits for guest execution. Rejects Wii, invalid discs, a renderer fallback or an occupied container. Pass an AbortSignal as `signal` to cancel startup. |
| `game.renderer`, `game.gameId`, `game.storage`, `game.state` | Inspect the current session. Choose `software` explicitly for a compatibility check. |
| `game.metrics()` | Reads speed, guest ticks, game images, new displayed frames when available, presentation rate and audio status. Repeated presentations can hide a low game image rate. |
| `game.setPad(0, { buttons: ['A', 'STICK_RIGHT'] })` | Supplies the complete state for port 0–3. Pass a standard browser Gamepad as `gamepad`, an empty object for neutral, or null to unplug. |
| `game.pause()`, `game.resume()`, `game.setMuted(value)` | Asynchronous controls. Start muted and unmute from a user gesture. |
| `game.save(1)`, `game.load(1)`, `game.flush()` | Slots 1–9. Save and flush resolve true only for confirmed browser storage. Request `storage: 'browser'` for the fork's origin-private file system and memory cards. |
| `game.exportState()`, `game.importState(buffer)` | Raw ArrayBuffer snapshots for the same build and game. Keep game identity and build metadata alongside the bytes. Only load trusted states. |
| `await game.close()` | Drains pending commands and stops the worker. Await before removing the container. Save errors propagate. A stalled command tears down the frame after 75 seconds and can lose pending writes. |

## Verify

```sh
npm test
npm run inspect:emulatorjs
npx playwright install chromium
npm run test:browser
GAMECUBE_DISC=/absolute/path/to/disc.rvz npm run test:browser
GAMECUBE_DISC=/absolute/path/to/disc.rvz RENDERER=software npm run test:browser
```

Build before the inspection and browser checks. Without a disc, the browser test covers module loading, cross-origin isolation and failure paths. With a disc, it also exercises input, sound, guest clock pause/resume, slot persistence across two sessions, state transfer, cancellation, duplicate mounts and teardown. The test uses a fresh Chromium profile and only permits local demo requests. Use `DOLPHIN_LINUX_GPU=1` for the explicit headless ANGLE/Vulkan test settings on a compatible Linux host. These test flags are not enabled by the library. See [the test driver](test/browser.mjs).

The browser runtime contains upstream GPL code. See [upstream licensing](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/LICENSE), embedded source notices and the corresponding-source procedure in the fork's build guide. This is a private prototype. No npm release or prebuilt runtime is published here.
