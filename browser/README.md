# Direct browser host

This opt-in WebGPU player uses the same `openGameCube` entry point as the
standalone browser player. Each build has its own iframe, worker and assets.
The build selects the implementation. The application keeps its existing
session API. The default `npm run build` and `npm run demo` still use the
pinned port's host.

## Local build

Start with the [verified port checkout and headers](../libretro/README.md).
The browser targets share its CMake configuration, including the header check.
No Libretro or RetroArch adapter is linked into either browser executable.
Run from the repository root with `DOLPHIN_SOURCE` set to the prepared checkout.

```sh
npm ci
npm run build:direct
npm run demo:direct
```

Use an isolated localhost or HTTPS origin with cross-origin isolation, JSPI,
WebGPU, shared memory and an OffscreenCanvas. Audio requires a 48 kHz
AudioWorklet and user activation. This build rejects the software renderer.
Use the standard player for software rendering.

The demo serves a manifest of staged files from `libretro-build/host/`.
Only the [listed port modules](devices.txt), the patched GPU decoder, device
bindings, public session modules and verified browser engine are staged.
The [profiling engine](../test/targets.cmake) is linked to a separate directory.
The link check verifies that the WASM import uses the shared wasm32
memory size expected by the pinned dynamic compiler. A mismatch stops
publication before the digest is written.
See [the comparison runner](../test/desktop/README.md#include-the-direct-browser-host)
for measuring both players on the same save.

## Experimental region compilation

With Rust and the `wasm32-unknown-unknown` target installed (tested on
1.93.0), run these from the root after the setup above.

```sh
npm run build:direct-regions
npm run demo:direct-regions
```

Only this separate `libretro-build/host-regions/` build attempts to
compile groups of guest functions from the mounted raw ISO or GCM.
Use a browser with Wasm tail calls. A compressed RVZ can still play
using ordinary dispatch. Preparation runs again for each new session.
This host has no persistent region cache. In the [two measured scenes](../BENCHMARK.md#phase-5c-direct-region-execution)
preparation took 5.6–7.7 seconds and submitted 138–152 MiB of code and
metadata. Expect additional memory use for translation and compiled code.

The experimental build adds `game.metrics().regions`. It starts in
`preparing`. A `ready` report means preparation finished and submitted
at least one module. The CPU separately checks which entries can run.
Inspect `declined`, `invalid` and `stale` for skipped submissions.
A successful load or import stops the optional [compilation worker](region-warmup.js)
for the session. Disc translation and CPU validation continue.
`fallback` and `failed` leave region execution disabled.

Run `npm run test:direct-regions` with `GAMECUBE_DISC` set to a supported
raw image and again with an RVZ to check both paths. For controlled
timings use the [direct replay protocol](../test/desktop/README.md#compare-direct-region-execution).
The [floating-point experiment](../test/desktop/README.md#compare-guarded-floating-point-regions)
requires the separate benchmark engine. Neither demo enables it.

## Runtime ownership

- The [frame](frame.js) owns the audio context, four shared controller
  snapshots, display and lifetime of the two workers. A terminal worker
  failure rejects pending requests and releases the session mount.
- The [engine worker](worker.js) runs at most one field per turn and admits at
  most one continuation. Its [platform clock](../platform/field-clock.h)
  computes an absolute deadline. The worker subtracts time spent on that
  turn before arming the next timer. Control commands pause scheduling and
  reset the clock. [Timer comparisons](../test/desktop/README.md#compare-timer-policies)
  use the same probe binary for both policies.
  The [runtime](runtime.js) samples input after field admission. It uses the
  pinned rounding probe and calls [scalar WASM bindings](bindings.cpp) for
  lifecycle, controller, field, audio and state operations.
- The [replay worker](../emulatorjs/gpu-worker.js) consumes GPU commands
  from shared memory and presents to the transferred canvas. The window
  starts this worker directly to retain its display clock. CPU work and
  bulk graphics data stay off the window thread.
- The mixer fills the shared PCM ring on a timer and at field boundaries.
  The direct build lets Dolphin fill short queues. Worklet underruns
  measure a shortage at the output and cannot establish sound quality.
- [Storage](storage.js) uses the port's writer lock and browser records.
  Session mode keeps state in memory. Browser mode syncs during play and
  flushes on pause, slot save, explicit flush and both sides of shutdown.
  A successful restore changes the presentation epoch and clears queued
  audio. Use only trusted matching saves. The raw file limit is 64 MiB
  less 28 bytes and the compressed payload must expand to at most 128 MiB.

## Verification

```sh
npm test
node --test test/native.mjs
export GAMECUBE_DISC=/absolute/path/to/game.rvz
export DOLPHIN_LINUX_GPU=1
npm run test:direct
npm run test:browser
```

Build the default player before running its test. The direct build tests
check the deployed JS/WASM pair and walk static imports from the page,
worker, replay and AudioWorklet entry points. The same browser suite
checks boot, controller changes, unmute, pause, resume, persistent slot
reopen, raw state round trips, cancellation and close. The direct run also
rejects a mismatched state and checks the timeline immediately after a
paused restore. Without a disc the suite only checks startup prerequisites.
Keep all local games, saves and reports outside the repository.
