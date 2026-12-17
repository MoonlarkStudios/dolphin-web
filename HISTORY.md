# Browser and compiler experiments

These notes describe each experiment at the time it ran. For current defaults
and build instructions see the [project guide](README.md). Find the later
paired measurements and methodology in the [benchmark report](BENCHMARK.md).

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
