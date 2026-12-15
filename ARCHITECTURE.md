# A browser host for Dolphin

**Direction.** Build a first-party worker implementation of the private
[`Engine` interface](src/session.ts). Keep [`openGameCube`](src/index.ts) and
`GameCubeSession` stable. Callers should be able to switch implementations
without changing their disc, controls, storage or error handling.

Today [the standalone player](src/frame.ts) uses the pinned port's
`EmulatorHost`. [The Libretro core](libretro/core.cpp) drives Dolphin through
the [engine contract](engine/engine.h) in both a plain Libretro host and
EmulatorJS's RetroArch build. The direct browser host is still planned.

Keep the port as an engine dependency for now. Its [pinned snapshot](scripts/check-dolphin.mjs)
includes 151 Dolphin patches. Replacing the standalone host leaves the
PowerPC compiler, threading support and WebGPU command stream available.
Keep port-specific imports and asset paths in one integration layer.
Replace the [broad JavaScript staging rule](scripts/host-sources.mjs) for
the new host with an explicit dependency list and test it against a clean build.

## Implemented in Phase 4A

[`FieldControl`](engine/field-control.h) owns admission and CPU stop
acknowledgements in the Libretro builds. It has no Dolphin, Emscripten,
Libretro or browser dependencies. The frontend still chooses when to ask
for work. The [Dolphin port](engine/dolphin.cpp) supplies the concrete
CPU break, wait and resume operations and pumps host jobs while waiting.

An empty queue can still have a running CPU. If the next request arrives
before the guest spends its last credit, execution continues. Otherwise
the host waits for the break request **and** an idle CPU before restarting.
Draining blocks reentrant submissions even when a wait services other jobs.
A timeout retires the queue until a fresh boot. The [native tests](test/field-control.cpp)
force each ordering and hold a break in flight while the host tries to resume.

