# GameCube gameplay comparison

Choose **WebGPU · Direct** in the [EmulatorJS demo](emulatorjs/README.md) to present from the worker. **WebGPU · Readback** sends the images back to RetroArch for display through WebGL 2. Software remains the default for compatibility. The standalone WebGPU player provides a reference for the same game, checkpoint and controller sequence.

## Compiler CPU baseline

The [five-scene comparison](compiler/baseline.md) at `f4edf1b` measured
**4.31× native emulation-thread CPU** at the median on four physical
cores. B ran at 91.64% of real time. The other scenes were within 0.1%
of real time. Separate sampled launches attributed 60–75% of the thread
to named Wasm region bodies. See the [profiling procedure](test/desktop/README.md#profile-the-current-region-compiler)
and the [first offline Rust experiment](compiler/two-blocks.md). The
experiment counts executed register accesses on synthetic programs.
The [register traffic study](compiler/gameplay.md) checks those patterns
in the current worker using separate diagnostic launches.

## Phase 5S shader work after checkpoint restore

The new [shader path](emulatorjs/README.md#verify-shader-preparation)
reduced the time reported by glslang in all five scenes. **Audio still
starves on the first restore.** Aggregate gaps improved by only 61 ms
over five fresh workers, with longer gaps in B and E. The regular
OpenAL policy, playback clock and restore acknowledgement are unchanged.

We ran the regular EmulatorJS WebGPU worker on the same Linux host,
Chromium 145, four physical cores (2–5) and five checkpoints as before.
For each package and scene, a fresh browser loaded one checkpoint three
times. The [producer trace](test/audio-restore.md) observed the first
five Web Audio seconds after each presentation acknowledgement before
running the 30-second playback check. All values below are for the
first restore. Durations are milliseconds, before / after.

| Scene | Shader compiles | glslang time | Uncovered audio |
| --- | ---: | ---: | ---: |
| A | 58 / 58 | 178.06 / 150.69 | 631.51 / 514.03 |
| B | 42 / 42 | 149.09 / 127.07 | 360.71 / 476.95 |
| C | 61 / 61 | 217.71 / 173.62 | 471.95 / 424.93 |
| D | 75 / 74 | 319.14 / 275.67 | 1366.71 / 1312.58 |
| E | 81 / 80 | 311.20 / 249.39 | 1050.92 / 1092.64 |

- Baseline `4.2.3-5`, D C B A E, manifest SHA-256
  `aabeb402a0ca2abd674d72cbea6dad64fde9806522116ff2baeda6162e14d7f6`.
- Candidate `4.2.3-6`, E A B C D, manifest SHA-256
  `21a9a64de1abbf3def2ccaed85f9c236c45e373d2bfbff7c9724c97f04b732f0`.
  Two independent local integration builds with different checkout
  paths, time zones and Git abbreviation lengths matched across the
  manifest and all 200 assets.

The sum of glslang durations fell from 1175.19 to 976.43 ms. Naga time
also fell, from 207.35 to 162.98 ms, though its implementation did not
change. The counters overlap and record completed work. Counts can
differ at the observation boundary. With one fresh worker per scene and
package, these observations cannot isolate the speedup of the metadata
pass or establish a repeatable audio improvement. They cover scheduled
buffers only. No speaker output was recorded.

## Phase 5R restore and presentation checks

We used the same four-core mask (`2-5`), Linux hardware, Chromium 145 and
checkpoints as [Phase 5Q](#phase-5q-native-comparison). The loopback
EmulatorJS player used the regular WebGPU worker, compiled regions and
package `4.2.3-4` with manifest SHA-256
`5bee2d149791288f2d6449773debd8321a5f26488669345eabb529ca823c9332`.
Two clean local builds with different checkout paths, time zones and
caller-supplied dates matched each other and the incremental build
across all 200 assets and the manifest. On `47a7d81` two hosted
builds agreed with one another but produced a different manifest
(`18fa070e…`). A local build with Git's abbreviation set to seven
reproduced that entire hosted manifest. RetroArch embedded seven digits
of the pinned revision there and eight locally. Package `4.2.3-5` fixes
the width at eight. The timings below use the original local package.

### Audio after acknowledgement

**The first restore in a fresh worker still starves the audio queue.**
The [passive trace](test/audio-restore.md#separate-browser-waits-from-producer-stalls)
starts on the same presentation acknowledgement that releases ROMD's
listener. It waits at least five audio seconds before synchronizing with
the worker or beginning the usual input sequence. No synchronous worker
wait overlapped any sample. We ran D, C, C, D in separate browsers.
Each worker loaded the same checkpoint three times.

All timings below are milliseconds. Empty time counts only intervals
between timely scheduler ticks with empty queues and no producer poll
or submission. It is a lower bound within the first restore's gap total.
The last column gives total gaps on each subsequent restore.

| Scene | Sample length, first restore | Total gap | Longest gap | Empty time | Second / third |
| --- | ---: | ---: | ---: | ---: | ---: |
| D | 5013.33 | 1458.58 | 988.23 | 1109.33 | 0 / 0 |
| C | 5002.67 | 505.40 | 422.89 | 426.67 | 0 / 0 |
| C | 5002.67 | 498.65 | 459.76 | 448.00 | 0 / 3.92 |
| D | 5002.67 | 1382.10 | 934.89 | 1024.00 | 0 / 0 |

The two longest D gaps began 46.44 ms after acknowledgement. The
browser ran 39 and 37 scheduler ticks respectively. All found an empty
queue. Neither gap saw a producer call. All twelve subsequent 30-second
windows had continuous scheduled audio. The passive interval precedes
each window and overlaps the startup report. Never sum them.

An ordinary run and two [synchronous traces](test/audio-restore.md)
per scene each used three 30-second segments. In the first segment,
C had 7.47, 7.84 and 7.84 ms of uncovered time. D had 424.56, 414.40
and 434.79 ms. Both traces put all first-segment gaps in the first
five seconds. Waiting for the checkpoint generation can itself delay
the baseline and overlap a long gap. ROMD uses an event instead.
The two methods sample different parts of the scene.

Prioritize the fresh worker's path to the next audio submission. The
observations do not distinguish guest work, shader preparation and GPU
waits. They measure scheduled buffers only. Inputs can remain held on
later restores, so these results alone cannot identify a cache effect.

### Scene B with and without swap reports

We repeated the [same twelve 150-second restores](test/endurance.md#repeat-a-short-scene)
in one worker per run. Both completed 60 windows. Only ordinary playback
failed the motion check. The diagnostic ran first in a separate browser.
The two runs do not establish that timing instrumentation prevented a
failure.

| Mode | Speed | Changes / comparisons | Longest unchanged | Failed segments |
| --- | ---: | ---: | ---: | --- |
| Per-swap reports | 100.00% | 1765 / 1788 | 5.001 s | None |
| Ordinary | 99.99% | 1643 / 1788 | 75 s | 1 and 9 |

The diagnostic received 107,760 presentation messages, including 46
repeat tags. Five comparisons had RGB changes below the motion threshold.
No missing pipelines, missing bind groups or skipped draws were reported.
These counters exist only in the diagnostic. In ordinary playback the
last two windows of each failed segment had no sampled motion. Both
continued to poll the expected controller state and schedule audio
without gaps. Compiled transfers held near 50.5 million per window in
segment 1 and 46.2 million in segment 9. The next restore in each case
recovered motion. Preserve these failures alongside the [earlier failure](#repeated-playback-of-b).

A separate six-minute continuous diagnostic entered a different workload
around three minutes. Each of the last six windows had one detected change
and about four million transfers. Six pairs of full-canvas samples one
second apart had identical RGB values despite 56–60 new tags between
samples. This rules out a stopped message stream for those pairs. It
cannot distinguish a static scene from repeated rendering or explain
the higher-workload failures.

#### Response to controller input

Two additional local experiments changed inputs and retained the same
motion check. Both had a failed window. They are separate from the
unchanged workloads above.

- In a six-minute run with per-swap reports, releasing A at second 242 and
  pressing it again at 243 produced one changed sample at 244. The next
  30-second window failed the motion check. Pressing Start at 302 and
  releasing it at 303 produced a change at 303 and 16 changes in each
  of the last two windows.
- In another twelve-segment run without per-swap messages, we sampled
  guest video statistics at the existing fences and compared a second
  full canvas about 137 ms after eight still samples. The first segment
  became still after 75 seconds. Window four had no motion, 1,799 guest
  framebuffer outputs and no recorded stale holds, producer drops, draw
  skips or upload timeouts. The additional comparison 139 ms apart also
  found no RGB change. After pressing Start at 121 and releasing it at
  122, window five had two changes. The guest draw count sampled at
  the boundary fell from 524 to 14. Transfers fell from 50.5 million
  to 5.7 million. This was the only segment to trigger the extra input.

Both sessions changed visually without a reload. This supports testing
for an input-dependent scene transition before changing the presenter.
It cannot establish what the game was displaying during every still
sample. Keep the original failed windows in the regression record.

## Phase 5Q native comparison

**All five scenes reached the native playback rate on four cores.**
The EmulatorJS worker spent 3.25–5.20 times the native CPU time on the
emulation thread per guest second. At two cores D fell to 88.33% and
88.40% of real time. C illustrates a different limitation. It delivered
all 720 expected new pictures at two cores, yet 90 fields took more than
twice the target interval. Native recorded zero such fields across the
isolated campaign.

### Method

The [paired runner](test/desktop/README.md#pair-native-and-emulatorjs-worker-playback)
at `2c1067e` replayed the same verified disc, state and controller sequence
in native JIT64/Vulkan and the instrumented EmulatorJS WebGPU worker
(mode 30, normal refill). The native Release NoGUI build uses Dolphin
`e22551eae` with the measurement patch. The browser uses Chromium 145
on Linux. Hardware was a Ryzen 9 9900X and RTX 5080. Each process used
two or four physical cores, masks `2-3` and `2-5`. There were no concurrent
builds or test suites. We alternated the first player, repeated D in
reverse order and verified all 24 captures again offline.

Each row measures 1,440 fields after 300 warmup fields, about 24 guest
seconds. Both players pace to real time. Speed is guest time divided by
wall time, rounded to 0.01%. CPU is emulation-thread milliseconds per
guest second. It excludes other threads and GPU time. The ratio divides
unrounded browser cost by native cost. The native rate rounds to 100.00%
and its p99 field time to 16.7 ms in every row. These measurements cannot
establish uncapped speed, input latency or CPU cost for the whole process.

| Scene | Cores | Browser speed | CPU native / browser | Ratio | Browser p99 ms | Fresh native / browser |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | 100.04% | 106.1 / 559.1 | 5.27× | 24.6 | 1440 / 1440 |
| A | 4 | 99.97% | 115.1 / 548.8 | 4.77× | 20.6 | 1440 / 1440 |
| B | 2 | 100.04% | 100.9 / 433.5 | 4.30× | 29.9 | 1440 / 1440 |
| B | 4 | 99.97% | 113.9 / 430.0 | 3.77× | 24.0 | 1440 / 1440 |
| C | 2 | 99.97% | 91.5 / 313.0 | 3.42× | 37.4 | 720 / 720 |
| C | 4 | 99.97% | 97.2 / 316.3 | 3.25× | 28.7 | 720 / 720 |
| D first | 2 | 88.33% | 153.0 / 887.6 | 5.80× | 30.4 | 1440 / 1432 |
| D repeat | 2 | 88.40% | 160.0 / 879.9 | 5.50× | 31.1 | 1440 / 1430 |
| D first | 4 | 99.96% | 185.2 / 865.5 | 4.67× | 19.8 | 1440 / 1440 |
| D repeat | 4 | 100.03% | 185.5 / 873.0 | 4.71× | 19.4 | 1440 / 1440 |
| E | 2 | 99.73% | 110.7 / 625.9 | 5.65× | 29.4 | 720 / 720 |
| E | 4 | 99.93% | 121.1 / 630.2 | 5.20× | 27.8 | 720 / 720 |

C and E normally update at half the field rate. Fresh counts measure
guest picture submissions. They do not measure physical display delivery.
The median CPU ratio across scenes, averaging D's ratios first, was
5.27× on two cores and 4.69× on four. D consumed 865–888 ms of CPU
per guest second at either setting, but only the two-core runs lost
substantial wall time. Profile scheduling and waits alongside compiler
cost before assigning the slowdown to a particular subsystem.

One attempt with the new build stopped in the fifth launch, in native
Dolphin, before the runner could establish a valid comparison. The original
error conflated process failure and missing affinity observations. We split
those diagnostics, kept the deadline and evidence requirements unchanged,
and repeated the entire campaign in a new directory. No rows from the
interrupted attempt entered this table.

The [earlier isolated comparison](https://github.com/MoonlarkStudios/dolphin-web/blob/030d399/BENCHMARK.md#phase-5q-native-comparison)
predates the WebGPU lifetime fix. Four-core rates were similar and D
reached 89.79% and 90.30% on two cores. There are too few paired trials
to attribute the lower two-core results to the fix.

An earlier 24-launch campaign passed the same replay checks with other
validation work running. D ranged from 76.33–88.67% on two cores and
95.72–99.95% on four. The other four scenes reached 99.80–100.03%.
This earlier build and mixed load are confounded. Keep those results
separate from the isolated comparison.

### Continuous release sessions

The [regular package test](test/endurance.md) completed five 30-minute
sessions on the same four-core mask, one at a time. Each session loaded
one checkpoint, held A and alternated the stick through neutral. All 300
windows recorded guest and compiled progress, the expected controller
poll, image changes and non-silent scheduled audio. There were no rejected
audio submissions, resets or suspensions. The player used the same local
`4.2.3-3` package as the ROMD image, with manifest SHA-256
`0c879051a6be3cd2dd736ae0083120b190309b891ab5b0565097ae24f7e4caee`.
These runs used the loopback player. The ROMD library launch, save and
resume checks ran separately.

Speed compares guest ticks to wall time. Changes count visible canvas
samples that differed from the previous sample, taken about once a second.
The first sample has no predecessor. Gaps measure uncovered Web Audio
time in milliseconds. The last column gives the minimum and maximum
allocated Wasm bytes in MiB over the 60 post-window samples.

| Scene | Speed | Changes / samples | Gaps first 30 s | Gaps next 1770 s | Worst gap | Wasm MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 100.00% | 1799 / 1800 | 36.86 | 0.36 | 26.85 | 477–483 |
| B | 99.99% | 230 / 1800 | 74.16 | 0.29 | 70.24 | 480–490 |
| C | 99.98% | 1799 / 1800 | 411.28 | 0.15 | 400.62 | 470–471 |
| D | 99.92% | 1799 / 1800 | 389.88 | 0.58 | 69.01 | 494–498 |
| E | 99.98% | 1797 / 1800 | 147.08 | 30.62 | 102.24 | 525–529 |

The first 30 seconds after each restore accounted for 1,059.26 ms of
the 1,091.26 ms uncovered across all five sessions. E accounted for
30.62 ms of the remaining 32 ms. Prioritize the first few seconds of
playback in the next audio trace. The measurements cannot establish
speaker output, displayed frame rate or physical controller latency.

B changed only once per window in the final 54 windows. Compiled
transfers dropped from about 68 million to about 4 million per window.
Count B as a continuous stability test. The data support only about
three minutes of the original workload.

#### Repeated playback of B

The [short-scene test](test/endurance.md#repeat-a-short-scene) on
`58eb1d1` restored B twelve times in the same worker. Each interval
measured 150 seconds after acknowledgement. **The display check failed
on interval 11.** Across all twelve intervals, 1,682 of 1,788 comparisons
showed motion. The average speed was 99.98%, with 294.68 ms of scheduled
audio gaps and no rejected submissions. The aggregate hides the failure.

The last three windows of interval 11 had no sampled changes. The longest
unchanged interval reached 92 seconds. Each window still recorded the
expected input, non-silent audio buffers and about 48 million compiled
transfers. The next restore returned to 149 changes in 149 comparisons.
The regular package sends no per-swap messages, so this trace alone
cannot distinguish a static guest image from a presentation fault.

A separate local diagnostic enabled `EJS_dolphinDiagnostics` on the
same package and sampled the presentation counters at each window
boundary. All twenty 90-second intervals passed. The worker reported
107,794 presentations, with no missing pipelines, missing bind groups
or skipped draws. All 1,780 canvas comparisons changed. The shorter
interval and per-swap instrumentation both changed the experiment.
The failure remains unexplained. Preserve the longer replay as a
regression case and capture the guest image alongside the canvas if
the problem recurs.

### WebGPU lifetime regression

On `4.2.3-2`, A stopped after 35 complete windows and D after ten.
Both surfaced `page.evaluate: unwind`, which does not identify the
underlying exception. In a separate diagnostic run of B, allocated
Wasm memory rose from 475 to 716 MiB in 150 seconds. We stopped that
diagnostic early. Neither interrupted sessions nor the diagnostic
contribute to the table.

The producer now [reclaims each bind-group description](platform/webgpu-command-slot.h)
on safe reuse of the command slot after the consumer has advanced.
The [single and batch writers](emulatorjs/patches/WebGPUCommandStream.cpp.patch)
use the same rule. The GPU worker also retires metadata with destroyed
resources. The failures did not recur on the updated package. The
allocator bounds above apply only to the measured windows. Renderer
RSS still grew, most in E, from 2,861 to 3,167 MiB between its first
and last windows. That measurement includes shared pages and memory
outside the Wasm allocator.

## Phase 5P queue progress and dispatch

**Keep the compiler and audio experiments opt-in.** The combined mode 30
path used less emulation-thread CPU in 23 of 24 pairs, with a median
change of −2.01%. The two-core worker still averaged 18.69 ms per field
on D against a 16.68 ms budget. A short FIFO wait reduced repeats on
the direct host but cost time in every two-core pair. The
[ROMD player](https://github.com/MoonlarkStudios/romd/pull/278) uses
restore notifications with the normal playback configuration.

### Phase 5P method

The [host suite](test/desktop/README.md#compare-direct-and-emulatorjs-region-playback)
at `f20f5be` ran five private checkpoints in Chromium 145 on Linux with
hardware WebGPU. Both hosts used the same input, guest clock, planning
policy and physical cores (`2-3` or `2-5`). A launch covers 300 warmup
and 1,440 measured fields. Only D has a second pass in reverse order.
All 60 launches passed and the offline check reproduced the same output.
These short runs on one machine include scheduling noise.

We discarded an earlier incomplete campaign after a worklet timing
error. A diagnostic replay found a duplicate timestamp 6.78 s before
the restore request. The harness records boot duplicates separately,
invalidates their slots and rejects any duplicate once armed, including
warmup. No boot duplicates occurred in the completed matrix. The
worker now starts its native counters before restore to avoid a
synchronous wait during playback. See the separate profiling pairs below.

The next two tables compare **guarded RFI / bounded continuation with
cached dispatch** on normal audio (48 launches). CPU and wall are ms
per field. Change uses unrounded CPU values. P99 is elapsed ms. Slow
counts fields above 33.37 ms. Fresh counts guest pictures against
1,440 for A, B and D and 720 for C and E. New canvas submissions per
second and presenter drops include warmup. Gap columns show total
uncovered ms from restore request to field zero and during gameplay.
The worker measures OpenAL scheduling holes. Direct measures unfilled
worklet frames. All 48 gameplay windows had signal. Maximum absolute
clock drift was 10.59 ms. Panel and speaker output were
outside the measurement.

### Phase 5P EmulatorJS worker

| Scene | Cores | CPU | Change | Wall | P99 | Slow | Fresh | New/s | Drops | Warmup gap | Play gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 14.78 / 14.81 | +0.24% | 18.97 / 18.85 | 32.26 / 30.83 | 11 / 7 | 1434 / 1434 | 43.06 / 44.20 | 40 / 39 | 4522.52 / 3763.59 | 0 / 3.77 |
| D 1 | 4 | 14.79 / 14.49 | -2.04% | 16.69 / 16.69 | 19.74 / 19.53 | 3 / 1 | 1440 / 1440 | 54.35 / 54.74 | 9 / 10 | 1498.99 / 1375.56 | 0 / 0 |
| D 2 | 2 | 14.74 / 14.69 | -0.29% | 18.81 / 18.53 | 32.08 / 31.44 | 8 / 8 | 1429 / 1431 | 43.42 / 44.49 | 39 / 41 | 4417.81 / 3867.94 | 10.09 / 6.10 |
| D 2 | 4 | 14.74 / 14.46 | -1.86% | 16.68 / 16.68 | 19.10 / 19.72 | 1 / 2 | 1440 / 1440 | 54.23 / 55.26 | 11 / 7 | 1532.52 / 1446.02 | 0 / 0 |
| A | 2 | 9.31 / 9.15 | -1.66% | 16.67 / 16.68 | 25.77 / 25.75 | 1 / 1 | 1440 / 1440 | 50.85 / 51.58 | 19 / 21 | 1992.49 / 1677.35 | 0 / 0 |
| A | 4 | 9.37 / 9.07 | -3.26% | 16.68 / 16.69 | 20.67 / 20.87 | 0 / 2 | 1440 / 1440 | 57.62 / 57.68 | 8 / 10 | 597.55 / 613.22 | 0 / 0 |
| B | 2 | 7.37 / 7.18 | -2.59% | 16.69 / 16.68 | 28.40 / 26.59 | 5 / 5 | 1440 / 1440 | 52.79 / 53.47 | 29 / 19 | 1272.67 / 1126.68 | 0 / 0 |
| B | 4 | 7.29 / 7.16 | -1.76% | 16.69 / 16.68 | 24.48 / 24.61 | 3 / 4 | 1440 / 1440 | 56.13 / 56.61 | 13 / 11 | 581.51 / 491.46 | 0.29 / 0 |
| C | 2 | 5.31 / 5.21 | -1.78% | 16.69 / 16.69 | 35.96 / 37.45 | 53 / 76 | 720 / 720 | 28.54 / 28.68 | 13 / 12 | 1113.98 / 969.51 | 0 / 0 |
| C | 4 | 5.33 / 5.28 | -0.79% | 16.69 / 16.69 | 28.30 / 28.56 | 3 / 4 | 720 / 720 | 29.48 / 29.54 | 6 / 9 | 482.90 / 435.66 | 0 / 0 |
| E | 2 | 10.65 / 10.35 | -2.86% | 16.75 / 16.75 | 29.96 / 29.27 | 5 / 4 | 720 / 720 | 26.18 / 27.54 | 23 / 19 | 2940.95 / 2255.67 | 12.92 / 25.32 |
| E | 4 | 10.61 / 10.41 | -1.93% | 16.69 / 16.68 | 27.78 / 27.72 | 2 / 1 | 720 / 720 | 28.62 / 28.88 | 13 / 5 | 1154.54 / 994.68 | 0 / 0 |

### Phase 5P direct browser host

| Scene | Cores | CPU | Change | Wall | P99 | Slow | Fresh | New/s | Drops | Warmup gap | Play gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 15.39 / 14.45 | -6.09% | 18.97 / 18.46 | 30.55 / 29.80 | 5 / 9 | 1434 / 1428 | 43.21 / 45.31 | 43 / 54 | 1690.67 / 1650.67 | 0 / 0 |
| D 1 | 4 | 14.94 / 14.51 | -2.94% | 16.68 / 16.68 | 19.14 / 19.59 | 0 / 0 | 1440 / 1440 | 53.31 / 54.91 | 56 / 33 | 989.33 / 957.33 | 0 / 0 |
| D 2 | 2 | 14.83 / 14.54 | -1.97% | 18.80 / 18.38 | 31.39 / 30.87 | 8 / 4 | 1433 / 1436 | 43.52 / 44.72 | 54 / 75 | 1930.67 / 1621.33 | 0 / 0 |
| D 2 | 4 | 14.90 / 14.32 | -3.83% | 16.68 / 16.68 | 19.94 / 18.96 | 0 / 0 | 1440 / 1440 | 53.72 / 54.45 | 49 / 48 | 1053.33 / 946.67 | 0 / 0 |
| A | 2 | 9.29 / 9.04 | -2.72% | 16.68 / 16.68 | 24.77 / 24.46 | 0 / 0 | 1440 / 1440 | 49.97 / 51.28 | 65 / 65 | 1245.33 / 1149.33 | 0 / 0 |
| A | 4 | 9.27 / 9.07 | -2.17% | 16.68 / 16.68 | 20.75 / 20.19 | 0 / 0 | 1440 / 1440 | 57.46 / 57.77 | 20 / 24 | 690.67 / 648.00 | 0 / 0 |
| B | 2 | 7.27 / 7.24 | -0.42% | 16.68 / 16.67 | 25.18 / 27.63 | 5 / 5 | 1440 / 1440 | 52.77 / 52.84 | 75 / 74 | 944.00 / 794.67 | 0 / 0 |
| B | 4 | 7.19 / 7.14 | -0.79% | 16.68 / 16.68 | 22.97 / 23.86 | 3 / 3 | 1440 / 1440 | 56.29 / 55.86 | 41 / 61 | 616.00 / 520.00 | 0 / 0 |
| C | 2 | 5.33 / 5.19 | -2.58% | 16.68 / 16.68 | 36.16 / 35.39 | 63 / 46 | 720 / 720 | 28.64 / 28.94 | 41 / 33 | 840.00 / 829.33 | 0 / 0 |
| C | 4 | 5.34 / 5.31 | -0.50% | 16.68 / 16.68 | 28.20 / 28.52 | 1 / 1 | 720 / 720 | 29.56 / 29.56 | 60 / 54 | 530.67 / 534.67 | 0 / 0 |
| E | 2 | 10.67 / 10.33 | -3.13% | 16.74 / 16.71 | 29.00 / 27.78 | 4 / 3 | 720 / 720 | 28.12 / 28.74 | 33 / 43 | 696.00 / 549.33 | 0 / 0 |
| E | 4 | 10.68 / 10.35 | -3.03% | 16.68 / 16.68 | 28.32 / 27.48 | 1 / 1 | 720 / 720 | 29.63 / 29.71 | 22 / 18 | 306.67 / 266.67 | 0 / 0 |

### Indirect dispatch

A mode 30 [cache hit](emulatorjs/patches/CachedInterpreter.cpp.patch) can now return without
reserving a stack frame for allocation or full lookup. Live state
checks remain. The outer Wasm call is still indirect. The timings
include bounded continuation and direct fragment entry, so they cannot
isolate the cache change. The linked helper grew from 1,235 to 1,488
bytes. The two separate D diagnostics counted the following successful
chain transfers. A hit is a success that bypassed the slow resolver.

| Cores | Total | Hits | Slow | Hit rate | Second escapes / additional calls |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2 | 320,627,300 | 319,984,116 | 643,184 | 99.80% | 4,257,274 / 23,825,710 |
| 4 | 320,108,487 | 319,461,691 | 646,796 | 99.80% | 4,278,941 / 23,743,724 |

Across the two narrow D passes, the worker averaged 18.89 / 18.69 ms
with 17 / 15 repeats in 2,880 fields. Direct averaged 18.88 / 18.43 ms
with 13 / 16 repeats. All other normal-audio pairs reached the fresh
picture target. The block cache miss handler consumed at most 0.28%
of elapsed time on D. B had the largest median share at 1.40%. These
figures exclude subsequent asynchronous compilation and execution.

### Waiting for the software FIFO

The separate [mode 29 replay](test/guest-handoff.h) offered the video
thread time to retire a fixed backlog eight guest half-lines before VI.
The baseline observed the queue without waiting. The treatment allowed
250 µs in requests up to 50 µs. We reversed the order in the second
and third two-core pairs.

| D pass | Cores | Repeats, control / wait | Wall ms per field, control / wait |
| --- | ---: | ---: | ---: |
| 1 | 2 | 7 / 1 | 18.983 / 19.601 |
| 2 | 2 | 4 / 2 | 19.084 / 19.315 |
| 3 | 2 | 6 / 3 | 19.104 / 19.534 |
| 4 | 2 | 5 / 2 | 19.059 / 19.386 |
| 1 | 4 | 0 / 0 | 16.684 / 16.686 |

On two cores repeats fell from 22 to 8 in 5,760 fields per arm.
Slow fields rose from 22 to 26. In 25 attempted waits, 16 advanced
the FIFO, 12 timed out and 13 were interrupted. None reached the
target by VI. Requests totaled 2.16 ms, with 14.31 ms elapsed and a
1.78 ms maximum wait. The observed wall penalty across the runs was
much larger than the waits themselves. The set of eligible intervals
also changed from 39 to 25. No four-core interval qualified. This is
evidence about software queue progress only. It cannot establish GPU
completion or explain the full difference in elapsed time.

### Worker audio after restore

The 12 extra guarded RFI launches pair **normal / low-water** refill
with their existing controls. Boosts counts larger pulls in the
treatment. First is the delay from reset to the first packet. Startup
is all uncovered time from reset to field zero. Gameplay and Longest
are total and maximum gameplay gaps. Lead P95 measures how far ahead
the worker scheduled buffers. Wall is per field. Times are ms. Missed
counts pictures below target.

| Scene | Cores | Boosts | First | Startup | Gameplay | Longest | Lead P95 | Wall | Missed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 96 | 0.00 / 0.00 | 4410.49 / 4226.68 | 0.00 / 1.31 | 0.00 / 1.31 | 43.32 / 43.32 | 18.97 / 18.91 | 6 / 9 |
| D 1 | 4 | 30 | 10.67 / 0.00 | 1442.90 / 1478.82 | 0.00 / 0.00 | 0.00 / 0.00 | 42.59 / 44.19 | 16.69 / 16.69 | 0 / 0 |
| D 2 | 2 | 102 | 0.00 / 0.00 | 4328.42 / 4177.63 | 10.09 / 18.58 | 10.09 / 16.62 | 43.39 / 43.54 | 18.81 / 18.61 | 11 / 10 |
| D 2 | 4 | 36 | 0.00 / 0.00 | 1475.48 / 1404.95 | 0.00 / 0.00 | 0.00 / 0.00 | 43.17 / 42.81 | 16.68 / 16.69 | 0 / 0 |
| A | 2 | 56 | 0.00 / 10.67 | 1901.79 / 1694.55 | 0.00 / 0.00 | 0.00 / 0.00 | 43.10 / 43.17 | 16.67 / 16.68 | 0 / 0 |
| A | 4 | 10 | 0.00 / 0.00 | 550.02 / 585.00 | 0.00 / 0.00 | 0.00 / 0.00 | 43.25 / 42.23 | 16.68 / 16.68 | 0 / 0 |
| B | 2 | 34 | 10.67 / 0.00 | 1203.23 / 1274.27 | 0.00 / 0.00 | 0.00 / 0.00 | 44.12 / 44.41 | 16.69 / 16.69 | 0 / 0 |
| B | 4 | 9 | 0.00 / 0.00 | 523.54 / 529.05 | 0.29 / 0.00 | 0.29 / 0.00 | 42.38 / 43.10 | 16.69 / 16.68 | 0 / 0 |
| C | 2 | 12 | 0.00 / 0.00 | 1036.70 / 1043.74 | 0.00 / 0.00 | 0.00 / 0.00 | 42.45 / 42.59 | 16.69 / 16.68 | 0 / 0 |
| C | 4 | 1 | 0.00 / 0.00 | 423.98 / 440.45 | 0.00 / 0.00 | 0.00 / 0.00 | 42.52 / 41.07 | 16.69 / 16.69 | 0 / 0 |
| E | 2 | 46 | 0.00 / 0.00 | 2871.66 / 2733.21 | 12.92 / 31.06 | 12.92 / 16.33 | 43.39 / 44.19 | 16.75 / 16.74 | 0 / 0 |
| E | 4 | 4 | 0.00 / 0.00 | 1096.85 / 1074.72 | 0.00 / 0.00 | 0.00 / 0.00 | 43.17 / 42.59 | 16.69 / 16.69 | 0 / 0 |

Across the six two-core comparisons, low-water refill reduced startup
gaps from 15.75 s to 15.15 s in total. Gameplay gaps grew from 23.01
to 50.95 ms, with two versus five gaps over 1 ms. Four-core startup
totals differed by less than 1 ms. Neither arm had a four-core gameplay
gap over 1 ms.

Eight further worker replays used normal audio. The paired entries below
show **late / early** native profiling. First gap is the first uncovered
interval of at least 50 ms. Profile overlap counts time in a synchronous
native profiling call during that interval. Empty ticks count scheduler
callbacks with an empty queue. Times are ms.

| Scene | Cores | First gap | Profile overlap | Empty ticks | Startup |
| --- | ---: | ---: | ---: | ---: | ---: |
| D | 2 | 2151.84 / 1575.84 | 2151.84 / 0 | 0 / 63 | 5094.53 / 4373.70 |
| D | 4 | 989.17 / 903.84 | 0 / 0 | 40 / 36 | 1520.83 / 1425.34 |
| E | 2 | 743.84 / 477.17 | 714.67 / 0 | 1 / 19 | 3154.21 / 2566.17 |
| E | 4 | 423.84 / 348.23 | 423.84 / 0 | 0 / 13 | 1348.14 / 1167.60 |

Starting counters before restore avoids blocking the browser thread
on the first worker tick. In all four early runs the first gap still
had zero OpenAL offset polls and zero buffer submissions despite
scheduler callbacks. The producer can still run out of work to submit.

### Can the worker supply audio while waiting?

A dedicated [service probe](test/desktop/README.md#diagnose-worker-audio-during-admission-waits)
at `4dd0106` ran eight more launches on the same saves and masks. Each
pair shows **observe / allow one early packet**. Delayed counts admissions
with at least two pending polls among the first 300. Peak is the longest
wait in ms. The next two columns count new input windows published
during that wait. Startup and gameplay are uncovered schedule time in ms.

| Scene | Cores | Delayed | Peak | DMA | Stream | Startup | Gameplay |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D | 2 | 207 / 205 | 1625 / 1528 | 4 / 4 | 6 / 7 | 4485.59 / 4141.50 | 0 / 9.58 |
| D | 4 | 81 / 82 | 984 / 980 | 4 / 4 | 7 / 7 | 1494.86 / 1468.44 | 0 / 0 |
| E | 2 | 76 / 73 | 1234 / 1130 | 4 / 4 | 7 / 6 | 2929.27 / 2648.89 | 23.37 / 37.73 |
| E | 4 | 43 / 39 | 657 / 717 | 4 / 5 | 6 / 6 | 1094.31 / 1127.11 | 0 / 4.50 |

None of 806 delayed admissions had eligible fresh windows on both
queues at a sampled opportunity. **No packet was advanced.** Differences
between arms therefore cannot be credited to early delivery. The
conservative test excludes the newest publication, pre-restore overlap
and previously read windows. It cannot describe samples already inside
the interpolator. The longest wait occurred at zero-based admission 2
on D and 3 on E in every pair. Profile those admissions before increasing
the refill size or relaxing the freshness rule.

## Phase 5O dispatch and refill

**Keep both experiments opt-in.** Direct fragment entry with bounded
continuation used less CPU in 19 of 24 pairs. The median paired change
was −0.80%. In the two-core stress scene the EmulatorJS worker gained
only 0.01 ms per field and repeated more pictures on both passes. Larger
audio pulls left the same number of gameplay gaps over 1 ms and did
little for the larger gaps after restore. The
[ROMD player](https://github.com/MoonlarkStudios/romd/pull/278) retains
its normal compiler and refill policy. It now waits for the presentation
worker to acknowledge its queue reset before restoring listener gain.

### Phase 5O method

The [host suite](test/desktop/README.md#compare-direct-and-emulatorjs-region-playback)
ran the same five checkpoints, input, guest clock and Rust planning
policy on hardware WebGPU in Chromium 145 on Linux. Each launch used
300 warmup and 1,440 measured fields, with affinity to two or four
physical cores (`2-3` or `2-5`). The last ten launches repeated scene D
in reverse order. Other scenes have a single pair per configuration.
The timed build used revision `c5cc8a1`.
All 60 reports passed and offline validation reproduced the same output.
These are short samples on one machine under variable load.

The first two tables compare **guarded RFI / bounded continuation**
on normal audio (48 launches). They use the [Phase 5N units](#phase-5n-method).
CPU and wall are ms per field. Change uses unrounded CPU time. P99
is elapsed ms and slow counts fields over 33.37 ms. Fresh targets
1,440 guest pictures for A, B and D and 720 for C and E. New canvas
submissions per second and presenter drops include warmup. Gap columns
are total uncovered audio ms before and during measurement. The worker
observes the OpenAL schedule and the direct host counts unfilled worklet
frames. All 48 gameplay windows had signal. Maximum absolute audio clock
drift was 7.12 ms. These measures cannot verify display or speaker output.

### Phase 5O EmulatorJS worker

| Scene | Cores | CPU | Change | Wall | P99 | Slow | Fresh | New/s | Drops | Warmup gap | Play gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 14.78 / 14.77 | -0.11% | 18.83 / 18.64 | 31.27 / 31.09 | 9 / 4 | 1433 / 1429 | 42.31 / 43.65 | 43 / 50 | 4913.92 / 4153.25 | 14.08 / 3.27 |
| D 1 | 4 | 14.70 / 14.31 | -2.68% | 16.68 / 16.69 | 19.35 / 19.50 | 0 / 2 | 1440 / 1440 | 54.01 / 54.62 | 6 / 8 | 1789.53 / 1612.77 | 0 / 0 |
| D 2 | 2 | 14.83 / 15.21 | +2.56% | 18.84 / 19.01 | 30.74 / 31.33 | 3 / 9 | 1436 / 1430 | 43.26 / 43.03 | 46 / 36 | 4477.68 / 4207.89 | 8.05 / 13.50 |
| D 2 | 4 | 14.67 / 14.65 | -0.16% | 16.68 / 16.69 | 19.57 / 19.36 | 1 / 3 | 1440 / 1440 | 54.27 / 54.82 | 8 / 7 | 1505.16 / 1409.16 | 0 / 0 |
| A | 2 | 9.40 / 9.15 | -2.69% | 16.67 / 16.68 | 24.93 / 25.32 | 0 / 1 | 1440 / 1440 | 50.79 / 51.45 | 21 / 18 | 2062.44 / 2019.99 | 0 / 0 |
| A | 4 | 9.25 / 9.10 | -1.56% | 16.69 / 16.69 | 21.18 / 20.55 | 0 / 1 | 1440 / 1440 | 57.21 / 57.43 | 10 / 7 | 774.68 / 732.15 | 0 / 0 |
| B | 2 | 7.32 / 7.35 | +0.32% | 16.69 / 16.68 | 27.87 / 26.52 | 7 / 4 | 1440 / 1440 | 52.99 / 52.78 | 20 / 19 | 1371.65 / 1344.22 | 0 / 0 |
| B | 4 | 7.31 / 7.26 | -0.61% | 16.69 / 16.68 | 23.68 / 23.77 | 3 / 3 | 1440 / 1440 | 56.96 / 56.74 | 13 / 10 | 556.77 / 574.33 | 0 / 0 |
| C | 2 | 5.27 / 5.22 | -0.82% | 16.68 / 16.68 | 36.42 / 34.78 | 69 / 38 | 720 / 720 | 28.40 / 28.46 | 15 / 18 | 1178.70 / 1052.44 | 0 / 0 |
| C | 4 | 5.36 / 5.49 | +2.47% | 16.68 / 16.69 | 28.46 / 28.65 | 1 / 1 | 720 / 720 | 29.47 / 29.51 | 6 / 8 | 534.64 / 482.10 | 0 / 0 |
| E | 2 | 10.66 / 10.42 | -2.22% | 16.76 / 16.75 | 29.41 / 29.49 | 5 / 6 | 720 / 720 | 26.24 / 26.71 | 16 / 24 | 2929.41 / 2497.02 | 30.26 / 41.51 |
| E | 4 | 10.71 / 10.51 | -1.84% | 16.68 / 16.69 | 27.95 / 27.85 | 3 / 4 | 720 / 720 | 28.67 / 28.79 | 17 / 12 | 1121.67 / 1031.55 | 0 / 0.29 |

### Phase 5O Direct browser host

| Scene | Cores | CPU | Change | Wall | P99 | Slow | Fresh | New/s | Drops | Warmup gap | Play gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 15.09 / 14.56 | -3.53% | 19.04 / 18.46 | 30.71 / 30.41 | 5 / 5 | 1432 / 1431 | 43.18 / 45.12 | 42 / 48 | 1840.00 / 1576.00 | 0 / 0 |
| D 1 | 4 | 14.73 / 14.52 | -1.43% | 16.68 / 16.68 | 19.17 / 19.31 | 0 / 0 | 1440 / 1440 | 54.17 / 53.95 | 38 / 55 | 1000.00 / 904.00 | 0 / 0 |
| D 2 | 2 | 14.78 / 14.48 | -2.04% | 18.48 / 18.37 | 31.92 / 29.72 | 8 / 5 | 1433 / 1431 | 44.17 / 45.37 | 48 / 57 | 1781.33 / 1586.67 | 0 / 0 |
| D 2 | 4 | 14.96 / 14.67 | -1.91% | 16.68 / 16.68 | 19.44 / 19.31 | 0 / 0 | 1440 / 1440 | 54.23 / 54.17 | 30 / 51 | 1010.67 / 989.33 | 0 / 0 |
| A | 2 | 9.27 / 9.12 | -1.58% | 16.68 / 16.68 | 24.30 / 25.07 | 0 / 1 | 1440 / 1440 | 49.73 / 50.81 | 82 / 60 | 1192.00 / 1106.67 | 0 / 0 |
| A | 4 | 9.22 / 9.05 | -1.82% | 16.68 / 16.68 | 20.57 / 20.37 | 0 / 0 | 1440 / 1440 | 57.56 / 57.80 | 21 / 22 | 658.67 / 669.33 | 0 / 0 |
| B | 2 | 7.35 / 7.46 | +1.57% | 16.68 / 16.68 | 27.24 / 26.79 | 3 / 7 | 1440 / 1440 | 52.49 / 52.70 | 53 / 87 | 941.33 / 786.67 | 0 / 0 |
| B | 4 | 7.30 / 7.24 | -0.78% | 16.68 / 16.68 | 23.93 / 24.18 | 3 / 3 | 1440 / 1440 | 55.66 / 56.69 | 43 / 31 | 616.00 / 530.67 | 0 / 0 |
| C | 2 | 5.24 / 5.22 | -0.44% | 16.69 / 16.68 | 35.50 / 36.57 | 56 / 65 | 720 / 720 | 28.66 / 28.75 | 61 / 64 | 840.00 / 850.67 | 0 / 0 |
| C | 4 | 5.35 / 5.32 | -0.50% | 16.68 / 16.68 | 28.49 / 28.32 | 2 / 1 | 720 / 720 | 29.62 / 29.53 | 47 / 64 | 541.33 / 530.67 | 0 / 0 |
| E | 2 | 10.57 / 10.49 | -0.73% | 16.75 / 16.73 | 29.46 / 28.92 | 6 / 3 | 720 / 720 | 27.50 / 29.04 | 38 / 36 | 1205.33 / 453.33 | 0 / 0 |
| E | 4 | 10.59 / 10.67 | +0.75% | 16.68 / 16.68 | 28.34 / 27.88 | 0 / 1 | 720 / 720 | 29.74 / 29.67 | 10 / 12 | 256.00 / 277.33 | 0 / 0 |

### Wasm dispatch

The [initial call](test/guest-continuation.h) can skip the module's
PC lookup and tail call by using a verified fragment handle. Its cache
costs 32 KiB. The outer indirect call remains. This comparison measures
the combined continuation path. It does not isolate the new entry from
the previous continuation build.

Across both two-core D passes, repeats rose from 11 to 21 on the worker
and 15 to 18 on direct, out of 2,880 fields per arm. Mean elapsed time
was 18.84 / 18.83 ms on the worker and 18.76 / 18.42 ms on direct. All
four-core runs and all other scenes met their guest picture targets.
On two cores scene C still had 38–69 slow fields per run across hosts.
Scene D spent 3.70–4.05 ms per field off CPU on two cores and 1.73–2.38
on four. This includes intentional waits. Its block cache miss handler
occupied at most 0.25% of elapsed gameplay time. B had the largest
median share at 1.38%. Those shares exclude subsequent asynchronous
compilation and execution of compiled code.

Two separate direct mode 30 runs of D confirmed that all initial calls
selected a fragment. About 18% of the additional calls escaped again.
Refusals return to ordinary dispatch.

| Cores | Initial fragment calls | Initial refusals | First escapes | Additional calls | Second escapes | Second refusals |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 45,367,251 | 10,559 | 23,838,170 | 23,832,959 | 4,257,092 | 556 |
| 4 | 45,163,275 | 10,580 | 23,746,999 | 23,743,614 | 4,278,944 | 549 |

### Low-water audio refill

Each guarded RFI worker control above has one adjacent low-water
replay (12 additional launches). Pair order alternates across core
counts and reverses on the second D pass. With less than a field
queued the [candidate](emulatorjs/platform/pacing.h) targets two
fields in whole packets, within existing limits.

Values are **normal / low water** in ms except for counts. Boosts count
the candidate's larger pulls from reset onward. First is the time from
reset to the start of the first new scheduled packet. Startup totals
uncovered time from reset through warmup. Gameplay and longest cover
only the measured fields. Lead P95 is the 95th percentile of time
between scheduling a buffer and its planned start during gameplay.
Device latency is outside this measurement. Wall is per field and
missed counts missing guest pictures relative to the expected cadence.

| Scene | Cores | Boosts | First | Startup | Gameplay | Longest | Lead P95 | Wall | Missed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 93 | 0.00 / 0.00 | 4811.46 / 4684.92 | 14.08 / 8.13 | 11.10 / 5.15 | 43.54 / 43.39 | 18.83 / 18.90 | 7 / 11 |
| D 1 | 4 | 32 | 0.00 / 10.67 | 1726.69 / 1476.03 | 0.00 / 0.00 | 0.00 / 0.00 | 41.43 / 43.43 | 16.68 / 16.68 | 0 / 0 |
| D 2 | 2 | 96 | 0.00 / 0.00 | 4399.31 / 4865.96 | 8.05 / 2.25 | 8.05 / 2.25 | 43.46 / 43.39 | 18.84 / 18.85 | 4 / 6 |
| D 2 | 4 | 35 | 0.00 / 0.00 | 1448.13 / 1679.96 | 0.00 / 0.00 | 0.00 / 0.00 | 41.94 / 41.00 | 16.68 / 16.68 | 0 / 0 |
| A | 2 | 54 | 10.67 / 0.00 | 1972.83 / 1901.21 | 0.00 / 0.00 | 0.00 / 0.00 | 42.38 / 43.54 | 16.67 / 16.67 | 0 / 0 |
| A | 4 | 9 | 0.00 / 0.00 | 722.58 / 678.97 | 0.00 / 0.00 | 0.00 / 0.00 | 42.88 / 42.23 | 16.69 / 16.68 | 0 / 0 |
| B | 2 | 22 | 10.67 / 10.67 | 1260.48 / 1500.81 | 0.00 / 0.00 | 0.00 / 0.00 | 43.76 / 43.32 | 16.69 / 16.69 | 0 / 0 |
| B | 4 | 4 | 0.00 / 0.00 | 498.79 / 581.15 | 0.00 / 0.00 | 0.00 / 0.00 | 41.94 / 40.93 | 16.69 / 16.68 | 0 / 0 |
| C | 2 | 16 | 0.00 / 10.67 | 1108.17 / 1075.59 | 0.00 / 0.00 | 0.00 / 0.00 | 43.10 / 42.96 | 16.68 / 16.69 | 0 / 0 |
| C | 4 | 1 | 10.67 / 10.67 | 478.55 / 475.86 | 0.00 / 0.00 | 0.00 / 0.00 | 41.36 / 41.36 | 16.68 / 16.68 | 0 / 0 |
| E | 2 | 38 | 0.00 / 0.00 | 2849.45 / 2979.34 | 30.26 / 31.20 | 21.48 / 25.40 | 43.10 / 43.61 | 16.76 / 16.76 | 0 / 0 |
| E | 4 | 7 | 0.00 / 0.00 | 1070.66 / 1163.97 | 0.00 / 0.00 | 0.00 / 0.00 | 43.83 / 43.32 | 16.68 / 16.70 | 0 / 0 |

The candidate increased pulls 319 times on two cores and 88 on four.
On two cores the gameplay gap total fell from 52.39 to 41.58 ms, with
five gaps over 1 ms under each policy. D improved in both passes but E's
longest gap grew from 21.48 to 25.40 ms. Neither policy had a gameplay
gap on four cores. Median P95 lead was 43.28 / 43.39 ms on two cores and
41.94 / 41.80 ms on four.

Every first packet started within 10.67 ms on the audio clock, yet
startup coverage improved in only six of twelve pairs. Total startup
gaps across six trials reached 16.40 / 17.01 s on two cores and
5.95 / 6.06 s on four. Trace the producer and scheduling thread at
the first sustained interruption after reset before raising the target.

### Retrace and the software FIFO

In five separate direct mode 29 runs of D, the two-core passes had
2, 6, 2 and 7 repeated pictures. All 17 retained the same framebuffer
base with no intervening write. None had a tagged post-copy token
acknowledgement before the video interrupt (VI) or a marker queued
or latched at VI. Of 5,743 fresh fields, 5,733 had an acknowledgement
before VI. The four-core control had one before VI on all 1,440 fresh
fields. A tag follows the first interrupt-bearing token request after
one or more copies and can coalesce with other requests.

A second set of five runs on `00c6c17` used the
[paired FIFO diagnostic](ARCHITECTURE.md#repeated-pictures). It samples
the software queue eight guest half-lines before the predicted interrupt
and again at VI. It flagged a field if it had pending bytes, no tagged
acknowledgement since the last output and no queued or latched marker.
The two-core passes repeated 4, 7, 2 and 0 pictures. The four-core
control had no repeats or flagged fields.

| Two-core outcome | Fields | Flagged early | Copy queued at both samples in flagged fields | Token queued at both in flagged fields |
| --- | ---: | ---: | ---: | ---: |
| Fresh | 5,747 | 9 | 0 | 8 |
| Repeated | 13 | 12 | 9 | 11 |

For held bases the next changed target is a hypothesis about the missed
picture. Twelve repeats had a change on the next field. Nine of those
copies were provably queued at both samples under the continuous FIFO
assumption. Three were too close to the decoding boundary to classify.
One more repeat had no change on the next field. All 5,743 matched
fresh copies had retired by the early sample. The four other fresh
fields opened their respective measurement windows.

The trace counts fields, so consecutive observations can reference the
same work. Rewriting FIFO registers can invalidate inferred chunk
identities. These observations locate a potential delay in Dolphin's
software queue and cannot establish guest intent or WebGPU completion.
Only the early flag is available prospectively. It also flagged nine
fresh fields. Keep timing unchanged and measure queue progress and
the cost of yielding on those fields before testing a bounded wait.

## Phase 5N gameplay and audio

**Keep continuation experimental.** The comparison uses **guarded RFI /
bounded continuation** throughout. The candidate used less CPU time
in 10 of 24 pairs. The median paired change was +0.04%. Every
four-core replay reached its guest picture target. Only scene D missed
on two cores. The results come from one machine under variable load.
They do not establish desktop parity.

### What changed during play

Across both two-core D passes, the EmulatorJS worker averaged 19.11 /
18.80 ms per field. Slow fields fell from 25 to 15 but repeated pictures
rose from 11 to 15 per 2,880 fields. The direct host averaged 18.36 /
18.65 ms and repeats fell from 29 to 15. In scene C both hosts met the
half-rate picture target in every replay, yet the two-core worker had
82 / 86 slow fields. Pacing and guest buffer changes need separate checks.

The worker had uncovered audio during **8 of 12** two-core gameplay
windows (183.95 ms total, 29.46 ms longest gap) and **1 of 12** four-core
windows (11.76 ms total, 6.46 ms longest gap). Direct had one uncovered
window on two cores (14.63 ms) and none on four. Every window had
non-silent buffers. Maximum clock drift was 11 ms.

The largest gaps came earlier. On two-core D the worker had 4.85–4.99 s
uncovered during restore and warmup, then 4.21–29.61 ms over gameplay.
The ROMD player now holds the OpenAL listener at zero through a pending
restore and returns it to the saved level on the new presentation epoch.
That prevents boot audio leaking into a restore while the hold is active.
It does not fill scheduling gaps. Prioritize the first post-restore
refill and measure the gap to the first covered buffer before increasing
gameplay latency.

### Compiler costs

The two stages are timed separately. Prep is the median elapsed time
from starting a region session to readiness, including planning, waits
and submission before restore. MB is the plan's accounting size in
decimal megabytes. It does not measure resident memory. JIT calls and
ms are medians over the measured fields of a replay. They cover the
elapsed time inside the CPU thread's block cache miss handler, including
analysis, emission and synchronous setup or posting asynchronous work.
Share is that duration divided by elapsed gameplay time per run. It
excludes later work on other threads and the cost of executing compiled
code. Each scene pools both compiler settings and CPU allocations.

| Scene | Runs | Entries | MB | Worker prep s | Direct prep s | JIT calls | JIT ms | Median share | Max share |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 8 | 149759 | 144.3 | 5.47 | 5.73 | 310 | 32.2 | 0.13% | 0.19% |
| B | 8 | 220955 | 159.9 | 6.70 | 8.13 | 39894 | 472.9 | 1.96% | 2.67% |
| C | 8 | 102859 | 85.1 | 3.34 | 5.00 | 130 | 13.2 | 0.05% | 0.11% |
| D | 16 | 193144 | 190.8 | 7.30 | 11.31 | 490 | 43.1 | 0.17% | 0.25% |
| E | 8 | 165589 | 142.0 | 5.51 | 7.75 | 1445 | 77.5 | 0.32% | 0.41% |

Scene B had by far the most on-demand compilation. Even there, the cost
was at most 2.67% of elapsed play. For D, the corresponding maximum was
0.25%. The direct host spent 3.55–3.89 ms per field off CPU on two cores
in D. That includes normal pacing and any scheduler delays. Reducing
block compilation alone cannot close this gap.

For four-core B, the main suite showed +34.7% CPU in the worker and
+19.2% in direct with continuation.
We then repeated just these four trials in reverse order, using the same
build and input digests. CPU changed from 7.47 to 7.40 ms per field
in the worker (−0.9%) and from 7.20 to 7.39 in direct (+2.6%). All four
follow-ups produced 1,440 fresh pictures with no uncovered gameplay
audio. The initial slowdown did not reproduce. The follow-ups are
excluded from the primary comparison.

### Checked returns

Both builds omit the standalone invocation wrapper in their symbol maps.
The linked mode 30 worker Wasm grew by 369 bytes. Separate mode 30 runs of D
retained the same single extra lookup and CPU, budget, epoch and entry
guards. Counts below are excluded from the timed suite.

| Cores | Outer escapes | Second calls | Second escapes | Second entry refused |
| --- | ---: | ---: | ---: | ---: |
| 2 | 23,782,925 | 23,777,904 | 4,266,587 | 531 |
| 4 | 23,746,986 | 23,743,712 | 4,278,826 | 540 |

Almost every escape still paid for a new lookup and a Wasm call. About
18% of those calls escaped again. Measure lookup and indirect-call cost
before spending more time on a deeper chain.

### What the guest selected

Five separate mode 29 runs on the direct host traced scene D with the
[VI and pixel engine probes](ARCHITECTURE.md#repeated-pictures). Two-core
passes saw 6, 6, 3 and 5 repeats. The four-core control saw none. Every
interval had one VI interrupt edge. Writes count 16-bit writes to either
half of the left framebuffer registers, including rewrites.

| Cores | Outcome | Fields | Writes after VI | No writes | Token edges before VI only | On both sides | No token edge |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | Fresh | 5,740 | 22,960 | 0 | 4,310 | 1,430 | 0 |
| 2 | Repeat | 20 | 0 | 20 | 17 | 2 | 1 |
| 4 | Fresh | 1,440 | 5,760 | 0 | 1,434 | 6 | 0 |

Every fresh interval had a register write after VI. Every repeated
interval retained the same target without a write. None of the 20
repeats had a copy to the selected base between swaps. The next output
used a different base in 19 cases. That base had already received a
copy by the swap in 10 cases, and the copy was queued in nine. The
remaining case was followed by another repeat.

There were no draw-finish deliveries or masked token deliveries in
either allocation. Nineteen repeats had a token interrupt before VI.
Token edges straddled VI in 24.9% of fresh two-core fields and 0.4% of
fresh four-core fields. The trace cannot establish hardware completion
or explain why the guest chose to flip. Keep the selected
buffer and presentation policy intact. The next useful trace would join
the token the guest awaits to its acknowledgement and the guest's
decision to queue a new buffer before the retrace callback.

### Phase 5N method

The [matched runner](test/desktop/README.md#compare-direct-and-emulatorjs-region-playback)
used the same five checkpoints, controller replay and Rust planning policy
as Phase 5M. The two hosts used direct WebGPU in hardware Chromium on
Linux, with affinity masks `2-3` and `2-5`. Each launch had 300 warmup
fields and 1,440 measured fields. The last eight launches reversed the
order of the first eight for D. The other scenes have one pair per host
and core allocation. An interrupted attempt ended after 20 launches. In
another attempt the OS suspended for 38 minutes during launch 19 and the
audio clock check rejected the trial. Both attempts were discarded in
full. We inhibited sleep for the duration of a fresh suite and kept all
48 launches. Offline validation reproduced the live comparison byte for
byte.

Both hosts used the experimental compiler harness. The
[ROMD demo](https://github.com/MoonlarkStudios/romd/pull/278)
kept its regular compiler. The continuation build inlines the checked
entry helper and skips a profiling lookup when counters are off. There
is no separate timing arm with the old out-of-line helper.

- CPU and wall are emulation-thread CPU time and elapsed time in ms per
  field. Change uses unrounded CPU values. P99 is elapsed field time in
  ms at the 99th percentile. Slow counts fields over two nominal intervals
  (about 33.37 ms).
- Fresh counts distinct consecutive guest picture identities. A, B and D
  target 1,440, C and E target 720. New/s counts tagged new canvas
  submissions per second. Drops are reported by the WebGPU presenter.
  These last two measures include warmup. Neither measures physical
  display output.
- Warmup gap and play gap give **total uncovered milliseconds** from the
  restore request to the first measured field and over the 1,440 fields,
  respectively. The [audio probe](test/audio-continuity.mjs) aligns
  both windows to the same guest boundaries using browser trace marks
  and samples of the audio clock. EmulatorJS measures holes in OpenAL's
  Web Audio schedule. Direct measures unfilled worklet frames. A covered
  buffer can contain silence, and signal anywhere in an overlapping
  buffer counts as activity. Neither probe measures speaker output.

### EmulatorJS worker with audio coverage

| Scene | Cores | CPU | Change | Wall | P99 | Slow | Fresh | New/s | Drops | Warmup gap | Play gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 15.05 / 15.01 | -0.31% | 19.07 / 18.83 | 33.27 / 30.66 | 14 / 7 | 1434 / 1433 | 42.41 / 43.03 | 35 / 38 | 4876.12 / 4845.42 | 6.68 / 4.21 |
| D 1 | 4 | 14.67 / 15.59 | +6.27% | 16.69 / 17.16 | 19.94 / 27.81 | 2 / 4 | 1440 / 1440 | 53.98 / 52.80 | 12 / 14 | 1690.99 / 1769.94 | 0 / 11.76 |
| D 2 | 2 | 15.14 / 15.14 | +0.01% | 19.15 / 18.76 | 32.41 / 30.98 | 11 / 8 | 1435 / 1432 | 42.08 / 42.50 | 41 / 48 | 4990.19 / 4989.53 | 29.61 / 8.63 |
| D 2 | 4 | 14.94 / 14.94 | +0.02% | 16.68 / 16.69 | 19.36 / 19.67 | 2 / 2 | 1440 / 1440 | 53.59 / 53.97 | 12 / 9 | 1856.94 / 1824.15 | 0 / 0 |
| A | 2 | 9.51 / 9.29 | -2.35% | 16.77 / 16.68 | 26.69 / 25.60 | 3 / 1 | 1440 / 1440 | 50.58 / 50.53 | 27 / 24 | 2119.55 / 2028.41 | 0 / 0 |
| A | 4 | 9.48 / 9.52 | +0.51% | 16.69 / 16.69 | 21.21 / 21.38 | 0 / 1 | 1440 / 1440 | 56.92 / 57.25 | 9 / 10 | 844.41 / 767.78 | 0 / 0 |
| B | 2 | 11.66 / 10.28 | -11.87% | 17.62 / 16.87 | 32.65 / 31.37 | 14 / 8 | 1440 / 1440 | 45.46 / 50.30 | 94 / 75 | 3376.62 / 2132.68 | 39.98 / 29.46 |
| B | 4 | 7.41 / 9.99 | +34.72% | 16.68 / 16.68 | 24.17 / 29.35 | 3 / 7 | 1440 / 1440 | 56.21 / 56.00 | 16 / 40 | 558.15 / 677.51 | 0 / 0 |
| C | 2 | 5.28 / 5.34 | +1.23% | 16.69 / 16.69 | 37.10 / 38.08 | 82 / 86 | 720 / 720 | 28.46 / 28.43 | 15 / 18 | 1089.81 / 1071.31 | 0 / 0 |
| C | 4 | 5.37 / 5.37 | +0.06% | 16.69 / 16.69 | 28.55 / 28.60 | 2 / 3 | 720 / 720 | 29.48 / 29.49 | 7 / 4 | 493.71 / 507.79 | 0 / 0 |
| E | 2 | 11.25 / 11.01 | -2.13% | 16.75 / 16.76 | 31.77 / 31.91 | 9 / 7 | 720 / 720 | 25.78 / 25.82 | 22 / 22 | 3376.91 / 3511.73 | 34.25 / 31.13 |
| E | 4 | 10.63 / 10.77 | +1.31% | 16.68 / 16.69 | 27.80 / 27.97 | 3 / 1 | 720 / 720 | 28.54 / 29.39 | 15 / 10 | 1143.37 / 1013.55 | 0 / 0 |

### Direct browser host with audio coverage

| Scene | Cores | CPU | Change | Wall | P99 | Slow | Fresh | New/s | Drops | Warmup gap | Play gap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 14.60 / 15.12 | +3.59% | 18.40 / 18.67 | 30.63 / 31.08 | 5 / 6 | 1431 / 1434 | 44.34 / 44.17 | 53 / 44 | 1557.33 / 1725.33 | 0 / 0 |
| D 1 | 4 | 14.98 / 14.80 | -1.19% | 16.68 / 16.68 | 19.76 / 19.16 | 0 / 0 | 1440 / 1440 | 53.86 / 53.62 | 58 / 55 | 1010.67 / 1010.67 | 0 / 0 |
| D 2 | 2 | 14.42 / 14.93 | +3.53% | 18.31 / 18.62 | 30.20 / 31.45 | 4 / 7 | 1420 / 1431 | 43.99 / 43.85 | 60 / 54 | 1685.33 / 1674.67 | 0 / 0 |
| D 2 | 4 | 15.41 / 14.93 | -3.16% | 16.69 / 16.68 | 19.17 / 19.71 | 0 / 0 | 1440 / 1440 | 53.43 / 53.99 | 66 / 50 | 1010.67 / 1032.00 | 0 / 0 |
| A | 2 | 9.48 / 9.54 | +0.61% | 16.68 / 16.69 | 24.87 / 24.81 | 0 / 2 | 1440 / 1440 | 49.88 / 47.46 | 74 / 66 | 1202.67 / 1480.00 | 0 / 0 |
| A | 4 | 9.69 / 9.28 | -4.23% | 16.68 / 16.68 | 20.77 / 20.30 | 0 / 0 | 1440 / 1440 | 57.26 / 57.63 | 28 / 17 | 658.67 / 648.00 | 0 / 0 |
| B | 2 | 11.18 / 9.32 | -16.67% | 17.51 / 16.77 | 35.40 / 30.74 | 17 / 7 | 1440 / 1440 | 47.51 / 50.31 | 78 / 105 | 1432.00 / 1128.00 | 0 / 14.63 |
| B | 4 | 7.57 / 9.02 | +19.21% | 16.68 / 16.71 | 24.68 / 29.54 | 3 / 7 | 1440 / 1440 | 55.39 / 54.42 | 62 / 85 | 594.67 / 626.67 | 0 / 0 |
| C | 2 | 5.27 / 5.27 | -0.01% | 16.68 / 16.68 | 36.07 / 35.56 | 59 / 52 | 720 / 720 | 28.76 / 28.51 | 55 / 40 | 869.33 / 861.33 | 0 / 0 |
| C | 4 | 5.31 / 5.37 | +1.11% | 16.68 / 16.68 | 28.14 / 28.41 | 1 / 1 | 720 / 720 | 29.60 / 29.57 | 33 / 44 | 541.33 / 541.33 | 0 / 0 |
| E | 2 | 11.01 / 12.61 | +14.49% | 16.77 / 17.00 | 32.31 / 31.29 | 9 / 6 | 720 / 720 | 27.43 / 26.54 | 66 / 62 | 1381.33 / 1098.67 | 0 / 0 |
| E | 4 | 11.58 / 10.80 | -6.73% | 16.68 / 16.68 | 28.78 / 27.90 | 1 / 0 | 720 / 720 | 29.59 / 29.60 | 26 / 24 | 328.00 / 349.33 | 0 / 0 |

## Phase 5M matched host replays

**Keep bounded continuation experimental.** A second checked entry
handled almost every eligible return. This did not produce a consistent
timing improvement across games or hosts.

### What ran

The [paired runner](test/desktop/README.md#compare-direct-and-emulatorjs-region-playback)
launched fresh hardware Chromium processes in sequence. It used the five
Phase 5L discs and saves and Linux affinity masks `2-3` and `2-5`. Every
trial used the same Rust planning policy, compiler settings, idle
synchronization, held input and 300 warmup fields followed by 1,440
measured fields. The second stress pass reversed the first eight launches.
A separate integration pilot and diagnostic runs contributed no timings.

The direct browser host controls field admission. The other host is
EmulatorJS running the Dolphin Libretro core through the RetroArch worker.
Both used direct WebGPU presentation. The test harness supplies the
experimental compiler to both. The versioned ROMD demo package retains
its normal compiler. The comparison requires equal controller replay,
clock samples within tolerance, fused arithmetic setting, module and
entry counts, and plan byte counts for each scene across both hosts.

Each cell gives **guarded RFI / bounded continuation**. CPU is emulation
thread milliseconds per field. Wall is elapsed milliseconds per field.
P99 is the 99th percentile elapsed field time. Slow counts fields longer
than two nominal intervals, about 33.37 ms. A, B and D target 1,440
fresh XFB identities. C and E target 720. A repeated identity need not
imply unchanged pixels. The change column uses unrounded CPU time.

The final three columns use the longer browser observation window,
including warmup. New/s counts tagged new canvas submissions per second.
Drops are reported by the WebGPU presenter. Neither measures monitor
refreshes. Direct audio counts worklet underruns after the first five
seconds. Worker audio measures uncovered milliseconds on OpenAL's schedule
including startup. These metrics cannot be compared directly or used
to infer speaker output.

### Direct browser host

| Scene | Cores | CPU | Change | Wall | P99 | Slow | Fresh | New/s | Drops | Late underruns |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 14.64 / 15.02 | +2.6% | 18.50 / 18.93 | 30.43 / 31.65 | 6 / 5 | 1430 / 1437 | 44.28 / 43.51 | 51 / 46 | 0 / 0 |
| D 1 | 4 | 14.87 / 14.80 | -0.5% | 16.68 / 16.68 | 20.19 / 19.40 | 0 / 0 | 1440 / 1440 | 54.04 / 53.49 | 49 / 57 | 0 / 0 |
| D 2 | 2 | 15.03 / 14.94 | -0.6% | 18.81 / 18.62 | 32.69 / 31.19 | 11 / 5 | 1428 / 1427 | 43.20 / 43.80 | 57 / 53 | 0 / 0 |
| D 2 | 4 | 14.74 / 15.01 | +1.8% | 16.68 / 16.68 | 19.62 / 19.51 | 0 / 0 | 1440 / 1440 | 54.42 / 54.06 | 38 / 45 | 0 / 0 |
| A | 2 | 9.26 / 9.45 | +2.1% | 16.68 / 16.68 | 24.85 / 24.43 | 0 / 1 | 1440 / 1440 | 49.99 / 49.86 | 66 / 85 | 0 / 0 |
| A | 4 | 9.29 / 9.21 | -0.9% | 16.68 / 16.68 | 20.99 / 21.01 | 0 / 0 | 1440 / 1440 | 57.90 / 57.35 | 27 / 25 | 0 / 0 |
| B | 2 | 7.41 / 7.42 | +0.1% | 16.69 / 16.69 | 27.28 / 27.52 | 6 / 7 | 1440 / 1440 | 53.27 / 52.07 | 69 / 83 | 0 / 0 |
| B | 4 | 7.26 / 7.26 | +0.1% | 16.68 / 16.68 | 23.42 / 24.02 | 3 / 3 | 1440 / 1440 | 55.92 / 55.67 | 37 / 45 | 0 / 0 |
| C | 2 | 5.29 / 5.65 | +7.0% | 16.68 / 16.68 | 35.68 / 37.05 | 56 / 103 | 720 / 720 | 28.56 / 28.61 | 72 / 49 | 0 / 0 |
| C | 4 | 5.56 / 5.44 | -2.2% | 16.68 / 16.68 | 29.68 / 28.89 | 1 / 1 | 720 / 720 | 29.53 / 29.59 | 32 / 59 | 0 / 0 |
| E | 2 | 10.77 / 11.02 | +2.3% | 16.75 / 16.74 | 29.60 / 28.58 | 3 / 4 | 720 / 720 | 28.03 / 28.04 | 43 / 35 | 0 / 0 |
| E | 4 | 10.67 / 10.81 | +1.3% | 16.68 / 16.68 | 28.27 / 27.81 | 0 / 1 | 720 / 720 | 29.67 / 29.63 | 11 / 14 | 0 / 0 |

### EmulatorJS and RetroArch

| Scene | Cores | CPU | Change | Wall | P99 | Slow | Fresh | New/s | Drops | Audio gap ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 14.85 / 15.12 | +1.8% | 19.07 / 19.05 | 32.07 / 31.62 | 7 / 8 | 1434 / 1434 | 42.53 / 42.65 | 34 / 33 | 4897.67 / 4861.24 |
| D 1 | 4 | 14.98 / 14.81 | -1.1% | 16.68 / 16.68 | 20.57 / 20.02 | 1 / 1 | 1440 / 1440 | 53.88 / 53.96 | 15 / 8 | 1545.00 / 1743.02 |
| D 2 | 2 | 14.82 / 14.92 | +0.7% | 18.91 / 19.08 | 30.37 / 32.52 | 4 / 10 | 1429 / 1432 | 42.64 / 42.18 | 36 / 45 | 4938.74 / 4853.48 |
| D 2 | 4 | 15.65 / 15.20 | -2.8% | 16.69 / 16.68 | 19.92 / 19.94 | 0 / 0 | 1440 / 1440 | 53.55 / 53.98 | 16 / 11 | 1769.00 / 1707.03 |
| A | 2 | 9.36 / 9.29 | -0.8% | 16.67 / 16.70 | 25.08 / 25.14 | 1 / 2 | 1440 / 1440 | 50.86 / 50.34 | 21 / 24 | 2046.40 / 2283.76 |
| A | 4 | 9.51 / 9.33 | -1.9% | 16.68 / 16.69 | 20.52 / 20.75 | 1 / 2 | 1440 / 1440 | 57.27 / 57.31 | 10 / 5 | 712.85 / 714.74 |
| B | 2 | 7.41 / 7.45 | +0.5% | 16.68 / 16.68 | 28.03 / 28.34 | 6 / 5 | 1440 / 1440 | 52.09 / 52.31 | 24 / 22 | 1471.78 / 1546.45 |
| B | 4 | 7.48 / 7.40 | -1.1% | 16.69 / 16.69 | 24.95 / 24.91 | 5 / 3 | 1440 / 1440 | 55.85 / 56.01 | 12 / 15 | 598.71 / 504.09 |
| C | 2 | 5.44 / 5.32 | -2.1% | 16.69 / 16.68 | 37.26 / 36.39 | 87 / 77 | 720 / 720 | 28.50 / 28.52 | 8 / 23 | 1050.27 / 965.01 |
| C | 4 | 5.40 / 5.46 | +1.0% | 16.69 / 16.69 | 28.85 / 28.92 | 2 / 1 | 720 / 720 | 29.45 / 29.50 | 4 / 6 | 424.93 / 473.76 |
| E | 2 | 10.67 / 10.78 | +0.9% | 16.76 / 16.75 | 29.70 / 30.03 | 7 / 5 | 720 / 720 | 26.42 / 25.91 | 23 / 18 | 2687.71 / 3339.32 |
| E | 4 | 10.69 / 10.98 | +2.8% | 16.68 / 16.68 | 28.34 / 28.30 | 2 / 1 | 720 / 720 | 28.44 / 28.22 | 10 / 13 | 1192.20 / 1413.37 |

### Timing and presentation

All 48 reports passed the live capture checks and the offline comparison.
The continuation used less emulation-thread CPU time in 10 of 24 pairs,
including only three of twelve two-core pairs. Four-core D improved by
1.1% and 2.8% in the worker. The direct host changed direction on the
second pass. E used more CPU time in all four pairs. There is only one
pair per host and allocation for A, B, C and E. Small changes do not
establish a repeatable gain.

- Both hosts reached every scene's expected picture count on four cores.
  On D, mean field times stayed near 16.68 ms in both compiler modes.
- On two cores D averaged 18.66 / 18.77 ms in the direct host and
  18.99 / 19.07 ms in the worker. Over 2,880 fields per arm, repeats
  fell from 22 to 16 in the direct host and from 17 to 14 in the worker.
  This did not improve elapsed time. The worker had 11 / 18 slow fields.
- C produced every scheduled half-rate picture, yet two-core slow fields
  changed from 56 to 103 in the direct host and 87 to 77 in the worker.
  A mean near the nominal interval can hide uneven delivery.
- The direct host registered no worklet underruns after five seconds.
  Every worker run had at least one uncovered interval over 1 ms. On
  two-core D, total uncovered time was 4.85–4.94 seconds per run over
  the full observation window. Measure the same post-warmup interval
  on both frontends before attributing gaps to steady gameplay.

These are paced samples on one machine. Guest picture counts, tagged
submissions and elapsed fields measure different stages. The tests do
not establish parity with desktop Dolphin.

### Where the returns went

The [new entry path](ARCHITECTURE.md#bounded-continuation) tries the
actual guest PC once after an unmatched outer return. It checks the
execution budget, CPU state and pending work before the existing chain
lookup. A second escape returns to ordinary dispatch. The two diagnostic
runs below use scene D. Counts describe the first dispatch and its
optional second entry, so a second escape cannot count as a new first
escape in that same dispatch.

| Cores | First escapes | Second calls | Second escapes | Second entry refused |
| --- | ---: | ---: | ---: | ---: |
| 2 | 23,764,403 | 23,758,699 | 4,271,831 | 576 |
| 4 | 23,745,878 | 23,743,541 | 4,279,251 | 539 |

About 18% of second calls escaped again. The candidate still pays for
a live lookup and a new Wasm invocation. The linked build also kept
the common invocation helper out of line. These are costs to isolate
before increasing the continuation limit. Timing does not establish
how much each contributes.

### What repeated on two cores

The first two mode 29 passes on D caught only two repeats. We followed
up after the timed suite with four separate two-core diagnostics, using
the same control compiler. Those passes produced 4, 6, 2 and 1 repeats.
All 13 followed a CPU interval with no observed copy and repeated the
same scanout target. None had a matching copy to that target since the
previous swap.

| Outcome | Fields | Copy to current base | Other bases only | No copy between swaps |
| --- | ---: | ---: | ---: | ---: |
| Fresh | 5,747 | 1,570 | 3,374 | 803 |
| Repeat | 13 | 0 | 6 | 7 |

In all 13 cases the following field selected a different base. In six
cases a copy to that next base had already been processed by the repeat's
swap. In seven, the copy was in work submitted by the VI but processed
after the swap. In contrast, the first subsequent copy to the repeated
base was always in work submitted *later*. The two initial repeats
followed the first pattern. A separate four-core diagnostic had no
repeats. Early diagnostics overlapped development tasks and were kept
out of the timing results.

These [FIFO classifications](ARCHITECTURE.md#repeated-pictures) do not
show a queued refresh of the selected base that a longer wait could
recover. They also cannot tell us when a hardware fence completed or
why the VI selected the same buffer. Keep pacing unchanged and trace
the guest's VI register writes relative to draw-finish interrupt delivery
and the field boundary. A different buffer that becomes ready early is
not necessarily the picture the guest asked to display.

### Checks and live ROMD launch

The differential oracle matched 278 continuation, 120 unmatched-return
and 488 RFI trials with each floating-point result flag setting. The
register-only cases checked each CPU's own heap metadata and required
zero relocation sites before comparing module bytes at a common base.
All five direct binaries matched 322 block programs in each fused
arithmetic mode. The previous Phase 5L summary reproduced byte for byte.

The separate [ROMD demo](https://github.com/MoonlarkStudios/romd/pull/278)
used a local development server with PostgreSQL, worker jobs, real sign-in
and content grants. We loaded a private checkpoint once to reach gameplay,
then used the portal's Save & quit and Resume. The same save survived a
browser restart, fresh sign-in and a switch from the original ISO to the
stored RVZ. The smaller representation cut transferred bytes by 73% for
this fixture. The portal verified each representation against its own
digest while retaining the original disc identity. Both round trips
showed mapped keyboard input and non-silent scheduled audio after restore.
Remote delivery, physical controllers and speaker output remain untested.

## Phase 5L unmatched returns and repeated pictures

**All 132,834,322 unmatched guest returns in 12 diagnostic replays reached
a live, verified region with positive budget and passing CPU predicates.**
This makes the return path a candidate for a guarded continuation.
The observer changes no execution decisions. These counts measure
frequency, not the time that a continuation would save.

### Why the continuation was missing

The pinned region translator builds call continuations for direct,
link-setting opcode 18 branches with known targets. A return through the
link register can reach a different continuation. If it escapes every
compiled caller, the outer dispatcher receives status 3. The probe saw
248,291,367 rejected frames and zero depth-limit events. Each return can
cross multiple frames. There were zero unclassified statuses. The
77,922,224 completed interrupt returns were counted separately.

An indirect link instruction immediately preceded 132,813,509 return
destinations by dynamic count (99.984%). The other 20,813 followed direct
link instructions. This is consistent with a missing continuation after
an indirect call. Reading the preceding instruction cannot establish
that it executed or set the link register for this return. See
[observer limits](ARCHITECTURE.md#what-the-probe-can-establish).

| Scene | Cores | Region calls | Escapes | Share | Ready | Indirect | Top 1 | Top 8 | Top 64 | Misses per escape |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | 4,545,690 | 3,399,706 | 74.79% | 100.00% | 100.00% | 12.74% | 55.79% | 97.95% | 1.53 |
| A | 4 | 4,545,694 | 3,399,707 | 74.79% | 100.00% | 100.00% | 12.74% | 55.79% | 97.95% | 1.53 |
| B | 2 | 3,937,866 | 1,354,081 | 34.39% | 100.00% | 100.00% | 38.82% | 97.05% | 100.00% | 2.40 |
| B | 4 | 3,937,597 | 1,354,183 | 34.39% | 100.00% | 100.00% | 38.82% | 97.04% | 100.00% | 2.40 |
| C | 2 | 1,623,195 | 912,880 | 56.24% | 100.00% | 100.00% | 47.29% | 92.01% | 100.00% | 2.05 |
| C | 4 | 1,623,199 | 912,880 | 56.24% | 100.00% | 100.00% | 47.29% | 92.01% | 100.00% | 2.05 |
| D | 2 | 137,931,807 | 56,069,994 | 40.65% | 100.00% | 99.99% | 68.58% | 88.94% | 98.86% | 1.91 |
| D | 4 | 137,801,361 | 56,051,452 | 40.68% | 100.00% | 99.99% | 68.52% | 88.92% | 98.86% | 1.91 |
| E | 2 | 11,978,936 | 4,689,698 | 39.15% | 100.00% | 99.86% | 24.61% | 75.21% | 99.10% | 1.47 |
| E | 4 | 11,978,964 | 4,689,741 | 39.15% | 100.00% | 99.86% | 24.61% | 75.21% | 99.10% | 1.47 |

Share is escapes divided by outer calls. The other percentages use
escapes as their denominator. Ready requires a verified live destination
and the sampled CPU checks. For D, totals combine two passes per allocation.
The top columns sum each pass's busiest destinations separately, so they
do not imply identical target addresses between runs. D has by far the
largest absolute volume. One destination accounts for about 69% on each
allocation. A has a higher escape share but far fewer calls.

A first [bounded continuation](ARCHITECTURE.md#bounded-continuation)
can use the actual guest PC and the existing checked chain helper. It
must preserve budget checks, service points and invalidation. RFI,
exceptions and failures to match a valid destination still need normal
dispatch.

### Paired timing results

The [replay protocol](test/desktop/README.md#trace-unmatched-returns-and-repeated-pictures)
uses the direct browser host. All five checkpoints and converted media matched
Phase 5K. Each process ran 1,440 fields in six periods of 240. We used Linux
CPU masks `2-3` and `2-5`. The first D pass ran the control then the candidate
on two cores, then candidate and control on four. The second D pass reversed
the sequence after A, B, E and C. Separate mode 29 diagnostics ran first,
with no timing claims. Some diagnostics shared the machine with development
checks and the portal demo. The timed pass began after those tasks finished.

Cells show XER control / guarded RFI. CPU is emulation-thread time per
field. Wall is elapsed time per field. P99 is the 99th percentile of
individual field times. All times are milliseconds. A slow field exceeded
two nominal field intervals, about 33.37 ms. CPU changes use unrounded
values. A and B target 1,440 fresh pictures. C and E target 720. D is
the full-rate stress scene. A fresh picture means a new displayed XFB
identity, which does not guarantee different pixels or a monitor refresh.

| Scene | Cores | CPU | Change | Wall | P99 | Slow | Fresh |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 15.24 / 15.34 | +0.6% | 18.85 / 19.12 | 31.14 / 33.39 | 5 / 15 | 1433 / 1435 |
| D 1 | 4 | 15.33 / 14.63 | -4.5% | 16.68 / 16.68 | 19.97 / 21.01 | 0 / 0 | 1440 / 1440 |
| D 2 | 2 | 15.42 / 15.02 | -2.6% | 18.99 / 19.00 | 31.92 / 31.27 | 8 / 8 | 1439 / 1428 |
| D 2 | 4 | 15.08 / 14.75 | -2.1% | 16.68 / 16.69 | 19.62 / 19.60 | 0 / 0 | 1440 / 1440 |
| A | 2 | 9.22 / 9.40 | +1.9% | 16.68 / 16.68 | 25.25 / 24.61 | 0 / 2 | 1440 / 1440 |
| A | 4 | 9.27 / 9.23 | -0.4% | 16.69 / 16.68 | 20.45 / 20.58 | 0 / 0 | 1440 / 1440 |
| B | 2 | 7.56 / 7.23 | -4.3% | 16.68 / 16.68 | 27.62 / 28.34 | 5 / 7 | 1440 / 1440 |
| B | 4 | 7.21 / 7.34 | +1.7% | 16.68 / 16.68 | 24.51 / 23.83 | 3 / 3 | 1440 / 1440 |
| C | 2 | 5.34 / 5.32 | -0.3% | 16.68 / 16.68 | 35.72 / 36.25 | 56 / 76 | 720 / 720 |
| C | 4 | 5.32 / 5.34 | +0.4% | 16.68 / 16.68 | 28.32 / 28.11 | 1 / 1 | 720 / 720 |
| E | 2 | 10.55 / 10.48 | -0.7% | 16.75 / 16.74 | 28.75 / 28.79 | 3 / 6 | 720 / 720 |
| E | 4 | 10.61 / 10.62 | +0.0% | 16.68 / 16.68 | 28.02 / 27.85 | 1 / 2 | 720 / 720 |

A and B delivered every expected picture. C and E delivered 120 fresh
pictures in every period. C had 56 / 76 slow fields on two cores and
1 / 1 on four. All its slow fields occurred on repeated pictures.
On two cores, fresh fields averaged 3.66 / 3.45 ms wall time, while
repeat fields averaged 29.71 / 29.91 ms. Each of C's four runs had the
same repeat spacing, with 717 gaps of two fields, one gap of one and
one gap of three. Correct counts across a period can hide uneven spacing.

B used 4.3% less CPU in the two-core candidate but 1.7% more with four.
A changed by +1.9% and −0.4%, respectively. E stayed within 1%. With one
pair per allocation outside D, small differences cannot establish a
repeatable win. Guarded RFI stays opt-in.

### Two-core repeats on D

Both orders favored RFI on four cores, by 4.5% and 2.1% in CPU time.
Each of the twelve paired periods favored RFI, but periods within one
replay are dependent. Both compilers delivered all 2,880 pictures without
a slow field. Mean CPU time fell from 15.20 to 14.69 ms per field while
wall time stayed near 16.68 ms.

On two cores mean CPU time fell from 15.33 to 15.18 ms per field, yet
wall time rose from 18.92 to 19.06 ms. Runnable wait rose from
3.25–3.27 to 3.52–3.54 ms per field. The first order had 7 / 5
repeats, the reverse had 1 / 12. That leaves 8 / 17 across the two
orders, compared with 11 / 24 in Phase 5K. The pooled difference
persists, but its direction within a pair can reverse. These runs
cannot attribute it to RFI. The scheduler samples bound the whole
window and cannot assign a delay to a specific field.

| Two-core observation | XER | RFI |
| --- | ---: | ---: |
| No copy in preceding CPU interval, repeat next | 7 / 8 | 16 / 17 |
| No copy in preceding CPU interval, fresh next | 3 / 2,870 | 3 / 2,861 |
| Same target with at least one copy between swaps, repeat | 2 | 9 |
| Same target without a copy between swaps, repeat | 6 | 8 |
| Earlier field slow, two fields before repeat | 0 | 1 |
| Mean wall ms before / during / after repeat | 16.66 / 10.45 / 23.79 | 17.20 / 10.41 / 25.09 |

The predecessor analysis excludes the first field of each run. **23 of
25 repeats followed a CPU interval with no observed copy, compared with
6 of 5,731 fresh pictures.** Every repeat selected the same scanout
target. No repeat was an explicit stale hold. Both the repeat and the
preceding field showed video backlog in every case. Neither field was
slow or included a guest resume. Mean queued chunks at repeat time
were 8,469 / 8,000 against 1,904 / 1,970 for fresh pictures with backlog.

The CPU and swap windows differ. Eleven repeats still had a copy between
swaps and the counter cannot identify the buffer written. The next
probe should correlate VI buffer selections with actual copy destinations
and FIFO submission and decode order, including the first matching copy
after a swap. Keep addresses local. That would distinguish a late guest
flip from a submitted copy waiting on the video thread.

### Verification and separate player demo

The combined check bound all 36 reports to the same build, inputs,
execution order and scheduling masks. The diagnostic plans matched RFI
including emitted sizes. The updated checker reproduced the archived
5F–5K summaries byte for byte. The new differential suite matched the
interpreter in 120 trials per floating-point result flag setting. The
earlier RFI, return, XER, MSR and FE suites passed in both settings.
All eight direct configurations matched 322 block programs in each
fused-arithmetic mode.

In a separate [ROMD demo](https://github.com/MoonlarkStudios/romd/pull/278)
we launched A from the library through the versioned EmulatorJS package
and the standard Libretro core. The local fixture supplied a synthetic
catalog, account and delivery responses. Hardware Chromium used real
media, a keyboard-mapped controller, a private checkpoint to reach gameplay
and browser save storage. Save and quit, relaunch and restore succeeded
with RVZ and a full-size ISO. The first ISO relaunch failed during
download with temporary profile storage. Both launches completed using
a disk-backed profile. The original account retained Resume, a second
account did not see it and disabling the feature restored download-only
behavior.

The demo observed non-silent scheduled audio before and after restore.
It did not measure audio continuity, physical controller behavior, live
authentication or remote delivery. These direct-host timings cannot
establish EmulatorJS performance or parity with desktop Dolphin.

## Phase 5K guarded rfi

**Guarded `rfi` saved 4.9–5.6% of emulation-thread CPU time on D
with four cores. Two-core repeats increased from 11 to 24 across
two passes.** Keep this compiler opt-in.

On four cores both builds delivered all 2,880 fresh pictures across
the two runs with no slow fields. Mean CPU time fell from 15.30 to
14.50 ms per field while wall time stayed near 16.68 ms. All six
periods of each pair favored RFI. The six periods in each run
share the same replay and are statistically dependent.

On two cores CPU savings varied from 0.4% to 3.4%. Mean wall time
fell only from 18.77 to 18.67 ms per field. The candidate spent about
3.3–3.5 ms per field waiting for a CPU while runnable. It repeated nine
pictures against four in the first order and 15 against seven in the
second. All 24 repeats reused the preceding scanout target. Nine had
no copy between swaps and none was an explicit stale hold.
[Scanout and scheduler evidence](ARCHITECTURE.md#scanout-and-replay)
cannot establish whether any particular scheduling delay caused a
repeat. The timing improvement alone is insufficient for promotion.

### What the compiler executed

The [guarded compiler](ARCHITECTURE.md#phase-5k-guarded-return-from-interrupt)
adds an isolated, terminal block for the canonical PowerPC return from
interrupt. The common case sets only the recoverable interrupt bit (RI).
The block still ends at the restored PC. Both a completed inline restore
and a successful helper call return control to the CPU loop.

We replayed D once per compiler on two cores with transition counters
enabled and scheduler sampling off. XER is the [Phase 5I compiler](#phase-5i-guarded-mtxer).
RFI adds only this experiment. Both installed 173 modules and produced
1,439 fresh guest pictures. The new plan added eight entries and 2,534
bytes of generated code. These runs contribute no timings.

| D diagnostic | XER | RFI |
| --- | ---: | ---: |
| Unmapped successors beginning with `rfi` | 19,415,244 | 0 |
| All unmapped successors | 20,517,929 | 1,102,455 |
| Block chains stopping at region entries | 20,574,108 | 1,156,570 |
| Calls from the CPU loop | 68,931,550 | 68,969,766 |
| Successful region chains | 296,395,401 | 296,438,879 |
| Share of active guest cycles in regions | 99.23% | 99.56% |

The new block completed **19,390,352 inline restores** and 45,415
restores through Dolphin's system helper. No helper halted. Inline
execution accounted for 99.77% of the 19,435,767 completed compiled
restores. The cached interpreter still executed 86,824 canonical
returns. Other paths can enter the interpreter without a failed
successor lookup.

Unmapped successors fell by 94.63% while calls from the CPU loop rose
by 0.055%. This is consistent with removing an interpreter detour and
retaining the dispatch after each restore. Counts from separate runs
cannot be matched instruction for instruction.

### Matched timing runs

The [five fixed checkpoints](#five-scenes-and-two-passes) ran on the
direct WebGPU host in separate Chromium 145 processes. For each launch
the guest warmed up for 300 fields and then ran six 240-field periods.
The [comparison](test/desktop/README.md#compare-guarded-return-from-interrupt)
checked the guest thread's affinity, input trace, clock progress, picture
coverage and compilation plan. Each allocation covered two physical
cores or those same cores plus two more.

D ran XER then RFI on two cores, then RFI and XER on four. Its second
pass reversed the entire sequence. Each other scene ran once per
compiler and allocation between those passes. Launch positions were
balanced across those four scenes. All scheduler runs include the cost
of sampling. Timing runs disable the diagnostic counters while retaining
the candidate's terminal exit and helper and interpreter checks.

Each pair shows **XER / RFI**. CPU and wall time are mean milliseconds
per field. Change uses unrounded CPU time. P99 is the 99th percentile
field duration in milliseconds. Slow counts fields longer than 33.37 ms.
Fresh counts new guest pictures across 1,440 resolved fields. C and E
expect 120 fresh pictures per period. D permits repeats. No instrumented
run receives a speed score.

| Scene and pass | Cores | CPU | CPU change | Wall | P99 | Slow | Fresh |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 15.25 / 14.72 | -3.4% | 18.81 / 18.65 | 31.35 / 31.04 | 8 / 4 | 1436 / 1431 |
| D 1 | 4 | 15.28 / 14.54 | -4.9% | 16.69 / 16.68 | 19.15 / 19.48 | 0 / 0 | 1440 / 1440 |
| D 2 | 2 | 15.03 / 14.97 | -0.4% | 18.73 / 18.69 | 30.88 / 31.69 | 4 / 8 | 1433 / 1425 |
| D 2 | 4 | 15.31 / 14.46 | -5.6% | 16.68 / 16.68 | 19.70 / 19.68 | 0 / 0 | 1440 / 1440 |
| A | 2 | 9.17 / 9.29 | +1.4% | 16.68 / 16.68 | 24.83 / 26.53 | 0 / 1 | 1440 / 1440 |
| A | 4 | 9.18 / 9.27 | +1.0% | 16.68 / 16.68 | 20.09 / 20.68 | 0 / 0 | 1440 / 1440 |
| B | 2 | 7.29 / 7.17 | -1.7% | 16.68 / 16.68 | 27.40 / 27.85 | 6 / 3 | 1440 / 1440 |
| B | 4 | 7.61 / 7.18 | -5.7% | 16.68 / 16.68 | 23.56 / 24.28 | 3 / 3 | 1440 / 1440 |
| C | 2 | 5.26 / 5.30 | +0.8% | 16.68 / 16.68 | 36.30 / 34.92 | 73 / 46 | 720 / 720 |
| C | 4 | 5.30 / 5.33 | +0.6% | 16.68 / 16.68 | 27.93 / 28.56 | 1 / 1 | 720 / 720 |
| E | 2 | 10.61 / 10.51 | -0.9% | 16.74 / 16.74 | 28.63 / 28.86 | 3 / 3 | 720 / 720 |
| E | 4 | 10.58 / 10.58 | <0.1% | 16.68 / 16.68 | 28.07 / 28.12 | 1 / 1 | 720 / 720 |

### Reversing the launch order

After seeing the first pairs, we ran six additional launches with the
same build, guest inputs, plans and CPU allocations. We selected A as
the first integration scene and B on four cores because the initial
5.7% reduction appeared in every period. The table below keeps these
checks separate from the original 24 scheduler runs. All six delivered
1,440 fresh guest pictures.

| Scene | Cores | Original CPU change | Reverse XER / RFI CPU (ms per field) | Reverse CPU change |
| --- | ---: | ---: | ---: | ---: |
| A | 2 | +1.4% | 9.265 / 9.161 | −1.12% |
| A | 4 | +1.0% | 9.201 / 9.233 | +0.35% |
| B | 4 | −5.7% | 7.293 / 7.375 | +1.13% |

The small four-core cost on A persisted. The two-core result on A and
the four-core result on B changed direction. C and E each reached the
expected half-rate picture count. On two cores C had fewer slow fields
with RFI, but also less runnable delay. With one pair at that allocation
we cannot isolate a pacing effect.

### Verification and limits

All 26 scheduled and diagnostic reports passed the combined offline
check. We checked the six extra launches separately against the original
build, inputs, paired plans and scheduler observations. These short
direct-host runs measure guest execution and guest pictures. They do
not qualify display delivery, audio continuity, native parity or
performance through EmulatorJS.

The [differential suite](test/region-rfi-cases.mjs) matched the
interpreter on 488 cases per floating-point result flag setting,
including 256 seeded states. Cases include privilege faults, masked
interrupts, translation changes, deferred page-table updates, unaligned
targets, budget boundaries, warm links, invalidation and nested calls
whose continuation matches SRR0. The isolated test CPU had no active
JIT memory base, so the register, feature flag and page-table checks
cannot establish live memory-base selection. Translation changes retain
Dolphin's system helper.

The earlier return, XER, MSR and FE suites matched on 141, 996, 511
and 106 trials respectively per setting. The [block oracle](test/guest-oracle.mjs)
matched 322 programs per fused-arithmetic setting across the direct
baseline and all six region probes. The runner also reproduced the
archived 5F–5J reports byte for byte.

## Phase 5J dispatch returns

**On D the XER guard explains 0.015% of calls back to the CPU loop.
Escaped guest returns explain 40.68%, machine-state guards 28.25% and
missing successors beginning with `rfi` another 28.16%.** These are
frequencies. They do not measure how much CPU time an optimization
would save. This phase changes diagnostics only.

### Where compiled execution ended

The [diagnostic campaign](test/desktop/README.md#trace-region-dispatch-returns)
used the [same five checkpoints](#five-scenes-and-two-passes) on the
direct WebGPU host, with 300 warm-up fields followed by 1,440 measured
fields per launch. The [probe](ARCHITECTURE.md#phase-5j-dispatch-attribution) recorded
one reason for each of 319,782,723 outer calls. The table sums the two
CPU allocations per scene. D has two passes per allocation, doubling
its weight in the overall count. No call produced a static termination
or an unknown result. Successful chains remain within the outer call.

| Scene | Runs | Calls | Guest return | Failed chain | MSR guard | Budget | XER guard | Helper stop | Entry refused |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | 9,091,350 | 6,799,414 | 1,126,810 | 305,190 | 805,350 | 14,330 | 32,066 | 8,190 |
| B | 2 | 7,875,353 | 2,708,299 | 4,251,090 | 278,061 | 603,464 | 21,864 | 0 | 12,575 |
| C | 2 | 3,246,366 | 1,825,760 | 545,798 | 84,341 | 780,654 | 2,888 | 1,453 | 5,472 |
| D | 4 | 275,611,748 | 112,105,671 | 82,010,463 | 77,849,455 | 3,500,624 | 40,585 | 62,699 | 42,251 |
| E | 2 | 23,957,906 | 9,379,425 | 13,426,225 | 137,207 | 980,515 | 6,014 | 22,779 | 5,741 |

A guest return counts only when no pending compiled caller matched
the return address. That was the largest group on A, C and D.
Before changing this path, check whether the final targets are live,
verified and eligible for chaining. A failed attempt could send control
straight back to the CPU. On B and E, failed chains already dominate.

All 85,681 XER guard exits had pending interrupt flags with EE clear
and SO clear. The exact masks were external interrupt alone (76,642),
decrementer alone (3,172) and both (5,867). On D only 40,585 calls
stopped here. That rules out the hypothesis that the XER guard directly
replaced the millions of former [unmapped writes](#what-happened-to-the-exits).
The counts cannot reconstruct a one-to-one path across compilers.
Keep the conservative guard.

### Return from interrupt

Of 101,360,386 failed chains, 57 were refused, none ran out of budget
during lookup and the remainder had no region at the destination.
The observer reads the instruction at lookup time. Repeated means that
SRR0 matched the preceding observation in the same run. Mapped means
that SRR0 had a live entry at that moment.

| Scene | Unmapped | Canonical `rfi` | Repeated target | Mapped target | Interpreter executions | Matched MSR and NPC |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 1,126,808 | 93,710 | 31,464 | 73,052 | 780,316 | 780,316 |
| B | 4,251,068 | 55,744 | 17,125 | 17,769 | 159,814 | 159,814 |
| C | 545,796 | 41,514 | 17,916 | 32,205 | 184,408 | 184,408 |
| D | 82,010,432 | 77,607,729 | 77,425,593 | 77,579,050 | 77,987,701 | 77,987,701 |
| E | 13,426,225 | 50,197 | 20,541 | 40,788 | 564,316 | 564,316 |

On D, 94.63% of missing successors began with `rfi`. Across those
observations 99.77% of comparable targets repeated and 99.96% had
a live mapping. Every projected restore changed MSR beyond EE.
None changed instruction or data translation. No observed target was
unaligned. Pending exceptions were present at 41,122 of these landings.

The cached interpreter independently executed 79,676,555 canonical
returns across the five scenes. All restored the expected MSR and
next PC. There were no observed user-mode traps. On A the interpreter
executed more than eight times as many returns as the miss observer
saw. Entry by other paths matters. The counts cannot be paired or
subtracted to establish exactly which lookups executed.

### Which bits changed on D

The original probe established that EE alone never explained a projected
restore. We added [MSR change counters](ARCHITECTURE.md#observing-return-from-interrupt)
and repeated the D diagnostic once on four cores and once on two. Each
supplement matched the corresponding input trace, guest clocks, compiler
plan and CPU allocation. These two replays are separate from the first
12 diagnostics and supply no timing data.

| Cores | Population | Total | Set only RI | Set RI and toggle EE | Other changes | Bits changed at least once |
| ---: | --- | ---: | ---: | ---: | ---: | --- |
| 2 | Projected at miss | 19,412,668 | 19,372,080 | 11,623 | 28,965 | RI, EE, FP |
| 2 | Executed | 19,511,560 | 19,383,848 | 11,630 | 116,082 | RI, EE, FP, IR, DR |
| 4 | Projected at miss | 19,393,009 | 19,360,841 | 11,001 | 21,167 | RI, EE, FP |
| 4 | Executed | 19,483,312 | 19,372,427 | 11,005 | 99,880 | RI, EE, FP, IR, DR |

**Setting only the recoverable interrupt bit (RI) accounted for 99.35%
of executed returns on two cores and 99.43% on four.** Both execution
samples also included changes to the floating-point enable bit (FP)
and the instruction and data translation bits (IR and DR). The union
of changed bits does not say how often they changed together.

### Next compiler experiment

Test a terminal, single-instruction `rfi` block first. It could avoid
an interpreter detour while still returning to ordinary dispatch.
Keep privilege checks, saved-register masks, pending interrupt timing,
page-table updates and guest cycle accounting intact. Use Dolphin's
existing handling for state changes outside the verified case.
Require differential checks of mode-dependent state as well as MSR,
PC and NPC before testing gameplay. Direct chaining to SRR0 would
require separate validation. Keep this work independent of the
[first ROMD demo](ARCHITECTURE.md#first-romd-integration-checkpoint).

### Two and four physical cores

The [paired runner](test/desktop/README.md#trace-region-dispatch-returns)
used fresh hardware WebGPU sessions in Chromium 145. The timing campaign
ran the unchanged `region-xer` compiler. The separate diagnostic campaign
reversed the order of each CPU pair. Both campaigns checked the guest
thread's actual affinity, input trace, guest clocks, compiled plan and
picture coverage. The scheduler sampler shared the same allocation.
Neither campaign produced a speed score.

CPU, wall time and the estimated bounds on runnable wait are mean
milliseconds per measured field. Wait is part of wall time. P99 is
the 99th percentile field duration in milliseconds. Slow counts fields
over 33.37 ms. Fresh counts new guest pictures in 1,440 fields.
C and E expect 120 in each 240-field period.

| Scene and pass | Cores | CPU | Wall | Runnable wait | P99 | Slow | Fresh |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | 9.31 | 16.68 | 2.63–2.64 | 24.71 | 1 | 1,440 |
| A | 4 | 9.14 | 16.68 | 0.09–0.10 | 20.57 | 0 | 1,440 |
| B | 2 | 7.27 | 16.69 | 2.20–2.22 | 27.83 | 4 | 1,440 |
| B | 4 | 7.40 | 16.68 | 0.04–0.04 | 24.27 | 3 | 1,440 |
| C | 2 | 5.29 | 16.68 | 1.90–1.90 | 34.92 | 48 | 720 |
| C | 4 | 5.34 | 16.68 | 0.06–0.06 | 28.72 | 1 | 720 |
| D 1 | 2 | 15.71 | 19.18 | 3.22–3.24 | 33.27 | 14 | 1,436 |
| D 1 | 4 | 15.24 | 16.68 | 0.04–0.04 | 19.12 | 0 | 1,440 |
| D 2 | 2 | 15.48 | 18.94 | 3.18–3.20 | 31.50 | 9 | 1,437 |
| D 2 | 4 | 15.14 | 16.68 | 0.07–0.07 | 19.62 | 0 | 1,440 |
| E | 2 | 10.70 | 16.73 | 0.93–0.94 | 28.87 | 3 | 720 |
| E | 4 | 10.50 | 16.68 | 0.07–0.07 | 27.69 | 1 | 720 |

D met its 16.68 ms field budget on four cores with no slow fields or
repeats. With two cores, roughly 3.2 ms per field went to runnable
wait and seven pictures repeated across the two passes. Every repeat
selected the preceding scanout target. C reached its expected picture
count on both allocations, yet had 48 slow fields on two cores and
one on four. The other scenes have one observation per allocation.
These are short direct-host measurements. Browser display delivery,
audio continuity, EmulatorJS performance and native parity require
separate tests.

### Verification

The [differential suite](test/region-return-cases.mjs) matched the
interpreter on 138 return cases per floating-point result flag setting
for the original campaign and 141 after adding the RI breakdown. The
XER, MSR and FE suites matched on 996, 511 and 106 cases per setting.
The [block oracle](test/guest-oracle.mjs) matched 322 programs per
fused-arithmetic setting on the direct baseline and all five probes.

All 24 reports passed the combined offline check. Their summaries
matched the separate campaign outputs. The extended reader reproduced
those reports and the archived 5F–5I summaries. The two supplemental
replays passed strict validation with the new counters. No default
compiler or player setting changed.

## Phase 5I guarded mtxer

**The guarded XER write reduced emulation-thread CPU time on D by
2.1–4.1% in all four comparisons. It did not resolve two-core picture
repeats.** Keep the compiler opt-in.

On the stress checkpoint, XER used less CPU in all six periods of
each pair, across both allocations and both orders. These 24 period
comparisons subdivide four pairs of runs. On four cores, both builds
delivered all 1,440 pictures in both passes. XER used 0.37–0.65 ms
less CPU per field and gave the player more room for pacing.

On two cores, XER averaged 19.06 and 18.93 ms per field against a
16.68 ms budget. The emulation thread waited about 3.3 ms per field
for a core in each run. The control repeated eight then six pictures,
the candidate five then nine. Each build repeated 14 of 2,880 pictures.
All 28 selected the same scanout target as their predecessors. None
was an explicit stale hold. See the [scheduler and scanout definitions](#phase-5h-scheduler-waits-and-repeated-pictures)
for the limits of those observations.

### Matched replay design

The [new compiler](ARCHITECTURE.md#phase-5i-guarded-xer-writes) adds
a one-instruction block for eligible writes to XER. MSR denotes the
[guarded `mtmsr` control](#phase-5g-guarded-mtmsr). XER denotes the
same compiler with the additional guard. We kept the pinned engine,
guest mask, idle synchronization, controller input and browser host
fixed. Both probes use the same region admission policy.

We used [the same five checkpoints](#five-scenes-and-two-passes) with
hardware WebGPU in fresh Chromium 145 processes. The benchmark child
and its browser shared either two physical cores or the same two plus
two more. We checked the guest thread's affinity in each run.
Each process warmed up for 300 fields and measured six periods of
240 fields, about 24.024 guest seconds. The [paired runner](test/desktop/README.md#compare-guarded-xer-writes)
checked builds, inputs, controller traces, guest clocks, installed plans,
picture coverage and report order.

D is the stress case. Its first block ran MSR then XER on two cores,
then XER and MSR on four. The final block reversed that entire order.
In between, each of the other four scenes ran once per compiler and
allocation. We balanced the four launch positions across scenes.
The 24 scheduler replays covered 34,560 measured fields. The
[scheduler sampler](ARCHITECTURE.md#time-ready-to-run) shares the same
CPU allocation, so timings include observer overhead. Neither compiler
used the optional audio or display experiments. These results measure
guest execution and guest pictures. They do not qualify audio continuity,
browser display delivery or sustained native performance.

### CPU time and picture delivery

All pairs show **MSR / XER** regardless of launch order. CPU and wall
are mean milliseconds per guest field. Change is relative to MSR using
unrounded CPU time. P99 is field duration in milliseconds at the 99th
percentile. Slow counts fields above 33.37 ms. Fresh counts guest
pictures. Every field had a resolved swap. A and B require 1,440 fresh
pictures. C and E require 120 in each period. We report D's observed
pictures and withhold a speed score for all instrumented replays.

| Scene and pass | Cores | CPU | CPU change | Wall | P99 | Slow | Fresh |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D 1 | 2 | 16.09 / 15.54 | -3.4% | 19.43 / 19.06 | 32.30 / 31.47 | 8 / 7 | 1432 / 1435 |
| D 1 | 4 | 15.87 / 15.22 | -4.1% | 16.68 / 16.68 | 19.88 / 19.66 | 0 / 0 | 1440 / 1440 |
| D 2 | 2 | 15.63 / 15.31 | -2.1% | 19.21 / 18.93 | 31.38 / 31.43 | 8 / 7 | 1434 / 1431 |
| D 2 | 4 | 15.68 / 15.32 | -2.3% | 16.68 / 16.69 | 20.02 / 19.83 | 0 / 0 | 1440 / 1440 |
| A | 2 | 9.39 / 9.37 | -0.2% | 16.68 / 16.68 | 24.73 / 24.63 | 0 / 0 | 1440 / 1440 |
| A | 4 | 9.07 / 9.40 | +3.7% | 16.68 / 16.68 | 20.61 / 20.21 | 0 / 0 | 1440 / 1440 |
| B | 2 | 7.26 / 7.33 | +1.0% | 16.68 / 16.69 | 25.56 / 28.19 | 6 / 7 | 1440 / 1440 |
| B | 4 | 7.32 / 7.26 | -0.9% | 16.68 / 16.68 | 24.26 / 24.50 | 3 / 3 | 1440 / 1440 |
| C | 2 | 5.29 / 5.30 | +0.2% | 16.69 / 16.68 | 35.81 / 35.80 | 76 / 51 | 720 / 720 |
| C | 4 | 5.29 / 5.32 | +0.6% | 16.68 / 16.68 | 28.43 / 28.38 | 1 / 1 | 720 / 720 |
| E | 2 | 10.62 / 10.49 | -1.2% | 16.73 / 16.73 | 29.04 / 29.52 | 3 / 3 | 720 / 720 |
| E | 4 | 10.67 / 10.62 | -0.5% | 16.68 / 16.68 | 27.99 / 27.88 | 1 / 0 | 720 / 720 |

### Other scenes and order check

All four fixed-cadence scenes met their picture targets. CPU changes on
B, C and E ranged from −1.2% to +1.0% across the two allocations. C had
76 versus 51 slow fields on two cores, but the 99th percentile remained
about 35.8 ms. One pair per allocation cannot establish a pacing benefit.

A showed a possible four-core regression. After seeing its first pair,
we selected an extra reverse-order check for any fixed-cadence pair
with at least a 3% absolute CPU change and the same direction across all
six periods. Only A on four cores qualified. We ran MSR then XER as
separate fresh processes with the same scheduler settings, build, inputs
and plans. CPU time increased from 9.078 to 9.149 ms per field (+0.8%),
compared with +3.7% in the original order. Four of six periods used
more CPU in this check. Both runs delivered 1,440 pictures and had zero
slow fields. The direction repeated, but the size of the difference
varied. The extra pair is excluded from the table.

### What happened to the exits

We replayed D separately on two cores with the transition maps enabled
and scheduler sampling off. Both compilers produced 173 modules. XER
added two entries and 390 bytes of generated code. The control delivered
1,440 fresh guest pictures, the candidate 1,439. Neither diagnostic
contributes timing data.

| Counter | MSR | XER |
| --- | ---: | ---: |
| Unmapped destinations beginning with `mtxer` | 19,353,532 | 0 |
| Unmapped destinations beginning with `rfi` | 19,391,180 | 19,400,909 |
| All unmapped exits | 39,847,692 | 20,505,693 |
| Block chains stopping at a region entry | 39,954,443 | 20,561,887 |
| Of those, entries beginning with a load | 19,718,013 | 324,470 |
| Calls into regions from the CPU loop | 68,842,889 | 68,894,293 |
| Successful region chains | 296,341,708 | 296,355,611 |
| Region share of active guest cycles | 98.24% | 99.23% |

**Unmapped exits fell by 48.54% while calls from the CPU loop increased
by 0.075%.** The mapping covers both former XER sites and removes
almost all block-chain stops at loads. The [destination classifiers](ARCHITECTURE.md#compiler-destinations)
read code after the replay. Their counts cannot link an exit to the
specific load that followed it.

A guard can return directly to dispatch without looking up a successor.
Neither the transition maps nor aggregate region calls identify the
reason. A pending masked interrupt is one plausible explanation. A
follow-up diagnostic should count the XER guard's own returns, separating
SO, exception flags and the guest's interrupt-enable state. Keep that
instrumentation out of timing runs and leave `rfi` excluded.

### Verification

The [XER differential suite](test/region-xer-cases.mjs) matched the
interpreter on 996 cases per floating-point result flag setting.
These include 256 seeded states per setting, source register zero
and 31, carry and overflow combinations, reserved bits, comparisons,
pending exceptions, budgets around the two-cycle cut, warm links and
nested calls. The MSR and FE suites still matched on 511 and 106
cases respectively per setting. The broader [block oracle](test/guest-oracle.mjs)
matched 322 compiled programs per fused arithmetic setting on the
direct baseline and each of the four region probes.

The two diagnostics and 24 scheduler reports passed the combined
offline check against the same build and inputs. Historical playback,
MSR and scheduler summaries from phases 5F–5H reproduced byte for byte.
The extra order check on A is separate from this campaign.

## Phase 5H scheduler waits and repeated pictures

**On the D stress checkpoint, the guarded compiler averaged 16.68 ms
per field on four cores in both orders, with all 1,440 pictures each time.**
On two cores it averaged 19.20 and 19.44 ms, with three and four
repeats. The control took 17.40 and 17.42 ms even on four cores.
Its emulation-thread CPU time alone exceeded the 16.68 ms field budget.

Under two-core contention the guarded build spent 3.44 and 3.61 ms
per field off CPU. **93.9–94.5% of that time was runnable wait.**
The upper bound for everything else was 0.22 ms per field. With
four cores the queue cost fell to 0.034–0.041 ms and the player had
time to pace the guest again. Changing affinity affected all browser
threads and the local observer. These runs cannot identify a particular
competitor or guarantee the same result on another machine.

Keep the compiler opt-in. This is a test of one stress checkpoint
under two CPU allocations. Meeting the average field budget leaves
little margin for slower fields. It does not establish native parity,
sustained gameplay, audio continuity or display delivery.

### Replay design and limits

The [scheduler campaign](test/desktop/README.md#trace-runnable-waits-and-picture-repeats)
used the [same five checkpoints](#five-scenes-and-two-passes), hardware
WebGPU and Chromium 145. Each fresh direct player used idle synchronization,
300 warmup fields and six measured periods of 240 fields. The runner
checked the build, inputs, controller sequence, clocks, installed plans
and swap coverage. We left the optional display, audio and exit probes off
during scheduler replays. No run had a missing or pending picture.

The benchmark child and its browser shared either two physical cores
or those same two plus two more. We checked the guest thread's actual
affinity. On D we
ran FE on two, MSR on four, MSR on two and FE on four, then reversed
the entire sequence after the other four scenes. FE is the floating-point
guard control. MSR adds [guarded machine-state writes](#phase-5g-guarded-mtmsr).
The other scenes ran MSR once per allocation, alternating the first
allocation across A, B, E and C.

CPU, wall and off-CPU are mean milliseconds per field. Queue bounds
are the [Linux runnable wait](ARCHITECTURE.md#time-ready-to-run) per
field. Pre-resume is the span before the host requests a restart,
averaged over **all** fields. It can overlap the wait and includes
planned pacing. P99 is the 99th percentile of field duration in ms.
Slow counts fields above 33.37 ms. Fresh counts guest pictures.
All columns are rounded independently.

The 16 replays covered 23,040 fields. The sampler used 44–85 ms of
its own thread CPU time per capture for synchronous polling including
warmup. The read brackets around the two endpoints ranged from 49.1 to
52.1 ms. These measurements include observer overhead. We excluded
setup pilots and checked the recorded order and report digests by
replaying the comparison offline.

### D with both compilers

| Build and pass | Cores | CPU | Wall | Off CPU | Queue bounds | Pre-resume | P99 | Slow | Fresh |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| FE 1 | 2 | 17.68 | 20.74 | 3.06 | 2.882–2.900 | 0.00 | 32.42 | 12 | 1,440 |
| FE 1 | 4 | 17.23 | 17.40 | 0.17 | 0.025–0.025 | 0.00 | 20.34 | 0 | 1,440 |
| FE 2 | 2 | 17.48 | 20.48 | 2.99 | 2.827–2.844 | 0.00 | 32.54 | 9 | 1,438 |
| FE 2 | 4 | 17.26 | 17.42 | 0.16 | 0.014–0.014 | 0.00 | 20.13 | 0 | 1,440 |
| MSR 1 | 2 | 15.77 | 19.20 | 3.44 | 3.233–3.246 | 0.03 | 31.93 | 9 | 1,437 |
| MSR 1 | 4 | 15.38 | 16.68 | 1.30 | 0.038–0.041 | 1.12 | 19.40 | 0 | 1,440 |
| MSR 2 | 2 | 15.82 | 19.44 | 3.61 | 3.392–3.413 | 0.04 | 32.08 | 9 | 1,436 |
| MSR 2 | 4 | 15.80 | 16.68 | 0.88 | 0.034–0.034 | 0.69 | 19.16 | 0 | 1,440 |

### Other scenes with MSR

| Scene | Cores | CPU | Wall | Off CPU | Queue bounds | Pre-resume | P99 | Slow | Fresh |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | 9.25 | 16.68 | 7.43 | 2.442–2.465 | 4.29 | 25.67 | 1 | 1,440 |
| A | 4 | 9.12 | 16.68 | 7.57 | 0.064–0.064 | 7.03 | 20.66 | 0 | 1,440 |
| B | 2 | 7.25 | 16.68 | 9.44 | 2.614–2.627 | 5.85 | 26.93 | 5 | 1,440 |
| B | 4 | 7.14 | 16.68 | 9.55 | 0.033–0.033 | 9.36 | 24.39 | 3 | 1,440 |
| C | 2 | 5.28 | 16.68 | 11.41 | 1.938–1.948 | 9.15 | 35.54 | 50 | 720 |
| C | 4 | 5.36 | 16.68 | 11.32 | 0.074–0.074 | 11.03 | 28.65 | 1 | 720 |
| E | 2 | 10.66 | 16.74 | 6.08 | 1.046–1.053 | 4.81 | 28.75 | 4 | 720 |
| E | 4 | 10.61 | 16.68 | 6.07 | 0.058–0.058 | 5.82 | 27.73 | 1 | 720 |

A and B met their full-rate targets. C and E each delivered 120 fresh
pictures per period. On these four scenes, shorter runnable waits left
more room for pacing. C had the largest change in slow fields, from
50 to one, while its mean field time stayed at 16.68 ms. Each has
only one pair, so these are observations from the selected checkpoints.

### What accompanied the repeats

Across 11,520 D fields the two-core runs recorded nine isolated repeats,
seven with MSR and two with FE. Both four-core pairs had zero. This
small sample supports investigating contention. It cannot identify
which thread delayed a particular picture.

* All nine selected the same framebuffer and geometry as the previous
  scanout. All 11,511 fresh fields changed targets. No repeat was a
  stale-picture hold, a late observation, a resumed field or a field
  longer than 33.37 ms. Raising the stale-hold threshold would miss
  the observed pattern.
* The CPU field **before** a repeat contained no video copy in eight
  of nine cases. The same was true before only five of 11,503 fresh
  fields with an observed predecessor. The first field of each replay
  has no measured predecessor.
* Between the actual video-thread swaps, **seven of nine** repeats had
  one copy. Two had none. In contrast, 722 fresh pictures had no copy
  in that interval. The video thread was behind on all nine repeats
  and on 1,576 fresh pictures. A copy may target another buffer.
  [These clocks](ARCHITECTURE.md#scanout-and-replay) describe different
  windows. Neither backlog nor an empty copy interval uniquely predicts
  a repeat.

The half-rate scenes are useful controls. E alternated fresh pictures
and repeats throughout both replays. Each C run had one
adjacent pair and one longer gap. Across C and E, all 2,880 repeats
reused their target and 2,878 had no copy between swaps. The next
picture experiment should correlate the intended copy destination with
the selected scanout, keeping addresses inside the core.

### Two instructions dominate D's remaining exits

The [separate diagnostic pair](ARCHITECTURE.md#compiler-destinations)
counted 98,656,777 unmapped exits with FE and 39,885,718 with MSR.
The destination began with `mtmsr` 58,817,445 times on FE and zero
times on MSR. The two replays delivered 1,440 and 1,439 fresh pictures.
We exclude their timings. The MSR breakdown was as follows.

| Destination | Hits | Sites | Hits at busiest site |
| --- | ---: | ---: | ---: |
| Return from interrupt (`rfi`) | 19,409,486 | 1 | 19,409,486 |
| Write XER (`mtxer`) | 19,371,633 | 2 | 19,361,392 |
| Other special-register moves | 69,978 | 4 | 45,386 |
| System call (`sc`) | 33,310 | 1 | 33,310 |

Together `rfi` and `mtxer` account for **97.23% of unmapped exits**.
These counts cannot predict the CPU savings. Similar frequencies
cannot establish that the two instructions run as a pair or that
the guest is idle. The table shows selected classes. Other classes
include time-base reads, integer operations and loads.

The most useful next experiment is a guarded `mtxer` at the start
of a region block. The compiler currently assumes the XER summary
overflow bit (SO) is clear when writing comparison results. Test a
one-instruction prefix using the existing XER writer. Charge its two
cycles once, advance the PC and return to dispatch on SO, pending
exceptions or exhausted budget before any link can run. Differential
cases should exercise carry, overflow, SO, reserved bits, condition
register consumers and budgets on both sides of that cut. Measure
actual dispatcher traffic and CPU time as well as missing destinations.

Keep `rfi` on its current path. It restores machine state, may change
address translation and resumes at a dynamic address. The EE-only
guard used for `mtmsr` cannot establish that this transition is safe.

## Phase 5G guarded mtmsr

**D used 11.1–12.1% less emulation-thread CPU time, but repeated
more pictures in both orders.** Keep the guard opt-in. Across the
other four scenes, A, B and C changed direction when we reversed the
order. E used 0.8–1.3% less CPU. All 16 fixed-cadence trials met their
picture targets at 99.66–100.03% of real time. Two pairs per scene
cannot establish small effects.

On D, CPU time per field fell from 17.82 to 15.67 ms and from 17.56
to 15.61 ms. CPU time fell in each of the twelve paired periods,
including the four where both builds delivered 240 fresh pictures.
The guarded build spent a further 3.22 and 3.38 ms per field off CPU.
Average wall time remained 18.90 and 18.99 ms against a 16.68 ms
budget. The two control runs had zero and one explicit guest repeats.
The candidate had four and six.
No trial had missing or pending guest pictures. Follow up on repeat
timing and off-CPU time before changing defaults.

### Replay design

The [guarded probe](ARCHITECTURE.md#phase-5g-guarded-machine-state-writes)
allows a region to continue after a terminal `mtmsr` when only EE can
have changed and no exception remains pending. FE denotes the existing
`region-fe` compiler. MSR denotes the candidate, `region-msr`. Both
retain the same floating-point entry checks, branch chaining and Rust
admission policy. The [runner](test/desktop/README.md#compare-guarded-machine-state-writes)
keeps the audio and display experiments off. Neither compiler is the
default browser player.

We used the [same five checkpoints](#five-scenes-and-two-passes) in
fresh Chromium 145 processes with hardware WebGPU on two physical
cores. Each pass ran A, B, E, C and D with the first compiler alternating
by scene. We reversed the compiler order within each pair in the second
pass. We checked the probe binaries, input files, controller traces,
guest clocks, fused arithmetic, CPU installation and plan consistency.
Every run warmed up for 300 fields and measured six periods of 240 fields
each, about 24.024 guest seconds.

### Timed results

All pairs below show **FE / MSR**, regardless of launch order. CPU is
scheduled time on the emulation thread. Change is relative to FE.
Wall time includes time off CPU. P99 measures the 99th percentile of
field intervals. Slow counts intervals above 33.37 ms. Fresh counts
guest pictures. A and B require 1,440. C and E require 120 per period.
D is a predeclared stress case, so we report observed work and repeats
and withhold a speed comparison. No missing or pending output is allowed.

| Scene | First | CPU s | CPU change | Wall s | P99 ms | Slow | Fresh |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | FE | 13.955 / 13.212 | -5.3% | 24.016 / 24.017 | 24.60 / 25.06 | 0 / 0 | 1440 / 1440 |
| A | MSR | 13.209 / 13.254 | +0.3% | 24.017 / 24.021 | 25.56 / 25.20 | 1 / 0 | 1440 / 1440 |
| B | MSR | 10.384 / 10.591 | +2.0% | 24.027 / 24.023 | 28.59 / 27.01 | 5 / 4 | 1440 / 1440 |
| B | FE | 10.447 / 10.406 | -0.4% | 24.024 / 24.024 | 27.94 / 25.24 | 7 / 5 | 1440 / 1440 |
| C | MSR | 7.534 / 7.730 | +2.6% | 24.024 / 24.023 | 35.98 / 35.61 | 46 / 51 | 720 / 720 |
| C | FE | 7.573 / 7.518 | -0.7% | 24.024 / 24.026 | 36.32 / 35.11 | 66 / 47 | 720 / 720 |
| D | FE | 25.667 / 22.569 | -12.1% | 29.996 / 27.213 | 32.93 / 30.98 | 12 / 9 | 1440 / 1436 |
| D | MSR | 25.280 / 22.480 | -11.1% | 29.779 / 27.343 | 32.78 / 30.78 | 13 / 6 | 1439 / 1434 |
| E | FE | 15.410 / 15.203 | -1.3% | 24.097 / 24.106 | 28.58 / 28.93 | 2 / 3 | 720 / 720 |
| E | MSR | 15.260 / 15.131 | -0.8% | 24.104 / 24.087 | 28.48 / 28.52 | 3 / 3 | 720 / 720 |

### Region preparation

Each compiler reproduced its plan sizes across passes. No new modules
were needed. These are generated code sizes before execution, separate
from the browser engine download and the per-replay timings.

| Scene | Modules FE / MSR | Entries FE / MSR | Change in generated bytes |
| --- | ---: | ---: | ---: |
| A | 143 / 143 | 149,711 / 149,718 | +9,026 |
| B | 207 / 207 | 220,907 / 220,914 | +8,075 |
| C | 113 / 113 | 102,814 / 102,821 | +8,402 |
| D | 173 / 173 | 193,131 / 193,134 | +3,790 |
| E | 148 / 148 | 165,541 / 165,548 | +8,300 |

### What changed on D

A separate pair enabled the [transition counters](ARCHITECTURE.md#locate-waits-and-region-exits).
Unmapped exits fell from 98,614,693 to 39,849,383 (59.6%). Exits whose
destination began with `mtmsr` fell from 58,790,599 to zero. Returns
to regions fell from 98,717,807 to 39,956,379. The fraction of active
cycles in regions changed only from 97.73% to 98.24%. A small change
in this fraction can conceal a substantial change in dispatch frequency.
The diagnostic runs delivered 1,440 and 1,439 fresh guest pictures.
Their timings are excluded.

Of the remaining unmapped exits, 19,391,341 landed on `rfi` and
19,423,412 on other special-register instructions. Destination classes
describe memory at the end of the window. They do not measure time
spent in each instruction or establish that crossing either boundary
is safe.

### Verification

The [differential suite](test/region-msr-cases.mjs) matched the
interpreter on 511 cases per FPRF setting. Each set included 256
seeded register and memory cases, pending or taken interrupts, mode
changes, cycle boundaries and a deferred page-table update. Separate
modules exercised cached chains and returns through two callers.
The original FE suite retained its 106 cases per setting. The block
oracle matched 322 programs with fused arithmetic on and off for
each of the four builds.

The browser runs used the runner in `1be893d`. After recording both
orders, we added nested-call cases and stricter offline checks for
reused reports and mislabeled order. All 22 distinct reports passed
the updated checks with identical summaries. These are short,
checkpoint-specific replays. They do not verify every guest instruction,
pixel correctness or long-session stability.

## Phase 5F mixer and execution diagnostics

**Keep the reserve experimental.** All ten trials had zero missing
worklet frames during startup. Split recovery handled all 374 eligible
presentations with zero rejections. Yet only 169 of 1,276 DMA reads
were fresh during D's first five seconds with ordinary refills. The
reserve produced 154 fresh reads out of 1,259. This explains how a
continuous output stream can coexist with very little new guest audio.

Across the five scenes, the reserve reduced mixer overflow skips from
nine to one in the first five seconds. First signal came earlier on A
and B. By six seconds, with similar ring occupancy, pooled fresh
DMA reads fell from 3,916 to 3,838 out of 7,639 in each arm. The
streaming share fell from 51.6% to 50.4%. Neither policy resolves
the guest startup delay.

### How much of the mix was fresh

We used the [audio suite](test/desktop/README.md#compare-mixer-input-after-restore)
on the same five private checkpoints, two physical CPU cores, Chromium
145 and hardware WebGPU. The ten serial replays used the Phase 5E picture
requirements and the same 300 warmup fields and 1,440 measured fields.
We held the guarded compiler, split recovery, bounded presentation and
admission service constant. We ran one pair per scene, alternating order
across A, B, E, C and D. All tables show **uncapped / reserve** in that
order regardless of which ran first. Uncapped here refers only to the
extra mixer cap. Both arms target 120 ms in the PCM ring.

For five seconds after unmute, reserve limits pulls to the estimated
shorter fed FIFO with a 4 ms allowance, plus any top-up to 40 ms in
the PCM ring. The startup threshold still applies. Both arms then use
ordinary refills. A second cumulative snapshot at six seconds catches
repeated input deferred until the cap expires.

| Scene | DMA fresh 5 s | DMA fresh 6 s | Streaming fresh 5 s | Streaming fresh 6 s | Fills 5 s | Fills 6 s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 42.2% / 44.7% | 45.7% / 46.3% | 42.4% / 44.8% | 45.7% / 46.7% | 159 / 150 | 179 / 176 |
| B | 48.4% / 52.4% | 56.9% / 59.7% | 49.7% / 52.6% | 57.9% / 59.8% | 139 / 129 | 139 / 131 |
| C | 69.0% / 70.3% | 74.0% / 74.6% | 69.5% / 70.4% | 74.5% / 74.6% | 83 / 80 | 83 / 82 |
| D | 13.2% / 12.2% | 15.7% / 15.0% | 13.4% / 12.3% | 15.9% / 15.1% | 240 / 238 | 278 / 280 |
| E | 57.7% / 47.5% | 64.0% / 55.6% | 57.3% / 47.3% | 64.3% / 55.5% | 115 / 143 | 116 / 145 |

Fresh means the first read of a tagged post-restore window, as a
percentage of all reads on that FIFO. It may contain silence. A
[rewind](ARCHITECTURE.md#follow-the-input-through-the-mixer) can reuse
several windows for one fill. The two FIFOs have different rates and
are mixed together. These percentages do not measure audible quality.

| Scene | First signal ms | Nonzero ms | Missing ms | Ring at 5 s, ms | Ring at 6 s, ms | Later underrun events |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 914 / 308 | 3824 / 3839 | 0.00 / 0.00 | 109 / 101 | 109 / 109 | 0 / 0 |
| B | 740 / 385 | 4034 / 4178 | 0.00 / 0.00 | 109 / 101 | 109 / 109 | 0 / 0 |
| C | 11 / 11 | 4982 / 4985 | 0.00 / 0.00 | 109 / 100 | 109 / 109 | 0 / 0 |
| D | 11 / 21 | 4549 / 4725 | 0.00 / 0.00 | 109 / 51 | 109 / 109 | 0 / 0 |
| E | 299 / 385 | 4611 / 4374 | 0.00 / 0.00 | 109 / 92 | 109 / 109 | 0 / 0 |

The worklet counts five seconds from the flush acknowledgement.
First signal can come from retained input. Ring occupancy is sampled
on the worker after unmute. The largest sampling delay was 19.8 ms.
Later events use the separate browser profile clock.

We repeated E in reverse order after seeing the large drop, keeping
the build, input, picture requirements and comparison checks fixed.
These two extra runs are excluded from the tables and totals. Fresh
DMA share was 49.9% / 48.3% at five seconds and 58.1% / 55.9% at six.
First signal reversed direction at 345 / 332 ms. Peak waits were
558 / 777 ms, with 474 / 655 ms of shader translation. Both orders
favored ordinary refills on freshness. Timing varied too much to
attribute the size of the difference to the reserve alone.

### Where startup waited

| Scene | Peak wait index | First JIT observation | Peak ms | Pipeline ms | Shader translation ms | Span of 300 waits, s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 / 2 | 61 / 61 | 1017 / 1096 | 542 / 394 | 524 / 376 | 8.16 / 8.12 |
| B | 2 / 2 | 60 / 61 | 796 / 757 | 250 / 217 | 235 / 211 | 7.37 / 7.29 |
| C | 4 / 4 | 61 / 61 | 758 / 741 | 400 / 438 | 391 / 428 | 6.36 / 6.37 |
| D | 2 / 2 | 61 / 61 | 1411 / 1469 | 348 / 354 | 321 / 345 | 11.89 / 12.13 |
| E | 3 / 3 | 60 / 60 | 305 / 818 | 247 / 704 | 242 / 667 | 6.96 / 7.55 |

The index starts at zero. Every peak came in the first five admissions.
The guarded JIT first appeared around index 60. CPU compilation added
at most 35.1 ms to the counters during a peak and the disc time counter
never advanced during a peak. Shader translation was substantial, but
the graphics counters overlap and only count completed work. A long
wait cannot be attributed to any one stage from these values alone.
The next startup experiment should time shader preparation and guest
progress together before the first five admissions.

A and B produced 1,440 fresh pictures per trial. C and E delivered 720
each. D produced 1,438 and 1,440 with two and zero explicit repeats
respectively. No trial had pending or missing guest pictures. We
withhold D's speed comparison. The probes remain off in the default
players. No listening or physical latency test was performed.

### Repeated exits on D

Three separate diagnostic replays from the same stress checkpoint had
matching controller traces and 1,440 fresh pictures each. The timing
suite still treats D as a stress case. These diagnostics do not
score speed. Two of the three replays ran alongside linking on the host.

| Probe | Active cycles inside regions | Unmapped exits | Returns to regions |
| --- | ---: | ---: | ---: |
| Earlier region compiler | 98.24% | 39,864,203 | 39,972,965 |
| Guarded floating-point regions | 97.73% | 98,614,470 | 98,717,137 |
| Same guards with mixer instrumentation | 97.73% | 98,620,383 | 98,725,301 |

The [transition probe](ARCHITECTURE.md#locate-waits-and-region-exits)
found 171 unmapped destinations. The busiest eight accounted for
97,752,217 exits (99.1%). The first instruction at the destination was
`mtmsr` for 58,793,776 exits, another special-register operation for
19,409,818 and `rfi` for 19,377,634. The most frequent single destination
accounted for 19,707,536. Unmapped exits can run short interpreter
callbacks without ever entering a compiled block.

The [guarded compiler](#phase-5d-guarded-floating-point-regions) ends a
region before every machine-state write. The earlier compiler can
continue after `mtmsr` when only the external interrupt enable bit
changes. Restoring that narrow path is a candidate for a separate
test. A masked interrupt can remain pending even when the machine
state register is unchanged. Check pending exceptions after the write
and exit on any change outside that bit. Keep the barriers on `rfi` and
floating-point control operations. Compare interrupt delivery, cycle
budgets and state against the interpreter before measuring speed.
These counts cannot establish safety or a speedup.

## Phase 5E playback

**In both passes, the combined settings recovered every eligible WebGPU
presentation and eliminated worklet underruns during the first five
seconds after restore.** A gained 54–80 new canvas pictures and B gained
47–50 per replay. C and E already had nearly all their fresh pictures.
Queue drops varied. Audio startup was mixed. The first nonzero sample
came later in E, and the mixer filled more often in every scene.
Keep both changes experimental in the direct browser host.

### Five scenes and two passes

We used the [guarded compiler](#phase-5d-guarded-floating-point-regions)
and the bounded queue in every arm. The [protocol](test/desktop/README.md#compare-direct-playback)
uses fresh Chromium 145 processes with hardware WebGPU on the same two
physical cores. We verified the original and converted discs, saves,
staged engines and probe code. A private batch ran the first twelve
benchmark commands serially. The [runner](test/playback-suite.mjs) then
repeated the schedule. The [comparison](test/compare-playback.mjs)
checked the reports from both passes. Each measured interval follows 300 warmup
fields and contains six periods of 240 fields, or 24.024 guest seconds.
The Base arm observes both paths. The Both arm enables presentation
recovery and audio service. GPU and Audio enable only the named change.

A and B retained their full-rate saves. C and E delivered exactly 120
fresh pictures per period plus explicit repeats. E is an outdoor lookout
over water. D is an exterior first-person scene with effects. Two
preliminary D checkpoints each repeated three pictures, in different
periods. We designated the later checkpoint a stress test before the
paired run. D repeated one picture in Base and three in Both on the
first pass, then two in each arm. All were explicit guest repeats.
We withhold the speed comparison.
No run had pending or missing output.

We ran A, B, E, C and D in that order, alternating which arm went first
and starting with Base. We then ran Audio and GPU on A. The second pass
uses the same order, so a consistent order effect within one scene is
still possible. This is directional evidence from short replays. It does not
establish sustained behavior, native parity or individual title support.

### Presentation in the first pass

Fresh counts new guest pictures. Eligible counts missing encoders with
proof of a prior submission. Recovered counts those admitted to the
queue. Cleanup is the subset crossing verified resource removals. Rejects
remain outside the queue. Drops are lost inside it. Canvas counts new tags
submitted to the canvas and Repeat counts resubmitted tags. Gaps count
intervals over 50 ms between new tags, including the window edges. Wait
is p99 time in the queue. The last reported swap at each field boundary
anchors the counters. An in-flight picture can cross either boundary.

| Scene | Arm | Fresh | Real time % | Eligible | Recovered | Cleanup | Rejects | Drops | Canvas | Repeat | Gaps | Wait ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | Base | 1440 | 100.12 | 76 | 0 | 0 | 76 | 11 | 1353 | 0 | 0 | 23.17 |
| A | Both | 1440 | 100.04 | 61 | 61 | 40 | 0 | 6 | 1433 | 0 | 0 | 23.69 |
| A | GPU | 1440 | 100.01 | 68 | 68 | 48 | 0 | 11 | 1429 | 0 | 0 | 23.73 |
| A | Audio | 1440 | 100.02 | 56 | 0 | 0 | 56 | 9 | 1375 | 0 | 1 | 22.93 |
| B | Base | 1440 | 100.00 | 48 | 0 | 0 | 48 | 13 | 1379 | 0 | 0 | 23.61 |
| B | Both | 1440 | 99.97 | 40 | 40 | 20 | 0 | 11 | 1429 | 0 | 1 | 23.71 |
| C | Base | 720 | 100.00 | 31 | 0 | 0 | 31 | 8 | 720 | 681 | 16 | 22.90 |
| C | Both | 720 | 99.99 | 37 | 37 | 14 | 0 | 2 | 720 | 718 | 3 | 22.47 |
| D | Base | 1439 | — | 19 | 0 | 0 | 19 | 1 | 1418 | 1 | 5 | 19.22 |
| D | Both | 1437 | — | 12 | 12 | 2 | 0 | 0 | 1438 | 3 | 1 | 20.27 |
| E | Base | 720 | 99.72 | 22 | 0 | 0 | 22 | 5 | 719 | 693 | 10 | 22.88 |
| E | Both | 720 | 99.71 | 34 | 34 | 0 | 0 | 4 | 720 | 716 | 6 | 22.30 |

Base rejected 196 presentations across the five scenes. The combined arm recovered
184 of 184 eligible attempts, including 76 that crossed cleanup records.
The numbers differ because command publication and consumption race
between runs. The combined arm had zero rejections. The validation barrier
passed in every run. Each recovered presentation enters the ordinary
queue. New canvas tags increased by 151 in total. E gained just one new
tag despite 34 recoveries, and C gained none. At half rate, recovering a
present can deliver a repeated tag. In D the canvas window included one
more new tag than the field window, consistent with the reporting boundary.

### Audio after restore in the first pass

The worklet observes 240,000 stereo frames per replay, starting at the
flush acknowledgement. Wait is the longest time spent awaiting field
admission in the separate five-second worker window. First is time to
the first nonzero worklet sample. Missing counts output frames the ring
could not supply, with After giving the subset after first signal. Signal
is time with nonzero PCM on either channel. Quiet is the longest run of
zeros after first signal and includes any missing frames in that run.
Skips and fills are Dolphin mixer events. Late counts output underrun
callbacks after the first five seconds of the browser profile.
The [three clocks](ARCHITECTURE.md#phase-5e-playback-probes) start at
different points. All time columns below are milliseconds.

| Scene | Arm | Wait | First | Missing | After | Signal | Quiet | Skips | Fills | Late |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | Base | 977.2 | 1046.5 | 872.0 | 0.0 | 3885.1 | 21.0 | 0 | 114 | 0 |
| A | Both | 938.0 | 664.2 | 0.0 | 0.0 | 3919.4 | 33.0 | 2 | 161 | 0 |
| A | GPU | 1002.5 | 1062.7 | 893.3 | 0.0 | 3870.0 | 20.7 | 0 | 114 | 0 |
| A | Audio | 1056.0 | 279.2 | 0.0 | 0.0 | 3799.9 | 71.2 | 2 | 153 | 0 |
| B | Base | 780.8 | 853.8 | 698.7 | 29.3 | 4056.5 | 29.3 | 1 | 94 | 0 |
| B | Both | 772.2 | 737.2 | 0.0 | 0.0 | 4053.0 | 33.0 | 2 | 139 | 0 |
| C | Base | 704.2 | 21.3 | 600.0 | 600.0 | 4376.9 | 584.0 | 2 | 51 | 0 |
| C | Both | 699.7 | 10.7 | 0.0 | 0.0 | 4983.8 | 0.1 | 1 | 86 | 0 |
| D | Base | 1468.3 | 10.7 | 1565.3 | 1565.3 | 3424.0 | 1352.0 | 0 | 154 | 0 |
| D | Both | 1531.7 | 10.7 | 0.0 | 0.0 | 4638.2 | 6.2 | 0 | 239 | 0 |
| E | Base | 289.2 | 202.3 | 344.0 | 336.0 | 4406.8 | 178.7 | 1 | 91 | 0 |
| E | Both | 789.1 | 388.1 | 0.0 | 0.0 | 4306.4 | 34.3 | 1 | 146 | 0 |

Without service the ring ran dry for 4.08 seconds across 25 seconds of
observation. About 2.53 seconds occurred after first signal. With service
the ring never ran dry. Field admission still stalled for as long as
1.53 seconds, but the worker could refill while waiting. The target
was 120 ms throughout the initial snapshots. Prefill took 10.7 ms except
in C Base, where it took 21.3 ms.

On A, changing only the GPU removed the rejections but left 893 ms of
missing audio. Changing only audio kept the ring supplied but left 56
rejections. On C and D the longest silent intervals after first signal
fell from 584 to 0.1 ms and from 1,352 to 6.2 ms. On E first signal came
186 ms later, even though the longest subsequent silence fell by 144 ms.

The five paired runs had 504 mixer fills in Base and 771 in Both. Dolphin
can repeat or fade buffered audio when guest samples run short. Nonzero
output does not establish that the samples are new or that the transition
sounds clean. The next audio check should compare mixer output with the
guest source during cold stalls. Keep the two switches independent.

### Second pass through the suite

After the ordinary and region host checks, we ran the same twelve trials
with the suite command. The offline check reproduced its output byte for
byte. The probe and host digests matched the first pass. For each scene,
browser, input trace and installed plan counts also matched. Time columns
are in milliseconds. The headings use the same definitions as above.

| Scene | Arm | Fresh | Real time % | Recovered | Rejects | Drops | Canvas | Gaps | Wait p99 | First | Missing | Signal | Quiet | Skips | Fills | Late |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | Base | 1440 | 100.01 | 0 | 60 | 5 | 1375 | 2 | 22.75 | 1057.1 | 904.0 | 3875.6 | 20.7 | 0 | 110 | 0 |
| A | Both | 1440 | 100.01 | 60 | 0 | 11 | 1429 | 0 | 23.38 | 487.9 | 0.0 | 3843.3 | 34.4 | 0 | 159 | 0 |
| A | Audio | 1440 | 100.02 | 0 | 67 | 8 | 1365 | 3 | 21.46 | 182.5 | 0.0 | 3745.4 | 143.5 | 2 | 165 | 0 |
| A | GPU | 1440 | 100.03 | 72 | 0 | 9 | 1431 | 0 | 23.75 | 1059.5 | 893.3 | 3874.3 | 19.6 | 2 | 114 | 0 |
| B | Base | 1440 | 100.00 | 0 | 51 | 9 | 1380 | 1 | 23.72 | 822.4 | 677.3 | 4093.4 | 21.7 | 2 | 92 | 0 |
| B | Both | 1440 | 100.01 | 38 | 0 | 14 | 1427 | 0 | 24.25 | 690.3 | 0.0 | 4095.3 | 32.9 | 1 | 132 | 0 |
| C | Base | 720 | 100.00 | 0 | 37 | 4 | 720 | 17 | 20.87 | 10.7 | 613.3 | 4374.2 | 594.7 | 2 | 47 | 0 |
| C | Both | 720 | 100.00 | 50 | 0 | 11 | 720 | 12 | 23.61 | 10.7 | 0.0 | 4984.5 | 0.0 | 1 | 83 | 0 |
| D | Base | 1438 | — | 0 | 22 | 0 | 1415 | 5 | 19.83 | 10.7 | 1453.3 | 3536.0 | 1330.7 | 0 | 158 | 0 |
| D | Both | 1438 | — | 23 | 0 | 0 | 1438 | 3 | 19.14 | 10.7 | 0.0 | 4635.5 | 74.5 | 0 | 234 | 0 |
| E | Base | 720 | 99.71 | 0 | 19 | 3 | 720 | 9 | 20.91 | 179.8 | 397.3 | 4368.1 | 200.0 | 1 | 85 | 0 |
| E | Both | 720 | 99.68 | 26 | 0 | 5 | 720 | 6 | 22.67 | 477.4 | 0.0 | 4287.0 | 20.8 | 1 | 145 | 0 |

The combined arm recovered 197 eligible presents on this pass, 56 across
cleanup records. Base rejected 189. New canvas tags rose from 5,610 to
5,734. Gaps over 50 ms fell from 34 to 21. Queue drops rose from 21 to 41
after falling from 38 to 23 on the first pass. The gain in new pictures
was repeatable on A and B. A reduction in queue drops was not.

The five worklet windows went from 4.05 seconds missing in total to zero.
Mixer fills rose from 492 to 753. E again had later onset and a shorter
longest silence. On D that silence fell from 1,330.7 to 74.5 ms. The mixer
tradeoff persists even when the worklet always has samples to consume.

## Phase 5D guarded floating-point regions

**B reached real time in both run orders.** Emulation-thread CPU
time fell by about 52%. A and C were already paced at real time.
A used slightly more CPU and C changed direction between pairs.
Keep this a direct benchmark option. The short runs do not establish
native parity, sustained audio quality or game-wide correctness.

### Compiler comparison

Base is the Phase 5C region compiler. FE is the [guarded probe](ARCHITECTURE.md#phase-5d-floating-point-exception-modes).
Both use region execution, combined block dispatch, fast exits and
the same Rust admission policy. We changed only the compiler and its
entry checks. The comparison used the [direct protocol](test/desktop/README.md#compare-guarded-floating-point-regions)
on the same two physical cores, with fresh Chromium 145 processes and
hardware WebGPU. Each run prepared the disc in memory, restored the
same checkpoint for that scene, warmed for 300 fields and measured
1,440 fields, or 24.024 emulated seconds. We checked input file
identities, engine digests, controller replay, arithmetic and clocks.

A and B delivered 240 fresh guest pictures every 240 fields. The
additional C checkpoint has a different cadence. An independent
off/on pair with the previous engine yielded 120 in every period.
We required that rate in advance, with 720 fresh pictures and 720
explicit duplicates per run. Missing or pending pictures fail every
scene. In the exploratory C pair ordinary block execution took 17.60
CPU seconds and the Phase 5C regions took 7.62. Both reached real time.

F runs Base then FE. R runs FE then Base. Pairs ran B F, A R, C F, C R,
A F, B R. Both arms recorded presentation counters. CPU is time
scheduled on the emulation thread. Slow counts field intervals over
33.37 ms. Canvas counts new picture tags submitted by the worker.
Rejects occur before queue admission. Drops occur in the queue,
including repeated tags. These windowed counters use the reporting
swap timestamp, so the picture queued for one boundary can appear
on the other side. Audio counts output underruns including warmup,
and late counts the subset after five seconds.

| Scene | Order | Build | CPU s | Wall s | Real time % | Field p99 ms | Slow | Canvas | New/s | Rejects | Drops | Audio | Late |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | Base | 12.970 | 24.025 | 100.00 | 24.31 | 2 | 1313 | 54.65 | 57 | 69 | 260 | 0 |
| A | F | FE | 13.050 | 24.025 | 100.00 | 25.25 | 0 | 1311 | 54.57 | 59 | 69 | 264 | 0 |
| A | R | FE | 13.207 | 24.023 | 100.01 | 24.68 | 1 | 1323 | 55.07 | 74 | 43 | 284 | 0 |
| A | R | Base | 13.013 | 24.016 | 100.03 | 25.73 | 0 | 1313 | 54.67 | 75 | 52 | 228 | 0 |
| B | F | Base | 21.644 | 24.926 | 96.38 | 31.41 | 11 | 1333 | 53.48 | 38 | 69 | 35 | 0 |
| B | F | FE | 10.352 | 24.027 | 99.99 | 27.70 | 3 | 1352 | 56.27 | 44 | 45 | 72 | 0 |
| B | R | FE | 10.369 | 24.018 | 100.03 | 27.39 | 7 | 1344 | 55.96 | 38 | 58 | 88 | 0 |
| B | R | Base | 21.543 | 25.257 | 95.12 | 30.60 | 10 | 1365 | 54.04 | 30 | 44 | 31 | 0 |
| C | F | Base | 7.603 | 24.024 | 100.00 | 35.84 | 67 | 719 | 29.93 | 43 | 43 | 215 | 0 |
| C | F | FE | 7.482 | 24.024 | 100.00 | 36.39 | 57 | 719 | 29.93 | 32 | 46 | 219 | 0 |
| C | R | FE | 7.856 | 24.027 | 99.99 | 35.27 | 63 | 719 | 29.93 | 27 | 28 | 215 | 0 |
| C | R | Base | 7.501 | 24.024 | 100.00 | 36.93 | 75 | 718 | 29.89 | 37 | 25 | 215 | 0 |

* In B, FE cut CPU by 52.17% in F and 51.87% in R. Wall time fell
  3.61% and 4.91%. Fewer fields ran long in both pairs. Early audio
  underruns increased. The worker submitted more fresh pictures per
  second in both orders but fewer over the full R replay.
* A used 0.62% and 1.49% more CPU. Splitting regions at control
  instructions also affects code running with FE clear.
* In C the CPU change ranged from a 1.59% saving to a 4.74% increase.
  The worker submitted 718–719 fresh pictures. A dropped repeat in
  this scene need not represent a lost unique picture.

### How much work moved into regions

Separate diagnostic runs counted guest cycles in regions as a share
of total downcount less idle skips. Refusals count outer attempts.
The last two columns overlap. Module counts match even when the
generated entry maps differ. All compiled modules were accepted,
installed and live, with no module drops. Code MiB count submitted
Wasm payloads and exclude VM overhead.

| Scene | Build | Modules | Mapped PCs | Code MiB | Region cycles | Non-idle % | Refusals | FE0 | FE1 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | Base | 143 | 149711 | 136.73 | 5228917336 | 97.66 | 0 | 0 | 0 |
| A | FE | 143 | 149711 | 136.72 | 5227364172 | 97.63 | 0 | 0 | 0 |
| B | Base | 207 | 220910 | 151.21 | 260591490 | 6.31 | 297261 | 297261 | 297261 |
| B | FE | 207 | 220907 | 151.20 | 4012758741 | 97.19 | 41282 | 41282 | 41282 |
| C | Base | 113 | 102819 | 80.49 | 5141279322 | 92.61 | 0 | 0 | 0 |
| C | FE | 113 | 102814 | 80.48 | 5141000664 | 92.60 | 0 | 0 | 0 |

B moved from 6.31% to 97.19% active cycle coverage. When the exception
enable mask and FEX are clear, the probe can continue through arithmetic
even with the FE bits set. It stops before FPSCR control or MSR writes
so ordinary dispatch can deliver an exception at the right instruction.
The [assembled-region oracle](test/region-fe-oracle.mjs) matched Dolphin
in 106 cases with FPRF enabled and 106 with it disabled. These are
synthetic comparisons. Matched picture counts alone cannot verify
gameplay state or pixels.

### Presentation queue experiment

A separate pair per scene kept FE fixed. Observe uses the pinned
queue policy. Bounded lets the older of two waiting pictures go first
if the presenter would otherwise discard it to catch up and its age
is within 1.5 refresh intervals, capped at 25 ms. The change leaves
intentional game pacing and the late-frame path alone. We measured
submission gaps over 50 ms, decisions changed (Kept) and time from
enqueue to canvas submission. Catch-up is a subset of queue drops.
No encoder counts rejected submissions for which the renderer had no
command encoder. The measurement does not infer whether an earlier
drain submitted the matching texture.

| Scene | Policy | Canvas | New/s | Gaps | Drops | Catch-up | Rejects | No encoder | Kept | Wait p99 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | observe | 1323 | 55.09 | 2 | 52 | 51 | 65 | 65 | 0 | 18.11 |
| A | bounded | 1367 | 56.91 | 1 | 6 | 2 | 66 | 66 | 286 | 23.55 |
| B | observe | 1349 | 56.15 | 2 | 47 | 47 | 44 | 44 | 0 | 18.70 |
| B | bounded | 1384 | 57.6 | 1 | 13 | 10 | 44 | 44 | 215 | 24.33 |
| C | observe | 720 | 29.97 | 23 | 18 | 18 | 31 | 31 | 0 | 17.31 |
| C | bounded | 718 | 29.89 | 10 | 5 | 4 | 27 | 27 | 192 | 22.85 |

A and C ran bounded first. B ran observe first. Bounded reduced queue
drops but increased p99 queue wait. In A and B the worker submitted
44 and 35 additional fresh pictures respectively. In C, many submitted
tags repeat. Bounded delivered two fewer fresh pictures despite fewer
drops. This is a single pair per scene. Queue wait does
not measure end-to-end input latency.

All pre-queue rejections in these pairs came from the missing encoder
path. The decoder can end a drain between a backbuffer pass and its
present command. Investigate whether the **same** texture was submitted
successfully in the previous drain. Do not treat every missing encoder
as success. A restore, a new pass or a different device could invalidate
the earlier submission. Keep ordinary presentation unchanged until the
ownership and latency checks hold across longer runs.

## Phase 5C direct region execution

**Keep the [direct region build](browser/README.md#experimental-region-compilation)
opt-in.** A reached real time in both orders with about half the
emulation-thread CPU time. The presenter dropped more frames and
early audio underruns increased. B spent only 6.31% of active guest
cycles in regions and had no repeatable elapsed-time improvement.

### Direct timing pairs

We ran the [direct replay protocol](test/desktop/README.md#compare-direct-region-execution)
with the same two saves, raw disc contents, held input and clock and
arithmetic settings as Phase 5B. Each process used a fresh Chromium
145 with hardware WebGPU and two logical CPUs on separate physical
cores. We checked the disc and state file identities and engine digests
around each replay. F ran off then on, R ran on then off. The sequence
was A F, B R, B F, A R.

Both timing arms used the same instrumented engine with combined
block dispatch and fast exits. The worker paced fields with full idle
synchronization. The uninstrumented demo uses ordinary engine dispatch
and was tested for session behavior separately. Preparation preceded
restore. We excluded 300 warmup fields from CPU and wall time. Each
of six periods produced 240 fresh guest pictures in all 16 replays
including diagnostics and display trials. Matching counts cannot
establish pixel, audio or full architectural state equivalence.

CPU is time scheduled on the emulation thread. Wall covers 24.024
emulated seconds. P99 and slow counts refer to field intervals, with
a slow threshold of two nominal fields (33.37 ms). Gaps count canvas
submission intervals above 50 ms. Gaps, presenter drops and audio
underruns include warmup. Late counts underruns after the first five
seconds of the audio observation.

| Scene | Order | Regions | CPU s | Wall s | Real time % | P99 ms | Slow | Gaps | Drops | Audio | Late |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | off | 25.811 | 29.664 | 80.99 | 29.43 | 6 | 35 | 4 | 74 | 0 |
| A | F | on | 13.152 | 24.014 | 100.04 | 24.28 | 2 | 25 | 59 | 228 | 0 |
| A | R | on | 13.257 | 24.019 | 100.02 | 25.02 | 0 | 23 | 84 | 256 | 0 |
| A | R | off | 25.891 | 29.877 | 80.41 | 28.69 | 3 | 40 | 1 | 74 | 0 |
| B | F | off | 21.692 | 24.758 | 97.04 | 30.13 | 7 | 18 | 51 | 11 | 0 |
| B | F | on | 21.635 | 24.915 | 96.42 | 30.08 | 10 | 11 | 70 | 0 | 0 |
| B | R | on | 21.833 | 24.791 | 96.91 | 30.01 | 8 | 17 | 73 | 31 | 0 |
| B | R | off | 21.954 | 25.242 | 95.17 | 30.69 | 10 | 21 | 57 | 31 | 0 |

In A, CPU time fell 49.04% in F and 48.80% in R. Wall time fell
19.05% and 19.61%. The direct host paces the guest, so reaching 100%
here says little about uncapped headroom or native parity. In B, CPU
time fell 0.26% and 0.55%. Elapsed time rose 0.64% in F and fell 1.79%
in R. Two pairs cannot establish a small speedup.

### Canvas submissions during the measured fields

A separate on-first pair in A and off-first pair in B captured drop
counters on each canvas submission. Two page marks mapped worker
timestamps to the trace clock. The measured offset changed by at most
0.003 ms. We used the last submission at or before each guest boundary
and attributed drops to the first submission reporting them. Prior
counts drops between the initial post-restore reading and field zero.
New counts submissions with a fresh guest tag. Gaps include the edges
of the measurement window.

| Scene | Regions | New | New/s | P99 ms | Longest ms | Gaps above 50 ms | Drops | Prior |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | on | 1287 | 53.58 | 36.34 | 52.59 | 6 | 81 | 10 |
| A | off | 1346 | 45.82 | 50.27 | 68.91 | 14 | 1 | 0 |
| B | off | 1330 | 53.13 | 35.82 | 53.69 | 6 | 63 | 7 |
| B | on | 1337 | 54.58 | 35 | 52.56 | 3 | 62 | 5 |

A submitted more new pictures per second with fewer long gaps, but
fewer pictures over the whole replay. The presenter reported 81
drops during play and another 10 beforehand. The gap between guest output
and canvas submissions also includes work outside the drop counter.
These samples do not measure physical display refresh or prove the
cause of missing submissions. Treat the single pair as a diagnostic.

### Installed work and actual execution

The [session adapter](ARCHITECTURE.md#phase-5c-direct-region-adapter)
uses the pinned translator and a [Rust transfer limit](compiler/audit/memory.md#direct-region-transfers).
Every enabled run deferred six plan items, submitted all compiled
modules and kept every submission live. No queue decline, CPU refusal,
stale submission or module drop was reported. Preparation times come
from the two enabled timing runs. Installation can overlap preparation.
Transferred MiB include metadata. Code MiB sum installed Wasm payloads.
Neither figure measures VM memory.

| Scene | Preparation s | Installation ms | Modules | Mapped PCs | Transfer MiB | Code MiB | Region cycles | Non-idle share |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 5.57–5.73 | 383–392 | 143 | 149,711 | 137.57 | 136.73 | 5,228,916,923 | 97.66% |
| B | 7.63–7.66 | 460–468 | 207 | 220,910 | 152.45 | 151.21 | 260,603,526 | 6.31% |

Separate diagnostic runs counted guest downcount consumed inside
regions including chains. We divided by total downcount minus idle
skips. Both shares agree with the [standalone measurements](#what-the-regions-ran).
There were zero outer mode refusals in A. Every one of B's 297,182
outer mode refusals had both MSR.FE0 and MSR.FE1 set.

### Floating-point exception modes

A [second diagnostic](test/guest-region.h) counted visits inside the
block scanner, including internal links missed by the outer check.
It looked up PCs in the live map without verifying code or priming a
lookup. Visits can repeat at one address and carry different cycle costs.

* A recorded 1,892,263 visits and none had either FE bit set.
* In B, 607,429,801 of 607,809,085 visits had at least one FE bit set.
  Of these, 603,131,685 passed the other observed entry restrictions
  and had no pending CPU exception. At 596,216,106 visits the PC mapped
  to a live region. Only 126,370,456 of those visits found a region
  already verified.
* At the mapped visits, no FPSCR exception enable or FEX bit was set.
  There were 296,417,105 visits without a full Wasm block descriptor,
  63,798,541 with a full descriptor reporting FP instructions and
  236,000,460 with a full descriptor reporting none.

The [pinned emitter](compiler/audit/wasm.md#region-compiler) assumes
the FE bits were checked before executing generated FP code. A clean
FPSCR sample at entry gives no guarantee about a later instruction.
Keep that restriction. A next experiment could measure safe spans
ending before an FPU instruction or a change to MSR or FPSCR. Any new
mode needs distinct compiler identity, validation at entry and on
linked transfers, and differential tests against Dolphin for exception
delivery, exit PC, registers, memory, budget and invalidation. The
current compiled-program oracle does not prove region equivalence.

## Phase 5B region execution and conditional branches

**Test region support in the direct host behind an experimental flag.**
In the standalone WebGPU player the inherited region compiler cut
emulation-thread CPU time by 52.8–53.3% in A and brought uncapped
throughput above real time.
In B the timing difference changed sign. The [integer fallthrough census](#could-one-conditional-fallthrough-cover-enough-work)
found fewer than three removable dispatches per thousand entries in
either scene. Keep that example for Rust correctness tests and focus
performance work on coverage, safe memory operations and mode changes.

### Warm standalone replays

We used [one instrumented build](test/desktop/README.md#compare-warm-regions-and-count-conditional-branches)
for both arms. F runs off then on, R runs on then off. The groups ran
A F, B R, B F, A R. Each invocation launched a fresh Chromium 145 on
two logical CPUs on separate physical cores. The worker used WebGPU,
off-thread compilation, full idle synchronization and audio. Each
replay restored the same scene, warmed up for 300 fields and recorded
six periods of 240 fields. Guest input, arithmetic mode and clocks
matched. All periods produced 240 fresh guest pictures.

The timing rows use thread tracing with execution diagnostics, CPU
sampling and the background region sampler disabled. CPU is time
scheduled on the emulation thread. Wall is elapsed time for 24.024
emulated seconds. P99 and slow counts refer to field intervals. Slow
means longer than two nominal fields, about 33.37 ms. Presents are
worker presentations. Audio counts underruns, and late counts those
after the first five seconds. Both browser counters include warmup.

| Scene | Order | Regions | CPU s | Wall s | Real time % | P99 ms | Slow | Presents | Audio | Late |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | off | 27.159 | 30.116 | 79.77 | 30.12 | 6 | 1730 | 32 | 0 |
| A | F | on | 12.828 | 16.425 | 146.26 | 19.82 | 0 | 1229 | 3 | 0 |
| A | R | on | 12.593 | 16.156 | 148.70 | 20.73 | 0 | 1215 | 7 | 0 |
| A | R | off | 26.940 | 29.898 | 80.35 | 30.05 | 4 | 1726 | 32 | 3 |
| B | F | off | 22.984 | 25.097 | 95.72 | 31.30 | 11 | 1681 | 12 | 0 |
| B | F | on | 23.101 | 25.413 | 94.53 | 31.51 | 12 | 1687 | 9 | 4 |
| B | R | on | 23.136 | 25.615 | 93.79 | 30.80 | 11 | 1680 | 18 | 0 |
| B | R | off | 23.549 | 25.855 | 92.92 | 31.02 | 10 | 1698 | 4 | 0 |

In A, enabling regions cut elapsed time by 45.46% in F and 45.96% in R.
Emulation-thread CPU fell by 52.77% and 53.25%. P99 field duration fell
in both orders. The ordinary block counter fell from over 362 million
entries to about 95 thousand. Region execution bypasses that counter.

In B, elapsed time increased by 1.26% in F and decreased by 0.93% in R.
CPU increased by 0.51% in F and decreased by 1.76% in R. P99 also changed
direction. Four audio underruns occurred after the first five seconds in
the enabled F run. A separate disabled A trial had three late underruns.
These results do not establish an audio improvement.

**Paced check.** One additional enabled run per scene used Dolphin's
normal speed limit. A reached real time with zero recorded underruns.
B fell short, with 15 slow fields and 24 early audio underruns.
These checks are separate from the paired timings. In A the browser
loaded 143 modules, but the CPU reported one drop and 142 live modules
(140,595,609 installed bytes) before the first measured field. B had all
207 installed. Both snapshots were stable throughout each run. There
was no paced disabled control.

| Scene | Order | Regions | CPU s | Wall s | Real time % | P99 ms | Slow | Presents | Audio | Late |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | paced | on | 13.455 | 23.993 | 100.13 | 20.07 | 0 | 1651 | 0 | 0 |
| B | paced | on | 22.701 | 25.296 | 94.97 | 35.89 | 15 | 1674 | 24 | 0 |

The standalone counter records Dolphin's fresh guest pictures, independent
of how often the worker presents them. In A the uncapped enabled player
presented fewer frames in a shorter interval. Browser samples bracket
the replay, so these counts cannot identify which guest picture reached
a display. Neither the input check nor the picture count establishes
pixel or machine-state equivalence. The separate [direct trace](test/desktop/README.md#trace-repeated-pictures)
is available only for the branch census here.

### Preparation and memory

The pinned optimizer reads the raw disc header to identify a title.
The compressed originals booted but did not activate optimization. We
made temporary full raw copies and compared each digest with Dolphin's
logical disc digest. Both arms used the same raw copy. We checked file
identity, size and modification time for each input and pinned build
digests across the comparisons. The direct diagnostic used the original
compressed images. We compare speeds only within the standalone player.

Each process ran the cold planner and compiler first, even for the
disabled arm. We then closed that player, reopened the same origin,
waited for warm optimization when enabled and allowed three seconds
before restoring the checkpoint. This compares the two complete warm
configurations. Cache preparation, boot and pre-restore work are outside
the timing window. The optimizer may overlap other startup work.

Across the eight unlimited trials the optimizer reported 16.30–18.36 s
of cold work in A and 18.98–21.55 s in B. The warm optimizer compiled
zero new modules. The CPU recorded 463–517 ms of installation in A and
291–297 ms in B, outside the measured periods. These are component
times. They cannot be added to estimate user-visible startup delay.

These costs matter for a first launch. Accepted Wasm payloads alone
totaled 136.73 MiB in A and 151.21 MiB in B. See the
[memory accounting limits](compiler/audit/memory.md#what-the-current-probes-account-for).
Two orders on one machine and a short paced check cannot establish
sustained performance or qualify a rollout.

### What the regions ran

Each diagnostic reset the counters on the emulation thread immediately
before the first measured field. The [CPU probe](test/guest-region.h)
also snapshots the four cumulative guard counters separately.
In the diagnostics and all eight unlimited timing runs the browser
loaded every compiled module from the cold pass. All were installed
and live at both boundaries. Neither scene recorded an installation
refusal, HLE refusal, dropped module or change in installed bytes during
these runs. The separate paced check in A is described above.

| Scene | Planned | Compiled | Deferred | Installed bytes | Mapped entries | Total cycles | Idle skips | Region cycles | Share of non-idle |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 149 | 143 | 6 | 143,367,378 | 149,711 | 11,776,322,961 | 6,422,181,256 | 5,228,917,336 | 97.66% |
| B | 213 | 207 | 6 | 158,550,967 | 220,910 | 11,702,454,832 | 7,573,483,902 | 260,608,136 | 6.31% |

The cycle columns use changes in Dolphin's instruction budget, including
slice overshoot. Region share divides cycles charged inside region calls
by total cycles less idle skips. The separate guest clock advanced
11,675,664,000 ticks in both diagnostics. Coverage describes guest work.
Host CPU savings must come from the clean timing runs.

| Scene | Outer calls | No entry | Stops | Block chain breaks | Region chains | Missing target | Chain refused | Mode refusals |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 4,455,980 | 4,122 | 16,035 | 629,402 | 80,092,981 | 598,583 | 1 | 0 |
| B | 233,773 | 4,809 | 0 | 186,810 | 762,284 | 182,004 | 0 | 291,021 |

A block chain breaks when a region could take over. One outer call can
chain many times. Neither diagnostic recorded a chain budget exit or
filter false hit. In B, both FE0 and FE1 were set on every mode refusal.
The reasons overlap. Neither little-endian mode nor disabled paired
loads contributed. The mode check precedes the exact lookup, so these
refusals cannot identify the number of additional executable regions
or prove which check alone limited coverage. Keep the
[exception and mode guards](compiler/audit/wasm.md#region-compiler).

### Could one conditional fallthrough cover enough work?

**Defer the integer-only pair as a performance project.** Two direct
census runs per scene measured the [proposed subset](compiler/README.md#first-candidate)
in A, B, B, A order. The census suppresses its speed and keeps the
existing compiler and static resolver in control. The tables give
arithmetic means of the two counts. Branches refer to descriptor tails,
including bodies that may have stopped early.

| Scene | Compiled entries | Full descriptors | Branch tails | Control excluded | Memory | Floating point | Other | Eligible |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 362,953,162 | 361,923,446 | 175,460,616 | 6,628,681 | 136,923,804 | 210,631 | 55,568 | 31,641,932 |
| B | 321,834,609.5 | 321,799,919.5 | 156,370,011 | 3,993,997 | 138,621,071.5 | 105,546 | 178,578 | 13,470,818.5 |

Memory was the first exclusion for 78.0% of branch tails in A and 88.6%
in B. This does not imply that adding loads alone would admit those
blocks. Other exclusions can apply to the same body.

| Scene | Taken | Fallthrough | Out of budget | Unsafe | Unlinked | Partial target | Complex target | Continued | Disjoint |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 23,867,935 | 7,773,997 | 2,491 | 146,498 | 66 | 2,310,430 | 4,935,361 | 379,151 | 375,340 |
| B | 8,566,420.5 | 4,904,398 | 1,908 | 152,292 | 57 | 2,230,647.5 | 1,588,197 | 931,296.5 | 931,296.5 |

Neither scene had a separate stop on an eligible fallthrough.
[Unsafe boundaries](ARCHITECTURE.md#phase-5b-compiler-measurements)
include pending exceptions, helper activity and incompatible modes.
A continuation needs a complete, supported successor on an existing
live static link. Compiling across currently unlinked edges or stopping
inside the second block would change the question.

| Scene | Disjoint / all entries | Dirty GPR writes | Forwardable loads | Overwritten before load | Overwritten / dirty |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 0.103% | 857,089 | 41,602 | 193,470 | 22.57% |
| B | 0.289% | 2,823,935.5 | 573,297 | 1,182,929 | 41.89% |

The register counts include overlapping continuations. Each dirty source
register counts once per edge. A later overwrite can eliminate the first
store only along the continuation. Early exits still need the value.
The disjoint column estimates how many dispatches a two-block compiler
could remove at most under these restrictions.

The [Phase 4O](#phase-4o-compiled-block-entry) `both` controls used the same
direct engine bytes, original input files and replay. Divide the earlier
wall deficit by the disjoint count to estimate the savings needed from
each pair, assuming every CPU nanosecond saved reduces elapsed time by
one nanosecond. That requires **15,816–15,859 ns** per pair in A and
**913–923 ns** in B. Even a 5% CPU reduction would need 3,457–3,472 ns
and 1,162–1,164 ns respectively. The earlier thread CPU time spread
over all entries averaged about 72 ns and 67 ns. These are scale
estimates. We did not time individual pairs or implement a new emitter.

All four census runs also matched the controls and standalone diagnostics
on input, clocks, fused arithmetic and fresh pictures. The direct picture
trace recorded 5,760 fresh fields with no duplicates, missing output or
pending pictures. It recorded no GPU readbacks, missing pipelines,
missing bind groups or skipped draws. No audio underruns occurred after
the first five seconds in those four runs.

## Phase 4O compiled block entry

**Keep ordinary dispatch as the default.** Reusing the decoded callback
cut emulation-thread CPU time by 2.37% relative to the earlier four-block
engine in A. In B the difference changed sign with run order. The new
engine still needed 3.66% more CPU time in A and 8.29% more in B than
ordinary dispatch. Ordinary dispatch took less CPU time in every matched
period in both scenes.

### What changed

The [new scanner](ARCHITECTURE.md#phase-4o-compiled-block-entry)
checks for a path when it sees the first complete compiled callback at
block entry. It avoids a second callback decode on a miss. The experiment
keeps the compiler, live link checks and timing charges fixed.

The [matched runner](test/desktop/README.md#compare-compiled-block-entry)
used the same two saved scenes and controller inputs as Phase 4N.
The control (`both`) uses direct single-block dispatch and optimized
exits. It and the original four-block build (`join`) matched the Phase 4N
binaries byte for byte. Each four-block build trained for 240 fields,
installed 128 paths and ran them for 60 warmup fields.
Each trial then measured 1,440 fields, or 24.024 guest seconds.
`-track` marks stateful helpers without looking up a path.
`-lookup` also counts eligible starts and always uses ordinary dispatch.
Both `join` and the new `entry` engine execute eligible paths when
run without a suffix.

Speed is percent of real time. CPU is total time on the emulation thread.
The last column divides this time by compiled entries. It includes
all work on the thread, including work outside compiled code. Means use
the two trial orders per scene. Differences use unrounded data.

| Scene | Engine | Speed % | CPU ms | CPU vs both % | ns per entry |
| --- | --- | ---: | ---: | ---: | ---: |
| A | both | 80.16 | 26006 | 0.00 | 71.65 |
| A | join-track | 79.27 | 26016 | 0.04 | 71.68 |
| A | entry-track | 79.76 | 26080 | 0.28 | 71.85 |
| A | join-lookup | 78.29 | 26692 | 2.64 | 73.54 |
| A | entry-lookup | 80.47 | 26248 | 0.93 | 72.32 |
| A | join | 75.39 | 27613 | 6.18 | 76.08 |
| A | entry | 77.22 | 26958 | 3.66 | 74.27 |
| B | both | 96.57 | 21658 | 0.00 | 67.30 |
| B | join-track | 92.81 | 22703 | 4.83 | 70.54 |
| B | entry-track | 93.78 | 22930 | 5.87 | 71.25 |
| B | join-lookup | 92.12 | 23059 | 6.47 | 71.65 |
| B | entry-lookup | 92.32 | 23091 | 6.61 | 71.75 |
| B | join | 90.56 | 23476 | 8.39 | 72.94 |
| B | entry | 90.11 | 23453 | 8.29 | 72.87 |

### Did the change save CPU time?

Each row subtracts the first engine from the second. Negative CPU
differences and positive speed differences favor the second. The last
column counts periods with less CPU time across the two orders, each
split into six corresponding 240-field periods. Adjacent periods share
one browser session and are correlated.

| Scene | Comparison | Forward ms | Reverse ms | Mean ms | CPU % | Speed change in points | Lower CPU out of 12 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | join-track → entry-track | 132 | -6 | 63 | 0.24 | 0.49 | 4 |
| A | join-lookup → entry-lookup | -545 | -344 | -444 | -1.66 | 2.18 | 11 |
| A | join → entry | -1047 | -261 | -654 | -2.37 | 1.83 | 12 |
| A | both → entry | 719 | 1186 | 952 | 3.66 | -2.95 | 0 |
| B | join-track → entry-track | 121 | 332 | 227 | 1.00 | 0.97 | 3 |
| B | join-lookup → entry-lookup | -174 | 237 | 32 | 0.14 | 0.19 | 5 |
| B | join → entry | 254 | -298 | -22 | -0.09 | -0.45 | 7 |
| B | both → entry | 1749 | 1841 | 1795 | 8.29 | -6.45 | 0 |

In A, the new scanner recovered about 41% of the earlier four-block
engine's excess CPU time. Speed rose from 75.39% to 77.22% of real time,
still below the control's 80.16%. Even with execution disabled, the new
lookup trial saved CPU time in both orders.

In B, the new engine saved 298 ms in reverse order and cost 254 ms in
forward order. Mean speed fell from 90.56% to 90.11% of real time. The
control averaged 96.57%. The new Track trial alone used 1,272 ms more
CPU time than the control, accounting for most of the 1,795 ms gap
before any measured plan lookup. That difference includes the effects
of warmup, code layout, helper tracking and scanner branches.

### Where time went

Within each engine, subtracting Track from Lookup includes the checks
and hit counting. Execute replaces that bypass with guarded execution
and can skip overlapping starts. The differences show the net effect
of each policy. They do not measure individual instructions. Hits
count bypasses in Lookup. Attempts, the percentage reaching all four
blocks and the share of compiled entries handled by internal transfers
come from Execute.

| Scene | Engine | Lookup − Track ms | Execute − Lookup ms | Execute − Track ms | Hits M | Attempts M | Full % | Internal % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | join | 676 | 920 | 1596 | 65.67 | 25.00 | 74.85 | 16.62 |
| A | entry | 168 | 710 | 879 | 65.67 | 25.00 | 74.85 | 16.62 |
| B | join | 355 | 417 | 772 | 21.48 | 12.66 | 68.07 | 8.70 |
| B | entry | 161 | 363 | 523 | 21.48 | 12.66 | 68.07 | 8.70 |

Only 16.62% of compiled entries in A and 8.70% in B ran through an
internal transfer. At that coverage the new engine would need to save
14.30 ns per interior check in A and 56.01 ns in B just to match
ordinary dispatch, assuming nothing else changed. This divides excess
CPU time by successful transfers plus rejected transitions, as in
[Phase 4N](#what-would-faster-boundary-checks-need-to-save).
The earlier [sampled cost of the two boundary functions](#cost-of-checking-each-boundary)
was about 11–12 ns per check in another build.

Before further tuning those checks, measure a build with the ordinary
scanner unchanged for all unselected blocks. A dedicated callback for
selected starts could isolate the cost paid by the rest of the stream.
It would need the same live target validation, invalidation and charge
tests as this experiment.

### Replay checks and limits

Each trial used a fresh Chromium 145 session with direct WebGPU, audio,
two physical cores, full idle synchronization and a regular timer.
Thread tracing was on and CPU sampling was off. Groups ran A forward,
B reverse, B forward and A reverse. The [two lists](test/desktop/README.md#compare-compiled-block-entry)
put `entry-lookup` in the middle for A and `entry-track` in the middle
for B in both orders. Two orders on one machine cannot isolate browser
compilation, code layout or other run-to-run variation.

All 168 periods produced exactly 240 fresh pictures each, 40,320 total.
No missing, duplicate or pending pictures, GPU readbacks, skipped draws,
missing pipelines or missing bind groups were recorded. Controller
input, guest clock and arithmetic mode matched. No captures were denied,
observations missed, targets untracked or installations rejected.
Audio underruns occurred only in the first five seconds. Fresh pictures
do not guarantee smooth pacing. Canvas submission gaps over 50 ms
remained, and the new engine's P99 field duration exceeded the control
in both orders of both scenes.

The [scanner tests](test/dispatch/scan.cpp) matched 252 cases per
configuration across nine variants. They count plan lookups on compiled
entries and break training at invalid links, helpers, changed machine
state, prefixes, prologues and interpreted blocks. Differential checks
matched 644 ordinary programs per engine, 176 C++ emitter cases per
joined engine and 164 earlier JavaScript paths.

<details>
<summary>Timing and playback for all 28 trials</summary>

F and R identify forward and reverse order. Slow counts fields taking
over twice the nominal interval. P99 is field duration. Flush sums GPU
waits. Gaps count canvas submission intervals over 50 ms including
capture edges. Audio counts underruns over the capture and after
the first five seconds.

| Scene | Order | Engine | Speed % | CPU ms | Entries M | Slow | P99 ms | Flush ms | Gaps | Audio | After 5 s |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | both | 80.14 | 26064 | 362.95 | 3 | 29.00 | 1091 | 37 | 85 | 0 |
| A | F | join-track | 78.88 | 26001 | 362.95 | 1 | 29.76 | 1045 | 41 | 78 | 0 |
| A | F | entry-track | 79.64 | 26133 | 362.95 | 2 | 29.93 | 1121 | 33 | 82 | 0 |
| A | F | join-lookup | 78.59 | 26593 | 362.95 | 3 | 29.79 | 1096 | 33 | 90 | 0 |
| A | F | entry-lookup | 80.75 | 26049 | 362.95 | 2 | 28.90 | 1059 | 41 | 81 | 0 |
| A | F | join | 74.66 | 27830 | 362.95 | 5 | 30.54 | 1131 | 47 | 66 | 0 |
| A | F | entry | 77.29 | 26783 | 362.95 | 1 | 29.35 | 1053 | 37 | 86 | 0 |
| A | R | both | 80.19 | 25948 | 362.95 | 2 | 28.46 | 1002 | 46 | 81 | 0 |
| A | R | join-track | 79.67 | 26032 | 362.95 | 1 | 30.15 | 1035 | 42 | 86 | 0 |
| A | R | entry-track | 79.88 | 26026 | 362.95 | 3 | 30.66 | 1058 | 41 | 93 | 0 |
| A | R | join-lookup | 77.99 | 26791 | 362.93 | 3 | 29.64 | 1098 | 41 | 89 | 0 |
| A | R | entry-lookup | 80.18 | 26447 | 362.95 | 1 | 28.06 | 1081 | 43 | 94 | 0 |
| A | R | join | 76.12 | 27395 | 362.95 | 4 | 30.75 | 1067 | 44 | 93 | 0 |
| A | R | entry | 77.15 | 27134 | 362.95 | 6 | 30.63 | 1014 | 35 | 85 | 0 |
| B | F | both | 96.58 | 21674 | 321.83 | 7 | 29.14 | 704 | 15 | 0 | 0 |
| B | F | join-track | 91.70 | 22886 | 321.83 | 14 | 31.55 | 633 | 21 | 19 | 0 |
| B | F | entry-track | 93.44 | 23006 | 321.84 | 6 | 31.48 | 603 | 22 | 27 | 0 |
| B | F | join-lookup | 92.01 | 23051 | 321.83 | 11 | 32.38 | 645 | 27 | 23 | 0 |
| B | F | entry-lookup | 92.51 | 22878 | 321.83 | 10 | 29.88 | 622 | 20 | 43 | 0 |
| B | F | join | 90.21 | 23170 | 321.83 | 11 | 31.63 | 604 | 22 | 27 | 0 |
| B | F | entry | 91.00 | 23424 | 321.83 | 7 | 30.47 | 582 | 21 | 27 | 0 |
| B | R | both | 96.55 | 21642 | 321.83 | 8 | 28.50 | 647 | 22 | 43 | 0 |
| B | R | join-track | 93.93 | 22521 | 321.84 | 9 | 30.24 | 610 | 23 | 35 | 0 |
| B | R | entry-track | 94.12 | 22854 | 321.83 | 11 | 32.20 | 590 | 17 | 39 | 0 |
| B | R | join-lookup | 92.24 | 23066 | 321.83 | 10 | 31.13 | 586 | 24 | 11 | 0 |
| B | R | entry-lookup | 92.12 | 23304 | 321.83 | 8 | 30.22 | 599 | 21 | 43 | 0 |
| B | R | join | 90.92 | 23782 | 321.83 | 11 | 32.39 | 544 | 24 | 31 | 0 |
| B | R | entry | 89.23 | 23483 | 321.83 | 8 | 31.56 | 600 | 20 | 27 | 0 |

</details>

<details>
<summary>Training and execution counters for both four-block builds</summary>

Bytes and omitted register loads describe the installed modules.
Warm counts joined attempts in the final 60 warmup fields. The
remaining columns cover the measured window. Inside counts successful
internal transfers. Equal preparation totals do not establish bytewise
identity of all generated paths.

| Scene | Order | Engine | Installed | Bytes | Omitted loads | Warm | Helpers | Bypassed | Attempts | Inside | Full | Halts |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | join-track | 128 | 719090 | 1034 | 1073117 | 57106645 | 0 | 0 | 0 | 0 | 0 |
| A | F | entry-track | 128 | 719090 | 1034 | 1073117 | 57106644 | 0 | 0 | 0 | 0 | 0 |
| A | F | join-lookup | 128 | 719090 | 1034 | 1073117 | 57106644 | 65674933 | 0 | 0 | 0 | 0 |
| A | F | entry-lookup | 128 | 719090 | 1034 | 1073117 | 57106645 | 65674933 | 0 | 0 | 0 | 0 |
| A | F | join | 128 | 719090 | 1034 | 1073117 | 57106645 | 0 | 24998409 | 60337994 | 18711566 | 102 |
| A | F | entry | 128 | 719090 | 1034 | 1073117 | 57106644 | 0 | 24998410 | 60337996 | 18711566 | 102 |
| A | R | join-track | 128 | 719090 | 1034 | 1073117 | 57106646 | 0 | 0 | 0 | 0 | 0 |
| A | R | entry-track | 128 | 719090 | 1034 | 1073117 | 57106644 | 0 | 0 | 0 | 0 | 0 |
| A | R | join-lookup | 128 | 719090 | 1034 | 1073117 | 57106644 | 65674933 | 0 | 0 | 0 | 0 |
| A | R | entry-lookup | 128 | 719090 | 1034 | 1073117 | 57106644 | 65674933 | 0 | 0 | 0 | 0 |
| A | R | join | 128 | 719090 | 1034 | 1073117 | 57106645 | 0 | 24998410 | 60337995 | 18711565 | 102 |
| A | R | entry | 128 | 719090 | 1034 | 1073117 | 57106644 | 0 | 24998410 | 60337996 | 18711566 | 102 |
| B | F | join-track | 128 | 327126 | 1318 | 498943 | 271219718 | 0 | 0 | 0 | 0 | 0 |
| B | F | entry-track | 128 | 327126 | 1318 | 499034 | 271219740 | 0 | 0 | 0 | 0 | 0 |
| B | F | join-lookup | 128 | 327126 | 1318 | 499051 | 271219757 | 21483462 | 0 | 0 | 0 | 0 |
| B | F | entry-lookup | 128 | 327126 | 1318 | 498939 | 271219740 | 21482632 | 0 | 0 | 0 | 0 |
| B | F | join | 128 | 327126 | 1318 | 499054 | 271219716 | 0 | 12658821 | 28010861 | 8616589 | 0 |
| B | F | entry | 128 | 327126 | 1318 | 498962 | 271219710 | 0 | 12658577 | 28010202 | 8616378 | 0 |
| B | R | join-track | 128 | 327126 | 1318 | 499034 | 271228430 | 0 | 0 | 0 | 0 | 0 |
| B | R | entry-track | 128 | 327126 | 1318 | 499035 | 271219758 | 0 | 0 | 0 | 0 | 0 |
| B | R | join-lookup | 128 | 327126 | 1318 | 499043 | 271219745 | 21483211 | 0 | 0 | 0 | 0 |
| B | R | entry-lookup | 128 | 327126 | 1318 | 498977 | 271219722 | 21482694 | 0 | 0 | 0 | 0 |
| B | R | join | 128 | 327126 | 1318 | 499037 | 271219735 | 0 | 12658347 | 28009763 | 8616237 | 0 |
| B | R | entry | 128 | 327126 | 1318 | 499055 | 271219738 | 0 | 12658838 | 28011097 | 8616707 | 0 |

</details>

## Phase 4N four-block dispatch costs

**Keep ordinary dispatch as the default.** Path lookup and joined
execution each increased emulation-thread CPU time in both scenes and
both orders. The complete experiment used 4.30% more CPU time in A
and 7.75% more in B than the control. Average speed fell from 80.53%
to 77.79% of real time in A and from 95.21% to 91.86% in B.

### Separating the work

The [four policies](ARCHITECTURE.md#phase-4n-measuring-dispatch-costs)
use the same experimental engine. Each trained until field 240, installed
128 four-block paths and ran with joining enabled through field 300.
The CPU then reset its counters and applied the selected policy for
1,440 fields (24.024 guest seconds). The fifth setting is the existing
`both` control. Its binary matched the [Phase 4M control](#phase-4m-four-block-gameplay)
byte for byte. The new experimental binary adds policy branches, so
compare settings within this phase.

* **Control** uses direct block dispatch and optimized exits.
* **Idle** keeps the experimental scanner and policy checks, with
  helper marking and lookup disabled during measurement.
* **Track** increments the stateful helper counter.
* **Lookup** adds plan lookup and eligibility checks. It counts hits
  and runs every block through the ordinary scanner.
* **Execute** enters those paths. Every internal transition rechecks
  the live link and the CPU state.

These are means of two orders on one machine. Speed is percent of real
time. CPU is time on the emulation thread. Each step compares mean CPU
time with the previous setting in the same scene, using unrounded data.

| Scene | Setting | Speed % | CPU ms | Step ms | Step % | vs control % |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | Control | 80.53 | 26021 | — | — | 0.00 |
| A | Idle | 81.06 | 25687 | -335 | -1.29 | -1.29 |
| A | Track | 81.18 | 25850 | 163 | 0.64 | -0.66 |
| A | Lookup | 79.47 | 26365 | 515 | 1.99 | 1.32 |
| A | Execute | 77.79 | 27139 | 775 | 2.94 | 4.30 |
| B | Control | 95.21 | 21765 | — | — | 0.00 |
| B | Idle | 92.91 | 22787 | 1022 | 4.69 | 4.69 |
| B | Track | 93.62 | 22659 | -127 | -0.56 | 4.11 |
| B | Lookup | 92.17 | 22930 | 270 | 1.19 | 5.35 |
| B | Execute | 91.86 | 23451 | 522 | 2.27 | 7.75 |

### Did the differences repeat?

Each difference below subtracts the first setting from the second.
Positive numbers mean more CPU time. The last column counts how many of
the twelve corresponding 240-field periods had a positive difference.
The six periods in a run share one process and do not provide six
independent repetitions.

| Scene | Change | Forward ms | Reverse ms | Mean ms | Mean % | Higher CPU periods / 12 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | Control → Idle | -806 | 136 | -335 | -1.29 | 5 |
| A | Idle → Track | 532 | -206 | 163 | 0.64 | 6 |
| A | Track → Lookup | 547 | 482 | 515 | 1.99 | 12 |
| A | Lookup → Execute | 937 | 612 | 775 | 2.94 | 12 |
| A | Control → Execute | 1211 | 1025 | 1118 | 4.30 | 12 |
| B | Control → Idle | 985 | 1058 | 1022 | 4.69 | 12 |
| B | Idle → Track | -121 | -134 | -127 | -0.56 | 3 |
| B | Track → Lookup | 336 | 204 | 270 | 1.19 | 11 |
| B | Lookup → Execute | 114 | 929 | 522 | 2.27 | 11 |
| B | Control → Execute | 1315 | 2057 | 1686 | 7.75 | 12 |

Lookup cost 515 ms in A and 270 ms in B on average. Running the
joined paths added a further 775 ms and 522 ms respectively. In B the
latter difference ranged from 114 ms to 929 ms and the speed change
reversed direction. The CPU differences were more consistent in sign
than the changes in speed.

Helper marking showed no consistent penalty across scenes. A changed
sign between orders. In B, Track took slightly less CPU time than Idle
even though it marked about 271 million calls. The unmodified control
in B was already faster than Idle in every period. That comparison
includes the layout of the compiled code, the remaining scanner and
helper branches and the effect of running joined code during warmup.
It cannot identify a single cause.

### What would faster boundary checks need to save?

These figures divide differences in mean CPU time by the mean number of
interior checks in Execute, including rejected checks. They show the
savings required **if only the boundary changed** and all call counts
stayed fixed. The last column uses the earlier 5% CPU improvement target.
None of the columns measures the cost of an individual instruction.

| Scene | Checks M | Match Lookup ns / check | Match Control ns / check | Beat Control by 5% ns / check |
| --- | ---: | ---: | ---: | ---: |
| A | 66.62 | 11.63 | 16.78 | 36.31 |
| B | 32.05 | 16.27 | 52.61 | 86.56 |

The [earlier samples](#cost-of-checking-each-boundary) put about 11–12 ns
per check in the two boundary functions. Those estimates came from a
different build. Even eliminating that amount of work would fall short
of matching the control in both scenes at the observed coverage.

The first change worth testing is to move plan lookup into the scanner's
existing compiled-block branch. Reuse the decoded operands and require
the first callback of a complete block. This avoids probing interpreted
entries and decoding callbacks twice. Keep the CPU's live resolver.
Moving prediction checks into generated WebAssembly alone would still
require checking the current target and accounting for helper exits.

### Workload and verification

The [runner](test/desktop/README.md#isolate-four-block-dispatch-costs)
used the same saves and controller sequence, Chromium 145, two physical
cores, direct WebGPU, audio, full idle synchronization and regular timer.
Every trial used a fresh browser with thread tracing and no CPU sampling.
Groups ran A forward, B reverse, B forward and A reverse. A used the
table order. B started with Track, Lookup, Execute, Control and Idle.
The reverse orders inverted those lists. Track always occupied the middle
position in A and Execute in B. These short runs cannot separate all
order effects or browser compilation variability.

Across twenty runs, all 120 periods delivered exactly 240 fresh pictures.
Controller input, arithmetic mode and guest clock checks passed. No
missing, pending or duplicate pictures, GPU readbacks, skipped draws,
missing pipelines or missing bind groups were recorded. Audio underruns
occurred during the first five seconds only. All sixteen experimental
runs reported zero dropped captures, missing observations, untracked
targets and rejected installations.

The [staged scanner](test/dispatch/scan.cpp) matched 239 cases per
configuration across eight variants. At each interior edge the tests
remove a link, replace the target or keep the same code handle with a
different timing charge, all without changing the cache epoch. A leading
interpreted callback excludes a later compiled body from starting a
joined path. Differential checks passed 176 C++ emitter cases, 164
earlier synthetic paths and 644 ordinary programs per engine.

<details>
<summary>All twenty timing and playback measurements</summary>

Step is CPU change from the preceding setting in table order for that
scene and run. Slow counts fields longer than twice the nominal interval.
P99 is field duration. Flush sums GPU waits. Gaps count canvas submission
intervals over 50 ms including capture edges. Audio counts underruns
over the capture and after the first five seconds.

| Scene | Order | Setting | Speed % | CPU ms | Step % | Entries M | Slow | P99 ms | Flush ms | Gaps | Audio | After 5 s |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | Control | 79.68 | 26148 | — | 362.95 | 2 | 29.50 | 1076 | 41 | 109 | 0 |
| A | F | Idle | 82.15 | 25343 | -3.08 | 362.95 | 3 | 29.32 | 1109 | 39 | 93 | 0 |
| A | F | Track | 80.89 | 25875 | 2.10 | 362.95 | 3 | 29.34 | 1071 | 43 | 97 | 0 |
| A | F | Lookup | 79.55 | 26422 | 2.11 | 362.95 | 1 | 28.75 | 1034 | 53 | 85 | 0 |
| A | F | Execute | 77.29 | 27359 | 3.55 | 362.95 | 1 | 29.80 | 1114 | 44 | 98 | 0 |
| A | R | Control | 81.37 | 25894 | — | 362.95 | 1 | 28.16 | 1140 | 37 | 90 | 0 |
| A | R | Idle | 79.97 | 26030 | 0.53 | 362.95 | 3 | 29.43 | 1092 | 36 | 90 | 0 |
| A | R | Track | 81.46 | 25825 | -0.79 | 362.95 | 0 | 28.82 | 1095 | 46 | 94 | 0 |
| A | R | Lookup | 79.38 | 26307 | 1.87 | 362.95 | 2 | 29.32 | 1113 | 43 | 78 | 0 |
| A | R | Execute | 78.28 | 26919 | 2.33 | 362.95 | 4 | 30.28 | 1039 | 53 | 86 | 0 |
| B | F | Control | 94.94 | 21741 | — | 321.83 | 9 | 30.29 | 674 | 18 | 23 | 0 |
| B | F | Idle | 92.06 | 22726 | 4.53 | 321.83 | 12 | 32.97 | 675 | 17 | 27 | 0 |
| B | F | Track | 93.81 | 22605 | -0.53 | 321.83 | 9 | 30.80 | 594 | 18 | 35 | 0 |
| B | F | Lookup | 91.52 | 22941 | 1.49 | 321.84 | 8 | 30.59 | 622 | 23 | 0 | 0 |
| B | F | Execute | 93.41 | 23056 | 0.50 | 321.83 | 8 | 30.04 | 588 | 19 | 27 | 0 |
| B | R | Control | 95.48 | 21790 | — | 321.83 | 6 | 29.57 | 663 | 15 | 27 | 0 |
| B | R | Idle | 93.77 | 22848 | 4.86 | 321.83 | 10 | 31.32 | 582 | 28 | 15 | 0 |
| B | R | Track | 93.44 | 22714 | -0.59 | 321.83 | 8 | 31.11 | 619 | 23 | 35 | 0 |
| B | R | Lookup | 92.82 | 22918 | 0.90 | 321.83 | 9 | 30.52 | 622 | 17 | 0 | 0 |
| B | R | Execute | 90.30 | 23847 | 4.05 | 321.83 | 9 | 30.88 | 574 | 23 | 39 | 0 |

</details>

<details>
<summary>Preparation and activity for the shared experimental binary</summary>

Bytes and omitted register loads describe the installed modules. Warm
counts joined attempts in the final 60 warmup fields. Helpers counts
marks during measurement. Bypassed counts eligible starts that continued
through ordinary dispatch. Inside counts successful internal transfers.
Lookup sees overlapping starts that Execute can skip by remaining inside
a joined module. Equal preparation totals do not establish bytewise
identity of the generated paths.

| Scene | Order | Setting | Installed | Bytes | Omitted | Warm | Helpers | Bypassed | Attempts | Inside | Full | Halts |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | Idle | 128 | 719090 | 1034 | 1073117 | 0 | 0 | 0 | 0 | 0 | 0 |
| A | F | Track | 128 | 719090 | 1034 | 1073117 | 57106644 | 0 | 0 | 0 | 0 | 0 |
| A | F | Lookup | 128 | 719090 | 1034 | 1073117 | 57106644 | 65674933 | 0 | 0 | 0 | 0 |
| A | F | Execute | 128 | 719090 | 1034 | 1073117 | 57106645 | 0 | 24998409 | 60337994 | 18711566 | 102 |
| A | R | Idle | 128 | 719090 | 1034 | 1073117 | 0 | 0 | 0 | 0 | 0 | 0 |
| A | R | Track | 128 | 719090 | 1034 | 1073117 | 57106644 | 0 | 0 | 0 | 0 | 0 |
| A | R | Lookup | 128 | 719090 | 1034 | 1073117 | 57106646 | 65674933 | 0 | 0 | 0 | 0 |
| A | R | Execute | 128 | 719090 | 1034 | 1073117 | 57106645 | 0 | 24998409 | 60337994 | 18711566 | 102 |
| B | F | Idle | 128 | 327126 | 1318 | 498963 | 0 | 0 | 0 | 0 | 0 | 0 |
| B | F | Track | 128 | 327126 | 1318 | 499050 | 271219431 | 0 | 0 | 0 | 0 | 0 |
| B | F | Lookup | 128 | 327126 | 1318 | 499052 | 271219772 | 21481949 | 0 | 0 | 0 | 0 |
| B | F | Execute | 128 | 327126 | 1318 | 499033 | 271219781 | 0 | 12659172 | 28012431 | 8617170 | 0 |
| B | R | Idle | 128 | 327126 | 1318 | 499056 | 0 | 0 | 0 | 0 | 0 | 0 |
| B | R | Track | 128 | 327126 | 1318 | 498930 | 271219752 | 0 | 0 | 0 | 0 | 0 |
| B | R | Lookup | 128 | 327126 | 1318 | 499061 | 271219727 | 21482562 | 0 | 0 | 0 | 0 |
| B | R | Execute | 128 | 327126 | 1318 | 499059 | 271219733 | 0 | 12658899 | 28011321 | 8616800 | 0 |

</details>

## Phase 4M four-block gameplay

**Keep the four-block compiler experimental.** The [live probe](ARCHITECTURE.md#phase-4m-four-block-gameplay)
ran slower in all four comparisons. In scene A, average speed fell from
81.11% to 77.18% of real time. In B it fell from 96.53% to 93.02%.
Mean emulation-thread CPU time rose 5.39% in A and 5.83% in B.
Compilation happened during warmup, so moving it off the guest thread
alone would leave the measured regression in place.

### Matched trials

The [replay commands](test/desktop/README.md#run-the-four-block-gameplay-probe)
used the same checkpoints, controller input, two physical cores, Chromium
145, direct WebGPU, audio and full idle synchronization as
[Phase 4K](#phase-4k-generated-blocks-and-linked-pairs). Each fresh process
ran 300 warmup fields and 1,440 measured fields (24.024 guest seconds).
The order was A forward, B reverse, B forward and A reverse. Forward (F)
ran the combined dispatch and exit control (`both`) first. Reverse (R)
ran the four-block probe (`join`) first. These are two trials per build
per scene on one machine.

All 48 measured periods delivered exactly 240 fresh pictures. Input,
arithmetic and guest clock checks passed. There were no missing, pending
or duplicate pictures, GPU readbacks, skipped draws, missing pipelines or
missing bind groups. The compiled entry count varied by up to 139,592
in A (0.04%) and 875 in B. The replays check workload and picture delivery.
They do not compare every pixel or every guest state during play.

Speed is percent of real time. Changes compare each trial to its control
using unrounded measurements. Speed changes are percentage points.
Slow counts fields over 33.37 ms. P99 is field duration. Flush sums GPU
waits. Gaps count canvas submission intervals over 50 ms, including
capture edges. Audio counts underruns across the capture and after the
first five seconds.

| Scene | Order | Probe | Speed % | Δ speed | CPU ms | Δ CPU % | Slow | P99 ms | Flush ms | Gaps | Audio | After 5 s |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | both | 82.03 | 0.00 | 25471 | 0.00 | 6 | 29.08 | 1065 | 47 | 86 | 0 |
| A | F | join | 76.61 | -5.42 | 27376 | 7.48 | 4 | 30.97 | 1039 | 45 | 82 | 0 |
| A | R | both | 80.18 | 0.00 | 26128 | 0.00 | 1 | 29.64 | 1065 | 41 | 82 | 0 |
| A | R | join | 77.76 | -2.43 | 27005 | 3.36 | 2 | 29.76 | 1069 | 47 | 82 | 0 |
| B | F | both | 97.00 | 0.00 | 21718 | 0.00 | 8 | 30.11 | 666 | 22 | 31 | 0 |
| B | F | join | 92.91 | -4.09 | 22809 | 5.03 | 5 | 29.60 | 617 | 21 | 31 | 0 |
| B | R | both | 96.05 | 0.00 | 21600 | 0.00 | 8 | 31.18 | 675 | 13 | 0 | 0 |
| B | R | join | 93.14 | -2.92 | 23035 | 6.64 | 11 | 31.24 | 614 | 22 | 0 | 0 |

### How often did the compiler avoid a dispatch?

The candidate entered another block inside the same function on 16.62%
of all compiled entries in A and 8.70% in B. The [Phase 4L estimates](#phase-4l-bounded-execution-paths)
were 35.65% and 27.85% with up to 1,024 predicted successors. This
experiment installed only 128 complete four-block paths. Ranking uses
individual edge counts and cannot guarantee three consecutive hits.
The live variant also trains on a shorter window with a different
register layout. These results do not isolate the cost of the path cap.

Full counts attempts that completed all four blocks. Inside counts
successful transitions, including those in paths that stopped later.
Barriers stopped before resolving a link. Misses lacked a matching live
target. Halts are exits that already handled their own partial charge.
Most early stops occurred at link resolution.

| Scene | Order | Entries M | Attempts | Full | Full % | Inside | Inside / entries % | Barriers | Misses | Halts |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | 362.95 | 24998410 | 18711566 | 74.85 | 60337996 | 16.62 | 73418 | 6213324 | 102 |
| A | R | 362.95 | 24998410 | 18711566 | 74.85 | 60337996 | 16.62 | 73418 | 6213324 | 102 |
| B | F | 321.83 | 12659163 | 8617106 | 68.07 | 28012255 | 8.70 | 16361 | 4025696 | 0 |
| B | R | 321.83 | 12658671 | 8616645 | 68.07 | 28010909 | 8.70 | 16375 | 4025651 | 0 |

### Warmup cost

The 64 MiB body budget admitted every captured block. No training
observations lacked a body or overflowed the per-source target limit.
Captured bytes include body storage and vector capacities, excluding
the handle index and allocator overhead. Module bytes and omitted
register loads are static totals across the installed code. Prep at
field 240 includes selection, assembly, synchronous WebAssembly
installation and releasing training storage. It excludes the earlier
capture and training work and subsequent browser optimization.

| Scene | Order | Captured bytes | Denied | Missing | Untracked | Installed | Rejected | Module bytes | Omitted loads | Prep ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | 22488796 | 0 | 0 | 0 | 128 | 0 | 719090 | 1034 | 10.48 |
| A | R | 22494326 | 0 | 0 | 0 | 128 | 0 | 719090 | 1034 | 15.73 |
| B | F | 14901581 | 0 | 0 | 0 | 128 | 0 | 327126 | 1318 | 17.93 |
| B | R | 14904989 | 0 | 0 | 0 | 128 | 0 | 327126 | 1318 | 14.78 |

### Cost of checking each boundary

Four separate CPU profiles sampled A candidate first, A control, B control
and B candidate. Each delivered all 1,440 pictures. The profiler weights
V8 samples by each field's emulation-thread CPU time. The percentages
show selected shares of total thread CPU time. Boundary counts the
`advance` import and its typed scanner callback. The last column divides
their estimated time by all interior checks, including rejected checks.

| Scene | Probe | Samples | CPU ms | Dispatch % | Boundary % | Generated % | Lookup % | Interpreted % | Unknown % | Boundary ms | ns / check |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | both | 21898 | 25629 | 21.21 | 0.00 | 54.68 | 6.18 | 3.22 | 0.32 | 0 | — |
| A | join | 23517 | 27439 | 25.64 | 2.76 | 52.74 | 0.16 | 2.90 | 5.74 | 758 | 11.38 |
| B | both | 18096 | 21764 | 24.17 | 0.00 | 31.80 | 4.65 | 6.01 | 6.19 | 0 | — |
| B | join | 18958 | 22836 | 25.35 | 1.73 | 30.79 | 4.87 | 5.56 | 5.28 | 396 | 12.36 |

The two boundary functions cost an estimated 11–12 ns per check.
The dispatch share also rose in both scenes. The instrumentation checks
for candidate entries in the ordinary loop and tracks stateful helper
calls even outside joined paths. Inlining can move work between groups,
and the unknown share differs substantially between the two A profiles.
These samples cannot assign the entire slowdown to the boundary calls.
The next comparison should keep the same instrumentation and lookup
but disable entry into the joined function to measure that overhead
separately.

### Correctness checks

The C++ builder joined actual emitted blocks in a differential fixture.
Its 176 paths matched the pinned interpreter across four floating-point
settings, including a helper fault, changes to an address register or
displacement, and an aliasing store. The earlier synthetic builder also
matched 164 paths. Each of the baseline, control and candidate engines
passed 644 ordinary cases. The [staged scanner](test/dispatch/scan.cpp)
separately matched 226 replays per configuration across eight variants,
including invalidated links, cycle limits and halts at each position.
The compiler fixture supplies its own boundary checks. The scanner
fixture supplies a deterministic function. The timed browser replays
exercise them together.

## Phase 4L bounded execution paths

**Test four-block paths first.** With 1,024 learned successors, four
blocks could avoid a dispatch on 35.65% of compiled entries in A and
27.85% in B. Eight blocks raised those estimates by 3.00 and 0.87
percentage points. A [compiler prototype](ARCHITECTURE.md#joining-generated-blocks-in-the-oracle)
reused registers and a checked RAM offset in synthetic programs.
The game replays measured opportunities in ordinary execution. The
prototype has no gameplay speed result.

The [diagnostic](test/desktop/README.md#measure-bounded-paths-and-test-the-compiler)
used the same checkpoints, input, two physical cores, Chromium 145,
direct WebGPU, full idle synchronization and audio as
[Phase 4K](#phase-4k-generated-blocks-and-linked-pairs). Four fresh
processes ran A1, B1, B2 and A2. Each used 300 warmup fields and six
periods of 240 measured fields. Every period delivered all 240 fresh
pictures. The measured guest time, input, arithmetic mode and GPU
checks passed. Instrumentation runs on the guest CPU thread. Timing
data from this build is excluded from comparisons.

### Which calls actually ran?

A link requires two full compiled block entries and a live static link.
The source completed normally. The target can still halt. Percentages
in this table use links as the denominator. Emitted counts source
blocks containing a stateful helper call, including cold paths. Called
counts those that took one. Cold counts admitted links where the
source contained a stateful call but executed none.

Integer memory and other stateful calls can overlap. Pure fused
multiply-add (FMA) calls are tracked separately. Mode and pending count
additional rejections after the helper check, in that order. Mode
includes MSR changes, performance monitoring and enabled regions.
Pending includes an exception at either boundary.

| Run | Entries M | Links M | Emitted % | Called % | Cold % | Integer memory emitted % | Integer memory called % | Other called % | FMA % | Mode | Pending |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A1 | 362.94 | 176.24 | 78.88 | 1.06 | 77.33 | 67.63 | 0.97 | 0.09 | 0.00 | 0 | 1253279 |
| A2 | 362.95 | 176.25 | 78.88 | 1.06 | 77.34 | 67.63 | 0.96 | 0.09 | 0.00 | 0 | 1253279 |
| B1 | 321.83 | 121.92 | 88.15 | 15.50 | 68.15 | 74.69 | 4.02 | 11.50 | 0.00 | 0 | 5830447 |
| B2 | 321.83 | 121.92 | 88.15 | 15.50 | 68.15 | 74.69 | 4.02 | 11.50 | 0.00 | 0 | 5832649 |

Counting emitted calls would rule out many ordinary RAM accesses.
In A less than 1% of linked source blocks took an integer memory
helper. In B the more frequent interruption came from other stateful
helpers at 11.50%. These counts do not measure time inside the helpers.

### Path length and prediction coverage

The following percentages use **all compiled entries** as the
denominator. Admitted excludes the rejection reasons above. Hit also
requires the predicted target. The 2, 4 and 8 columns cap the number
of blocks per invocation, including its first block. Each path consumes
its internal edges once. Starts counts paths with at least two blocks
under the eight-block limit. Reach 4 and Reach 8 count the subsets
that reached those lengths. This table uses up to 256 source handles.

| Run | Admitted % | Hit % | 2 % | 4 % | 8 % | Starts M | Reach 4 M | Reach 8 M |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A1 | 47.70 | 28.40 | 18.65 | 25.33 | 27.77 | 45.08 | 13.92 | 3.42 |
| A2 | 47.70 | 28.40 | 18.65 | 25.33 | 27.77 | 45.08 | 13.92 | 3.42 |
| B1 | 30.20 | 25.73 | 19.79 | 24.82 | 25.56 | 54.48 | 6.88 | 0.97 |
| B2 | 30.20 | 25.72 | 19.79 | 24.82 | 25.56 | 54.48 | 6.88 | 0.97 |

Each source predicts one target learned during warmup. The wider
predictor retains the first 1,024 sources by frequency of their best
edge, including the original 256. Both predictors saw the same execution
in each run. Any drops the prediction requirement while keeping all
other checks. It estimates the available opportunity if every eligible
target were known. Wide hit uses the wider predictor without a length cap.

| Run | 4 with 256 % | 4 with 1,024 % | Any 4 % | 8 with 256 % | 8 with 1,024 % | Any 8 % | Wide hit % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A1 | 25.33 | 35.65 | 43.20 | 27.77 | 38.65 | 46.71 | 39.31 |
| A2 | 25.33 | 35.65 | 43.20 | 27.77 | 38.65 | 46.71 | 39.31 |
| B1 | 24.82 | 27.85 | 29.07 | 25.56 | 28.72 | 30.01 | 28.90 |
| B2 | 24.82 | 27.85 | 29.07 | 25.56 | 28.72 | 30.01 | 28.90 |

At four blocks, widening the predictor added 10.32 percentage points
in A and 3.03 in B. That leaves 7.55 and 1.22 points before the respective
four-block estimates with perfect prediction. This experiment does
not include compilation, code cache pressure, live guard costs or
additional invalidations caused by the compiler itself.

### Potential register reuse

This calculation uses the 256-source, eight-block paths. Counts refer
to emitted general-purpose register loads weighted by entries. Targets
counts only loads on the internal edges. Dirty intersects those loads
with the preceding block's dirty registers. Adjacent uses every register
allocated by that block. Retained uses all registers allocated since the
last dispatch. Each estimate includes the preceding one. A conditional
write can set the compiler's dirty bit without changing a value at
runtime. The final column divides retained loads by internal edges.

| Run | All loads M | Targets M | Dirty M | Adjacent M | Retained M | Retained / all % | Per edge |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A1 | 1643.15 | 490.92 | 200.84 | 323.02 | 383.70 | 23.35 | 3.81 |
| A2 | 1643.23 | 490.92 | 200.84 | 323.02 | 383.70 | 23.35 | 3.81 |
| B1 | 1428.44 | 390.29 | 169.57 | 237.25 | 257.27 | 18.01 | 3.13 |
| B2 | 1428.44 | 390.28 | 169.57 | 237.25 | 257.27 | 18.01 | 3.13 |

Register reuse spans more than one boundary. Keeping values beyond
the immediate predecessor added roughly 61 million potential load
eliminations in A and 20 million in B. The browser compiler may already
remove some of those loads. No part of this count measures machine
instructions or the frequency of reusable RAM checks.

### Prototype verification

The [synthetic tests](test/guest-multiblock.mjs) assembled two, three
and four blocks into a single WebAssembly function. The four-block
integer program omitted seven register initializers. The floating-point
program omitted five. Both reused one checked offset and performed a
fresh memory read. An intervening store through another register had
to be visible. Changing the base register or displacement rejected
the optimization.

The oracle matched 41 paths in each of four arithmetic configurations,
including taken branches, stop requests, exact cycle boundaries, helper
fallbacks and a fault in the second block. The checks cover guest state,
memory, committed PC, block entries and cycle debits. This fixture
uses a fixed layout, known instructions and synthetic controls. A live
compiler still needs structured emitter metadata, cache invalidation
and per-boundary CPU checks before the first timed comparison.

## Phase 4K generated blocks and linked pairs

**Keep the three changes experimental.** Compact locals and fewer
entry loads each improved speed in both A trials. Each also increased
emulation-thread CPU time in one B trial. The dispatch loop slowed A
in both orders. All 16 trials delivered every requested picture.

### The cost of reaching real time

The control ran 24.024 emulated seconds in 29.64–30.18 seconds in A
and 24.75–25.16 seconds in B. Gap is the extra wall time. If every millisecond saved on
the guest thread reduced elapsed time by one millisecond, closing
the gap in A would require saving 22–23% of that thread's CPU time.
In B the same estimate is 3–5%. This is a target for real-time playback.
[Uncapped desktop throughput](#phase-4a-desktop-comparison) is a separate goal.

Gap per entry spreads the wall deficit over all compiled entries. Dispatch
per entry applies the [previous sample shares](#where-the-control-spent-time)
to the current control CPU times. The last two columns divide 5% of
control CPU time by the disjoint pair counts below. They estimate the
net savings needed **per pair** to justify a prototype at that threshold,
first with all pairs and then with only simple first bodies.

| Scene | Order | Gap s | Gap / CPU % | Gap ns / entry | Dispatch ns / entry | Required ns / pair | Required ns / simple pair |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | 6.15 | 23.49 | 16.96 | 15.31 | 18.93 | 27.07 |
| A | R | 5.61 | 21.92 | 15.47 | 14.97 | 18.51 | 26.47 |
| B | F | 1.13 | 5.22 | 3.52 | 17.09 | 13.67 | 17.88 |
| B | R | 0.73 | 3.38 | 2.26 | 16.95 | 13.56 | 17.73 |

The estimated dispatch cost in A is already smaller than its gap.
It includes work inside inlined functions. The interpreter also runs
outside compiled blocks. GPU waits, scheduling and CPU work can overlap.
These estimates are a way to prioritize experiments. They cannot
predict the speed of a different compiler.

### What actually ran

A separate [execution census](test/desktop/README.md#measure-generated-blocks-and-linked-pairs)
weighted each installed block by its number of entries after warmup.
This build combines compact locals with omitted register loads. It
adds instrumentation on every entry and supplies no speed result.
Active counts table handles, which can include distinct installations
of the same guest code. Hottest is the largest single share of entries.
Span includes skipped operations and can include work after an early
exit. Short means a span of at most eight guest operations.

Locals exclude the state parameter. The original function declared
62 locals. Present and loaded count general-purpose registers per
entry before and after the dead input check. Affected is the share
of entries that omit at least one load. Avoided estimates prologue
loads removed at the WebAssembly level. The browser can independently
remove or combine loads during machine code generation.

| Scene | Entries M | Active | Hottest % | Span | Short % | Locals | Present | Loaded | Affected % | Avoided M |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 362.95 | 11011 | 2.37 | 10.78 | 64.54 | 13.37 | 5.00 | 4.53 | 29.07 | 169.87 |
| B | 321.83 | 9760 | 1.00 | 9.05 | 67.86 | 12.99 | 4.82 | 4.44 | 20.61 | 124.02 |

### How many dispatches could a pair skip?

The [pair counter](ARCHITECTURE.md#counting-execution-and-pairing-opportunities)
learned one successor per source and kept the 256 busiest predictions
from the 300 warmup fields. Untracked counts warmup observations
beyond the first two distinct targets per source. Every percentage uses
**all measured compiled entries** as the denominator.

Linked requires a resolved static link between two complete compiled
block entries. The second can still halt. Self and return count A→A
and A→B→A with distinct A and B, respectively. Hit includes overlapping
predictions. Disjoint consumes two entries for each hit. No calls and
simple repeat that calculation independently, restricting the first
body to no emitted helper calls or to at most integer memory helpers
and fused multiply-add. A call on a cold fallback path still counts.

| Scene | Trained | Untracked | Linked % | Self % | Return % | Hit % | Disjoint % | No calls % | Simple % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 256 | 0 | 48.56 | 3.91 | 7.06 | 28.94 | 19.07 | 5.89 | 13.33 |
| B | 256 | 0 | 37.88 | 1.50 | 0.49 | 31.60 | 24.68 | 3.37 | 18.87 |

A had 69.21 million disjoint hits and B had 79.42 million. Restricting
the first body to no helper calls leaves only 21.38 and 10.86 million.
Neither scene had a linked self-edge whose source emitted no helper
calls. This rules out starting with helper-free self-loops on these
checkpoints. The census does not measure which cold helper paths ran.

**Prioritize work shared across several blocks.** Saving 5% of guest CPU
in A through simple pairs alone would take 26–27 ns per pair, well above
the estimated average dispatch cost of 15 ns per compiled entry. Even
using every predicted disjoint pair would take about 19 ns. In B that
last target is more plausible at about 14 ns, against 17 ns of average
dispatch cost. The savings must also cover prediction checks and misses.

The next useful test is to measure contiguous paths through fast RAM
and ordinary arithmetic. Count actual stateful helper calls separately
from emitted calls. Check whether several blocks can share register
values and memory checks inside one module. Keep the interpreter's
fault and timing boundaries and validate each side exit before using
these paths for speed comparisons. The counts above assume no missed
guards, compilation overhead or invalidations beyond the observed
link changes. The speed impact remains unmeasured.

### Matched results

The [three experiments](ARCHITECTURE.md#phase-4k-generated-blocks-and-linked-pairs)
separately change local declarations (`frame`), incoming register
loads (`loads`) and dispatch of complete compiled successors (`chain`).
The control (`both`) uses direct dispatch and optimized block exits.

Each fresh Chromium 145 process used the same checkpoint, input,
arithmetic settings, two physical cores, direct WebGPU, audio, full idle
synchronization and regular timer as [Phase 4J](#phase-4j-guest-cpu-time-at-matched-picture-counts).
Forward ran `both`, `frame`, `loads`, `chain`. Reverse inverted the order.
Groups ran A forward, B reverse, B forward, A reverse. The two compiler
probes always occupied the middle positions. These short measurements
cover one machine and two trials per build per scene.

All 96 measured periods delivered exactly 240 fresh pictures. Controller
input, arithmetic and guest clock checks passed. The spread in block
counts was 56 out of 362.95 million in A and 1,103 out of 321.83 million
in B. No missing, pending or duplicate pictures, GPU readbacks, skipped
draws, missing pipelines or missing bind groups were recorded. Audio
underruns occurred in the first five seconds. None were recorded later.

Speed is percent of real time. Δ speed is in percentage points. Δ CPU
is relative to the control for the same scene and order. CPU measures the
emulation thread. Slow counts fields over twice the nominal interval
(about 33.4 ms). P99 measures field duration. Flush sums GPU waits.
Gaps count intervals over 50 ms between new tagged canvas submissions,
including the edges of the capture.

| Scene | Order | Probe | Speed % | Δ speed | CPU ms | Δ CPU % | Slow | P99 ms | Flush ms | Gaps |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | both | 79.61 | 0.00 | 26205 | 0.00 | 2 | 29.60 | 1114 | 39 |
| A | F | frame | 80.67 | 1.07 | 25875 | -1.26 | 1 | 28.92 | 1072 | 46 |
| A | F | loads | 80.27 | 0.67 | 26025 | -0.69 | 3 | 29.76 | 1024 | 47 |
| A | F | chain | 79.46 | -0.15 | 26149 | -0.21 | 2 | 28.68 | 1100 | 38 |
| A | R | both | 81.06 | 0.00 | 25616 | 0.00 | 2 | 29.55 | 1108 | 39 |
| A | R | frame | 81.80 | 0.74 | 25448 | -0.66 | 2 | 28.75 | 1086 | 43 |
| A | R | loads | 81.95 | 0.89 | 25496 | -0.47 | 1 | 28.75 | 1044 | 32 |
| A | R | chain | 80.85 | -0.21 | 25891 | 1.07 | 2 | 28.95 | 1066 | 36 |
| B | F | both | 95.49 | 0.00 | 21711 | 0.00 | 9 | 31.17 | 616 | 15 |
| B | F | frame | 96.41 | 0.92 | 21591 | -0.55 | 6 | 30.17 | 597 | 15 |
| B | F | loads | 95.95 | 0.45 | 21602 | -0.50 | 6 | 29.54 | 697 | 12 |
| B | F | chain | 97.40 | 1.91 | 21760 | 0.23 | 8 | 28.85 | 611 | 15 |
| B | R | both | 97.06 | 0.00 | 21537 | 0.00 | 5 | 28.77 | 631 | 18 |
| B | R | frame | 96.72 | -0.33 | 21686 | 0.69 | 8 | 29.24 | 699 | 17 |
| B | R | loads | 93.95 | -3.10 | 22309 | 3.58 | 9 | 30.66 | 664 | 20 |
| B | R | chain | 95.05 | -2.01 | 21812 | 1.28 | 9 | 30.28 | 645 | 16 |

- **Frame** saved 0.66–1.26% CPU in A. Both A trials had more canvas
  gaps. In B the CPU change switched sign with the order.
- **Loads** saved 0.47–0.69% CPU in A. Even after removing millions
  of prologue loads the largest change in B was a 3.58% CPU increase.
- **Chain** reused the ordinary link resolver, block accounting and
  indirect table call. In B speed moved by +1.91 and −2.01 percentage
  points while CPU time increased in both trials.

### Verification

The [scanner](test/dispatch/scan.cpp) matched 191 replays in each of
seven configurations. The [instruction oracle](test/guest-oracle.mjs)
matched 322 programs per engine across all 11 direct builds with fusion
off and on. The masked arithmetic guard also matched 8,192 randomized
programs per setting. Rebuilding the four timed engines reproduced
the original file hashes.

The first expanded census timed out. The pinned Emscripten bridge bound
only the first 16 arguments. Splitting the report into two calls fixed
the failure. The scanner test now executes that handoff and checks the
final counters. The corrected census and baseline passed the oracle
again before the two measurements reported above. No diagnostic timing
contributes to the performance tables.

## Phase 4J guest CPU time at matched picture counts

**Retain lookup for further testing.** It was the only candidate to
reduce guest CPU time in both scenes and both orders. The savings were
1.00–1.87% in A and 0.52–1.65% in B. Playback speed improved in
both A trials. In B the speed change reversed between runs. All three
experiments remain opt-in.

### Where the control spent time

Two extra [direct CPU profiles](test/desktop/README.md#compare-guest-cpu-time-at-matched-picture-counts)
used the combined dispatch and exit engine (`both`) with full idle
synchronization. Every field had at least one V8 sample and a fresh
picture. The percentages estimate shares of guest thread CPU from
samples. Dispatch includes inlined work. Other helpers, compilation
and timing are omitted. Sampling can change execution time, so these
two captures are excluded from the speed comparison.

| Scene | Samples | Generated % | Dispatch % | Lookup % | FP helpers % | Memory % | Interpreter % | Unknown % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 23224 | 53.38 | 21.20 | 6.29 | 0.29 | 3.09 | 3.32 | 6.16 |
| B | 18236 | 31.76 | 25.33 | 4.59 | 13.63 | 5.90 | 5.92 | 5.72 |

### Isolating each change

The [three experiments](ARCHITECTURE.md#phase-4j-guest-cpu-experiments)
share the control's direct block dispatch and optimized exits.
`lookup` checks the live cache slot when a static link cannot be used.
`select` replaces branches in integer condition register writes.
`masked` allows additional single-precision operations to execute
inline when floating-point traps are masked and the guard passes.

The [matched comparison](test/desktop/README.md#compare-guest-cpu-time-at-matched-picture-counts)
used the same checkpoints, Chromium 145, audio, direct WebGPU, picture
tracing, regular timer and two physical cores as [Phase 4I](#phase-4i-bounded-idle-synchronization).
The control engine matched the earlier binary byte for byte.
Each trial used a fresh browser and full idle synchronization.
Forward (F) ran `both`, `lookup`, `select`, `masked`. Reverse (R)
inverted the order. The four groups ran A forward, B reverse, B forward
and A reverse. Lookup and select always ran in the middle. Two trials
per probe per scene on one machine give limited evidence for small changes.

Each run discarded 300 warmup fields. All 96 measured periods produced
exactly 240 fresh pictures. No source field had a duplicate, missing or
pending output. Controller input, arithmetic and guest clock checks
passed. The eight A runs differed by at most 34 blocks out of 362.95
million. The B spread was 1,274 out of 321.83 million. No GPU readbacks,
skipped draws, missing pipelines or missing bind groups were recorded.

Δ speed is in percentage points and Δ CPU is a relative percentage.
Each uses the control for the same scene and order. CPU measures
the emulation thread. Slow counts fields over twice the nominal
interval (about 33.4 ms). P99 measures field duration. Flush is time
in Dolphin's GPU waits. Gaps count intervals over 50 ms between new
tagged canvas submissions and include the edges of the capture window.

| Scene | Order | Probe | Speed % | Δ speed | CPU ms | Δ CPU % | Slow | P99 ms | Flush ms | Gaps |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | both | 80.19 | 0.00 | 25917 | 0.00 | 2 | 29.49 | 1082 | 40 |
| A | F | lookup | 80.84 | 0.65 | 25658 | -1.00 | 0 | 29.04 | 1039 | 35 |
| A | F | select | 81.48 | 1.29 | 25716 | -0.78 | 1 | 27.71 | 1059 | 34 |
| A | F | masked | 81.38 | 1.19 | 26007 | 0.35 | 1 | 28.60 | 1132 | 35 |
| A | R | both | 81.21 | 0.00 | 25653 | 0.00 | 1 | 29.39 | 1070 | 34 |
| A | R | lookup | 81.43 | 0.22 | 25172 | -1.87 | 1 | 28.38 | 1061 | 31 |
| A | R | select | 81.86 | 0.65 | 25727 | 0.29 | 2 | 28.88 | 1079 | 42 |
| A | R | masked | 78.97 | -2.24 | 26464 | 3.16 | 3 | 30.07 | 1083 | 46 |
| B | F | both | 96.54 | 0.00 | 21633 | 0.00 | 6 | 29.06 | 625 | 17 |
| B | F | lookup | 96.35 | -0.19 | 21520 | -0.52 | 7 | 29.31 | 634 | 20 |
| B | F | select | 96.65 | 0.11 | 21723 | 0.42 | 6 | 30.35 | 599 | 20 |
| B | F | masked | 98.30 | 1.76 | 21013 | -2.87 | 5 | 29.79 | 650 | 11 |
| B | R | both | 97.49 | 0.00 | 21464 | 0.00 | 8 | 30.14 | 615 | 13 |
| B | R | lookup | 97.79 | 0.30 | 21110 | -1.65 | 7 | 28.89 | 677 | 15 |
| B | R | select | 95.75 | -1.74 | 21793 | 1.53 | 9 | 30.77 | 634 | 17 |
| B | R | masked | 97.28 | -0.21 | 21082 | -1.78 | 8 | 29.97 | 663 | 15 |

Gaps and audio include warmup. The audio worklet reported 74–102 short
callbacks in A and 23–43 in B, all within the first five seconds.
These counts cannot establish audible quality. Lookup reduced the number
of long canvas gaps in A and increased it in B.

### What to carry forward

- **Lookup** saved 259–481 ms of guest CPU in A and 113–354 ms
  in B over about 24 seconds of guest time. A still used over 25 seconds
  of guest CPU. Test lookup against the control in longer alternating
  runs before considering a default change.
- **Select** shrank the comparison test module from 1,412 to 1,142 bytes.
  The effect on actual emission was smaller. Bytes per emitted guest
  operation fell 0.61% in A and 0.79–1.21% in B. Guest CPU time rose
  in both B trials. The smaller module alone does not justify a switch.
- **Masked** saved 1.78–2.87% of guest CPU in B and cost 0.35–3.16% in
  A. The larger helper share in B makes it a better target for this
  change. Keep it separate from lookup.

The [dispatch fixture](test/dispatch/scan.cpp) matched 181 cases per
configuration, including live cache-slot replacement. The separate
[instruction oracle](test/guest-oracle.mjs) matched 312 programs for
each tested engine with fused arithmetic off and on. The masked guard
also matched 8,192 randomized programs per setting. Neither test measures
playback performance.

## Phase 4I bounded idle synchronization

**Keep the [bounded wait](ARCHITECTURE.md#phase-4i-bounded-idle-synchronization) experimental.**
On two cores a 1 ms allowance recovered 338 and 351 fresh pictures in
scene A. Full synchronization recovered every picture, ran slightly
faster and had fewer slow fields in both orders. In B the two policies
restored all pictures and traded places on speed.

### Three policies on the same engine

The [comparison](test/desktop/README.md#compare-bounded-idle-synchronization)
used the [Phase 4H checkpoints](#phase-4h-guest-work-and-repeated-pictures)
on CPUs 2 and 3. Each replay used a fresh Chromium 145 process, direct
WebGPU, audio, the regular timer, combined dispatch and exit optimizations,
and picture tracing without V8 sampling. The engine and timer scripts
were fixed across captures. Controller input, guest timing and arithmetic
settings matched Phase 4H. No WebGPU readbacks, skipped draws, missing
pipelines or missing bind groups were recorded.

Forward (F) ran off, full, bounded. Reverse (R) ran bounded, full, off.
Full always ran second, so its position is a possible source of bias.
A ran R then F and B ran F then R. After 300 warmup fields, we measured
six periods of 240 fields. Both off runs in A missed the minimum of
216 fresh pictures in every period. A dash excludes a run from speed
and throughput comparisons if any period failed.

Fresh counts new Dolphin pictures. Fresh/s uses measured wall time.
Slow counts fields longer than twice the nominal interval (about
33.4 ms). P99 is field duration. CPU is emulation-thread time and
flush counts time in Dolphin's full GPU waits. Gaps count intervals
over 50 ms between new tagged canvas submissions, including the window
edges. Audio counts short worklet callbacks. Both gaps and audio
include warmup. Several callbacks can belong to one gap.

| Scene | Order | Sync | Fresh | Speed % | Fresh/s | Slow | P99 ms | CPU ms | Blocks M | Flush ms | Gaps | Audio | After 5 s |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | off | 1100 | — | — | 86 | 46.69 | 20921 | 281 | 0 | 60 | 23 | 0 |
| A | F | 1 ms | 1438 | 80.40 | 48.12 | 12 | 31.11 | 25609 | 361 | 0 | 44 | 11 | 0 |
| A | F | full | 1440 | 80.79 | 48.42 | 4 | 29.87 | 25684 | 363 | 1153 | 38 | 101 | 0 |
| A | R | off | 1088 | — | — | 67 | 42.95 | 20770 | 283 | 0 | 66 | 27 | 0 |
| A | R | 1 ms | 1439 | 79.02 | 47.33 | 18 | 36.19 | 25980 | 364 | 0 | 44 | 10 | 0 |
| A | R | full | 1440 | 80.89 | 48.48 | 0 | 28.96 | 25988 | 363 | 1092 | 46 | 86 | 0 |
| B | F | off | 1435 | 96.99 | 57.94 | 5 | 28.27 | 22115 | 325 | 0 | 15 | 0 | 0 |
| B | F | 1 ms | 1440 | 93.66 | 56.14 | 5 | 29.81 | 22706 | 337 | 0 | 24 | 0 | 0 |
| B | F | full | 1440 | 96.09 | 57.60 | 6 | 28.33 | 21729 | 322 | 691 | 15 | 35 | 0 |
| B | R | off | 1429 | 99.14 | 58.97 | 8 | 29.39 | 21566 | 324 | 0 | 20 | 0 | 0 |
| B | R | 1 ms | 1440 | 98.07 | 58.79 | 5 | 28.56 | 21325 | 323 | 0 | 13 | 0 | 0 |
| B | R | full | 1440 | 96.81 | 58.03 | 7 | 29.59 | 21720 | 322 | 599 | 20 | 27 | 0 |

In A the guest executed 80–81 million more blocks and used 4.7–5.2 more
seconds of thread CPU time with bounded waits than with sync off. Each replay
represents about 24 seconds of guest time. With nearly all pictures
restored, the emulation thread alone consumed over 25 seconds of CPU.
Even instant wakeups would leave a CPU bottleneck at that workload.
Full sync improved guest field pacing over bounded waits. The canvas gap
counts were mixed. Full sync also produced more short audio callbacks
near restore. These counts alone cannot establish audible quality.

### Requested and observed waits

All times below are in milliseconds over the measured fields. Waited
counts fields with a pause. Spent counts fields that used up the
allowance. Reached, timeout and interrupted count individual idle waits.
Elapsed includes the time until the worker resumed. Excess sums only
the portion of each field's elapsed waits beyond 1 ms. Max is the
longest per-field sum.

| Scene | Order | Waited | Spent | Reached | Timeout | Interrupted | Pauses | Requested | Elapsed | Excess | Max |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | F | 1440 | 341 | 2630 | 33 | 0 | 4554 | 227 | 1257 | 368 | 5.01 |
| A | R | 1440 | 370 | 2625 | 38 | 0 | 4597 | 229 | 1283 | 374 | 3.94 |
| B | F | 697 | 167 | 654 | 52 | 0 | 1876 | 93 | 476 | 92 | 4.76 |
| B | R | 770 | 187 | 719 | 64 | 0 | 2057 | 102 | 533 | 102 | 4.17 |

Each pause requested at most 50 µs. Across a replay the thread spent
about five times the requested duration inside waits. The policy limits
new requests after a late wake. It cannot guarantee a wall-clock deadline.

### Shorter allowances

Eight more captures used the same settings and inputs. Each scene
ran both budgets twice, in opposite orders. Pass 1 ran A at 50 then
250 µs, followed by B at 250 then 50 µs. Pass 2 reversed that sequence.
These were separate single-policy replays. The controls above were
not rerun. Min is the lowest fresh count in a 240-field period.

```sh
BENCH_PROFILE=guest BENCH_TRACE=1 BENCH_PICTURES=1 BENCH_HOLD_A=1 \
  BENCH_VARIANT=both BENCH_SYNC_US=250 taskset -c 2,3 node test/benchmark.mjs direct
```

The single replay emits raw speed. Apply the same per-period picture
check before interpreting it, or use the three-policy comparison with
`--budget-us=250` or `--budget-us=50` to apply the check automatically.

| Scene | Budget µs | Pass | Fresh | Min | Speed % | Fresh/s | Slow | Requested ms | Elapsed ms | Max ms | Gaps | After 5 s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 50 | 1 | 1299 | 212 | — | — | 88 | 72 | 436 | 3.11 | 52 | 0 |
| A | 50 | 2 | 1333 | 217 | 88.62 | 49.17 | 76 | 72 | 415 | 2.84 | 48 | 0 |
| A | 250 | 1 | 1401 | 229 | 85.05 | 49.60 | 78 | 128 | 860 | 3.27 | 46 | 0 |
| A | 250 | 2 | 1409 | 232 | 82.71 | 48.51 | 95 | 127 | 877 | 3.90 | 48 | 0 |
| B | 50 | 1 | 1436 | 236 | 93.94 | 56.15 | 6 | 39 | 281 | 4.51 | 19 | 0 |
| B | 50 | 2 | 1437 | 238 | 95.17 | 56.93 | 8 | 41 | 303 | 3.87 | 22 | 0 |
| B | 250 | 1 | 1440 | 240 | 94.41 | 56.59 | 4 | 61 | 400 | 3.41 | 15 | 0 |
| B | 250 | 2 | 1440 | 240 | 96.31 | 57.73 | 3 | 67 | 382 | 4.31 | 17 | 0 |

In A, 250 µs passed both times and increased average speed relative to
the earlier 1 ms runs. It also lost 31–39 pictures and recorded 78–95
slow fields. At 50 µs one run missed the picture threshold in three
periods. In B, 250 µs preserved every picture. Neither short allowance
consistently improved on the earlier controls across both scenes.

These 20 short runs on one machine do not establish a general speedup.
The next useful comparison is guest CPU time at matched picture counts.
Keep the full synchronization control and measure where those additional
guest blocks spend time before tuning the wait duration further.

## Phase 4H guest work and repeated pictures

**Keep idle synchronization opt-in.** Under two-core contention, scene A
consistently repeated pictures while the guest did less work. Waiting
for the video thread before skipping idle time restored all 1,440 fresh
pictures in both orders, at 80.03% and 81.55% of real time. The guest executed
more blocks and spent more time waiting for the video thread.

### Method

[Reproduction steps](test/desktop/README.md#trace-repeated-pictures)
use the same [two checkpoints and machine](#phase-4a-desktop-comparison)
as Phase 4G, Chromium 145, direct WebGPU with audio, the regular timer
and the combined dispatch and exit probe. Each run used a fresh browser,
300 warmup fields and six periods of 240 fields. All 16 captures matched
input, guest clock spans and arithmetic against the previous replays.
The measured runs had no WebGPU readbacks, skipped draws, missing pipelines
or missing bind groups.

The [picture trace](ARCHITECTURE.md#phase-4h-guest-work-and-repeated-pictures)
joins CPU work to the VI output requested in each field. The video thread
may process that output later. Both checkpoints produced one output per field.
No swaps remained pending at capture end. The port's harness also enables
extra timing and graphics tags. Treat these as diagnostics on one machine. The maximum
difference between guest and Chromium elapsed clocks at a field boundary
was 4.56 ms. Native intervals classify slow fields over 33.4 ms.

### When pictures repeated

Each scene ran once per configuration with thread tracing and once with
additional V8 stack sampling. A used tracing alone first on two cores
and second on all CPUs. B used the opposite order. CPU columns give average
guest thread milliseconds per source field. Behind counts repeated
pictures where the video thread had yet to process all commands through
the output's FIFO target. Held is the subset where Dolphin explicitly
kept the last picture to avoid showing an older buffer. Late counts
repeats whose swap record was still unpublished at the source field
boundary. The presentation callback can finish before publication.
These categories overlap. Fresh behind counts the same FIFO condition
for fresh pictures. This measures progress through the software queue.
Physical GPU utilization was not measured.

| Scene | CPUs | Probe | Fresh | Repeats | Behind | Held | Late | Fresh behind | Fresh CPU ms | Repeat CPU ms | Slow | Picture check |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| A | 24 | Trace | 1365 | 75 | 30 | 0 | 0 | 443 | 16.80 | 17.59 | 5 | Pass |
| A | 24 | V8 | 1366 | 74 | 32 | 0 | 1 | 453 | 16.87 | 16.72 | 5 | Pass |
| A | 2 | Trace | 1158 | 282 | 177 | 55 | 81 | 487 | 15.86 | 9.64 | 63 | Fail |
| A | 2 | V8 | 1129 | 311 | 180 | 70 | 79 | 458 | 15.91 | 10.70 | 52 | Fail |
| B | 24 | Trace | 1440 | 0 | 0 | 0 | 0 | 5 | 15.53 | — | 2 | Pass |
| B | 24 | V8 | 1440 | 0 | 0 | 0 | 0 | 5 | 15.33 | — | 2 | Pass |
| B | 2 | Trace | 1435 | 5 | 5 | 0 | 2 | 15 | 15.07 | 1.16 | 5 | Pass |
| B | 2 | V8 | 1438 | 2 | 2 | 0 | 0 | 21 | 15.65 | 1.27 | 7 | Pass |

In A on two cores the guest also did less work in the field **before**
a repeat. The trace-only run showed 11.04 ms of CPU there, versus
15.52 ms before fresh output. Only 5 of 281 fields preceding repeats
were slow, while 37 of 282 fields following repeats were slow. In the
sampled run those counts were 1 of 310 before and 23 of 310 after.
Neighbor counts omit the ends of the capture. This makes a simple
explanation based on a long preceding CPU stall unlikely.

The repeat fields in A on two cores averaged 132 thousand guest blocks
and 6.22 million idle cycles in the trace-only run. Fresh fields averaged
222 thousand blocks and 4.90 million idle cycles. Observed XFB copy events
averaged 0.46 versus 0.89 per field. The video thread can process a copy
for another output during that time. With all CPUs available, A repeated
74–75 pictures with no explicit holds and much smaller differences in CPU
work. The evidence implicates idle skips and video progress under pressure.
It cannot explain every repeated picture.

### Execution costs

V8 estimates below are percentages of measured guest thread CPU.
Each field's CPU budget after entry is split across samples. Unknown
includes intervals without samples. Omitted categories include JIT,
timing, other helpers and work before interpreter entry. Sampling can
perturb timing, especially under contention.

| Scene | CPUs | Samples | Fields without samples | Generated code % | Dispatch % | Lookup % | FP helpers % | Memory % | Interpreter % | Unknown % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 24 | 23118 | 1 | 55.7 | 22.9 | 6.3 | 0.3 | 4.2 | 3.6 | 1.8 |
| A | 2 | 16979 | 53 | 54.1 | 22.4 | 6.2 | 0.3 | 2.8 | 3.2 | 5.0 |
| B | 24 | 20978 | 0 | 32.9 | 27.6 | 4.8 | 14.0 | 7.6 | 6.1 | 1.8 |
| B | 2 | 18479 | 0 | 32.7 | 25.5 | 4.9 | 14.8 | 5.9 | 5.8 | 3.3 |

In two-core A, estimated generated-code time was 5.62 ms per repeated
field versus 8.66 ms per fresh field. Dispatch took 2.30 versus 3.59 ms.
Neither category showed a spike on repeats. B had very few repeats and
spent a larger fraction of CPU on floating-point helpers.

### Waiting before skipping idle cycles

Eight further two-core runs used thread tracing without V8 sampling.
The first pair for A turned synchronization on then off. B ran off then
on. The second pair reversed each order. The runner confirmed Dolphin's
effective setting and zero internal throttle. The normal host clock kept
running. Flush measures time in Dolphin's GPU flush waits. CPU is total
emulation-thread time. Copies count video-thread XFB copy events. Audio
counts short worklet callbacks including warmup. Several callbacks can
belong to one gap.

| Scene | Sync and pair | Fresh | Speed % | Slow | Repeats | Behind | Held | Copies | Flush ms | Blocks M | CPU ms | Audio | After 5 s |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | Off 1 | 1108 | — | 71 | 332 | 198 | 88 | 1115 | 0 | 286 | 21044 | 23 | 0 |
| A | On 1 | 1440 | 80.03 | 3 | 0 | 0 | 0 | 1440 | 1086 | 363 | 26139 | 82 | 0 |
| A | Off 2 | 1135 | — | 67 | 305 | 192 | 77 | 1143 | 0 | 286 | 20501 | 0 | 0 |
| A | On 2 | 1440 | 81.55 | 2 | 0 | 0 | 0 | 1440 | 1071 | 363 | 25691 | 73 | 0 |
| B | Off 1 | 1431 | 99.54 | 9 | 9 | 9 | 0 | 1431 | 0 | 324 | 21285 | 0 | 0 |
| B | On 1 | 1440 | 97.72 | 7 | 0 | 0 | 0 | 1440 | 701 | 322 | 21514 | 35 | 0 |
| B | Off 2 | 1432 | 98.29 | 6 | 8 | 8 | 0 | 1432 | 0 | 324 | 21654 | 0 | 0 |
| B | On 2 | 1440 | 95.94 | 7 | 0 | 0 | 0 | 1440 | 691 | 322 | 21625 | 31 | 0 |

All four unsynchronized two-core A captures missed the existing minimum
of 216 fresh pictures in every 240-field period. They stay excluded from
speed comparisons. With synchronization the guest executed about 77
million more blocks in both pairs. Its extra thread CPU time exceeded
five seconds per replay, while measured flush waits totaled roughly
1.1 seconds. These clocks can overlap. A lower slow-field count can
coexist with sustained playback below real time.

In B, synchronization recovered nine and eight pictures and reduced
speed in both orders. Both games showed short audio callbacks near
restore with synchronization. No run reported a shortage after the
first five seconds. These counts alone cannot establish audible quality.

One separate two-core smoke test combined sampling with synchronization
in A. It recorded 22,045 guest samples and 1,440 fresh pictures. This
verifies worker selection through the module wrapper. The trial is
excluded from both comparisons.

The next experiment should limit how far the guest can advance past
outstanding graphics work. Compare that against both controls, retaining
the same period checks and measuring controller response, audio and
fresh pictures per wall second before changing defaults.

## Phase 4G field scheduling

**Keep the regular timer.** Carrying an extra field of lateness reduced
slow fields in B under two-core contention, but increased them in A
with unrestricted CPU access. The strongest evidence in A points to
guest work after a resume and the time until a field is scheduled.
Late timer callbacks explain very little of the slow-field time there.

### Experiment

The [platform clock](ARCHITECTURE.md#phase-4g-field-scheduling) computes
deadlines inside WASM. The browser still owns timer delivery and the
engine admits at most one continuation. The ordinary player retains its
existing deadline policy. Only the direct profiling builds can retain up
to one period of debt after a late turn. Recovery resets after a gap over
100 ms or a clock reversal. A short stall can produce two consecutive
zero-delay timers. Each turn still runs at most one field.

The [paired runner](test/desktop/README.md#compare-timer-policies) used
the same [two checkpoints and hardware](#phase-4a-desktop-comparison) as
[Phase 4F](#phase-4f-direct-dispatch-and-block-exits). Both arms loaded
the same direct WebGPU probe with both dispatch shortcuts enabled.
Only the timer policy changed. Each trial used fresh Chromium 145 with
audio active, field tracing on and V8 sampling off. Trials ran serially.
Each had 300 warmup fields and six measured periods of 240 fields.
The browser and its children used either all 24 logical CPUs, CPUs 2–5
or CPUs 2–3. The restricted sets use distinct physical cores.

Each cell lists **forward / reverse**. Forward ran the regular timer
first and reverse ran recovery first. The runner checked the active policy,
engine build, host scripts, input, guest clock spans, arithmetic and fresh
pictures. The tables include 20 trials across ten accepted pairs.
We added the four-core tests after A failed the two-core picture check.
They provide an intermediate load point. The failed comparison remains
documented below.

### Playback and field delivery

Speed is emulated time as a percentage of elapsed time. Fresh counts
nonduplicate XFB presentations in the measured window. Slow fields took
more than twice the mean guest interval, about 33.4 ms. Stops count fields
that started with a guest stop. CPU measures emulation-thread milliseconds
per emulated second.

| Scene | CPUs | Timer | Speed % | Fresh | Field p99 ms | Slow | Stops | Slow after stop | CPU ms / guest s |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 24 | Regular | 98.92 / 97.86 | 1367 / 1370 | 24.85 / 28.67 | 2 / 6 | 175 / 115 | 2 / 6 | 995.8 / 1008.7 |
| A | 24 | Recovery | 97.90 / 97.95 | 1361 / 1355 | 25.33 / 31.79 | 7 / 10 | 69 / 121 | 4 / 10 | 1011.8 / 1004.0 |
| A | 4 | Regular | 98.86 / 96.94 | 1370 / 1354 | 27.94 / 22.88 | 8 / 1 | 201 / 56 | 8 / 1 | 991.5 / 1022.5 |
| A | 4 | Recovery | 96.53 / 98.25 | 1357 / 1367 | 22.54 / 28.66 | 2 / 7 | 4 / 161 | 0 / 6 | 1029.8 / 1001.5 |
| B | 24 | Regular | 100.00 / 100.00 | 1440 / 1440 | 22.47 / 22.48 | 2 / 2 | 948 / 1097 | 2 / 2 | 922.0 / 907.3 |
| B | 24 | Recovery | 100.00 / 100.00 | 1440 / 1440 | 23.09 / 23.05 | 2 / 3 | 1051 / 843 | 2 / 2 | 908.3 / 938.1 |
| B | 4 | Regular | 100.00 / 100.00 | 1440 / 1440 | 22.33 / 22.78 | 2 / 2 | 1059 / 982 | 2 / 2 | 908.6 / 919.0 |
| B | 4 | Recovery | 99.98 / 100.08 | 1440 / 1440 | 22.19 / 22.19 | 2 / 2 | 1028 / 1082 | 2 / 2 | 910.1 / 909.8 |
| B | 2 | Regular | 99.66 / 99.61 | 1430 / 1425 | 27.25 / 29.83 | 7 / 10 | 348 / 429 | 5 / 9 | 878.1 / 883.8 |
| B | 2 | Recovery | 98.41 / 99.48 | 1438 / 1436 | 27.78 / 26.06 | 4 / 3 | 183 / 329 | 1 / 2 | 901.8 / 886.3 |

In A, recovery increased the total number of slow fields from 8 to 17
on all CPUs. It reduced stops from 290 to 190. A lower stop count alone
is a poor measure of pacing. With four cores, both policies produced
nine slow fields and their relative speed changed with run order.

In B, both policies reached the cap on all CPUs. On two cores, recovery
cut slow fields from 17 to 7 and produced more fresh pictures in both
orders. It ran 1.24 / 0.13 percentage points slower, calculated before
rounding the table values. These short trials
support a follow-up under contention, with no consistent case for enabling
recovery by default.

### Where slow fields spent time

The [direct trace](test/guest-admission.mjs) tags each resume with the
worker turn that requested it. This table **sums both runs** for each
configuration and covers only slow fields that started with a stop.
The first four time columns split the interval before a resume request.
They represent previous-turn work before arming the timer, the requested
wait, overshoot beyond the deadline, and current-turn work up to the
request. The native guest timer classifies slow fields. Chromium trace
marks estimate how that time was spent. The largest difference in elapsed
time at a boundary was 6.30 ms in B on two cores. Browser timer rounding
and marker precision also affect these estimates.
Restart runs from request to first interpreter entry. The last two columns
measure guest CPU and elapsed time from entry to field end, which overlap.
All times are milliseconds. Values round independently.

| Scene | CPUs | Timer | Fields | Previous | Requested | Overshoot | In turn | Restart | After entry CPU | After entry wall |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 24 | Regular | 8 | 0.0 | 82.9 | 0.0 | 0.1 | 0.23 | 230.9 | 231.8 |
| A | 24 | Recovery | 14 | 0.0 | 118.6 | 0.0 | 0.3 | 0.30 | 444.1 | 447.3 |
| A | 4 | Regular | 9 | 0.0 | 84.5 | 0.0 | 0.2 | 0.33 | 260.2 | 261.2 |
| A | 4 | Recovery | 6 | 0.0 | 29.2 | 0.0 | 0.1 | 0.19 | 189.6 | 190.4 |
| B | 24 | Regular | 4 | 0.0 | 6.3 | 0.0 | 0.1 | 0.06 | 137.2 | 137.9 |
| B | 24 | Recovery | 4 | 0.0 | 9.3 | 0.1 | 0.1 | 0.08 | 135.8 | 136.5 |
| B | 4 | Regular | 4 | 0.0 | 7.5 | 0.0 | 0.1 | 0.08 | 142.6 | 146.3 |
| B | 4 | Recovery | 4 | 0.0 | 10.8 | 0.0 | 0.1 | 0.08 | 144.7 | 147.1 |
| B | 2 | Regular | 14 | 0.0 | 106.1 | 9.2 | 0.2 | 4.59 | 407.0 | 505.8 |
| B | 2 | Recovery | 3 | 0.0 | 33.1 | 0.2 | 0.0 | 0.06 | 95.1 | 98.1 |

For the eight slow regular-timer fields in unrestricted A, about 83 ms
elapsed during requested waits. The guest used 231 ms of CPU after
entry, out of 232 ms elapsed there. Restart totaled 0.23 ms. In B on
two cores, the regular timer's slow resumed fields spent about 99 ms
off CPU after entry. This trace cannot distinguish preemption from blocking.
The next question is which guest work gets delayed and whether those
delays coincide with repeated pictures.

### Canvas and audio

The display and AudioWorklet capture includes warmup. Fresh canvas
submissions differ from guest XFB presentations. One gap in sound can
span several short worklet callbacks.

| Scene | CPUs | Timer | Fresh swaps / wall s | Swap p99 ms | Gaps over 50 ms | Underruns | After 5 s |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| A | 24 | Regular | 50.8 / 50.8 | 50.02 / 50.05 | 24 / 28 | 11 / 11 | 0 / 0 |
| A | 24 | Recovery | 50.8 / 50.6 | 50.03 / 50.04 | 27 / 29 | 15 / 15 | 0 / 0 |
| A | 4 | Regular | 51.3 / 50.5 | 50.07 / 50.01 | 20 / 18 | 11 / 11 | 0 / 0 |
| A | 4 | Recovery | 50.6 / 50.7 | 50.01 / 50.03 | 20 / 25 | 11 / 15 | 0 / 0 |
| B | 24 | Regular | 56.9 / 56.7 | 33.39 / 33.39 | 7 / 7 | 0 / 0 | 0 / 0 |
| B | 24 | Recovery | 56.3 / 56.5 | 33.38 / 33.38 | 7 / 4 | 0 / 0 | 0 / 0 |
| B | 4 | Regular | 56.3 / 56.5 | 33.56 / 33.44 | 5 / 5 | 0 / 0 | 0 / 0 |
| B | 4 | Recovery | 56.8 / 56.9 | 33.55 / 33.47 | 8 / 4 | 0 / 0 | 0 / 0 |
| B | 2 | Regular | 52.2 / 51.4 | 50.08 / 50.05 | 18 / 16 | 0 / 0 | 0 / 0 |
| B | 2 | Recovery | 51.8 / 51.8 | 50.41 / 49.66 | 17 / 13 | 0 / 0 | 0 / 0 |

A had short audio callbacks in the first five seconds of capture with
both policies. B reported none. The accepted runs had no framebuffer
readbacks, missing pipelines, missing bind groups or skipped draws.
These probes cannot establish audible quality or interactive controller
latency. Two repetitions per mode on one machine cannot establish small
differences in throughput.

### Rejected two-core comparison

The first two-core A trial ran recovery first and reported only 165 of
240 fresh pictures in period one. The original minimum is 216 for
each paced period. The comparison stopped immediately.

Four separate diagnostic captures using the [single-player command](test/desktop/README.md#compare-timer-policies)
confirmed the shortfall in **both** modes with matching input, guest time
and fused arithmetic. The regular timer produced 1,071 and 1,098 fresh
pictures out of 1,440. Recovery produced 1,124 and 1,105. Every measured
period fell below the existing threshold. The shortfall was already
visible in Dolphin's XFB counts before canvas delivery. These captures
are excluded from speed comparisons and the underlying cause is unresolved.

## Phase 4F direct dispatch and block exits

**Keep both shortcuts experimental.** Together they raised the direct
player from 92.70–93.30% to 97.59–98.12% of real time in scene A and
held 100% in B. Direct block dispatch alone captured most of the CPU
saving. Adding the exit shortcut improved average speed in A but also
increased slow fields in both orders. Native Dolphin retained substantially
more CPU headroom.

### Comparing the four players

The [comparison runner](test/desktop/README.md#compare-direct-dispatch-and-block-exits)
used the [same machine and checkpoints](#phase-4a-desktop-comparison) as
[Phase 4E](#phase-4e-direct-browser-host). Forward order was desktop JIT64,
standalone WebGPU, EmulatorJS worker, direct baseline, direct block dispatch,
direct unprofiled exit and both shortcuts together. Reverse inverted the
whole sequence. Only the direct probes varied compiler options. Each player
ran alone in a fresh process with 300 warmup fields followed by six periods
of 240 fields. Browser thread tracing was on and V8 sampling was off.

The first reverse attempt in A failed the native fresh-picture check. The
runner discarded that batch before reporting any results. Its original
error lacked period counts, so the size and cause of the discrepancy are
unknown. The [updated checks](test/desktop/metrics.mjs) report the offending
period and check each capture immediately. The thresholds stayed fixed at
one picture of variation for native and 24 for paced browsers. A valid
browser period must satisfy the limit against both 240 and the native count.

All 28 trials in the four accepted batches passed the input, clock,
arithmetic, mode and picture checks. A ran forward, B reverse, B forward
and A reverse. Each pair gives **forward / reverse**. Speed measures
emulated seconds per wall second as a percentage. CPU is emulation-thread
milliseconds per emulated second. The native and browser CPU clocks exclude
their separate graphics threads. Fresh pictures count nonduplicate XFB
presentations. A slow field takes more than twice the mean guest field
period, about 33.4 ms.

| Scene | Player | Speed % | Fresh pictures | Fresh / wall s | CPU ms / guest s | Field p99 ms | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | Native JIT64 | 100.00 / 100.00 | 1440 / 1440 | 59.9 / 59.9 | 113.8 / 112.1 | 16.71 / 16.70 | 0 / 0 |
| A | Standalone | 91.35 / 91.58 | 1357 / 1358 | 51.6 / 51.8 | 1088.9 / 1086.3 | 24.58 / 24.81 | 2 / 1 |
| A | EmulatorJS worker | 94.23 / 92.87 | 1366 / 1364 | 53.6 / 52.7 | 1055.7 / 1071.3 | 23.00 / 26.30 | 2 / 6 |
| A | Direct | 92.70 / 93.30 | 1365 / 1363 | 52.7 / 52.9 | 1073.9 / 1066.9 | 24.04 / 24.25 | 3 / 1 |
| A | Direct block | 97.25 / 95.85 | 1363 / 1363 | 55.2 / 54.4 | 1018.1 / 1036.7 | 23.24 / 23.90 | 3 / 2 |
| A | Direct exit | 94.32 / 93.68 | 1356 / 1364 | 53.2 / 53.2 | 1054.5 / 1061.9 | 27.00 / 24.95 | 7 / 3 |
| A | Direct both | 98.12 / 97.59 | 1364 / 1363 | 55.7 / 55.4 | 1006.4 / 1013.3 | 28.69 / 22.47 | 5 / 5 |
| B | Native JIT64 | 100.00 / 100.00 | 1440 / 1440 | 59.9 / 59.9 | 115.2 / 112.3 | 16.71 / 16.70 | 0 / 0 |
| B | Standalone | 100.03 / 99.80 | 1440 / 1440 | 60.0 / 59.8 | 965.0 / 976.5 | 22.25 / 23.15 | 1 / 1 |
| B | EmulatorJS worker | 99.74 / 99.94 | 1440 / 1440 | 59.8 / 59.9 | 964.9 / 963.6 | 24.09 / 23.07 | 2 / 1 |
| B | Direct | 99.66 / 92.62 | 1440 / 1440 | 59.7 / 55.5 | 974.0 / 1074.5 | 22.82 / 24.12 | 2 / 3 |
| B | Direct block | 100.00 / 100.00 | 1440 / 1440 | 59.9 / 59.9 | 922.8 / 933.4 | 23.04 / 22.59 | 2 / 2 |
| B | Direct exit | 99.97 / 96.29 | 1440 / 1440 | 59.9 / 57.7 | 955.5 / 1031.5 | 22.75 / 24.10 | 3 / 2 |
| B | Direct both | 100.00 / 100.00 | 1440 / 1440 | 59.9 / 59.9 | 908.9 / 913.8 | 22.40 / 23.03 | 2 / 2 |

In A, the combined build reduced guest CPU time by 6.3% / 5.0% from
the direct baseline. It produced about the same number of fresh pictures
in less wall time. It still occupied 98.8% / 98.9% of a CPU thread and
repeated about one in 19 pictures. Native produced 1,440 fresh pictures
with roughly one ninth as much emulation-thread CPU time.

In B, block dispatch alone and both options together reached the cap in
both orders. The combined build used 908.9 / 913.8 ms of CPU per guest
second, versus 922.8 / 933.4 for dispatch alone. The baseline varied from
974.0 to 1,074.5 despite similar compiled block counts. Keep the slower
observation in the table. It inflates the apparent saving from 6.7% to
15.0%. Two runs cannot isolate the source of that variation.

### Field timing and output

The combined build had five slow fields per run in A, up from three
and one on the direct baseline. Nine of the ten started at a stop.
The time from a resume request to interpreter entry totaled only
0.38 ms across those nine fields. The time before the request totaled
75.7 ms, including intentional pacing, and the guest used 273.9 ms of
CPU after entry. The next experiment should separate field admission
from expensive guest work on those intervals. Optimizing wakeup latency
alone has little room to help.

The [stop measurements](#tracing-slow-guest-fields) below sum both
intervals over **all** stopped fields in each run. The faster probes in
B reached the pacing limit more often.

| Scene | Player | Stops | Before resume ms | Restart ms | Slow fields after stop |
| --- | --- | ---: | ---: | ---: | ---: |
| A | EmulatorJS worker | 0 / 1 | 0.0 / 1.1 | 0.0 / 0.2 | 0 / 0 |
| A | Direct | 1 / 2 | 0.1 / 6.3 | 0.1 / 0.1 | 0 / 1 |
| A | Direct block | 75 / 18 | 120.0 / 30.7 | 2.2 / 0.6 | 1 / 1 |
| A | Direct exit | 11 / 2 | 23.6 / 4.0 | 0.4 / 0.2 | 1 / 0 |
| A | Direct both | 112 / 84 | 199.0 / 160.8 | 3.3 / 2.6 | 4 / 5 |
| B | EmulatorJS worker | 524 / 551 | 814.7 / 805.0 | 14.0 / 14.8 | 2 / 1 |
| B | Direct | 465 / 18 | 612.4 / 19.8 | 12.0 / 0.8 | 2 / 0 |
| B | Direct block | 966 / 897 | 1746.1 / 1508.3 | 23.7 / 23.0 | 2 / 2 |
| B | Direct exit | 690 / 37 | 973.5 / 61.9 | 17.2 / 1.6 | 2 / 1 |
| B | Direct both | 1073 / 1058 | 2095.7 / 1970.8 | 26.9 / 27.1 | 2 / 2 |

Direct canvas and worklet probes include warmup. Swap p99 measures
the gap between fresh canvas submissions. It does not measure monitor
scanout. A worklet underrun counts one short callback. Several can belong
to the same audible gap.

| Scene | Player | Fresh swaps / wall s | Swap p99 ms | Gaps over 50 ms | Underruns | Underruns after 5 s |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | Direct | 49.0 / 49.4 | 50.05 / 50.03 | 27 / 24 | 15 / 15 | 0 / 0 |
| A | Direct block | 50.8 / 50.3 | 50.06 / 50.03 | 28 / 23 | 15 / 11 | 0 / 0 |
| A | Direct exit | 49.2 / 49.4 | 50.04 / 50.04 | 34 / 25 | 15 / 15 | 0 / 0 |
| A | Direct both | 51.0 / 50.8 | 50.03 / 50.04 | 22 / 23 | 15 / 15 | 0 / 0 |
| B | Direct | 55.5 / 53.4 | 33.38 / 33.73 | 5 / 6 | 0 / 0 | 0 / 0 |
| B | Direct block | 56.8 / 56.5 | 33.38 / 33.51 | 5 / 6 | 0 / 0 | 0 / 0 |
| B | Direct exit | 56.5 / 54.5 | 33.81 / 33.66 | 7 / 8 | 0 / 0 | 0 / 0 |
| B | Direct both | 56.8 / 57.2 | 33.39 / 33.40 | 5 / 5 | 0 / 0 | 0 / 0 |

In A, the combined build still reached about 50 ms between fresh swaps
at p99, and short audio callbacks persisted in the first five seconds
after restore. In B the combined build had no underruns. The direct and
EmulatorJS worker probes reported no framebuffer readbacks, missing
pipelines, missing bind groups or skipped draws.

### Differential coverage

The [wasm32 fixture](test/dispatch/scan.cpp) ran 132 cases against the
baseline for each of the three variants. All 396 comparisons matched.
The fixture checks which callbacks took the indirect path. It also asserts
the PC, cycle budget, monitor updates, link fallbacks and profiled exits.
Compiled prefixes feed normal tails, data-storage faults and program
exceptions. Halt, stale links, CPU stops, single stepping, sampling and
cache misses exercise early returns. The blocks and CPU services are test
doubles around the staged Dolphin scanner.

The [PowerPC oracle](test/guest-oracle.mjs) separately loaded the four
linked browser probes. All 216 programs per build and fusion setting
matched the interpreter with fusion disabled and enabled. The oracle
checks 248 state words and a 4 KiB memory window. It bypasses the scanner,
so these tests complement each other. Gameplay checks compare inputs,
clocks, arithmetic capability and fresh picture progress. They cannot
establish identical pixels, sound or guest memory.

These are short paced runs on one machine without imposed CPU contention.
They do not measure uncapped throughput, input latency or sustained audio
quality. The ordinary player builds, pinned engines and public API are
unchanged.

## Phase 4E direct browser host

**Keep the direct player opt-in.** The shared engine runs the same guest
workload without a Libretro or RetroArch frontend. The direct build is close
to the EmulatorJS worker on these saves. Neither browser route consistently
reaches the native reference across both scenes.

### Comparing the direct host with three reference players

The [desktop runner](test/desktop/README.md#include-the-direct-browser-host)
used the [Phase 4A machine and saves](#phase-4a-desktop-comparison).
Each comparison included native JIT64, standalone WebGPU, the EmulatorJS
worker and the [direct host](browser/README.md). The chronological order was
A reverse, B forward, B reverse, A forward. The tables show forward / reverse.
Each player ran alone. All browser runs used field tracing without CPU sampling.
No compiler experiments were enabled. The direct build uses the same
rounding probe and interpreter mask as the two existing browser players.

The comparison uses 300 warmup fields and six intervals of 240 measured fields
each. Guest clocks, controller hash, poll count, arithmetic capability and
per-interval picture progress must match the native reference within the
[existing tolerances](test/desktop/metrics.mjs). A slow field takes more than
twice the mean emulated field duration. CPU time measures only the emulation
thread. Fresh pictures count Dolphin's nonduplicate presentations in the
24.024 guest seconds under test. These rates describe paced playback.
An uncapped comparison would be needed to measure throughput headroom.

### Paced gameplay across four players

| Scene | Player | Real time % | Fresh pictures | Fresh / wall s | CPU ms / guest s | Field p99 ms | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | Native JIT64 | 100.00 / 100.00 | 1440 / 1440 | 59.9 / 59.9 | 107.7 / 113.3 | 16.71 / 16.71 | 0 / 0 |
| A | Standalone | 93.84 / 93.14 | 1362 / 1351 | 53.2 / 52.4 | 1059.9 / 1068.0 | 23.60 / 24.70 | 2 / 1 |
| A | EmulatorJS worker | 94.02 / 93.26 | 1364 / 1360 | 53.4 / 52.8 | 1058.4 / 1067.1 | 23.13 / 23.02 | 3 / 2 |
| A | Direct | 93.92 / 93.26 | 1361 / 1367 | 53.2 / 53.1 | 1058.7 / 1067.0 | 23.47 / 23.05 | 1 / 1 |
| B | Native JIT64 | 100.00 / 100.00 | 1440 / 1440 | 59.9 / 59.9 | 114.8 / 111.4 | 16.71 / 16.70 | 0 / 0 |
| B | Standalone | 99.68 / 99.91 | 1440 / 1440 | 59.7 / 59.9 | 978.0 / 982.2 | 22.84 / 22.44 | 1 / 1 |
| B | EmulatorJS worker | 99.50 / 99.11 | 1440 / 1440 | 59.6 / 59.4 | 978.8 / 988.1 | 24.00 / 23.88 | 3 / 2 |
| B | Direct | 99.45 / 98.68 | 1440 / 1440 | 59.6 / 59.2 | 976.8 / 993.0 | 22.77 / 23.10 | 2 / 2 |

All 16 trials passed the comparison checks. In A the direct player was
within 0.11 percentage points of the EmulatorJS worker in both orders.
In B it trailed the worker by 0.05 and 0.42 points, while its field p99
was lower in both orders. Two trials per scene cannot establish a small
speed advantage. Native met its cap with substantially more CPU headroom.

### Field scheduling

A stop occurs when the guest consumes the last admitted field before the
host supplies another. The first interval below runs from the guest VI
boundary until the host requests resume. It includes intentional pacing,
CPU stop acknowledgement and host work. Restart runs from that request
to the first interpreter entry, including thread scheduling. Both columns
sum wall time across the entire replay. They can overlap guest CPU work.

| Scene | Player | Stops | Before resume ms | Restart ms | Slow fields after stop |
| --- | --- | ---: | ---: | ---: | ---: |
| A | EmulatorJS worker | 3 / 3 | 16.2 / 9.1 | 0.2 / 0.2 | 0 / 2 |
| A | Direct | 23 / 6 | 40.8 / 9.0 | 0.8 / 0.3 | 1 / 0 |
| B | EmulatorJS worker | 424 / 285 | 540.2 / 377.5 | 10.4 / 7.5 | 2 / 2 |
| B | Direct | 438 / 260 | 573.4 / 350.3 | 11.1 / 6.9 | 1 / 2 |

In A the direct guest used 99.43% and 99.51% of the wall interval on
its CPU thread. Even the larger 40.8 ms before resume is small against
the roughly 1.6 s deficit over real time. In B more fields reached the
end of their admission window before the next request. Restart latency
totaled at most 11.1 ms. The direct host makes this timing visible without
installing a new scheduler or compiler in Dolphin.

### Output and warmup

The device probes cover browser playback after restore, including warmup.
Their windows differ from the guest sample above. The first direct prototype
nested the display worker under the engine worker. It submitted only 549
pictures over about 33 seconds in a diagnostic run. Starting the display
worker directly from the frame restored the display clock. Subsequent
comparisons used the sibling workers and the same floating-point probe as
the other browser hosts. Early diagnostic runs omitted the rounding probe
and are excluded from the comparison.

| Scene | Player | Display window s | Fresh swaps / wall s | Fresh swap p99 ms | Gaps over 50 ms | Timer presentations |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | Direct | 32.52 / 32.73 | 49.6 / 49.4 | 50.05 / 50.01 | 30 / 17 | 0 / 0 |
| B | Direct | 29.85 / 30.02 | 55.8 / 55.9 | 33.43 / 33.39 | 7 / 3 | 0 / 0 |

A fresh swap is a new framebuffer tag submitted to the canvas. It does not
establish distinct image content or the instant a monitor scanned it out.
The direct and EmulatorJS workers reported zero framebuffer readbacks,
missing pipelines, missing bind groups or skipped draws during the captures.

The direct host refills the worklet at field boundaries and on the port's
timer, letting the mixer fill short queues. A larger low-water reserve with
the port's rate controller still produced repeated underruns during development.
The direct host disables that controller. This can trade gaps for repeated
audio. These counts measure short worklet callbacks only, and a single gap can
span several callbacks. The original standalone player uses its own defaults.
EmulatorJS uses a different output path and has no comparable worklet counter.

| Scene | Player | Underrun callbacks | After five seconds of wall time |
| --- | --- | ---: | ---: |
| A | Standalone | 8 / 17 | 0 / 0 |
| A | Direct | 19 / 15 | 0 / 0 |
| B | Standalone | 2 / 0 | 0 / 0 |
| B | Direct | 0 / 0 | 0 / 0 |

All reported short callbacks occurred during the first five seconds of capture.
A can still have audible gaps near restore. Its p99 time between fresh canvas
submissions also reached 50 ms even though guest field p99 stayed below
24 ms. Both issues matter when evaluating playability.

The [Phase 4F follow-up](#phase-4f-direct-dispatch-and-block-exits)
tests dispatch and block exits together with a regression test for the
callback loop. These trials cover two short NTSC scenes on one hardware configuration.
Before changing the default, repeat under contention, measure longer audio
and presentation windows, verify interactive input latency and check more
titles. Software rendering remains on the existing host.

## Phase 4D floating-point checks on fallback

**Keep both guards experimental.** Deferring the checks preserved a 2.83% uncapped gain over baseline in B. It trailed the eager guard there, and A showed no consistent gain. Normal-speed playback showed no clear advantage for the deferred version on either save.

### What changed

The [Phase 4C eager guard](#guarded-single-precision-arithmetic) tests the floating-point status register and pending faults even when Dolphin's machine-state test already permits exact arithmetic. The [fallback build](emulatorjs/patches/CachedInterpreter.cpp.patch) uses a WASM `if` that returns one integer. A successful machine-state check returns true immediately. Only the `else` arm evaluates the extra conditions. Both arms feed the original arithmetic branch, preserving the existing handling of exceptional operands and results.

This applies to non-recording `fmadds`, `fmuls` and `fsubs` in ordinary blocks. Both guards remain opt-in standalone experiments. The standalone baseline, eager control and production players matched their pre-build checksums.

### Checking execution and results

The [oracle](test/guest-oracle.mjs) inspects the generated instructions around all three operations. This matters because eager and deferred checks should make the same calls to the interpreter. Disassembly of the three-operation probe confirmed that the additional loads are in each `else` arm. Its WASM module grew from 1,830 bytes to 1,845 bytes, five per operation. This measures emitted WASM, before the browser compiles it to machine code.

Both guards and baseline matched the interpreter on 216 fully compiled cases each, first with fusion disabled and then enabled. The tests also counted actual FP imports and checked pending data-storage and program faults. Each guard passed 8,192 randomized programs per fusion mode with 316 exception outcomes per mode. The broader [seeded sweep](test/desktop/README.md) compared 4,828 cases per build and mode without differences. It excluded 1,788 cases per sweep that did not compile.

### Uncapped comparisons against both controls

The [desktop runner](test/desktop/README.md) used the [Phase 4A setup](#phase-4a-desktop-comparison) and the same two checkpoints. A ran forward, B reverse, B forward and A reverse. Forward runs native JIT64, standalone baseline, eager guard and fallback guard. Each cell gives forward / reverse. The browser recorded thread CPU time with sampling off. Idle synchronization was on.

Each run had 300 warmup fields followed by 1,440 measured fields over 24.024 emulated seconds. All 16 trials passed the input, clock, fused arithmetic and fresh-picture checks and produced 1,440 fresh pictures. CPU measures emulation-thread milliseconds per guest second. Slow fields took more than two field intervals.

| Scene | Player | Real time % | CPU ms / guest s | Field p99 ms | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: |
| A | Native JIT64 | 1302.07 / 1284.17 | 73.8 / 74.8 | 2.18 / 2.40 | 0 / 0 |
| A | Standalone | 84.41 / 85.93 | 1160.5 / 1140.2 | 25.35 / 24.37 | 1 / 0 |
| A | Eager | 84.79 / 84.89 | 1155.3 / 1154.8 | 24.68 / 24.72 | 0 / 0 |
| A | Fallback | 84.67 / 85.40 | 1157.4 / 1148.0 | 24.91 / 24.12 | 0 / 0 |
| B | Native JIT64 | 1266.35 / 1280.55 | 75.4 / 74.4 | 3.61 / 3.61 | 0 / 0 |
| B | Standalone | 102.79 / 103.71 | 964.5 / 956.4 | 23.57 / 23.56 | 4 / 3 |
| B | Eager | 107.64 / 107.03 | 921.0 / 926.7 | 23.57 / 23.05 | 2 / 1 |
| B | Fallback | 105.44 / 106.90 | 940.3 / 926.4 | 24.02 / 23.33 | 4 / 3 |

The table below compares the fallback build with each control over both runs. Throughput is total guest time divided by total wall time. CPU uses total thread time divided by total guest time. Positive throughput and negative CPU changes are improvements.

| Scene | Control | Throughput change | CPU change |
| --- | --- | ---: | ---: |
| A | Standalone | −0.15% | +0.21% |
| A | Eager | +0.23% | −0.20% |
| B | Standalone | +2.83% | −2.82% |
| B | Eager | −1.08% | +1.03% |

In A, fallback throughput relative to baseline changed from +0.31% forward to −0.61% in reverse. Its advantage over the eager guard also changed sign. Two runs do not establish that deferring the checks recovered the earlier loss. In B, fallback beat baseline in both orders but finished behind the eager guard by 2.04% forward and 0.11% in reverse. Native throughput was 15.2× the fallback build in A and 12.0× in B.

### Paced replays with the EmulatorJS worker

B ran forward with the worker last, then A ran in reverse with the worker first. The [paced replay checks](test/desktop/metrics.mjs) passed for all ten runs with idle synchronization off. Each player ran once per scene. Only the standalone builds labeled Eager and Fallback used the experimental guards. Fresh pictures count nonduplicate emulated XFB presentations. The browser can display a different number.

| Scene | Player | Real time % | Fresh pictures | Fresh / wall s | Field p99 ms | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | Native JIT64 | 100.00 | 1440 | 59.9 | 16.71 | 0 |
| A | Standalone | 91.84 | 1370 | 52.4 | 23.13 | 3 |
| A | Eager | 93.30 | 1362 | 52.9 | 23.97 | 3 |
| A | Fallback | 92.46 | 1360 | 52.3 | 24.24 | 2 |
| A | EmulatorJS worker | 92.96 | 1370 | 53.0 | 23.01 | 0 |
| B | Native JIT64 | 100.00 | 1440 | 59.9 | 16.71 | 0 |
| B | Standalone | 99.81 | 1440 | 59.8 | 22.99 | 1 |
| B | Eager | 100.11 | 1440 | 60.0 | 21.06 | 1 |
| B | Fallback | 100.08 | 1440 | 60.0 | 22.68 | 1 |
| B | EmulatorJS worker | 99.83 | 1440 | 59.8 | 24.42 | 1 |

In A the fallback build delivered ten fewer pictures than baseline and had a higher p99 field time. In B all three standalone builds reached the cap. Fallback used 3.75% less guest CPU time than baseline and 0.42% less than eager, with one slow field for each. A single paced trial cannot establish a difference that small.

The emitted branch skips the extra checks on the original fast path, but the measurements do not isolate what the browser's compiler does with it. Before adding further checks to each operation, measure how often neighboring operations could reuse a result without crossing a change in machine state, exception settings or pending faults.

## Phase 4C generated WASM and floating-point fallbacks

The [guarded arithmetic experiment](#guarded-single-precision-arithmetic) was the most promising. It raised uncapped throughput by 3.49% in B but reduced it by 0.98% in A. All three candidates remain optional standalone builds. The production players and dependency pins are unchanged.

### What the profiles show

Each scene used one additional [sampled](#sampling-cpu-time-inside-dolphin) uncapped standalone run on the [Phase 4A machine](#phase-4a-desktop-comparison). Both runs presented 1,440 fresh pictures and had samples in every field. The top columns measure shares of the generated-code estimate, excluding time in called helpers.

| Scene | Active samples | Guest CPU s | Generated s | Observed functions | Top 1 | Top 10 | Top 100 | FP helpers s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 26,705 | 27.63 | 14.40 | 4,471 | 5.0% | 12.8% | 27.2% | 0.08 |
| B | 22,247 | 23.27 | 7.19 | 2,501 | 3.1% | 10.4% | 28.1% | 3.11 |

In B, 3.07 seconds of estimated floating-point time entered through `DolphinWeb_CachedInterpreterFpOp`. The most expensive sampled leaves included that handler itself (1.13 s), the math library's `fma` (0.72 s) and Dolphin's `NI_madd_msub` (0.38 s). This distinguishes fallback overhead from the arithmetic it invokes. Inlining limits how precisely the costs can be separated.

### Experiments and correctness

Two [standalone builds](test/desktop/README.md) each change one path in the [staged interpreter](emulatorjs/patches/CachedInterpreter.cpp.patch). Neither enables Phase 4B's shortcut.

- **Swap** reuses Dolphin's rotate-and-mask byte swap for 32-bit values in ordinary blocks. It emits 11 WASM instructions in place of 21. Region code keeps the existing encoding. The mixed integer and floating-point load/store probe compiled to a 2,379-byte module, down from 2,589 bytes.
- **FP** bypasses indirect dispatch for three single-precision operations in the fallback handler. It calls Dolphin's existing `fmaddsx`, `fmulsx` and `fsubsx` functions between the original exception checks. It retains Dolphin's rounding, fused arithmetic and status updates.

[Targeted tests](test/guest-oracle.mjs) compared 126 fully compiled programs per build against the interpreter, including signed zero, subnormals, invalid operations and unavailable-FPU exceptions. The pinned oracle compares 248 state words and a 4 KiB memory window. Each candidate's state also matched the baseline interpreter. The broader seeded sweep compared 4,828 cases per build per fused setting, including 22 exception cases. No differences, traps or engine rejections occurred. Another 1,788 cases per sweep did not compile and are excluded. These are synthetic checks. Input and timing parity during gameplay alone cannot prove identical guest outputs.

### Throughput with the speed cap off

The [paired runner](test/desktop/README.md) traced thread CPU time with V8 sampling off and idle synchronization on. Each player ran 300 warmup fields and six periods of 240 fields (24.024 measured guest seconds). All 16 trials produced 240 fresh pictures in every period and matched the sampled replay for controller input, emulated time and fused arithmetic.

Each cell gives forward / reverse order. Forward runs native, baseline, swap and FP in that order. The four comparisons ran A forward, B reverse, B forward and A reverse. CPU measures emulation-thread milliseconds per emulated second. A slow field takes more than two field intervals.

| Scene | Player | Real time % | CPU ms / guest s | Field p99 ms | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: |
| A | Native JIT64 | 1295.76 / 1291.82 | 74.2 / 74.3 | 2.20 / 2.29 | 0 / 0 |
| A | Standalone | 83.80 / 85.75 | 1168.1 / 1142.9 | 25.02 / 24.84 | 0 / 1 |
| A | Swap | 85.48 / 86.19 | 1146.2 / 1135.7 | 24.46 / 24.42 | 0 / 0 |
| A | FP | 85.47 / 85.40 | 1146.4 / 1147.4 | 23.99 / 24.30 | 0 / 0 |
| B | Native JIT64 | 1269.71 / 1242.85 | 75.1 / 76.4 | 3.61 / 3.70 | 0 / 0 |
| B | Standalone | 103.76 / 103.49 | 955.5 / 958.5 | 24.33 / 23.57 | 3 / 4 |
| B | Swap | 101.96 / 102.81 | 971.2 / 963.8 | 24.06 / 24.24 | 4 / 5 |
| B | FP | 103.97 / 103.33 | 954.0 / 959.5 | 24.25 / 23.96 | 4 / 5 |

Across equal amounts of emulated time, **swap** improved throughput by 1.26% in A and reduced it by 1.20% in B. CPU time fell by 1.25% in A and rose by 1.10% in B. Both orders agreed on direction for each scene. The smaller module alone does not predict execution speed.

**FP** changed throughput by +0.79% in A and +0.02% in B. Both comparisons changed sign when reversed. A spent only 0.3% of sampled CPU time in the entire FP group. The apparent improvement exceeds what removing all that work would explain. In B the cost of the general handler includes substantial arithmetic that both builds still perform. These two pairs give little evidence for specializing dispatch further.

### Playback at normal speed

These trace-only comparisons used the normal speed limits with idle synchronization off. B ran in reverse order with the unchanged EmulatorJS worker first, then A ran forward with the worker last. Each row passed the same controller, clock and arithmetic checks as the uncapped trials, along with the [paced picture checks](test/desktop/metrics.mjs). Fresh pictures count nonduplicate emulated XFB presentations. The browser compositor can display a different number.

| Scene | Player | Real time % | Fresh pictures | Fresh / wall s | Field p99 ms | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | Native JIT64 | 100.00 | 1440 | 59.9 | 16.70 | 0 |
| A | Standalone | 93.42 | 1364 | 53.0 | 23.60 | 0 |
| A | Swap | 92.18 | 1365 | 52.4 | 23.20 | 0 |
| A | FP | 93.86 | 1358 | 53.1 | 23.92 | 5 |
| A | EmulatorJS worker | 93.04 | 1362 | 52.7 | 23.59 | 2 |
| B | Native JIT64 | 100.00 | 1440 | 59.9 | 16.71 | 0 |
| B | Standalone | 99.96 | 1440 | 59.9 | 21.86 | 1 |
| B | Swap | 99.83 | 1440 | 59.8 | 22.43 | 1 |
| B | FP | 99.87 | 1440 | 59.9 | 21.78 | 1 |
| B | EmulatorJS worker | 97.39 | 1440 | 58.4 | 24.98 | 2 |

**Keep both changes experimental.** In A the swap build delivered fewer fresh pictures per second than baseline. The FP build had five slow fields where baseline had none. In B all three standalone builds were within 0.2% of real time. One paced observation per player and scene cannot establish a small improvement. Native uncapped throughput remained about 15× that of standalone in A and 12× in B.

### Why the shortcut had little effect

Two additional local diagnostic replays used the pinned standalone interpreter, the uncapped settings above and no CPU sampling. The temporary build enabled `DOLPHIN_WEB_FALLBACK_MAP_DIAGNOSTICS` in `JitCache.cpp` and kept the 16-bit index. It counted entries to `DolphinWeb_CachedInterpreterFpOp` and, after the FPU availability check, grouped table 59 suboperations 29, 25 and 20 by the record bit and `MSR.FE0 || MSR.FE1`. No generated instruction changed. The counters add overhead, so these runs supply counts only.

Each row subtracts the warmup snapshot from the last snapshot. In every period the two miss counts summed to the total slow lookups, and the three opcode counts summed to the total across the record and exception groups. Both replays passed the same input, clock and fused arithmetic checks and produced 1,440 fresh pictures.

| Scene | Cache lookups | Hits | Empty | Collisions | Collision rate | Slow lookups finding a block |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 129,144,511 | 128,726,706 | 8,980 | 408,825 | 0.317% | 407,714 |
| B | 113,970,798 | 113,843,328 | 13,285 | 114,185 | 0.100% | 112,831 |

The fallback map indexes the low 16 bits of the word address. Blocks 256 KiB apart can compete for a slot. The collision counter also includes mismatches in CPU feature flags. The baseline profiles attributed 5.6% and 4.6% of CPU time to the entire lookup path, including hits. These counts alone cannot price a collision. A more expensive index would affect every lookup.

| Scene | FP handler entries | Passed FPU check | fmadds | fmuls | fsubs | Of the three, FE0 or FE1 set |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 1,982,274 | 1,981,595 | 0 | 0 | 0 | 0 |
| B | 210,424,429 | 210,423,671 | 32,516,281 | 51,304,683 | 21,365,084 | 105,186,048 |

In A the shortcut would have handled zero calls. In B it would have handled 49.99% of entries. Every one of those calls had the record bit clear and at least one machine-state floating-point exception bit set. This fails the guard in `EmitFpFastPathMsrCondition`. Direct dispatch still crosses the WASM import boundary and runs the interpreter's arithmetic.

A second diagnostic in B repeated those checks and examined the floating-point status and control register (FPSCR). All 105,195,520 matching calls had both MSR exception bits set, **no individual exception enabled** (`FPSCR_ANY_E` clear) and no enabled exception summary (`FPSCR_FEX` clear). The two counts differ slightly across runs even with matched input, clocks and 1,440 fresh pictures.

### Guarded single-precision arithmetic

The [guard build](test/desktop/README.md) allows Dolphin's existing exact arithmetic to run in that specific case. It changes only ordinary blocks for non-recording `fmadds`, `fmuls` and `fsubs`. It requires the FPU to be available, no individual trap enabled, no enabled exception summary and no pending data-storage or program fault. It keeps the original checks for exceptional operands and results, including the interpreter fallback. The usual path with both FE bits clear remains available. This build includes none of the other experiments.

The [expanded oracle suite](test/guest-oracle.mjs) tested baseline and guard with fusion disabled and enabled. In each mode, 216 fully compiled cases per build matched interpreter state and memory. The tests counted real calls to the general FP import on selected cases. They required eligible arithmetic to skip the import, checked the original path with FE clear and verified that individual trap enables still forced fallback with FE set. Three recording forms were checked separately for interpreter fallback and excluded from the compiled totals.

The guard also matched the interpreter on 8,192 seeded four-instruction programs per fusion mode, including 316 exception outcomes per mode. This sweep varied the MSR exception bits, individual FP enables, pending faults, register allocation and FPRF handling. The broader 4,828-case sweep above also passed in both modes with the same exclusions.

The uncapped comparisons below used fresh baselines. B ran reverse first, then A forward and reverse, then B forward. Columns show forward / reverse. All twelve runs passed the controller, clock, fused arithmetic and picture checks. The counter builds were excluded.

| Scene | Player | Real time % | CPU ms / guest s | Field p99 ms | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: |
| A | Native JIT64 | 1275.82 / 1275.30 | 75.2 / 75.2 | 2.63 / 2.40 | 0 / 0 |
| A | Standalone | 85.25 / 85.92 | 1149.3 / 1140.3 | 25.12 / 24.68 | 0 / 1 |
| A | Guard | 84.77 / 84.72 | 1155.7 / 1156.9 | 24.94 / 24.45 | 0 / 0 |
| B | Native JIT64 | 1269.91 / 1255.99 | 74.7 / 75.7 | 3.67 / 3.76 | 0 / 0 |
| B | Standalone | 103.21 / 103.12 | 960.7 / 961.2 | 23.87 / 23.86 | 3 / 4 |
| B | Guard | 107.11 / 106.43 | 925.7 / 931.2 | 23.79 / 23.41 | 4 / 4 |

In B the guard used **3.38% less guest CPU time** and improved throughput by 3.49%. In A it used **1.00% more guest CPU time** and reduced throughput by 0.98%. The direction held in both orders for both scenes. Field p99 improved slightly in all four comparisons, though B had an extra slow field in forward order. Two pairs give limited evidence about the magnitude of either effect.

At normal speed, B ran forward and A ran in reverse. Each comparison included the unmodified EmulatorJS worker. All eight runs passed the paced replay checks.

| Scene | Player | Real time % | Fresh pictures | Fresh / wall s | Field p99 ms | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | Native JIT64 | 100.00 | 1440 | 59.9 | 16.71 | 0 |
| A | Standalone | 93.68 | 1362 | 53.1 | 23.46 | 1 |
| A | Guard | 92.17 | 1366 | 52.4 | 23.95 | 3 |
| A | EmulatorJS worker | 93.84 | 1358 | 53.0 | 24.03 | 3 |
| B | Native JIT64 | 100.00 | 1440 | 59.9 | 16.70 | 0 |
| B | Standalone | 99.92 | 1440 | 59.9 | 22.05 | 1 |
| B | Guard | 100.13 | 1440 | 60.0 | 22.00 | 1 |
| B | EmulatorJS worker | 99.97 | 1440 | 59.9 | 23.09 | 3 |

**Keep the guard off by default.** In A it produced four more pictures but took longer, reducing delivery from 53.1 to 52.4 fresh pictures per wall second. In B both standalone builds reached the cap with one slow field and all 1,440 pictures. The guard used 2.53% less guest CPU time there. These are single paced comparisons. The next test should evaluate the extra conditions only when the existing fast path would fall back. This could reduce overhead in A while preserving B's gain. Any new branch must still pass the fault, import-count and state comparisons.

## Phase 4B engine and block exits

The [engine extraction](ARCHITECTURE.md#phase-4b-engine-contract) affects Libretro and EmulatorJS. The CPU experiment changes only a separate standalone guest build. No production compiler, arithmetic, synchronization or pacing defaults changed.

### Uncapped throughput

The [candidate](emulatorjs/patches/CachedInterpreter.cpp.patch) recognizes `EndBlock<false>` before twelve other callback comparisons and calls Dolphin's implementation directly. This preserves cycle accounting and exit links. The [Phase 3T compiled-block shortcut](#phase-3t-compiled-block-dispatch) stays off. The candidate reports its mode from the staged interpreter. Both standalone builds omit linked resume markers and transition counters.

The [paired runner](test/desktop/README.md) used the [Phase 4A setup](#phase-4a-desktop-comparison) with idle synchronization enabled and no speed cap. Each cell gives forward / reverse order. A ran forward first and B ran reverse first. All 12 runs produced exactly 240 fresh pictures in every measured period and matched controller input, guest time and arithmetic checks. CPU is emulation-thread milliseconds per emulated second. Browser thread tracing was on and V8 sampling was off.

| Scene | Player | Real time % | CPU ms / guest s | Field p99 ms | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: |
| A | Native JIT64 | 1299.67 / 1300.65 | 73.7 / 73.8 | 2.31 / 2.21 | 0 / 0 |
| A | Standalone | 85.45 / 85.10 | 1147.0 / 1152.0 | 24.03 / 24.57 | 0 / 0 |
| A | Direct exit | 86.56 / 87.29 | 1131.3 / 1121.9 | 24.86 / 24.09 | 0 / 0 |
| B | Native JIT64 | 1267.91 / 1272.46 | 74.9 / 74.8 | 3.62 / 3.93 | 0 / 0 |
| B | Standalone | 102.27 / 96.26 | 969.0 / 1030.5 | 25.05 / 24.85 | 4 / 5 |
| B | Direct exit | 105.74 / 105.09 | 937.7 / 943.7 | 24.08 / 23.21 | 3 / 3 |

The candidate used **2.0% less guest CPU time in A and 5.9% less in B** across equal amounts of emulated time. It finished faster in both orders. In A the p99 moved in opposite directions. In B the two baseline speeds differed by six percentage points. Two pairs do not establish the size of a repeatable win. Native throughput was still 14.9–15.0× and 12.0–12.1× the candidate's.

### Where the guest CPU time went

[V8 profiles](#sampling-cpu-time-inside-dolphin) used the same uncapped settings in separate processes. Each scene had an initial standalone profile, then a comparison including native Dolphin, baseline and the candidate. A ran the comparison in reverse order and B forward. Every browser field had at least one retained sample. All runs produced all 1,440 fresh pictures.

| Scene | Build | Samples | Generated WASM | Runner | Dispatcher | FP helpers | Dispatcher CPU s |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | Initial baseline | 27,257 | 51.8% | 12.7% | 17.3% | 0.3% | 4.88 |
| A | Paired baseline | 26,984 | 52.5% | 12.6% | 17.3% | 0.3% | 4.83 |
| A | Direct exit | 26,439 | 52.4% | 13.2% | 16.8% | 0.3% | 4.59 |
| B | Initial baseline | 22,195 | 30.9% | 11.1% | 21.8% | 13.7% | 5.06 |
| B | Paired baseline | 22,026 | 31.1% | 10.8% | 21.6% | 13.9% | 4.98 |
| B | Direct exit | 21,540 | 31.3% | 10.6% | 21.9% | 13.7% | 4.93 |

These columns estimate selected shares of emulation-thread CPU time. They include inlined work. The dispatcher estimate fell more in A than in B, so the samples cannot explain B's entire throughput change. Generated WASM dominates A. B also spends about 3.2 CPU seconds in floating-point helpers per baseline run. The next useful comparison would separate hot generated blocks from helper calls and verify arithmetic against reference outputs before changing either path.

### Normal playback

One trace-only run per player and scene used the normal speed limits with idle synchronization off. The worker ran A then B before the extraction. After the rebuild, the full comparison ran B in reverse order and A forward. Both standalone binaries and their symbol maps matched their pre-rebuild hashes. Every row matched the uncapped reference for input, emulated time and fused arithmetic. Each period also passed the [paced picture check](test/desktop/metrics.mjs).

| Scene | Player | Real time % | Fresh pictures | Field p99 ms | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: |
| A | Native JIT64 | 100.00 | 1440 | 16.71 | 0 |
| A | Standalone | 94.06 | 1362 | 25.21 | 2 |
| A | Direct exit | 92.98 | 1366 | 23.46 | 2 |
| A | EmulatorJS before | 94.12 | 1364 | 22.97 | 2 |
| A | EmulatorJS after | 95.77 | 1361 | 23.07 | 3 |
| B | Native JIT64 | 100.00 | 1439 | 16.70 | 0 |
| B | Standalone | 100.14 | 1440 | 22.59 | 1 |
| B | Direct exit | 99.95 | 1440 | 22.08 | 1 |
| B | EmulatorJS before | 96.30 | 1440 | 25.08 | 3 |
| B | EmulatorJS after | 99.75 | 1440 | 23.94 | 3 |

**Keep the shortcut experimental.** In A it reduced p99 field time but delivered 52.9 fresh pictures per wall second against 53.3 for baseline. In B both standalone runs reached the cap. The worker's before and after measurements are single observations. They support functional replay across the extraction and cannot establish a speedup. A still misses pictures. These counts measure emulated XFB presentations, which can differ from what reaches the screen.

### Plain Libretro software video

The [Libretro smoke test](libretro/README.md#verify) starts from disc boot, independently of the save replays. Its 960-field unpaced loop sometimes completed A in about two seconds with only two distinct nonblank pictures. The test requires at least three. I rebuilt the pre-extraction core at `2c1969a` and verified its JavaScript and WASM against the original hashes.

| Three runs per build | Previous core passes | Extracted core passes |
| --- | ---: | ---: |
| During other build and browser checks | 3/3 | 0/3 |
| Without competing builds or browser checks | 0/3 | 1/3 |

The failure reproduces on both builds. The unpaced test remains enabled and timing-sensitive. With the demo's pacing the extracted core passed on both discs, showing 73 distinct pictures in A and 36 in B. With GPU synchronization on idle skips, A passed with 736 distinct pictures in about 64 seconds. B also passed unpaced. These controls change the work completed between video interrupts. They help diagnose the failure and cannot establish renderer equivalence.

## Phase 4A desktop comparison

**Desktop Dolphin completed the matched uncapped replay 15.0–15.2 times faster in scene A and 12.2–12.3 times faster in B.** During normal playback the EmulatorJS worker reached 93–94% of real time in A and 99% in B. In A the standalone browser and the worker both repeated pictures. Changing the frontend alone is unlikely to close the throughput gap.

The [paired runner](test/desktop/README.md) used the two existing checkpoints, Chromium 145 with hardware WebGPU, and a Release build of native Dolphin NoGUI at the [same underlying revision](scripts/runtime.json), with JIT64, X11 and hardware Vulkan. All 24 logical CPUs were available. Each trial used a fresh process. Both probes ran 300 warmup fields then 1,440 measured fields, about 24.024 emulated seconds. Each cell lists the forward and reverse orders, respectively. Forward starts with desktop and finishes with the browser players. The first order alternated between scenes.

### Uncapped throughput

Both builds used dual-core mode with idle synchronization enabled and the Dolphin throttle disabled. Each produced 240 fresh XFB presentations in each of six periods. No throttle sleep was recorded in the browser. RetroArch controls guest admission independently of the Dolphin speed setting, so the linked player is excluded from this comparison.

| Scene | Desktop elapsed s | Standalone WASM elapsed s | Desktop / WASM throughput | Desktop guest CPU s |
| --- | ---: | ---: | ---: | ---: |
| A | 1.86 / 1.89 | 28.32 / 28.25 | 15.21× / 14.98× | 1.79 / 1.81 |
| B | 1.89 / 1.91 | 23.06 / 23.40 | 12.18× / 12.28× | 1.80 / 1.81 |

The ratio uses unrounded elapsed times for equal guest progress. It covers the whole player, including different CPU backends, graphics APIs, audio paths, presentation and the browser port's patches. The desktop CPU column measures only its emulation thread. These results cannot isolate the cost of the compiler, the browser or WebGPU.

### Paced playback

All players used the current browser setting with idle synchronization off. Desktop and standalone used Dolphin's normal 1× cap. The worker used the normal RetroArch scheduler. Each field interval ends at an emulated video interrupt. A slow field took over 33.37 ms. A fresh picture is a nonduplicate XFB presentation inside Dolphin. The [separate stability test](#measuring-audio-and-presentation) measures what reaches the browser and how much sound is queued.

| Scene | Player | Real time % | Fresh pictures | Field p99 ms | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: |
| A | Desktop | 100.00 / 100.00 | 1440 / 1440 | 16.71 / 16.70 | 0 / 0 |
| A | Standalone WASM | 91.09 / 94.15 | 1364 / 1355 | 23.70 / 23.97 | 3 / 0 |
| A | EmulatorJS worker | 93.33 / 94.23 | 1363 / 1364 | 25.29 / 23.29 | 2 / 1 |
| B | Desktop | 100.00 / 100.00 | 1440 / 1438 | 16.70 / 16.71 | 0 / 0 |
| B | Standalone WASM | 100.13 / 100.05 | 1440 / 1440 | 22.72 / 22.93 | 1 / 1 |
| B | EmulatorJS worker | 99.08 / 99.16 | 1440 / 1440 | 23.61 / 23.70 | 2 / 3 |

The 20 measured runs matched controller polls, replay hash, fused arithmetic capability and all six guest clock spans within the existing tolerance. This checks replay inputs and guest time. Graphics progress needs its own check. During initial uncapped desktop trials with idle synchronization disabled, the clock and input tests passed despite **zero fresh pictures** in the measured window. Those trials were discarded. The runner now checks every period for nonduplicate graphics work.

### What happens if only GPU synchronization changes?

One additional paced standalone run per scene enabled `BENCH_CONTROL=sync-idle` and kept the 1× speed limit. A produced 1,440 fresh pictures at 84.30% speed. That works out to 50.5 fresh pictures per wall second, below the 51.7 and 53.1 with the existing policy. B delivered 1,440 at 99.94%. Keep the existing production settings. The synchronization control is useful for measuring comparable work across backends.

### Emulation-thread CPU time

One additional uncapped pair per scene traced [Chromium thread timestamps](test/guest-trace.mjs) over the same interval as the native thread clock. A ran desktop first and B ran standalone first. All four produced 1,440 fresh pictures. The largest discrepancy between browser trace intervals and the guest wall clock was 1.05 ms or less. Keep these instrumented comparisons separate from the untraced table.

| Scene | Desktop CPU s | WASM CPU s | WASM elapsed s | WASM off CPU s | WASM time in GPU flush s |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 1.785 | 27.768 | 28.335 | 0.567 | 0.447 |
| B | 1.833 | 23.101 | 23.297 | 0.196 | 0.098 |

During this workload the browser guest thread spent 98.0% and 99.2% of elapsed time on CPU. GPU flush duration overlaps the other columns. These readings include any spinning and host work on that thread. They do not identify which functions consumed the time.

The [Phase 4B follow-up](#phase-4b-engine-and-block-exits) profiles block dispatch and generated code with these uncapped settings. [Phase 3S](#phase-3s-cpu-time-inside-dolphin) measured dispatch under different scheduling conditions.

## Phase 3T compiled block dispatch

**Keep direct block dispatch experimental.** In the traced two-core replays it reduced measured guest CPU time by 5.8% in scene A and 5.0% in B. Mean guest speed rose by 0.90 and 3.24 percentage points respectively. A also had 20% more slow fields. Both traced two-core comparisons of A showed this tradeoff, including the repeat in reverse order. With all 24 logical CPUs available, direct dispatch reduced guest CPU time by 5.2% in A and 5.6% in B in a single pair per scene.

The [pinned interpreter](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/patches/dolphin-wasm/snapshot/0050-cached-interpreter-direct-wasm-block-dispatch.patch) already has a dedicated path for `RunWasmBlock`. The [experimental target](#comparing-block-dispatch) enables it and allows the compiler to inline the runner in `ExecuteOneBlock`. Both variants use the same block generation policy, exit links, arithmetic mode and RetroArch scheduler. The production player keeps the original dispatcher.

**What happened to the CPU savings in A?** Across 2,880 fields per configuration, guest CPU time fell by 2.49 s while time off CPU increased by 2.05 s. Elapsed time fell by only 0.44 s. The number of fields starting after a stop rose from 456 to 632. Of the 28 additional slow fields, 26 followed stops. The fraction of restarted fields that were slow fell from 28.5% to 24.7%. A useful next experiment is to measure when the host requests each new field relative to guest completion, alongside audio continuity and displayed frame intervals.

<details>
<summary>Dispatch counts, timing comparisons and pacing across 18 replays</summary>

The same two checkpoints ran in fresh hardware-accelerated Chromium 145 processes on the Phase 3I host with worker execution, direct WebGPU and audio running. Each run replayed 300 warmup and 1,440 measured fields. Within each scene the controller poll count, replay hash, arithmetic mode and six clock spans matched the Phase 3S reference within tolerance. All runs had zero GPU readbacks. V8 CPU sampling stayed off throughout.

**Transition counts.** Two separate runs on two physical cores counted transitions in the default dispatcher. Linked % is the fraction of successful in-loop transitions served by static links. Pairs % divides adjacent compiled callbacks across block boundaries by all compiled callback entries. The two percentages have different denominators. Both can count the same transition.

| Scene | Chain starts | Linked | Lookup hits | Lookup misses | Compiled pairs | Compiled entries | Linked % | Pairs % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 904,378 | 334,806,291 | 97,420,833 | 11,248 | 191,574,114 | 277,364,128 | 77.5 | 69.1 |
| B | 901,632 | 534,625,061 | 114,401,629 | 19,269 | 171,865,194 | 326,550,295 | 82.4 | 52.6 |

**Timed comparison.** Neither timed binary includes the transition probe. Each of the 12 runs below used [field tracing](#tracing-slow-guest-fields) to measure the guest thread’s CPU clock. On two CPUs, A ran default then direct and B ran direct then default. The repeat reversed both orders. With all 24 logical CPUs available, A ran direct then default and B ran default then direct. Paired values follow run order within each mode. The maximum difference between trace and native elapsed time at a field boundary was 3.22 ms. Native timings determine which fields count as slow.

| Scene | CPUs | Callback | Guest speed % | Slow fields | Field p99 ms | Compiled entries (millions) | Guest CPU s | CPU ns per entry |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | Default | 97.63 / 97.86 | 71 / 69 | 45.76 / 42.88 | 284.1 / 284.0 | 21.33 / 21.44 | 75.1 / 75.5 |
| A | 2 | Direct | 98.97 / 98.30 | 80 / 88 | 43.55 / 49.35 | 281.4 / 271.5 | 20.24 / 20.03 | 71.9 / 73.8 |
| A | 24 | Default | 93.39 | 3 | 24.29 | 336.8 | 25.57 | 75.9 |
| A | 24 | Direct | 98.03 | 5 | 24.84 | 339.4 | 24.24 | 71.4 |
| B | 2 | Default | 94.35 / 96.16 | 7 / 7 | 29.00 / 28.20 | 321.9 / 317.4 | 22.90 / 22.40 | 71.1 / 70.6 |
| B | 2 | Direct | 98.05 / 98.93 | 5 / 8 | 27.83 / 27.46 | 325.7 / 321.6 | 21.63 / 21.39 | 66.4 / 66.5 |
| B | 24 | Default | 99.41 | 3 | 23.38 | 334.3 | 23.53 | 70.4 |
| B | 24 | Direct | 99.97 | 2 | 23.85 | 334.3 | 22.21 | 66.4 |

Slow means over twice the nominal guest field duration (about 33.37 ms). CPU ns per entry divides total guest thread CPU time by the number of compiled callback entries. The numerator includes work outside those callbacks. Even when polls and ticks match, execution paths and the number of compiled entries vary. On two CPUs, A executed 2.7% fewer compiled entries and B executed 1.3% more. Guest CPU per entry fell by 3.2% in A and 6.2% in B.

**Pacing on two CPUs.** Totals combine both runs of each configuration. The interval before a request starts at a stop and ends when RetroArch requests a resume. This includes normal pacing and can overlap guest CPU work. It cannot be added to off-CPU time or treated as recoverable delay.

| Scene | Callback | Wall s | Guest CPU s | Off CPU s | Restarts | Slow after stop | Slow continuous | Before request s |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | Default | 49.16 | 42.77 | 6.39 | 456 | 130 | 10 | 3.34 |
| A | Direct | 48.71 | 40.27 | 8.44 | 632 | 156 | 12 | 4.73 |
| B | Default | 50.45 | 45.30 | 5.15 | 172 | 8 | 6 | 0.36 |
| B | Direct | 48.79 | 43.01 | 5.77 | 510 | 10 | 3 | 0.96 |

**Untraced checks.** Four more two-core runs disabled the field marks. A ran default first and B ran direct first. Each row represents a single run. In A the increase in slow fields persisted with tracing disabled, from 77 to 99. In B, guest speed went from 94.58% to 99.30% while slow fields fell from 10 to 5. These measure guest timing only. They do not verify displayed frames, input latency or audio quality.

| Scene | Callback | Guest speed % | Slow fields | Field p99 ms | Compiled entries (millions) |
| --- | --- | ---: | ---: | ---: | ---: |
| A | Default | 98.36 | 77 | 46.61 | 274.3 |
| A | Direct | 98.87 | 99 | 47.21 | 278.6 |
| B | Default | 94.58 | 10 | 30.22 | 324.7 |
| B | Direct | 99.30 | 5 | 29.18 | 321.6 |

</details>

## Phase 3S CPU time inside Dolphin

**Investigate block dispatch first.** On two CPUs the dispatcher, block runner and cache lookup together accounted for an estimated 33.7% of guest CPU time in scene A and 35.4% in B. The largest single component of that group was `ExecuteOneBlock` itself. Next, count transitions between compiled blocks and test whether fewer trips through the dispatcher improve trace-only replays. These functions also perform required work such as updating guest state and checking timing.

The scenes differ most in generated WebAssembly and floating-point helpers. Generated code used about 53% of guest CPU time in A and 32% in B. Selected floating-point helpers including fused arithmetic used 0.3% in A and 13.1% in B. Preserve arithmetic semantics when testing that path. The player, scheduler and JIT defaults are unchanged.

With all 24 logical CPUs available, the dispatch group accounted for 35.8% in A and 37.3% in B. Across all four configurations this represents about 25–27 ns of guest CPU time per compiled block entry.

The two sampled runs of A on two CPUs included 112 slow fields. Dispatch, runner and lookup accounted for 33.1% of CPU time in those fields, close to their share overall. This suggests a recurring cost. The samples cannot isolate the cause of individual stalls. B had only 19 slow fields and 17.8% of their CPU time remained unattributed.

<details>
<summary>Guest CPU estimates and profiling overhead across 12 matched replays</summary>

Each [worker replay](#sampling-cpu-time-inside-dolphin) used a fresh hardware-accelerated Chromium 145 process on the Phase 3I host with the default JIT, audio running and direct WebGPU presentation. Each measured 1,440 guest fields after 300 warmup fields. On two physical cores, A ran trace-only then sampled and B ran sampled then trace-only. The repeat reversed both orders. With all 24 logical CPUs available, A ran sampled first and B ran trace-only first. Paired values are in run order within each mode.

| Scene | CPUs | Mode | Guest speed % | Slow fields | Guest CPU s | Compiled block entries (millions) |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| A | 2 | Trace | 97.47 / 97.19 | 66 / 69 | 21.59 / 21.87 | 285.6 / 281.1 |
| A | 2 | Sampled | 95.65 / 96.58 | 59 / 53 | 22.11 / 21.70 | 286.6 / 284.2 |
| A | 24 | Trace | 94.70 | 2 | 25.21 | 337.4 |
| A | 24 | Sampled | 92.87 | 0 | 25.75 | 340.4 |
| B | 2 | Trace | 93.99 / 94.39 | 5 / 5 | 23.00 / 22.87 | 322.4 / 321.8 |
| B | 2 | Sampled | 93.62 / 90.66 | 8 / 11 | 22.98 / 23.74 | 326.3 / 335.6 |
| B | 24 | Trace | 99.96 | 4 | 22.35 | 317.7 |
| B | 24 | Sampled | 99.57 | 2 | 23.60 | 334.3 |

Guest speed is emulated time divided by wall time. Slow fields took more than twice the nominal field duration (about 33.37 ms). A run can stay below that threshold for every field and still fall short of real time. Within each scene the controller poll count, input hash, arithmetic mode and all six guest clock spans matched within the replay tolerances. Block counts can still vary. All trials used worker execution and zero GPU readbacks.

In a separate two-core pilot, sampling the whole browser dropped A from 97.61% to 79.44% and B from 95.09% to 67.74% of real time. Those four runs are excluded from the tables. The targeted sampler still perturbs playback. The largest two-core gap was about 3.7 percentage points in B. Use the trace-only rows to judge speed.

| Scene | CPUs | Fields | Count | Samples | CPU s | Generated % | Dispatch group % | FP helpers % | Interpreter + memory % | JIT + timing % | Unknown % |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | all | 2880 | 35,070 | 43.81 | 52.9 | 33.7 | 0.3 | 6.0 | 1.0 | 4.2 |
| A | 2 | slow | 112 | 2,512 | 2.93 | 51.6 | 33.1 | 0.3 | 5.9 | 1.2 | 5.5 |
| A | 24 | all | 1440 | 24,516 | 25.75 | 52.7 | 35.8 | 0.3 | 7.3 | 0.9 | 1.8 |
| B | 2 | all | 2880 | 38,640 | 46.72 | 31.8 | 35.4 | 13.1 | 11.8 | 1.4 | 3.1 |
| B | 2 | slow | 19 | 533 | 0.57 | 23.4 | 30.9 | 10.0 | 8.2 | 6.5 | 17.8 |
| B | 24 | all | 1440 | 22,434 | 23.60 | 30.9 | 37.3 | 13.4 | 13.4 | 0.8 | 1.8 |

Percentages are shares of measured guest thread CPU, pooled by summing CPU time across the indicated fields. The slow rows are subsets. The remaining share comprises other recognized core code and measured CPU before interpreter entry. The six sampled runs retained 120,660 active samples. Of 8,640 sampled fields, 151 had no active sample and kept their active CPU time in the unknown group. The largest difference between the trace and native elapsed time at a field boundary was 1.07 ms.

| Scene | CPUs | Dispatcher % | Runner % | Cache lookup % | Combined CPU s per replay | Combined ns per compiled block entry |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | 15.7 | 12.6 | 5.4 | 7.39 | 25.9 |
| A | 24 | 16.5 | 13.6 | 5.7 | 9.21 | 27.0 |
| B | 2 | 19.3 | 11.7 | 4.4 | 8.27 | 25.0 |
| B | 24 | 21.4 | 11.8 | 4.1 | 8.80 | 26.3 |

The last column normalizes the combined estimate by the measured number of compiled block entries. It includes dispatch work for interpreted code too. It cannot measure the latency of an individual call. The samples cover the guest CPU worker only, excluding other threads such as the browser compiler and GPU workers.

</details>

## Phase 3R restart latency and generated WebAssembly

**Keep the current scheduler and JIT policy.** In the 12 traced worker trials, 276 slow fields followed a stop. The interval from RetroArch's resume request until interpreter entry accounted for 49.7 ms of their 11.31 s total (0.44%). About 3.06 s elapsed before the request and 8.20 s after entry, including 7.11 s of guest thread CPU time. Another 42 slow fields had no stop. The next useful measurements are CPU time by subsystem after entry and the timing of field requests.

In scene A, median restart delays were 64 and 52 µs in the two baseline runs on two cores. Among the 119 slow fields following a stop, the guest used 3.04 s of CPU time after entry. Waiting for the restart itself accounted for 24 ms. Normal field pacing contributes to the time before a request. Neither span directly estimates a recoverable speedup.

With the x64 control, each block loaded roughly half as many general-purpose registers into WebAssembly locals on average. Across the paired two-core runs, average function body size fell by 2.0% in A and 2.8% in B. Frame pacing varied despite the smaller bodies. A had 136 slow fields by default and 142 with x64. B had 13 with each policy. Phase 3Q's reduction in A did not repeat.

<details>
<summary>Restart measurements and JIT output for all 12 traced worker trials</summary>

Each [field replay](#profiling-by-emulated-field) used a fresh hardware-accelerated Chromium 145 process on the Phase 3I host. Each run measured 1,440 fields after 300 warmup fields. Slow means over twice the guest field duration, about 33.37 ms. The two-CPU runs used one logical CPU on each of two physical cores. The 24-CPU runs allowed the whole host. These trials did not reproduce the high background load in Phase 3P.

On two CPUs, A ran default then x64 and B ran x64 then default. The repeat reversed both the scene order and the order within each pair. On 24 CPUs, A ran x64 then default and B ran default then x64. Paired values are in trial order. Default and x64 used the same profiling binary.

| Scene | CPUs | Policy | Speed % | Field p99 ms | Slow | Restarts | Median µs | p95 µs |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | Default | 97.90 / 97.28 | 43.76 / 47.33 | 58 / 78 | 203 / 233 | 64 / 52 | 716 / 578 |
| A | 2 | x64 | 97.58 / 97.97 | 43.94 / 45.14 | 66 / 76 | 209 / 275 | 52 / 69 | 613 / 634 |
| A | 24 | Default | 92.93 | 23.02 | 3 | 2 | 50 | 169 |
| A | 24 | x64 | 96.26 | 24.34 | 6 | 45 | 29 | 61 |
| B | 2 | Default | 92.78 / 94.73 | 28.35 / 29.22 | 6 / 7 | 48 / 80 | 66 / 84 | 660 / 520 |
| B | 2 | x64 | 94.33 / 95.19 | 29.42 / 27.14 | 7 / 6 | 72 / 50 | 38 / 58 | 548 / 553 |
| B | 24 | Default | 99.90 | 24.06 | 3 | 803 | 24 | 40 |
| B | 24 | x64 | 99.97 | 24.13 | 2 | 725 | 24 | 40 |

The median and p95 columns measure wall time from the host request to the first guest entry into the cached interpreter. This includes notification, state changes and scheduling. The 24-CPU default in A restarted only twice, too few samples for a useful tail estimate. The maximum difference between native and trace elapsed time at a field boundary was 4.11 ms. Native times determine which fields are slow. All three restart spans use the same Chromium trace clock.

| Scene | CPUs | Policy | Restarted slow fields | Total ms | Before request ms | Restart ms | After entry ms | CPU after entry ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | Default | 119 | 4858.72 | 1346.70 | 23.77 | 3488.25 | 3035.69 |
| A | 2 | x64 | 134 | 5400.22 | 1516.50 | 23.24 | 3860.48 | 3333.29 |
| A | 24 | Default | 1 | 37.33 | 1.69 | 0.05 | 35.59 | 35.47 |
| A | 24 | x64 | 5 | 189.30 | 38.98 | 0.17 | 150.14 | 149.64 |
| B | 2 | Default | 5 | 264.23 | 47.44 | 0.87 | 215.92 | 174.15 |
| B | 2 | x64 | 7 | 367.76 | 74.77 | 1.48 | 291.51 | 228.15 |
| B | 24 | Default | 3 | 109.59 | 23.71 | 0.08 | 85.80 | 85.07 |
| B | 24 | x64 | 2 | 80.94 | 5.56 | 0.04 | 75.34 | 68.10 |

This table sums only slow fields following a stop. Total time comprises the interval before the request, restart delay and wall time after entry. CPU after entry is a subset of the last interval. The two-core rows pool both runs of each policy.

| Scene | CPUs | Policy | Modules | Ops | GPRs | Body bytes | Module bytes | Guest CPU s/run |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | Default | 5727 | 9.43 | 4.64 | 1895.13 | 2194.14 | 21.52 |
| A | 2 | x64 | 6029 | 9.52 | 2.40 | 1857.47 | 2156.41 | 21.25 |
| A | 24 | Default | 2654 | 9.72 | 4.69 | 2040.42 | 2339.42 | 25.74 |
| A | 24 | x64 | 2686 | 9.85 | 2.40 | 2026.95 | 2325.88 | 24.72 |
| B | 2 | Default | 6296 | 8.11 | 4.56 | 1219.61 | 1518.56 | 22.88 |
| B | 2 | x64 | 6480 | 8.03 | 2.16 | 1185.85 | 1484.71 | 22.61 |
| B | 24 | Default | 3218 | 8.09 | 4.59 | 1239.40 | 1538.34 | 22.53 |
| B | 24 | x64 | 3092 | 8.06 | 2.17 | 1189.96 | 1488.82 | 22.73 |

The module count includes ordinary blocks emitted by the guest CPU before cache lookup. Ops, general-purpose registers (GPRs) and byte counts are averages per module. The CPU column averages guest thread CPU seconds per run. The profile stores aggregate counts only. The exact set of emitted blocks can differ between runs, even with matching controller polls and guest ticks. This comparison cannot isolate a per-block saving or establish how many registers the browser used.

</details>

<details>
<summary>Four untraced worker controls and two standalone checks</summary>

The same checkpoints ran on two CPUs with tracing disabled on the linked worker. Each policy ran once per scene. The standalone checks used field tracing and no RetroArch restart markers. All nine runs per scene agreed on controller poll count, replay hash, arithmetic mode and all six guest clock spans within tolerance. These are guest timing trials. They do not measure displayed images or audio coverage.

| Scene | Policy | Speed % | Field p99 ms | Slow |
| --- | --- | ---: | ---: | ---: |
| A | Default | 98.85 | 42.29 | 55 |
| A | x64 | 97.89 | 46.03 | 71 |
| A | Standalone | 99.60 | 38.47 | 41 |
| B | Default | 94.31 | 28.23 | 7 |
| B | x64 | 95.90 | 28.78 | 8 |
| B | Standalone | 95.28 | 29.56 | 8 |

With tracing off, x64 lost 0.96 percentage points of speed in A and gained 1.59 in B. B ran faster in each of the three two-core pairs in this phase, although Phase 3Q showed the opposite. Its p99 timing worsened in two of the three pairs. One untraced pair per scene cannot establish tracing overhead. The standalone trials check the shared replay contract and absence of adapter markers. They use a different player and tracing configuration from the untraced controls.

</details>

## Phase 3Q performance experiments

**Keep the current player defaults.** None of the four [guest controls](#profiling-by-emulated-field) consistently improved speed and pacing in both scenes. We also tested batching OpenAL submissions. It saved calls but failed to reduce output time. The measurements and test controls remain available. The batching code was left out of the player.

### Guest execution under contention

In scene A's two baseline runs, 138 of 441 fields after a stop were slow (31.3%), compared with 15 of 2,439 continuous fields (0.62%). This reproduces the Phase 3P association. A stop can coincide with changes in the guest workload, so these counts alone cannot establish its cost.

The two scheduling changes kept RetroArch's two-field queue and required a separate frontend call for every field. Neither change consistently improved both checkpoints.

- Starting a stopped guest before dispatching output increased scene A's p99 field time in both trials. Scene B averaged 93.54% speed against a 96.32% baseline.
- Waking RetroArch when the queue freed a slot reduced slow fields in A in both trials, but speed fell slightly. In B both trials had more slow fields and a higher p99.
- The x64 JIT strategy reduced A's slow fields from 153 to 127 across two runs and lowered its p99 both times. Guest CPU time moved in opposite directions between trials. B lost 2.49 percentage points of speed in one run and 0.04 in the other. This warrants more x64 testing before changing the policy.
- A 4 ms GPU replay budget triggered five yields in A and four in B. B also had two overruns. With one run per scene and no consistent speed improvement, this remains an exploratory measurement.

<details>
<summary>All 18 guest replays</summary>

Each trial used the same guest-profile binary and standard audio driver. We followed the [field replay and tracing method](#profiling-by-emulated-field). Chromium 145 and its children were restricted to two logical CPUs on separate physical cores. Whole-host CPU use peaked at 13% in one-second samples. These runs test contention within the assigned CPUs. They did not reproduce Phase 3P's heavy background load.

The first block ran default, early resume, queue wake and x64 in A, then the reverse in B. The second block reversed each order, with the GPU trial before A and after B. Paired values follow trial order within each control. Every run used a fresh process and 300 warmup fields. All 1,440 measured fields per run matched on controller hash, poll count, arithmetic mode and six guest clock spans within tolerance. Slow means over 33.37 ms. The final column counts slow fields immediately following a stop.

| Scene | Control | Speed % | Guest CPU s | p99 ms | Slow fields | Slow after stop |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | Default | 97.70 / 97.46 | 21.17 / 21.59 | 44.62 / 46.18 | 75 / 78 | 70 / 68 |
| A | early-resume | 97.60 / 98.46 | 21.52 / 20.45 | 46.43 / 47.78 | 73 / 85 | 61 / 80 |
| A | wake-slot | 97.12 / 97.05 | 21.46 / 21.19 | 42.61 / 45.53 | 60 / 74 | 50 / 64 |
| A | regshape-x64 | 97.31 / 98.13 | 21.73 / 21.39 | 41.90 / 44.05 | 67 / 60 | 60 / 56 |
| A | replay-4 | 97.81 | 21.31 | 45.01 | 82 | 72 |
| B | Default | 95.86 / 96.78 | 22.67 / 22.57 | 27.98 / 28.56 | 7 / 5 | 3 / 2 |
| B | early-resume | 93.52 / 93.56 | 23.08 / 23.03 | 27.87 / 29.20 | 4 / 5 | 2 / 4 |
| B | wake-slot | 91.63 / 96.43 | 23.71 / 22.58 | 30.01 / 29.27 | 9 / 8 | 7 / 5 |
| B | regshape-x64 | 93.37 / 96.74 | 23.03 / 22.34 | 28.24 / 28.15 | 5 / 6 | 4 / 4 |
| B | replay-4 | 94.21 | 22.68 | 27.60 | 6 | 3 |

</details>

### OpenAL queue submissions

The trial grouped up to four ready 256-frame packets from one write. An empty source still received its first packet immediately. The driver sent the batch at the last free slot or before a partial tail. Both paths used the same queue capacity, packet size and audio demand policy.

Across eight samples per build, the trial reduced source-state queries from 33,106 to 10,902 (67.1%). It still uploaded each packet and scheduled Web Audio buffers individually. Combined video and audio dispatch averaged 544 µs per call with the default and 558 µs with batching. This includes thread handoff and waiting. It cannot isolate the CPU cost of OpenAL.

All four two-core comparisons were slower with batching, by 0.99 to 1.62 percentage points. Speed moved in both directions with all CPUs available. Uncovered audio totaled 180.53 ms with the default and 199.62 ms with batching. The variation between runs is large enough that the totals alone cannot establish a difference in audio quality.

<details>
<summary>All 16 browser measurements</summary>

Each [stability trial](#measuring-audio-and-presentation) ran for 24 seconds in a fresh Chromium 145 process with a restored checkpoint, direct WebGPU, the RetroArch worker and the same timed controller sequence. This measures live playback with real input polling. The number of emulated fields and input polls varies with playback speed.

The first series ran the default in A then B with 24 CPUs, followed by B then A with two CPUs. Batching ran in reverse order. The second series paired the batched build immediately before its original counterpart in each condition. Paired values are first and second series. We verified both archive digests before the second series.

“Gap” measures uncovered time on the Web Audio schedule. Output time includes both callbacks because they share a synchronous dispatch. All runs had non-silent audio, no rejected frames and zero framebuffer readbacks. No listening test or physical output latency measurement was performed.

| Scene | CPUs | Build | Source queries | Gap ms | Restarts | Speed % | Image changes/s | Output µs/call |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 24 | Default | 4144 / 4150 | 0.00 / 0.51 | 1 / 2 | 90.91 / 91.01 | 50.79 / 44.87 | 404 / 423 |
| A | 24 | Batch | 1311 / 1340 | 10.67 / 0.00 | 1 / 1 | 90.14 / 91.88 | 50.00 / 51.21 | 459 / 420 |
| A | 2 | Default | 4131 / 4127 | 29.75 / 69.51 | 4 / 7 | 97.65 / 96.38 | 38.66 / 38.65 | 715 / 716 |
| A | 2 | Batch | 1418 / 1411 | 60.30 / 81.34 | 8 / 9 | 96.54 / 95.38 | 34.59 / 33.93 | 731 / 723 |
| B | 24 | Default | 4135 / 4137 | 0.00 / 0.00 | 0 / 0 | 99.72 / 99.83 | 58.11 / 58.34 | 284 / 290 |
| B | 24 | Batch | 1411 / 1441 | 0.00 / 0.00 | 0 / 0 | 97.72 / 99.96 | 56.58 / 58.79 | 327 / 288 |
| B | 2 | Default | 4145 / 4137 | 0.00 / 80.76 | 0 / 6 | 88.40 / 86.91 | 36.36 / 46.74 | 748 / 820 |
| B | 2 | Batch | 1289 / 1281 | 29.46 / 17.85 | 2 / 2 | 86.78 / 85.92 | 47.86 / 39.79 | 809 / 757 |

</details>

## Phase 3P guest execution stalls

The worker showed two patterns. In scene A under lighter host load, slow fields clustered immediately after the adapter stopped the guest. During high host load, both scenes also had many slow fields with no stop. The production scheduler is unchanged.

| Scene on two cores | Peak host CPU | Slow following a stop | Slow without a stop |
| --- | ---: | ---: | ---: |
| A · worker 1 | 11.5% | 63 of 211 | 5 of 1,229 |
| A · worker 2 | 16.1% | 63 of 215 | 6 of 1,225 |
| A · worker 3 | 98.6% | 92 of 187 | 204 of 1,253 |
| B · worker 1 | 11.6% | 3 of 21 | 2 of 1,419 |
| B · worker 2 | 98.0% | 2 of 17 | 100 of 1,423 |
| B · worker 3 | 100.0% | 1 of 4 | 448 of 1,436 |

**Scene A.** In the first two runs, 126 of 426 fields after a stop were slow (29.6%), compared with 11 of 2,454 without a stop (0.45%). Across those 126 fields, 1.46 seconds elapsed between the stopped boundary and the request to resume. The guest thread can still be working during part of that time. Short fields can empty the queue just before an expensive field, so the association alone cannot establish the cost of stopping.

**Scene B.** In the third run, the guest thread used 14.54 seconds of CPU over 23.61 seconds of slow fields. Only 14 ms elapsed before a resume request. At least 9.06 seconds of off-CPU time fell outside the resume spans. The fifth 240-field period alone had 158 slow fields, all without a stop. The same pattern appeared in A's last period with 105 of 123 slow fields occurring without a stop.

The linked player recorded zero throttle sleep and zero FlushGpu time during slow fields. The trace separates CPU execution from time off CPU, but cannot separate preemption from blocking. A useful next test would measure the time from a resume request until the guest runs again, alongside waits within continuous fields.

<details>
<summary>All 18 measurements and controls</summary>

The same two NTSC checkpoints ran in fresh Chromium 145 processes on the Phase 3I Linux host. Each run used 300 warmup fields and 1,440 measured fields. Slow means over twice the emulated field duration, about 33.37 ms. All nine runs per scene matched on controller hash, poll count, arithmetic mode and the six guest clock spans within tolerance.

Each process and its children could use all 24 logical CPUs or one logical CPU on each of two physical cores. Whole-machine CPU use was sampled once per second over each benchmark process, including launch and teardown. Host load varied independently of affinity. Neither the standalone references nor the untraced controls reproduced every load level. These samples cannot rank the players or establish tracing overhead.

The first batch paired the worker and standalone player in alternating order. The second reversed the worker trial order and paired each with an untraced control. The final two-core worker runs checked variability after high load in the second batch. The largest difference between native and trace elapsed time at a field boundary was about 4.355 ms. Native times classify slow fields.

### Guest thread traces

All times in the last four columns are totals over slow fields in milliseconds. Time before a resume can overlap guest CPU time. The final column gives the lower bound on off-CPU time outside those spans. The [trace guide](#tracing-slow-guest-fields) explains the clocks and how to reproduce the comparison.

| Scene | Player | CPUs | Speed | P99 ms | Slow | After stop | Wall | CPU | Before resume | Off CPU outside resume, min |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | Worker 1 | All | 95.93% | 23.07 | 3 | 3 | 107.3 | 84.8 | 22.1 | 0.4 |
| A | Worker 2 | All | 93.84% | 24.75 | 5 | 1 | 185.8 | 179.9 | 4.5 | 1.4 |
| A | Standalone | All | 91.90% | 25.04 | 1 | 0 | 35.3 | 35.2 | 0.0 | 0.2 |
| A | Worker 1 | Two | 98.28% | 43.56 | 68 | 63 | 2673.6 | 1699.2 | 757.7 | 216.7 |
| A | Worker 2 | Two | 97.53% | 43.43 | 69 | 63 | 2744.0 | 1795.6 | 699.6 | 248.9 |
| A | Worker 3 | Two | 75.57% | 74.32 | 296 | 92 | 14846.1 | 10549.6 | 770.3 | 3526.2 |
| A | Standalone | Two | 99.42% | 37.31 | 30 | 0 | 1155.3 | 1025.9 | 0.0 | 129.4 |
| B | Worker 1 | All | 99.97% | 23.72 | 4 | 4 | 145.2 | 117.4 | 27.0 | 0.8 |
| B | Worker 2 | All | 99.48% | 24.15 | 2 | 1 | 78.7 | 68.9 | 2.8 | 7.0 |
| B | Standalone | All | 100.04% | 22.68 | 1 | 0 | 35.6 | 35.3 | 0.0 | 0.3 |
| B | Worker 1 | Two | 93.42% | 28.33 | 5 | 3 | 189.6 | 129.1 | 23.4 | 37.0 |
| B | Worker 2 | Two | 79.03% | 55.07 | 102 | 2 | 4587.3 | 3178.4 | 17.0 | 1391.9 |
| B | Worker 3 | Two | 51.00% | 79.64 | 449 | 1 | 23614.4 | 14540.0 | 14.0 | 9060.3 |
| B | Standalone | Two | 97.31% | 29.05 | 7 | 0 | 313.0 | 185.8 | 0.0 | 127.2 |

### Untraced worker controls

These four runs used the same profiling binaries with User Timing marks disabled.

| Scene | CPUs | Speed | P99 ms | Slow fields | Peak host CPU |
| --- | --- | ---: | ---: | ---: | ---: |
| A | All | 96.11% | 24.51 | 4 | 13.9% |
| A | Two | 94.78% | 52.51 | 116 | 33.1% |
| B | All | 99.89% | 24.38 | 2 | 12.9% |
| B | Two | 71.30% | 70.38 | 151 | 99.5% |

</details>

## Phase 3O playback under CPU contention

Average guest speed can hide short stalls. Scene A ran near 96% speed with either CPU allocation in the linked player. Restricting the benchmark to two physical cores raised its count of slow fields from 3 to 82. Scene B showed a smaller change.

### Matched guest fields

| Scene | Player | CPUs | Speed | P99 field | Longest | Slow fields | Time in slow fields |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | Worker | All | 95.86% | 23.41 ms | 39.41 ms | 3 | 116.00 ms |
| A | Worker | Two | 96.09% | 46.71 ms | 74.97 ms | 82 | 3,377.93 ms |
| A | Standalone | All | 87.76% | 46.97 ms | 107.61 ms | 33 | 1,603.09 ms |
| A | Standalone | Two | 98.16% | 38.23 ms | 55.08 ms | 31 | 1,207.90 ms |
| B | Worker | All | 97.32% | 24.32 ms | 41.57 ms | 2 | 75.06 ms |
| B | Worker | Two | 96.82% | 30.14 ms | 59.59 ms | 7 | 296.88 ms |
| B | Standalone | All | 100.02% | 22.03 ms | 36.74 ms | 1 | 36.74 ms |
| B | Standalone | Two | 95.78% | 28.03 ms | 49.46 ms | 4 | 179.10 ms |

The [guest profiler](#profiling-by-emulated-field) measured 1,440 fields after 300 warmup fields. Slow means longer than two emulated field intervals, about 33.37 ms. The controller hash, poll count and fused arithmetic mode matched across the four trials of each scene. The six guest tick spans agreed within the profiler’s tolerance. The worker recorded zero throttle sleep and zero FlushGpu waits during its slow fields. These counters cannot distinguish other waits, thread scheduling delays or time executing guest code.

All tests used the Phase 3I Linux machine and Chromium 145 with hardware WebGPU. The benchmark and browser processes could run on all 24 logical CPUs or on two logical CPUs on distinct physical cores. Affinity neither reserves those cores nor controls other host activity. The linked player ran A all, B two, B all and A two. Standalone ran the reverse order. Each row represents one fresh browser run. In the unrestricted standalone trial of A, all 33 slow fields fell in the first two periods. More runs would be needed to rank the players.

### GPU idle policy

These separate [stability trials](#measuring-audio-and-presentation) used the production worker, two cores and 24 seconds of timed steering with A held after five seconds of warmup. The browser sampled the canvas and Web Audio schedule, adding work absent from the guest profiler.

| Scene | GPU idle policy | Guest speed | Sampled changes/s | Uncovered audio |
| --- | --- | ---: | ---: | ---: |
| A | Default | 96.15% | 35.48 | 61.17 ms |
| A | Sleep immediately | 95.98% | 38.13 | 104.42 ms |
| A | Spin up to 200 µs | 98.28% | 30.93 | 74.01 ms |
| B | Default | 88.49% | 37.41 | 7.04 ms |
| B | Sleep immediately | 90.67% | 47.24 | 2.18 ms |
| B | Spin up to 200 µs | 91.84% | 42.46 | 6.68 ms |

The controls ran once each, in order A/B for the default, B/A for immediate sleep and A/B for the 200 µs cap. Immediate sleep reduced audio gaps for B and increased them for A. Neither alternative consistently improved both measures across scenes. The production policy stays unchanged.

### Repeated active playback

The production worker ran [five 24-second segments](#repeating-an-active-section) per scene with all CPUs available, A then B. Each browser reused the player for all five restores. The benchmark verified a new presentation epoch for every segment and excluded loading and warmup.

| Scene | Speed | New tags/s | Sampled changes/s | Segment range of changes/s | Longest image gap | Uncovered audio | Rejected frames | Restarts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 95.46% | 53.24 | 53.00 | 50.74–54.28 | 79.54 ms | 0.00 ms | 0 | 1 |
| B | 97.39% | 57.43 | 54.33 | 38.64–59.21 | 207.62 ms | 601.10 ms | 0 | 39 |

In A, the OpenAL source restarted in the first segment even though Web Audio had a scheduled buffer throughout. In B, 579.19 ms of uncovered audio came from the fourth segment, which also recorded the longest sampled image gap. The longest individual audio gap was 61.17 ms.

| B segment | Speed | Sampled changes/s | Uncovered audio | Restarts |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 99.26% | 57.79 | 0.00 ms | 0 |
| 2 | 99.89% | 59.21 | 0.00 ms | 0 |
| 3 | 97.26% | 57.01 | 21.91 ms | 4 |
| 4 | 90.48% | 38.64 | 579.19 ms | 34 |
| 5 | 100.10% | 59.09 | 0.00 ms | 1 |

Both scenes stayed above 38 sampled changes/s in every segment. Replaying the same section avoids the extended low-motion interval of B in Phase 3N. Use the [uninterrupted results](#phase-3n-sustained-playback) for longer-term behavior. Neither test measures sound at the speakers.

## Phase 3N sustained playback

The [browser platform](emulatorjs/README.md#retroarch-worker) now adjusts the audio reserve when the scheduled queue runs low. It checks driver space before mixing, smooths field requests near the display rate and uses the fork’s game pacer for faster displays.

Scene A had no measurable time without scheduled audio in either final trial. Its median scheduling lead rose by 9–10 ms. Scene B varied substantially under load. Neither scene shows a consistent improvement in guest speed or the 99th percentile interval between new frame tags.

| Scene | Worker | Guest speed | Audio gaps in 120 s | Median lead | Rejected frames | New tags/s | P99 interval | Image changes/s |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 3M | 97.00% | 60.01 ms | 23.00 ms | 0 | 53.77 | 33.50 ms | 53.70 |
| A | 3N first | 96.41% | 0.00 ms | 33.16 ms | 0 | 53.54 | 34.49 ms | 53.47 |
| A | 3N repeat | 97.68% | 0.00 ms | 32.22 ms | 0 | 54.39 | 33.48 ms | 51.00 |
| B | 3M | 98.11% | 43.32 ms | 23.15 ms | 0 | 58.46 | 33.36 ms | 16.54 |
| B | 3N first | 85.28% | 1,003.83 ms | 29.90 ms | 0 | 50.85 | 35.19 ms | 17.52 |
| B | 3N repeat | 97.93% | 4.21 ms | 32.22 ms | 0 | 58.34 | 33.36 ms | 19.58 |

These [stability runs](#measuring-audio-and-presentation) used Chromium 145 on the Phase 3I machine, direct WebGPU, the dedicated worker, 60 Hz browser callbacks and 44.1 kHz output. Each fresh browser loaded the same NTSC checkpoint for its scene, warmed up for five seconds and repeated the four-second steering sequence with A held. The baseline ran A then B. The final build ran B, A, A, B. All runs used the worker for every profiled call. There were no GPU readbacks, skipped draws, missing pipelines or missing bind groups.

The first final B trial recorded 967.62 ms of gaps in its first 30 seconds. Its longest individual gap was 24.60 ms. Whole-machine CPU use peaked at 92% during that window. CPU use averaged roughly 48% there and 10% in the same window of the repeat. The final runs sampled host CPU once per second, with approximate alignment to playback. Host load and scene changes can both affect the results. These observations cannot attribute a stall to a specific cause.

In the second minute of B, the repeat submitted about 60 new tags per second while the sampled image changed only once every two seconds. The full trial includes that low-motion stretch. A sustained gameplay comparison would need a longer active scene. A averaged at least 48 sampled changes per second in every final window.

Two intermediate trials per scene used the reserve without the capacity check or larger recovery pulls. A recorded 1,734.02 and 2,092.12 ms uncovered with 863 and 1,116 rejected stereo frames. B recorded 8.20 and 3,019.90 ms with zero and 395 rejected frames. The final runs limited 208–352 pulls each before mixing and recorded zero rejected frames. Both final A runs logged one source restart even with zero measurable gaps. The driver and schedule tests measure different events. Listening quality, device latency and physical high-refresh playback remain unverified.

## Phase 3M platform comparison

The [browser platform](emulatorjs/README.md#ownership-and-extension-points) dispatches input early, then sends video and audio in order on one browser call. That reduces synchronous browser trips from three to two per completed worker field. The probes kept per-swap diagnostics enabled on both builds. Ordinary direct playback no longer needs those messages.

| Scene | Worker build | Guest speed | Output µs per call | Main CPU | New tags/s | Audio gaps in 60 s | Worst gap |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 3L reference | 94.05% | 423.24 | 6.94% | 52.51 | 36.64 ms | 6.89 ms |
| A | 3M run 1 | 94.32% | 373.80 | 6.73% | 52.63 | 160.00 ms | 14.59 ms |
| A | 3M run 2 | 92.98% | 423.71 | 7.88% | 51.95 | 77.13 ms | 10.67 ms |
| B | 3L reference | 95.75% | 320.07 | 6.89% | 56.86 | 107.39 ms | 12.70 ms |
| B | 3M run 1 | 96.28% | 300.83 | 6.64% | 57.09 | 45.50 ms | 6.89 ms |
| B | 3M run 2 | 99.81% | 272.08 | 7.71% | 59.11 | 8.71 ms | 5.51 ms |

The [stability runs](#measuring-audio-and-presentation) used the same NTSC saves, active audio, held A, five-second warmup and four-second steering sequence on the Phase 3I machine. The reference used the previous Phase 3L build before the refactor. The reference ran A then B. The first revised pair reversed that order. The second ran A then B. Output time is the sum of the video and audio timers divided by core calls. The queue waits now fall on opposite sides of the shared call. Main CPU is the renderer main thread's share of one logical processor.

There were no rejected audio writes, readbacks, missing pipelines, missing bind groups or skipped draws. Audio gaps varied between trials. One reference and two revised trials per scene cannot establish a consistent speed or audio improvement. These timings include diagnostic overhead. A separate worker browser check verified changing images with diagnostics off and no per-swap messages.

The [guest replay](#profiling-by-emulated-field) ran once per player and scene. Both pairs matched 3,480 controller polls including warmup, arithmetic mode and six guest clock intervals across 1,440 measured fields. The interval checks allow the event lateness described below. Guest speed in A was 94.70% for the worker and 87.50% standalone. In B it was 99.89% for the worker and 82.88% standalone. Treat these as functional comparisons given the small sample and host variability.

The initial software browser run timed out waiting for non-silent audio after resume during compilation. Two subsequent runs passed with the original assertion and deadline, including an isolated run. The cause remains unresolved. The cold start survey observed one static image and no sound for 30 seconds in scene B’s title without input. Pressing A, Start and A on a new boot produced 42 distinct sampled images and non-silent audio over the next 12 seconds.

## Phase 3L audio and frame pacing

The [RetroArch worker](emulatorjs/README.md#retroarch-worker) now limits normal-speed field requests to the guest rate and adjusts audio requests to the OpenAL queue. Each scene used one previous run and three revised runs of 60 seconds each. The table reports time without scheduled audio and guest speed.

| Scene | Previous gap total | Revised median | Revised gap range | Previous speed | Revised median speed | Revised speed range |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 780.84 ms | 56.89 ms | 37.73–70.68 ms | 95.55% | 93.68% | 93.42–94.16% |
| B | 2,582.78 ms | 37.82 ms | 23.66–202.16 ms | 85.43% | 97.42% | 95.14–98.43% |

The [stability benchmark](#measuring-audio-and-presentation) used the Phase 3I machine, 60 Hz browser callbacks, the same two NTSC saves, a five-second warmup, direct WebGPU and the repeated four-second steering sequence with A held. The previous and first revised trials ran A then B. The second revised round reversed the order and the third returned to A then B. A shorter tuning run exposed stale OpenAL queue counts and is excluded. The revised driver reads the playback position before reclaiming processed buffers.

No revised trial reported rejected writes, suspended audio, GPU readbacks, missing pipelines, missing bind groups or skipped draws. The gaps remaining in the Web Audio schedule and possible repetition in the mixer still warrant listening tests. The previous build had no driver counters and the measurement included an additional CPU counter read during steering. Wall-clock input can reach different guest scenes as speed varies. These observations cannot isolate a throughput change.

The final two rounds waited for the GPU worker to acknowledge all earlier submissions after the timing window closed. Only those rounds contribute to the frame results. The worker submitted 52.19–52.32 new frame tags per second in A and 56.33–58.33 in B. The longest gaps including the edges were 50.67 ms and 50.05 ms respectively. Tests simulated PAL and NTSC clocks with callbacks from 50 through 144 Hz. Physical high-refresh displays and PAL playback remain unverified.

## Phase 3K guest CPU profile

The Libretro adapter now applies the pinned standalone player's compiler settings. Its previous zero mask allowed experimental block merging and compilation of shorter PowerPC sequences. EmulatorJS WebGPU now runs the fork's rounding probe before enabling fused multiply-add.

| Saved scene | Configuration | Guest speed | Speed range | M block entries / guest s | JIT time | P95 field interval |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | Worker, previous JIT | 64.98% | 60.22–73.60% | 20.30 | 495 ms | 42.37 ms |
| A | Worker, updated JIT | 93.21% | 77.87–94.92% | 13.92 | 260 ms | 21.10 ms |
| A | Standalone | 91.88% | 72.83–94.09% | 13.83 | 268 ms | 21.17 ms |
| B | Worker, previous JIT | 85.52% | 74.89–89.69% | 24.76 | 475 ms | 23.88 ms |
| B | Worker, updated JIT | 99.60% | 87.35–99.85% | 13.92 | 246 ms | 19.92 ms |
| B | Standalone | 99.82% | 79.22–100.10% | 13.61 | 238 ms | 19.32 ms |

Each row summarizes three runs on the Phase 3I machine. Values are medians except for the ranges. The previous and updated settings used the same instrumented worker binary, including the lifecycle fixes. The standalone player used its own instrumented link. Both players kept direct WebGPU and audio active. The first round used the worker first for A and standalone first for B. Round two reversed that order and round three repeated round one. Host load varied during the trials. Keep the full ranges in view when comparing speeds.

Median guest speed increased by 28.23 percentage points in A and 14.08 in B. The [guest profile](#profiling-by-emulated-field) matched controller polls and tick spans in all 22 trials of the final build. Each measurement covered 24.024 emulated seconds after warmup. The input check covered 3,480 controller polls per run including warmup. All 27,846 profiled RetroArch calls ran on the dedicated worker. No linked trial recorded a readback, missing pipeline, missing bind group or skipped draw.

Four additional single-switch trials separated compiler policy from arithmetic mode. With standalone policy and scalar arithmetic, A and B executed 14.06 and 13.22 million compiled block entries per emulated second. With a zero mask and fused arithmetic the counts rose to 21.04 and 24.76 million. The entry counts follow the policy. A change in which blocks get compiled also changes the counter's meaning. These trials cannot assign a speed gain to an individual flag or establish a separate arithmetic speedup.

The comparison excludes exploratory runs made before the test build could verify the active compiler settings. One early standalone launch failed when the test route omitted the worker isolation headers. The corrected route has regression coverage. The historical Phase 3J samples below used wall-clock input changes and synchronous input checks. Their workloads differ from these trials.

## Phase 3J worker results

Running RetroArch on a [dedicated worker](emulatorjs/README.md#retroarch-worker) freed most of the browser thread. Guest speed improved by 1.89 and 3.51 percentage points in the two scenes. Both remained below real time.

| Scene | RetroArch loop | Guest speed | Browser thread CPU | Animation callbacks/s | Changed samples/s | Missed video callbacks |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | Browser | 72.54% | 98.35% | 43.49 | 25.48 | 416 |
| A | Worker | 74.43% | 11.28% | 58.28 | 40.55 | 1 |
| B | Browser | 88.50% | 87.94% | 53.05 | 22.83 | 454 |
| B | Worker | 92.01% | 9.08% | 59.25 | 26.87 | 5 |

Each cell is the median of three 60-second trials on the Phase 3I machine. Both direct modes used the same archive, checkpoints, five-second warmup, 640 × 480 canvas, audio and repeated stick and A sequence. Each round reversed the order, starting with the browser for A and the worker for B. All 17,829 profiled worker-mode calls to `retro_run` ran on the dedicated pthread. All browser-mode calls ran on the main thread. No trial recorded a readback, skipped draw, missing pipeline or missing bind group.

The field wait moved to the worker. In scene A the median time waiting for a queue slot was 56.25 seconds on the worker and 54.85 seconds on the browser. GPU presentation messages rose from 43.50 to 44.53 per second. The larger jump in sampled motion reflects how often the browser could observe the canvas. Changed samples cannot be equated to game FPS.

In scene B, guest speed ranged from 86.35% to 91.64% on the browser and from 89.73% to 92.15% on the worker. Wall-clock inputs can produce different workloads as the guest advances. Use the [profiling commands](#profiling-direct-webgpu) to compare both paths on the same build. The older Phase 3I trials below are historical context.

## Phase 3I profiling

Waiting for the guest dominated the linked player's browser thread. Across two additional checkpoints, **97–99% of the time inside `retro_run`** went to the two-field queue. Both runs used direct WebGPU and recorded zero framebuffer readbacks, missing pipelines, missing bind groups or skipped draws.

| Saved scene | Guest speed, linked / standalone | Main thread CPU, linked / standalone | Linked queue wait | Full at entry | Missed video callbacks, linked / standalone |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 69.84% / 90.29% | 98.3% / 4.3% | 54.72 s | 96.3% | 364 / 5 |
| B | 86.72% / 95.95% | 78.4% / 4.3% | 41.87 s | 71.5% | 442 / 2 |

Each cell comes from one 60-second trial per player and scene on the Phase 3G machine, with five seconds of warmup, active audio and the repeated stick and A sequence. The independent animation probe counted 2,513 and 3,119 callbacks on the linked player, exactly matching the number of core calls. Standalone received 3,600 callbacks in both trials. The linked video and audio callbacks together took 0.66 s and 1.05 s respectively. Input scripting and verification took another 2.11 s and 1.46 s outside those calls.

With canvas sampling disabled and player order reversed, the linked player still spent 56.30 s and 42.90 s waiting. The linked / standalone speeds were 73.13% / 82.09% and 86.33% / 98.60%. Speeds varied across runs. Identical wall-clock inputs can produce different guest workloads.

Two further controls per scene each changed one setting with capture off. Moving standalone JIT compilation onto the emulation thread gave 94.95% and 90.14% guest speed. Giving the linked GPU thread the standalone idle spin budget gave 73.18% and 81.40%. Neither setting consistently closed the gap across scenes.

The [adapter](libretro/core.cpp) waits synchronously when both slots are occupied. Emscripten implements the browser thread's timed futex wait by spinning and servicing queued work. A busy browser thread can miss video callbacks even while the WebGPU worker presents. Time waiting overlaps guest work, so eliminating that spin cannot be assumed to recover the same amount of guest time. [Reproduce the profiles](#profiling-direct-webgpu) to evaluate changes to scheduling and guest throughput separately.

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

The [driver](test/benchmark.mjs) runs the requested targets serially in fresh, sandboxed Chromium processes restricted to the loopback server. Each run prints one JSON record. Omitting targets keeps the Phase 3E default of `emulatorjs webgpu`. All targets require hardware compositing. All WebGPU modes also require an accelerated WebGPU adapter. A missing optional prebuilt JIT cache on the standalone host is recorded. Other HTTP errors fail the run.

| Target | Player and presentation |
| --- | --- |
| `emulatorjs-worker` | EmulatorJS direct WebGPU with a dedicated RetroArch worker |
| `emulatorjs-webgpu` | EmulatorJS direct WebGPU on the browser thread |
| `emulatorjs-readback` | EmulatorJS WebGPU with Phase 3F readback |
| `emulatorjs` | EmulatorJS software |
| `webgpu` | Standalone WebGPU |
| `software` | Standalone software |

For each EmulatorJS WebGPU mode the driver measures changes in worker counters across the timed interval. It requires the requested renderer, a stable post-restore generation, new draw calls, presents and frames. Direct mode must transfer zero frame buffers back to the host. Readback mode must transfer at least one. Missing pipelines, missing bind groups or skipped draws fail the trial. Direct mode counts submissions to the WebGPU canvas, including repeated images. Readback counts completed frames delivered to the host. Use the independent canvas measurement below to compare visible motion.

The driver checks the raw save's six-byte game ID, restores it with the standalone API or wraps it in the Libretro adapter's state header for GameManager, and waits for a successful restore. After five seconds of warmup it repeats right, left and right movement three times over 12 seconds. Each cycle holds the stick for 650, 1300 and 650 milliseconds. The EmulatorJS path checks the actual GameCube stick position from Dolphin's controller polls.

### Longer gameplay samples

Use `BENCH_SECONDS` for a multiple of four seconds from 4 through 600. The default is 12. For a scene that needs continuous acceleration, set `BENCH_HOLD_A=1`. This adds A to the repeated stick sequence from its first input onward. The linked player verifies the held button and steering through Dolphin's input poll. For example, with a matching raw checkpoint at a starting line, run the following.

```sh
BENCH_SECONDS=60 BENCH_HOLD_A=1 npm run bench:gamecube -- emulatorjs-webgpu webgpu
```

Confirm the scene and appropriate controls before interpreting the results. Scripted steering can lead to different paths or collisions. The benchmark measures guest speed and visible changes throughout the sample, including any transitions.

### Measuring audio and presentation

Use the regular EmulatorJS build with either direct mode. After setting the disc and checkpoint paths above, run the worker for two minutes.

```sh
BENCH_PROFILE=stability BENCH_SECONDS=120 BENCH_HOLD_A=1 npm run bench:gamecube -- emulatorjs-worker
```

This measures elapsed playback. Steering updates avoid synchronous guest checks. The browser regression suite checks controller mapping separately. Use the [field replay](#profiling-by-emulated-field) to compare fixed amounts of guest work.

Trials of at least a minute also report [delivery windows](test/stability.mjs). The benchmark divides each trace into equal parts, one per full 30 seconds requested. A two-minute run produces four windows. Analysis runs after playback without pausing the guest at each boundary. Each clock uses its own measured span. A gap crossing a boundary contributes its duration on each side. A swap at the boundary belongs to the later window. The whole-run percentiles include unsplit gaps.

Compare `windows[].changedHz` with `windows[].newHz` to see how the rate of sampled image changes compares with new frame submissions. A title can submit new frames while displaying a mostly static menu. The guest tick counter requires a synchronization point, so guest speed is reported for the whole trial only.

- [Audio coverage](test/audio-schedule.mjs) merges scheduled Web Audio buffer intervals, including cancellations and overlaps. `uncoveredMs` counts time with no buffer scheduled on the OpenAL context clock. Lead measures how far ahead a buffer was scheduled. Actual speaker latency, audible glitches and the fidelity of repeated sound require separate checks.
- `audio.driver` counts stereo frames submitted, rejected and discarded during suspension at the output rate. Added and trimmed frames use the mixer's 48 kHz rate. A restart counts a stopped source that had already started playing. The test rejects a changed or suspended context, resets and an entirely silent sample.
- `audio.driver.limited` counts pulls reduced to fit the available slots. `refills` counts pulls that exceeded the normal one-third correction during recovery. A pull can satisfy both conditions. Older players omit both counters.
- `audio.stateQueries` counts calls to `alGetSourcei(AL_SOURCE_STATE)` in the Playwright observation window. The pinned OpenAL driver makes one per successful queue submission. A submission may contain multiple 256-frame packets. Each packet still needs a Web Audio buffer.
- [Presentation timing](test/presentation.mjs) uses the replay worker's swap timestamps and frame tags. `newHz` counts new tags per wall second. A repeated tag, a dropped swap and an unchanged sampled image represent different events. The browser independently samples canvas changes. Both gap distributions include the time before the first change and after the last. Neither probe measures physical monitor refresh.

### Repeating an active section

For a checkpoint that reaches a menu after 30 seconds, use five shorter samples in the same player. Pick a segment duration that keeps the scene active and inspect the image change rate and longest gap for every segment.

```sh
BENCH_PROFILE=stability BENCH_SECONDS=24 BENCH_SEGMENTS=5 BENCH_HOLD_A=1 npm run bench:gamecube -- emulatorjs-worker
```

Each segment starts from the original checkpoint with neutral controls and a fresh five-second warmup. The test verifies the load generation and presentation reset, restarts the same timed input pattern and checks audio and GPU progress separately for each segment. The browser, compiled code and render resources stay warm. The limit is ten segments and 600 measured seconds in total.

Repeated runs report time-weighted speed and image changes, new tags per second, total uncovered audio, rejected stereo frames, source restarts and the longest sampled image gap. `segments` retains each sample, including slow or low-motion periods. Loading and warming up are excluded. Use a single uninterrupted run to check long-term drift or the [guest profiler](#profiling-by-emulated-field) to compare matching controller polls.

### Profiling direct WebGPU

After setting the paths above, run the same checkpoint with both players. Reverse their order for the control. Use a new process for each trial and leave the machine idle. Omit the profile variables for the original benchmark.

```sh
export BENCH_SECONDS=60 BENCH_HOLD_A=1
BENCH_PROFILE=on npm run bench:gamecube -- emulatorjs-webgpu emulatorjs-worker
BENCH_PROFILE=on npm run bench:gamecube -- emulatorjs-worker emulatorjs-webgpu
BENCH_PROFILE=on npm run bench:gamecube -- webgpu
BENCH_PROFILE=no-capture npm run bench:gamecube -- webgpu emulatorjs-webgpu
BENCH_PROFILE=no-capture BENCH_CONTROL=inline-jit npm run bench:gamecube -- webgpu
BENCH_PROFILE=no-capture BENCH_CONTROL=gpu-spin npm run bench:gamecube -- emulatorjs-webgpu
```

The [profiler](test/profile.mjs) supports both EmulatorJS direct modes and standalone WebGPU. The worker target requires every profiled call to execute on a pthread. The original direct target requires zero worker calls. The no-capture control skips the canvas stream, pixel sampling and video callback checks. It omits image metrics and still requires advancing guest ticks, audio, animation callbacks, compiled block execution and presentation progress.

Compare each optional control to the corresponding player's regular sample using the same profile. The inline control uses the fork's `jitoffthread=0` setting and checks the standalone worker's load request.

Both linked direct modes accept three controls for Dolphin's emulated GPU thread. `gpu-spin` caps its idle loop at 200 microseconds, matching the standalone host. `gpu-sleep` lets it sleep as soon as the queue empties. `gpu-default` restores the fork's negative spin budget, so the thread waits for the core to permit sleep. The setting is applied before loading the checkpoint. The browser's WebGPU presenter and field budget are independent.

On Linux, `taskset` can limit only the benchmark and its child processes. Pick two allowed logical CPUs on distinct physical cores using `lscpu -e=CPU,CORE`. For example, if CPUs 2 and 3 qualify, compare the same active section with and without the affinity restriction. Use the same CPU set for each control and reverse the order for a repeat.

```sh
export BENCH_PROFILE=stability BENCH_SECONDS=24 BENCH_HOLD_A=1
taskset -c 2,3 npm run bench:gamecube -- emulatorjs-worker
BENCH_CONTROL=gpu-spin taskset -c 2,3 npm run bench:gamecube -- emulatorjs-worker
BENCH_CONTROL=gpu-sleep taskset -c 2,3 npm run bench:gamecube -- emulatorjs-worker
```

- `profile.browser` reports seconds from Chromium performance counters. Divide each delta by its own `seconds` interval, which brackets playback and can include stream startup. `mainTask` is elapsed time in browser main-thread tasks. `mainCpu` measures CPU time on that thread. `rendererCpu` includes the main thread and concurrent renderer threads. `gpuProcessCpu` is CPU time in the GPU process. None of these measures device utilization.
- `profile.run` measures wall milliseconds inside the linked core's `retro_run`. `full` counts calls arriving with two fields pending. `queue` includes waiting for a slot and servicing host jobs. `continued` counts fields added to a running guest. `sync` covers either pumping jobs or acknowledging a stopped guest. `pads`, `video`, `audio` and `resume` cover the remaining stages. The video callback sends duplicates to RetroArch while another worker presents WebGPU frames. Since Phase 3M, video and audio share a single synchronous browser dispatch. Video timing includes the outbound wait and audio timing includes the return wait. Compare the sum across this boundary. `overBudget` counts calls longer than one nominal field.
- The animation callback probe runs independently of the video stream. `inputMs` includes any guest synchronization used to verify input. `blocks` counts compiled PowerPC block entries, which can differ in cost and instruction count. The standalone player supplies periodic worker snapshots, including its own presentation count. The linked player drains pending fields before reading the counters. Use the canvas sampler for comparisons of visible changes.

The browser counters, core timers and guest execution overlap. A full queue shows the host waiting for the guest. It cannot identify which guest thread or device limited throughput.

### Profiling by emulated field

Use the [Linux source builds](emulatorjs/README.md#build-and-play) of both players and the same local disc and raw checkpoint. Rebuild the normal targets when the adapter or pinned sources change. Then run the following from the project root.

```sh
npm run build
npm run build:emulatorjs
npm run build:guest-profile
unset BENCH_SECONDS
export BENCH_PROFILE=guest BENCH_HOLD_A=1
npm run bench:gamecube -- emulatorjs-worker webgpu
npm run bench:gamecube -- webgpu emulatorjs-worker
BENCH_CONTROL=legacy npm run bench:gamecube -- emulatorjs-worker
BENCH_CONTROL=zero-mask npm run bench:gamecube -- emulatorjs-worker
BENCH_CONTROL=scalar npm run bench:gamecube -- emulatorjs-worker
```

The [profiling build](scripts/build-emulatorjs.py) stages the core and disc I/O probes for both profiles. Of these two baseline [profiling targets](test/targets.cmake), only the linked one compiles the staged cached interpreter. A failed rebuild invalidates the previous profile digests. Only the test runner serves those artifacts, using verified digests under ignored `emulatorjs-build/guest/`. Ordinary demo routes, production archives, the standalone lock and both source trees stay intact. The profiling binaries override input after a restore. Keep them out of player packages.

The [CPU-thread probe](test/guest-profile.h) starts on a successful state load. It supplies neutral input for 300 video fields, then replays six 240-field periods. On the first period's field 18 it holds A. Each period steers right at field 18, left at 57, right at 135 and straight at 174. The probe replaces controller 1 at the serial interface and disconnects ports 2–4. This bypasses keyboard and GameManager input latency. Verify those paths separately with the browser test.

The probe measures wall time and guest ticks at the same field boundaries. The driver compares the number and rolling hash of controller 1 polls (field index, button mask and steering), including warmup, and checks each period's tick span within 81,000 ticks. Run both targets in one command for these checks. Across invocations compare the same fields in the JSON. Matching inputs and clock spans cannot guarantee identical game behavior in a dual-threaded emulator.

Use `guest` for measured counters. It includes compiled block entries, compilation time, throttle sleep, waits in FlushGpu and disc completion waits. Browser, RetroArch and presentation diagnostics include warmup and message delivery, so their totals cover a longer window. This mode does not sample the canvas or establish displayed FPS.

The linked profile reports `guest.emitted` for the entire measured window and `guest.periods[].emitted` for each period. The [emission probe](test/guest-emission.h) counts ordinary blocks successfully emitted on the guest CPU before cache lookup. It excludes warmup, failed emissions and the separate region builder. Repeated emissions count again. A block can execute many times without another emission.

| Counter | Meaning |
| --- | --- |
| `modules` | WebAssembly modules emitted for ordinary blocks |
| `ops` | PowerPC operations supplied to the emitter, including entries it may skip |
| `bytes` | Total module bytes, including imports and metadata |
| `body` | Function body bytes, including local declarations |
| `gprs` | General-purpose registers loaded into locals in the prologue |

Compare body bytes and register loads per module when emission counts differ. Check operations per module for changes in workload. The counters measure generated Wasm, separate from the browser's machine code, register allocation and dynamic memory traffic.

The test build records the wall clock and two CPU-thread counters at every field boundary. It sends them after capture and the driver verifies all seven snapshots before summarizing. Rebuild both profiling binaries when the trace format changes.

Each period and the whole replay report the 95th percentile, 99th percentile and longest wall interval between fields. A slow field exceeds twice the mean emulated field duration, about 33.37 ms for NTSC. `slowWallMs` sums the entire duration of these fields. `slowSleepMs` and `slowGpuWaitMs` count only throttle sleep and FlushGpu waits within those fields. The remaining time can include guest execution, scheduling delays and other waits. Zero FlushGpu wait leaves other GPU stalls possible.

The runtime controls share the same instrumented worker binary. `legacy` restores a zero interpreter mask and scalar multiply-add. `zero-mask` retains the machine's probed multiply-add path. `scalar` retains the standalone interpreter policy. Every run reads back the requested control, the actual mask and the fused setting. On machines without verified fused rounding the scalar control already matches the default.

For a single-variable comparison set `BENCH_CONTROL` on the `emulatorjs-worker` guest trial. Leave it unset for the baseline. These experiments require a fresh `npm run build:guest-profile` and are absent from the ordinary player.

| Control | Effect |
| --- | --- |
| `early-resume` | After a stop, poll input and confirm that the CPU stopped, then restart it before dispatching video and audio. This overlaps output with the next field, as already happens when the guest keeps running. |
| `wake-slot` | Signal the waiting RetroArch worker when the guest frees a slot in the two-field queue. The wait still times out after 1 ms to service host jobs and Emscripten proxies. |
| `regshape-x64` | Set the pinned JIT's x64 register strategy bit (28). Keep the existing interpreter policy and arithmetic mode. |
| `replay-4` | Apply the pinned GPU decoder's 4 ms soft budget to a Playwright copy of the staged replay worker. Read `gpu.replay` at the edges of the browser profile, including warmup. |

The two scheduling controls retain the limit of one guest field per `retro_run`. Guest playback overrides controller input and skips canvas and audio coverage checks. Qualify those paths separately before promoting a control to the player.

The GPU budget changes how the decoder scans for complete render passes. `deadlines` counts budget deadlines reached, `yields` counts voluntary yields and `overruns` counts work that ran past the deadline without a safe place to yield. Timing differences can also come from scanning or clock reads. This control operates independently of the FIFO idle settings.

<details>
<summary>Compare guest recordings across CPU limits</summary>

For separate Linux runs with different CPU limits, compare all four records for **one** checkpoint together. Select logical CPUs on distinct physical cores as described [above](#profiling-direct-webgpu). After building and verifying both packages, run the driver directly for JSON-only output.

```sh
unset BENCH_SECONDS BENCH_SEGMENTS BENCH_CONTROL VERBOSE
export BENCH_PROFILE=guest BENCH_HOLD_A=1
mkdir -p test-results
node test/benchmark.mjs emulatorjs-worker webgpu > test-results/all.jsonl &&
taskset -c 2,3 node test/benchmark.mjs webgpu emulatorjs-worker > test-results/two.jsonl &&
node --input-type=module <<'JS'
import {readFileSync} from 'node:fs';
import {compareGuest} from './test/guest.mjs';
let first;
for (const limit of ['all', 'two']) {
  const records = readFileSync('test-results/' + limit + '.jsonl', 'utf8').trim().split('\n');
  if (records.length !== 2) throw Error('Incomplete benchmark');
  for (const record of records) {
    const {target, guest} = JSON.parse(record);
    if (first) compareGuest(first, guest);
    first ??= guest;
    console.log(limit, target, guest.slowFields, guest.fieldP99Ms);
  }
}
JS
```

</details>

### Comparing block dispatch

After the normal player builds, run the following with the same local disc and checkpoint as the [guest replay](#profiling-by-emulated-field). Choose two CPUs on different physical cores. Repeat the timed pair in reverse order and without `taskset` for comparison.

```sh
npm run build:guest-dispatch
npm run check:upgrade
unset BENCH_CPU BENCH_TRACE BENCH_CONTROL BENCH_SEGMENTS BENCH_SECONDS
export BENCH_PROFILE=guest BENCH_HOLD_A=1
BENCH_CONTROL=count-transitions taskset -c 2,3 npm run bench:gamecube -- emulatorjs-worker
BENCH_TRACE=1 taskset -c 2,3 npm run bench:gamecube -- emulatorjs-worker
BENCH_TRACE=1 BENCH_CONTROL=direct-block taskset -c 2,3 npm run bench:gamecube -- emulatorjs-worker
```

The [optional build](test/targets.cmake) includes the normal guest profiles and two extra linked cores. The benchmark verifies the selected archive, its own symbol map when sampling, and the compiled `guest.dispatch` mode. A later `build:guest-profile` replaces the manifest and makes the extra cores unavailable. Neither control changes the production build.

| Mode | Control | What runs |
| ---: | --- | --- |
| 0 | unset | The pinned dispatcher calls `RunWasmBlock` through the generic callback path. |
| 1 | `direct-block` | The fork’s `DOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH` switch adds a specific callback arm and requests inlining. The generated function still runs through its table handle. The block linking, state checks and guest clock rules stay in place. |
| 2 | `count-transitions` | The normal dispatcher records transition counts on the guest CPU. Use this separate run for counts only. |

The [transition probe](test/guest-dispatch.h) reports `guest.transitions` and `guest.periods[].transitions` after warmup. `entries` counts successful starts of dispatch chains. When Dolphin attempts another block in the same call, `linked` counts static target hits, `fallback` counts successful cache lookups and `misses` counts unsuccessful lookups that end the chain. These totals include interpreted blocks. They exclude transitions that return to the outer execution loop.

`pairs` counts a subset of successful transitions where a compiled callback finished the previous block and the next block immediately starts with a compiled callback. The probe records no addresses or block identities. `guest.blocks` counts all compiled callback invocations, including partial blocks. A pair can use either a static link or a fallback lookup.

### Tracing slow guest fields

Rebuild the [guest profiles](#profiling-by-emulated-field) before tracing. Start with an ordinary replay of the same checkpoint to check the effect of tracing. On Linux, choose two logical CPUs on different physical cores and repeat without `taskset` for the unrestricted comparison.

```sh
unset BENCH_CPU BENCH_TRACE BENCH_CONTROL BENCH_SEGMENTS BENCH_SECONDS
export BENCH_PROFILE=guest BENCH_HOLD_A=1
taskset -c 2,3 npm run bench:gamecube -- emulatorjs-worker
BENCH_TRACE=1 taskset -c 2,3 npm run bench:gamecube -- emulatorjs-worker webgpu
```

The [trace reader](test/guest-trace.mjs) needs Chromium User Timing events with per-thread CPU timestamps. Only the [test binaries](test/guest-trace.h) emit the markers. The linked adapter records when it requests a stop after a field and when RetroArch is about to resume the guest. Both players mark the same 1,441 guest boundaries, including the start of the first measured field. The reader matches marks by index, verifies the thread identities and rejects missing or duplicate marks, data loss and invalid clocks. It discards the events after computing aggregate timings.

Use `guest.thread.all` for the whole recording and `guest.thread.slow` for fields over the existing guest threshold. Each of the six `guest.thread.periods` reports the same two summaries for the corresponding 240 fields in `guest.periods`. The driver splits the trace after playback.

The whole recording also includes `slowResumed` for slow intervals starting at a stop and `slowContinuous` for the rest. Standalone has no RetroArch stops. A continuous interval can still include other waits.

| Metric | Interpretation |
| --- | --- |
| `wallMs` | Elapsed time between guest thread marks. The native guest clock determines which intervals are slow. |
| `cpuMs` | CPU time on the guest thread alone. This includes emulator and profiling work. |
| `offCpuMs` | Wall time minus guest CPU time. Blocking and scheduler delays can both contribute. |
| `beforeResumeMs` | Time from a stopped field boundary to the host's next resume request. Work on the guest thread can overlap this span. |
| `restart.totalMs` | Time from RetroArch requesting a resume to the guest entering `CachedInterpreter::Run`, summed over restarted fields. Includes state changes, wakeup and scheduling. |
| `restart.p50Ms`, `p95Ms`, `maxMs` | Distribution of those delays among restarts only. The entire `restart` object is null if there were none. |
| `restart.afterEntryWallMs`, `afterEntryCpuMs` | Wall time and guest thread CPU time from interpreter entry through the next field boundary, summed over restarted fields. |
| `outsideResumeMinMs` | Lower bound on off-CPU time outside that span. For each field, subtract guest CPU time and time before the resume request from wall time, then keep positive differences. |
| `guest.thread.maxSkewMs` | Largest absolute difference between native elapsed time and trace elapsed time at a field boundary, relative to the first boundary. |

The trace cannot distinguish a thread waiting to be scheduled from one waiting on a lock. Time before a resume includes the effects of normal pacing. It cannot be treated as time a different scheduling policy would recover.

### Sampling CPU time inside Dolphin

For the direct browser host, follow the [picture trace instructions](test/desktop/README.md#trace-repeated-pictures).
The commands below cover the two other browser players.

Use the [guest build](#profiling-by-emulated-field) and the same local disc and checkpoint for both commands. Rebuild older guest packages to include the digests of both symbol maps. Keep the trace-only run as a control and repeat in reverse order.

```sh
unset BENCH_CPU BENCH_CONTROL BENCH_SEGMENTS BENCH_SECONDS
export BENCH_PROFILE=guest BENCH_HOLD_A=1 BENCH_TRACE=1
taskset -c 2,3 npm run bench:gamecube -- emulatorjs-worker
BENCH_CPU=1 taskset -c 2,3 npm run bench:gamecube -- emulatorjs-worker
```

To measure standalone WebGPU without a speed cap, keep the same exports and run the following commands without CPU affinity restrictions.

```sh
BENCH_CONTROL=unlimited npm run bench:gamecube -- webgpu
BENCH_CONTROL=unlimited BENCH_CPU=1 npm run bench:gamecube -- webgpu
```

For standalone experiments, build the corresponding package before setting `BENCH_VARIANT` on either command. The [desktop runner](test/desktop/README.md) covers combined builds and matched native comparisons.

| `BENCH_VARIANT` | Build command | Change from baseline |
| --- | --- | --- |
| `fast` | `npm run build:guest-fast` | Direct block exit |
| `swap` | `npm run build:guest-codegen` | Rotate-based byte swap |
| `fp` | `npm run build:guest-codegen` | Direct calls to three FP handlers |
| `guard` | `npm run build:guest-guard` | Evaluate extra FP conditions eagerly |
| `fallback` | `npm run build:guest-guard` | Evaluate the same conditions only after the original check fails |

The [worker selector](test/guest-worker.mjs) uses Chromium’s DevTools Protocol to sample the local player’s Emscripten pthreads for 400 ms before restore. It checks the browser context and the standalone script URL or linked player's blob origin. Exactly one worker must show `CachedInterpreter::Run` with child `ExecuteOneBlock` in the same WebAssembly module. Only that worker is sampled during replay, at a requested interval of 1 ms. The [reader](test/guest-cpu.mjs) checks that the same script owns the loop during replay because generated modules can reuse core function indices. The linker map stays on the test host and the report contains no raw stacks.

Each nonempty [thread summary](#tracing-slow-guest-fields) gains a `cpuProfile`. The reader aligns V8 sample times with field marks on Chromium’s monotonic wall clock. It excludes warmup, forced `mark` samples and samples before interpreter re-entry. A sample on a field boundary belongs to the following field.

- `beforeEntryCpuMs` measures guest thread CPU from a stop boundary to interpreter entry. Continuous fields contribute zero here.
- `estimatedMs` divides each field’s remaining measured guest CPU time in proportion to its active samples. Add these estimates and `beforeEntryCpuMs` to recover the summary’s `cpuMs`.
- `samples` counts retained samples. Fields with none increment `unsampledFields` and assign their remaining CPU to `unknown`. Unresolved stacks also contribute to `unknown`.
- `generated` ranks anonymous Wasm functions by script and function index. `fragments` ranks named region bodies by script and function name. Only counts and cumulative estimated CPU times leave the sampler. Multiple guest addresses can share one function.
- `fpEntryMs` and `fpLeafMs` each partition `estimatedMs.floatingPoint`. The former groups by the first recognized helper on a stack. The latter reports where the sample landed. Adding the two would count the same CPU time twice.

The first enclosing cache lookup, JIT, timing or selected floating-point helper includes its callees. Otherwise the leaf determines the group. In separate Wasm modules under the guest loop, `estimatedMs.generated` covers unnamed functions, `fragment` covers named region bodies and `regionControl` covers their dispatch, inner and exit functions. `chain` counts selected core helpers for region transfers. `dispatch` and `runner` cover the dispatcher and block runner themselves, including inlined work. `interpreter` and `memory` count selected helper functions. Other recognized core leaves go to `other`. Inlined operations cannot be isolated. Sampling can change execution and wall-clock samples can overrepresent blocked work. Use these shares to choose experiments. They cannot predict speedups.

## Reading the results

The [canvas sampler](test/measure-canvas.mjs) compares consecutive 96 × 72 images. A change requires at least eight pixels with a summed absolute RGB difference above six. A camera cut, character movement and a menu animation can all count. The sampler reports changes per wall second, the 95th percentile interval between changes, video callbacks per second and missed callbacks. Sampling can itself add load or miss brief changes. The guest speed is elapsed GameCube ticks at 486 MHz divided by elapsed wall time. The test requires a running audio context. It does not grade audio quality or visual accuracy.

## Disc memory

The local EmulatorJS loader previously kept its downloaded bytes and allocated another full copy when writing to MEMFS. The [staged frontend](scripts/stage-emulatorjs.mjs) allows MEMFS to own the original typed array for a local Dolphin blob with caching disabled. Cached downloads and extracted files keep their existing behavior.

In a separate test with the 150 MiB RVZ, three launches before and three after the change showed a drop in Chromium's main page backing storage at startup from 316 MiB to 166 MiB. Median filesystem write time fell from 25.25 ms to 0.11 ms. The [write observer](test/observe-disc.mjs) compares the actual buffers, offsets and lengths. The driver reads `Runtime.getHeapUsage` before checkpoint import. This metric excludes much of the browser's memory use, including GPU resources. The module still reserves 1.5 GiB of WASM linear memory, and the player still needs one complete disc buffer. Full-size images and network delivery need separate qualification.
