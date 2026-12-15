# A browser host for Dolphin

**Direction.** Build a first-party worker implementation of the private
[`Engine` interface](src/session.ts). Keep [`openGameCube`](src/index.ts) and
`GameCubeSession` stable. Callers should be able to switch implementations
without changing their disc, controls, storage or error handling.

Today [the standalone player](src/frame.ts) uses the pinned port's
`EmulatorHost`. [The Libretro core](libretro/core.cpp) already drives Dolphin
itself. It can run in a Libretro host or link into EmulatorJS's RetroArch
build. Keep both paths working while extracting the parts they can share.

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
for work. The [Dolphin adapter](libretro/core.cpp) supplies the concrete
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

## Proposed engine contract

Move the remaining Dolphin callbacks and lifetime management out of
[`libretro/core.cpp`](libretro/core.cpp). Keep CPU and video event APIs behind
the C++ adapter. Expose a small versioned C interface with fixed-width
values and explicit status codes. Keep browser, Libretro and Dolphin types
out of that header.

- **Boot and run.** One control worker issues requests. Boot acknowledges a
  stopped guest ready for input. Each accepted request authorizes one field
  with a copied pad snapshot. Direct video allows one running and one queued
  field. A full queue returns busy. The clock discards excess credit. The
  software path waits for the requested picture.
- **Pause and save.** Stop admitting work and wait for the CPU to acknowledge
  the last field before copying state. The caller owns audio and state
  buffers. Pass capacities in stereo frames and bytes respectively, return
  the count written and retain no borrowed pointers after the call.
- **Restore.** Validate game, format and length before touching the guest.
  Keep raw Dolphin states separate from the Libretro envelope and memory
  card saves. On success advance the timeline ID, discard old output and
  reset pacing before reporting completion. Reject stale worker replies.
  Preserve the running timeline on a validation failure. Retire the session
  if the CPU's state becomes uncertain.
- **Close.** Reject new work, drain and stop once. On timeout retire the
  isolated instance. Never release resources a live CPU can still access.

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