The current adapter still publishes the latest controller values. Binding a
pad snapshot to an accepted field is a future change. The [desktop comparison](BENCHMARK.md#phase-4a-desktop-comparison)
injects input on the emulated CPU thread and cannot establish input latency.

## Target dependencies

```mermaid
flowchart TD
    Session[GameCubeSession] --> Browser[Direct browser host]
    EJS[EmulatorJS] --> RA[RetroArch]
    RA --> LR[Libretro adapter]
    Browser --> Engine[Engine contract]
    LR --> Engine
    Engine --> Dolphin[Patched Dolphin and its WASM compiler]
    Browser --> IO[Browser audio and presentation]
    RA --> IO
```

Choose one frontend per session. The direct host runs without RetroArch.
The Libretro build keeps `retro_*`, pad mapping, callback order and its
state envelope in the adapter. Each build links its own copy of the same
engine implementation. A session loads only one of those builds.

| Owner | Responsibilities | Verification |
| --- | --- | --- |
| TypeScript session | Validate capabilities, own the container and user files, serialize control commands and handle cancellation. | Test both implementations with the same [session suite](test/runtime.test.mjs), including failed boot, late replies and repeated close. |
| Active frontend | Sample input, budget work, measure audio lead and handle visibility. In EmulatorJS the [platform loop](emulatorjs/platform/loop.c) drives RetroArch. | Replay timestamps and queue pressure. Check bounded work under stalls and no catch-up burst after resume. |
| C++ engine adapter | Own the Dolphin instance, video field completion, stop acknowledgements, mixer access and raw state operations. | Drive a fake CPU through both orders of the race between a field ending and the next request. Repeat against a real disc. |
| Browser devices | Own the audio output and WebGPU device. Keep command replay on the GPU worker and exchange bulk data through shared memory. | Check zero GPU readbacks in direct mode, audio continuity, device loss and stale output after restore. |
| Pinned Dolphin port | Execute guest code, emulate hardware, produce GPU commands and translate shaders. | Verify source provenance and replay fixed guest inputs before changing the engine pin. |

## Phase 4B engine contract

[ABI 1](engine/engine.h) is an internal, statically linked C interface.
Each WASM module owns one engine. A host serializes commands, including
synchronous calls it delegates to the frontend thread. The
[engine](engine/engine.cpp) reserves a command before it can pump jobs,
yield or touch a scratch file. Reentry returns busy. The reservation assumes
a single caller and provides no locking for concurrent hosts.

| Operation | Engine guarantee | Frontend responsibility |
| --- | --- | --- |
| Boot | Install the video hook and wait for the first acknowledged stop. Stop an accepted boot if the guest exits early. | Choose the renderer before initialization and supply a mounted path. |
| Run | Admit one field and optionally one continuation. If the CPU already committed to stopping, acknowledge it before returning idle. | Poll controllers after waiting for a slot. Start an idle guest. Choose pacing and when to drain. |
| Output | Lend a software picture while drained. Copy available stereo frames to caller storage. | Convert pixels, fill short audio pulls, drive callbacks and own WebGPU presentation. |
| Save and restore | Drain first, then transfer raw state bytes. Wait for the CPU job's final result, including a late success. | Validate the game, version and length of the Libretro envelope. Discard stale output on successful restore. |
| Stop | Detach the video hook only after an acknowledged stop. A clean stop allows another boot. | On a field timeout, issue stop. Discard an instance after a failed stop or stuck control. |

The [port](engine/port.h) is resolved at link time. The [production binding](engine/dolphin.cpp)
owns Dolphin types, Emscripten waits and renderer configuration. The
[native fixture](test/engine.cpp) substitutes a controlled CPU and clock to
exercise failures without a disc. If a control never completes, the engine
retires and retains its temporary file and callbacks. The owning worker
can then dispose of the whole module without reusing live resources.

The future direct host will need its own exports, per-field input snapshots
and a protocol for rejecting replies from an earlier timeline.

Keep the guest loop inside WASM. Use JavaScript for browser APIs and coarse
commands. Avoid a JavaScript call per guest instruction, block or sample.
For code that benefits from checked parsing or explicit ownership, Rust can
link into the same module through the C interface, as the port already does
for [shader translation](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/tools/naga-spirv-wgsl/Cargo.toml).
Require a concrete safety or performance benefit before replacing working C.

## How to qualify a replacement

1. **Establish the baselines.** Keep the [engine and frontend pins](emulatorjs/README.md#phase-3t-dependency-review)
   fixed. Measure desktop Dolphin at the same underlying revision (`e22551e`)
   separately from the standalone browser player. Report both real-time
   playback and uncapped throughput. A game running at its intended speed
   can still have much less CPU headroom in a browser. Record time from each guest stop to
   the next request, distinguishing intentional pacing from a late host.
   [Phase 3T](BENCHMARK.md#phase-3t-compiled-block-dispatch) found that
   lower CPU time could coincide with more slow fields.
2. **Extract behind the existing adapter.** Run `npm test` and
   `node --test test/native.mjs`. With the [source build](emulatorjs/README.md#qualify-an-upstream-change),
   run `npm run check:upgrade`. It includes [a native and WASM replay](test/pacing-wasm.mjs)
   of 18,000 synthetic callbacks through the EmulatorJS field and audio policy.
   [Native assertions](test/pacing.cpp) check the expected behavior independently.
   This comparison covers timing decisions only.
3. **Add the direct host behind a test selector.** Exercise boot, input,
   pause, save, restore and close with `npm run test:browser` against both
   hosts. Run `npm run test:libretro` and `npm run test:emulatorjs` to catch
   adapter regressions. Keep the existing host selectable for rollback.
4. **Decide on evidence.** Replay the [same checkpoints](BENCHMARK.md)
   in alternating order under normal load and CPU contention. Require
   matching input hashes, guest progress and state round trips. Compare
   sustained guest speed, p99 field and presentation times, slow fields,
   audio gaps and CPU time against repeated baseline runs. Investigate any
   regression outside baseline variation before changing the default.
   Evaluate a Dolphin upgrade separately with compatible checkpoints.
