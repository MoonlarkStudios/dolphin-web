# Continuous EmulatorJS gameplay

Run from a matching checkout with Playwright Chromium installed and an
immutable regular 4.2.3-15 bundle from that checkout.
Keep media, saves and reports private. Use the raw Dolphin checkpoint from
the comparison suite. EmulatorJS `.state` exports already contain frontend
headers and cannot be passed as raw payloads.

```sh
export ENDURANCE_BUNDLE=/private/4.2.3-15
export GAMECUBE_DISC=/private/disc.iso
export GAMECUBE_STATE=/private/checkpoint.sav
export DOLPHIN_LINUX_GPU=1
ENDURANCE_SECONDS=60 node test/endurance.mjs > /private/smoke.jsonl
node test/endurance.mjs > /private/endurance.jsonl
```

The default measures 1,800 wall seconds after a single restore. Use a
multiple of 30 seconds for other durations. Hardware WebGPU is required.
The runner verifies the bundle manifest and hashes before serving the
package on loopback through the local `webgpu-worker` demo.
The explicit [function size](audio-restore.md#compare-generated-wasm-function-sizes)
and [split worker](audio-restore.md#split-previously-discovered-blocks)
experiments, including [dispatch profiling](audio-restore.md#sample-the-guest-worker-during-restore)
and [selective splitting](audio-restore.md#select-functions-seen-just-after-restore), substitute diagnostic responses on loopback.
The [audio delivery comparison](audio-delivery/README.md) uses a separate
worker for mixer provenance and two silent AudioWorklet consumers.
The demo exercises the player package independently of ROMD. Verify the
package version and digest that ROMD loads before comparing results.
Authorization, profiles and the library UI need separate integration checks.

The script waits for compiler readiness and the restore acknowledgments
from Dolphin and WebGPU, then holds A and alternates the horizontal stick
through neutral. Every 30 seconds it checks the actual GameCube SI poll,
guest ticks, successful region transfers and the original timeline. A
window boundary drains in-flight fields for these reads. Neither a new
save load nor a pause is used to start the next window.

Read the JSON lines in order. `start` identifies the manifest SHA-256 and
browser. `booted.bootMs` measures disc selection through the running
caption. `restored` records memory, audio rate, module count, region
preparation time and completed scratch passes. Preparation overlaps boot
and gameplay. Never add it to boot time. A `fifo-warning` records the
phase when the first unknown graphics opcode alert reached the harness.
Investigate these warnings separately even if every motion check passed. Each `window` contains the
measurements below. `summary` lists failed checks by 1-based window index.
Keep the exit code and the full report. A missing summary means the run
did not finish.

- `speedPercent` compares guest ticks at 486 MHz to elapsed wall time.
  `chained` counts successful cross-region transfers.
- `video` samples an 80×60 copy of the visible canvas roughly once a second.
  At least eight pixels must change beyond a small RGB tolerance. The
  longest unchanged interval can span windows. This measures sampled image
  activity. It cannot establish a fresh-frame rate or prove active gameplay.
- `audio` measures scheduled Web Audio coverage on the audio clock, including
  gaps, non-silent buffers and OpenAL counters. A buffer spanning a boundary
  contributes to both windows. Gap lengths are clipped at the boundary.
  The schedule cannot establish speaker output or audible quality.
  Use the separate [restore trace](audio-restore.md) to investigate gaps
  before and after the first window begins.
- Memory values are bytes. CDP measures the main isolate and its backing
  storage. Linux renderer RSS includes all renderer processes, including
  shared pages. GPU process RSS measures host memory. Keep these series
  separate. Missing RSS is null. The summary tracks the first, last and
  peak post-window samples. A rise alone cannot prove a leak.
- `wasmAllocated` and `wasmFree` count used and free bytes inside the
  Wasm allocator arena. `wasmTop` is the current break. The unclaimed
  space above it is `wasmBytes - wasmTop`. Fragmentation can limit a
  single allocation. These counters are read under the allocator lock
  only after the initial and 30-second field fences.

A thrown browser or runtime error ends the run with a `failure` line.
Check the stage, window index, failing operation and classified events.
Emscripten can throw `unwind` from a main-thread wait while the crashed
pthread is still delivering its own error. The runner allows 500 ms for
pending events before closing, with no retry. It retains at most eight
browser errors and ten Wasm code frames per signal. Resolve function
indices against the corresponding module. The pinned fixed heap reports
`aborted(oom)` when an attempted expansion fails. An `unwind` alone does
not establish a cause.

A successful run requires positive guest and compiler progress, matching
SI input, changing pictures and non-silent scheduled audio in every window.
An ended match can leave a static screen. A window with no changes fails
and the remaining windows still run so the memory and audio data survive.
One small change per window can pass even on a mostly idle screen. Compare
the change counts and compiled work across windows before drawing conclusions.
A lost runtime, new timeline or suspended audio aborts the run. Inspect the
actual gaps and speed even on a passing run.

## Repeat a short scene

If the scene ends early, keep the original continuous report. Exercise
the busy part separately with the same package, browser and worker.

```sh
ENDURANCE_SECONDS=1800 ENDURANCE_SEGMENT_SECONDS=150 node test/endurance.mjs > /private/replays.jsonl
```

This example restores the same checkpoint twelve times. Each segment
starts a new 150-second measurement after both restore acknowledgements.
The segment duration must be a positive multiple of 30 and divide the
total duration exactly. Each segment applies the same checks as continuous
play. A failed segment fails the run. A thrown error aborts it immediately.

Read `segment` reports and the final `replay-summary`. The `measured` field
sums the separate playback intervals and excludes time spent restoring.
There is no continuous `summary` for this mode. Keep the results separate
when reporting speed, memory and audio gaps.

## Investigate unchanged pictures

Keep the original result. Repeat the same input, checkpoint and durations
with the worker's per-swap reports enabled. This adds measurement overhead.

```sh
ENDURANCE_DISPLAY=1 ENDURANCE_SECONDS=1800 ENDURANCE_SEGMENT_SECONDS=150 \
  node test/endurance.mjs > /private/display.jsonl
```

The `start` record identifies the probe with `display: true`. Each window's
`display` object compares three signals. The same motion check still
determines whether the window passes.

- `xfbOutputs` counts guest framebuffer outputs at field fences. These
  include repeats. `frames` counts worker presentation messages delivered
  to the page. If only the first advances, investigate replay and message
  delivery. The draw, present, drop and error counters arrive with those
  messages, so a missing message can leave all of them unchanged.
- `new`, `repeat`, `older` and `unknown` count the guest framebuffer tags
  on those messages. Repeats indicate reuse of the same guest picture.
  A new tag does not guarantee different pixels. Delivery may cross a
  window boundary. These counts do not measure physical display timing.
- `belowThreshold` counts coarse comparisons that differed in RGB but
  missed the motion threshold. After five consecutive comparisons with
  no detected motion, the probe compares the 640×480 canvas with the
  next sample if it too misses the threshold. `comparison` contains the
  sample deadlines in seconds, intervening tags and the exact number of
  changed RGB pixels. At most one pair is reported per window. Pixels
  stay in the page. A positive difference can expose missed motion.
  Identical pixels with new tags warrant checking the source image and
  presentation separately. Sampling once a second can miss animation.

Run the deterministic checks without local media with
`node --test test/endurance.test.mjs`.

## CPU and GPU threading

Leave `ENDURANCE_CPU_THREAD` unset for the packaged settings. Run each
case in a fresh browser on the same disc, checkpoint, bundle and CPU
affinity. Reverse the order on the next pass. The example uses two
physical cores on a machine where logical CPUs 2 and 3 are on separate
cores. Choose the mask for your topology and repeat with four cores.

```sh
export ENDURANCE_AUDIO_TRACE=passive ENDURANCE_SECONDS=30
taskset -c 2,3 node test/endurance.mjs > /private/default.jsonl
ENDURANCE_CPU_THREAD=0 taskset -c 2,3 node test/endurance.mjs > /private/single.jsonl
```

A value of `0` requests Dolphin's single-core mode. A value of `1`
requests a separate CPU thread. The harness installs exactly one local
setting in the demo's temporary filesystem before boot. It refuses an
existing local profile. Closing the page discards the setting. The
`start.cpuThreadRequested` field and successful boot check confirm the
request and file readback. Verify actual thread placement separately
with a worker profile. Measure restore audio separately from gameplay.

For a disc with a threading override, run the browser lifecycle test
with and without the switch below. This uses the checkout's linked
player and creates its own state. It covers cold boot, controls, pause,
save, restore, close, reopen and worker teardown.

```sh
RENDERER=webgpu-worker node test/emulatorjs-browser.mjs --single-core
```

Check [the compatibility audit](../libretro/game-settings.md#frame-patches)
for any additional requirements before drawing conclusions from a pass.

## Video thread idle policy

Use `ENDURANCE_GPU_IDLE` to limit how long Dolphin's emulated video thread
looks for work after draining its FIFO. This controls the producer. The
browser's WebGPU replay worker has its own scheduler.

| Trial | Requested budget |
| --- | --- |
| Unset | Leave the package untouched |
| `gpu-default` | Explicitly restore the pinned engine's default (−1) |
| `gpu-sleep` | Park immediately (0 µs) |
| `gpu-spin` | Spin for up to 200 µs |

Run with the same environment as the [threading comparison](#cpu-and-gpu-threading).
Rotate the policies across games and reverse the order on a second pass.
Keep audio-only timing runs separate from presentation diagnostics.

```sh
ENDURANCE_GPU_IDLE=gpu-sleep taskset -c 2,3 node test/endurance.mjs > /private/sleep.jsonl
RENDERER=webgpu-worker node test/emulatorjs-browser.mjs --gpu-idle gpu-sleep
```

The harness sets the budget before boot and reports `start.gpuSpinUsRequested`.
There is no spin budget getter. For a separate synchronization trial, set
`ENDURANCE_SYNC_ON_IDLE=1` to request that Dolphin wait for GPU work when
skipping guest idle loops, or `0` to request no such wait. The harness reads
the effective `booted.syncOnIdle` bit from the core and rejects a mismatch.
Neither control applies to a single-core trial.

`fifo-warning.sinceLaunchMs` measures when the first alert reached the
harness relative to disc selection. Compare it with `booted.bootMs`.
The compiler stage overlaps live execution. The stage alone cannot
establish which code generated the command. Dolphin can suppress later
alerts for the session, so a single report is a lower bound.

## Audio while the compiler prepares regions

Set `ENDURANCE_STARTUP_AUDIO=1` to observe the page from the mutation that
sets the Running caption to the harness's first observation of compiler readiness.
This adds a `startup` event. It does not hold a restore to fill the sample.
The existing readiness poll can add up to one polling interval plus page
delays. Use `restored.prepareMs` for the compiler's own elapsed time.

Compare `firstThree` for a fixed three seconds on the audio clock. It is
null if preparation was observed to finish sooner. `whole` covers the
entire observed interval. Compare percentages as well as totals because
these windows can differ in length. The `audio` object reports the usual
Web Audio coverage and lead. The `submissions` and `frames` objects
describe OpenAL queue submissions and page animation callbacks. Both
include the intervals from the start to the first event and from the last
event to the end. `over50` counts intervals over 50 ms. Animation callbacks
cannot establish how many new pictures reached the display.
