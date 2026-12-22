# First ROMD qualification

These are local development observations from December 20–21, 2026.
Production stays on the approved package. The timed matrix used one privately
verified GameCube disc, a fresh test profile per suite, Chromium
145.0.7632.6 in Linux hardware mode, a 1280 × 720 viewport, Ryzen 9
9900X and RTX 5080. The [workflow](README.md) gives the commands and the
[hardware notes](hardware/README.md) define the synthetic workload.

## What the short matrix established

All six release launches restored the same slot in separate Chromium
processes. Each row measures 20 seconds after a 2.5-second settling
window. The nominal 60 Hz guest output here is specific to this fixture.
Fresh pictures measure worker submissions. Neither rAF nor a worker
submission establishes a physical display update. Audio gaps are
milliseconds of uncovered scheduling time.

| Physical cores | Target % | Measured before / after % | Ready s | Guest speed % | Fresh Hz | Fresh P99 ms | Repeats | Dropped | Audio gap ms |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 4 | 100 | 100.0 / 100.0 | 10.3 | 94.6 | 53.5 | 33.5 | 45 | 5 | 913.8 |
| 4 | 80 | 77.3 / 75.3 | 13.1 | 97.6 | 51.2 | 50.0 | 135 | 4 | 357.4 |
| 4 | 65 | 68.7 / 66.2 | 15.0 | 99.6 | 45.8 | 66.6 | 257 | 4 | 42.1 |
| 4 | 50 | 49.6 / 49.6 | 24.1 | 99.5 | 35.3 | 83.4 | 431 | 20 | 87.9 |
| 2 | 65 | **56.8 / 56.1** | 22.5 | 98.2 | 25.4 | 150.1 | 575 | 23 | 226.5 |
| 2 | 50 | 50.0 / 49.6 | 27.5 | 98.0 | 23.2 | 133.3 | 584 | 23 | 267.4 |

The first two-core 65% run missed calibration. After bracketing the duty
cycle, a fresh suite still measured 60.3 / 57.1%. The controller then
changed to median-of-three trial readings on this profile. Preserve
both misses. A fresh run measured **61.1 / 61.0%**, inside the
predeclared ±5 percentage points. It produced 98.8% guest speed,
29.0 fresh Hz, a 100.1 ms fresh P99 and 169 ms uncovered. A new suite
creates its own checkpoint. This repeat is a calibration check and
cannot replace a member of the original matrix.

The busiest stress case advanced about 59 XFB outputs per second but
reported only 23 new worker pictures per second. All rows changed in at
least 17 of 19 sampled canvas comparisons. The large number of repeats
with a comparatively small drop counter merits instrumenting the new
picture decision and presentation queue separately. These data alone
cannot assign the loss to the CPU, renderer, queue or game logic.
Setting a single guest-speed cutoff would miss this failure mode.

Cold launches were ordered by profile, with shared browser storage.
Steering was wall-timed. Guest execution and chain counts varied markedly
even with the common save. For instance, the first and fourth rows saw
about 8.30 and 5.11 million chain events respectively. The large reference
audio gap cannot establish a hardware ordering or a release regression.
Startup uncovered time after first output ranged from 0.61 to 3.52 seconds.
Repeat with warm and cold shader caches, fixed guest-timed transitions
and real client displays before choosing support thresholds.

## Compiler decision

The controls share the local 4.2.3-12 core. The experimental optimizer
runs the guards, registers, branches, repeat and tables passes through a
single Rust worker. It consumes C++ fragments. The shipping player has
a distinct 4.2.3-5 link and is excluded from the performance pair.

| Arm | Manifest SHA-256 prefix | Preparation ms | CPU ms / guest s | Guest speed % | Region code MB |
| --- | --- | ---: | ---: | ---: | ---: |
| C++ | `770f159a611c` | 6,025 | 145.07 | 99.73 | 143.34 |
| Rust | `c54d3440f581` | 8,164 | 145.28 | 100.01 | 139.38 |
| Rust | `c54d3440f581` | 8,296 | 143.86 | 99.93 | 139.38 |
| C++ | `770f159a611c` | 4,948 | 147.24 | 99.34 | 143.34 |

Each process primed the same slot for 20 seconds and restored again
before a 20-second playback window with A held. The profiler used for
thread identification was off during playback. The C++-first pair cost
0.15% more with Rust. The Rust-first pair cost 2.30% less with Rust.
Both passed affinity, calibration, quota and activity checks. These two
orders provide insufficient evidence for a CPU gain. The code reduction
is about 3.97 MB of region Wasm. Browser machine-code size and retained
memory do not follow directly from that number. Preparation increased
by 2.14 and 3.35 seconds.

Keep the five passes as an experimental control. The stronger engineering
lead is the [three-function experiment](../../compiler/transfer-sites.md#three-functions-in-e).
Its 11.62% scene E saving included a 9.03% placement gain with C++ and
another 2.85% from a guarded path in the parent against matched placement.
The extra deferred stores did not pay. First reproduce that placement via
the optimizer's in-memory group plan before module key construction.
The regular link lacks the analysis packet required to prove direct
caller ownership and exit safety. A separate development build needs
a bounded versioned interface to the final analysis, with range validation
and ownership checks before assembly. Reuse that link in all controls.
A profiling worker must never replace a release worker. The earlier
five-scene native comparison remains separate. This portal run establishes
no new native ratio.

A separate smoke screen validated the local E parent recipe, then
compared its three primary addresses and ordered entry lists with all
17,436 submitted fragments. **None of the three primary entries was
present** in this title's initial preparation. This does not rule out
later dynamic execution. The measured startup and playback comparisons
cannot qualify that scene E path. For the next region study, use an
authorized fixture with proven coverage or collect a new CPU-weighted
transfer census for this game. Group only complete owners before
`regionModuleKey`, then check `claimEntries` and count actual transfers
in a separate diagnostic. Keep original and grouped C++ controls.

## What changed for players

A second balanced suite restored one new slot without the performance
warmup. It enabled presentation diagnostics, canvas sampling and audio
observation during separate 20-second windows. All four runs observed
19 changes in 20 canvas samples, a running audio context with positive
gain after restore, and the same 1.50 GiB Wasm capacity. The ending JS
heap estimate was 459–462 MB. Neither measure includes all retained GPU,
browser or compiled code memory.

| Build | Prep s | Post-first-picture uncovered ms | First 2.5 s after load, ms uncovered | Play ms uncovered | Fresh Hz | Fresh P99 / P99.9 ms | Drops |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| C++ | 4.93 | 703 | 3.92 | 29.10 | 55.52 | 34.63 / 267.34 | 9 |
| Rust | 8.20 | 2,894 | 0 | 4.35 | 55.73 | 47.53 / 133.44 | 9 |
| Rust | 8.22 | 2,875 | 0 | 16.25 | 55.47 | 39.86 / 233.90 | 10 |
| C++ | 5.03 | 735 | 3.92 | 4.50 | 55.36 | 49.97 / 181.39 | 7 |

One complete Rust hole measured 4.3537 ms. The other Rust run had no
such hole, and the close C++ hole measured 4.4989 ms. Short runs cannot
attribute rare events to either backend. Preparation is the reproducible
regression. Running the batch and assembly synchronously in the player
can obstruct scheduling. The next experiment moves those same transforms and the
assembler to a dedicated module worker.

The release created a slot that the local Rust player loaded twice.
Save & quit and Resume also worked. Paused-state and muted acknowledgements
were verified independently of output continuity. An earlier attempt at
a save while the Rust plan was incomplete failed. Successful saves after
readiness do not rule out a launch-time race. In a later worker smoke
test, an immediate second-slot save on Resume observed active preparation
both before the click and after the confirmation. Restoring that slot
after readiness passed both paused and silent checks. That run also
recompiled all submitted groups for byte comparison. Its timing differs
from an ordinary launch and one success leaves the earlier failure open.

A separate keyboard probe
verified all six trusted press, steering, centering and release transitions
against fresh guest SI snapshots. One C++ setup had a median 16.6 ms
event-to-observation interval, including Playwright, field synchronization
and XFB sampling. External input devices, display and speaker output were
not measured.

## Moving the same Rust work off the player thread

The post-first-picture result led to an opt-in worker for the five
Rust passes and Wasm assembly. It keeps translation, entry ownership,
installation, invalidation and guest memory with the original player.
Groups cross this boundary by copy. A single reply transfers only its
assembled module and accounting. Snapshot `77bca80b36ec` and inline
control `c54d3440f581` use the same Rust binary `5ded86e9d28b` and
the same linked core. The release is unchanged.

The smoke test replayed each submitted request using the inline
assembler in the player. All **143 modules, 139,375,112 bytes** matched
on first launch, and the check passed again on Resume. The live check
starts at the projected request. Separate two-layout tests exercise the
projection, entry ownership, relocation records and result counters.
This establishes byte equivalence for these inputs. The interpreter
oracles remain the architectural checks.

In the first compatibility suite all four launches compiled 143 groups,
changing 16,132 of 17,436 fragments. Each launch restored the same slot
and ran for 20 seconds. Startup begins at first output and ends when
the compiled plan is ready with an active chain. Its duration can differ
from the optimizer's internal preparation timer.

| Placement | Prep s | Startup speed % | Startup fresh Hz | Startup uncovered ms | Play uncovered ms | Play max rAF / fresh interval ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Inline | 8.25 | 44.7 | 21.7 | 2,990 | 87 | 108 / 283 |
| Worker | 8.55 | 97.2 | 50.8 | 106 | 249 | 202 / 431 |
| Worker | 8.51 | 96.6 | 48.9 | 149 | 277 | 217 / 376 |
| Inline | 9.14 | 49.4 | 25.8 | 3,004 | 33 | 85 / 301 |

Both orders reduced uncovered startup audio by at least 95%. Preparation
time moved in opposite directions. First-restore gaps were 0–3.92 ms.
During play the worker runs had single scheduled gaps of 239 and
271 ms. Both were longer than either inline run, even though the assembly
worker had already terminated. The ending JS heap estimate was about 476
MB in both worker runs and 462–463 MB inline. Browser heap timing, shader
work and differences in the execution path are possible contributors.

A fresh uninstrumented performance suite used the same two snapshots.
With the inline arm first the worker used 141.47 vs 147.22 ms of thread
CPU per guest second (−3.91%). With the worker first it used 143.66 vs
142.31 ms (+0.95%). All four ran at approximately 100% guest speed.
The optimizer counted 143 compiled and installed modules in each arm.
The worker additionally acknowledged all 143 replies. Shared compiler
counters and code sizes were identical. Neither order establishes a
repeatable reduction in gameplay CPU.

### Separating instrumentation from gameplay

A second compatibility suite tracked page tasks and the duration of
each canvas read. Both inline runs recorded 41 long tasks during
startup, with roughly 2.9 seconds of uncovered audio. Both worker
runs recorded one such task, with 204 and 169 ms uncovered. Playback
uncovered time in launch order was **207, 6, 49, 51 ms**. The earlier
ordering of the gameplay gaps did not reproduce. One inline canvas
sample itself took 190 ms in a window with a 190 ms page task and
a 193 ms scheduled audio gap. These timings motivated varying the
readback in the next suite.

The follow-up used `compatibility assembly 20 reference --compare-motion`.
All eight launches used one checkpoint. Both sampling modes appeared
twice per build, with reversed order in the second half. Each row below
is a pair of individual measurements, in launch order within that cell.

| Assembly | Canvas sampling | Startup uncovered ms | Play uncovered ms | Longest read ms | Longest fresh interval ms |
| --- | --- | ---: | ---: | ---: | ---: |
| Inline | On | 2,858 / 2,873 | 126 / 82 | 147 / 63 | 369 / 299 |
| Inline | Off | 2,843 / 2,848 | 97 / 79 | — | 315 / 333 |
| Worker | On | 187 / 138 | 108 / 57 | 58 / 75 | 302 / 337 |
| Worker | Off | 190 / 204 | 14 / 22 | — | 286 / 284 |

Sampling can hold up the player thread. Use `--no-motion` to measure
audio and page timing separately from visible motion. Long fresh-picture
intervals survived both build choices and occurred without readback.
Their endpoints clustered around 18 seconds into play. Check for game
transitions, reused guest pictures and shader or queue stalls at this
point with guest-timed inputs. The data do not identify the layer
responsible. The initial matrix and 15-minute session included sampling.
Their worst stalls need this qualification.

**Keep worker assembly as a development option.** It consistently
preserved more startup progress and audio coverage. It did not reliably
shorten preparation. Playback performance needs its own evidence.
The existing inline and C++ controls remain available.

## Fifteen minutes on the release

A separate suite restored a fresh slot, then ran fifteen measured
60-second windows with A held and alternating steering. All windows
passed the visibility and guest progress checks. Reference calibration
measured 100.0% before and 100.1% after with no aggregate quota observed.

- The guest advanced at **99.87%** across the measured windows.
  Emulation-thread time was 336.32 ms per guest second on this scripted
  path. This diagnostic workload differs from the performance pair.
- Workers submitted 52,668 new pictures, with 1,053 repeats and 32 drops.
  Per-minute rates ranged from 57.10 to 59.17 fresh Hz. The worst
  per-minute P99 was 33.36 ms and the worst P99.9 was 77.93 ms.
  One interval reached **684 ms** in the first minute, with another
  reaching 350 ms later. All 885 within-window one-second canvas
  comparisons changed. Sampling motion that slowly can miss real stalls.
- Scheduled audio had 733.5, 119.8 and 25.3 ms uncovered in minutes
  1, 2 and 6. The other minutes had none. The longest gap was 139.8 ms.
  No complete gap was in the 4.30–4.40 ms band. Window boundaries and
  the first restore are outside this tally.
- Wasm capacity stayed at 1.50 GiB. End-of-minute JS heap estimates
  ranged from 459 to 483 MB and finished close to the first sample.
  This does not establish a bound on process or GPU memory.

This is a motion and stability check on one fixture. It cannot prove
varied gameplay, cause of stalls, physical output quality or longer-term
stability. Record guest-timed scene transitions and correlate shader,
worker and queue events with the long intervals next.

## Thirty minutes on the release

A fresh ROMD suite created a private slot and restored it in another
browser process on the approved 4.2.3-5 bytes served by development
Vite. The reference calibration read 99.9% and 100.0% with no aggregate
quota. Launch took 5.80 s, region readiness 10.33 s from launch and
restore 1.19 s. The player acknowledged the restore paused and silent,
with matching epochs. All 30 measured windows stayed visible and active
for at least 60 s. The guest advanced 1,799.20 s in 1,800.10 s of
fenced wall time. The thread used 250.08 ms per guest second. The slot
and guest route differ from the earlier suite, so these clocks cannot
measure a performance change.

| Minutes | Speed | XFB/s | Fresh/s | Worst P99 / P99.9 ms | Longest fresh gap ms | Changed pairs | Uncovered audio ms | Mean end JS MB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| All | 99.95% | 59.91 | 58.22 | 33.38 / 89.25 | 703.55 | 1,598/1,770 | 636.73 | 472.3 |
| First five | 99.76% | 59.80 | 57.84 | 33.38 / 89.25 | 703.55 | 295/295 | 533.41 | 466.6 |
| Last five | 99.95% | 59.91 | 58.22 | 33.36 / 49.95 | 150.28 | 177/295 | 103.33 | 474.7 |

The [offline report](README.md#compare-the-beginning-and-end-of-an-endurance-run)
uses the worst individual minute for each percentile. The worker reported
104,806 new pictures, 2,596 repeats and 31 queue drops. Across measured
intervals, 74 fresh gaps exceeded 50 ms. The first minute had the
longest gap and lowest guest speed (98.84%). End-of-minute JS heap
estimates ranged from 459 to 489 MB and finished at 477 MB. Wasm
capacity held at 1.50 GiB. These samples cannot bound browser or GPU
retention.

### When the canvas stopped changing

**Full speed and new worker pictures failed to establish visible motion.**
The first 24 minutes each had 59 changes in 59 one-second comparisons.
The observer then recorded 54.78 s without a detected change in minute
25 and 59.86 s in each of the next two minutes. Every comparison changed
again in minutes 28–30. No read failed or returned a transparent image.
The observer resets each minute, so the exact duration across resets
is unknown.

| Minute | Changed pairs | Guest XFBs | New submissions | Queue drops | Millions of chains between window ends | DOM down/up | Guest pad differed at fences |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 24 | 59/59 | 3,596 | 3,500 | 0 | 53.77 | 31/31 | No |
| 25 | 5/59 | 3,596 | 3,514 | 0 | 20.92 | 31/31 | Yes |
| 26 | 0/59 | 3,597 | 3,523 | 0 | 19.43 | 31/31 | No |
| 27 | 0/59 | 3,597 | 3,527 | 0 | 19.89 | 31/31 | Yes |
| 28 | 59/59 | 3,592 | 3,500 | 4 | 96.33 | 32/32 | Yes |

In minutes 26 and 27 the animation clock stayed near 60 Hz, the longest
fresh submission interval was 50.03 ms and scheduled audio had no gaps.
The changing chain rate suggests a different guest workload. Adjacent
end readings also cover the brief gaps between observations. A pad
change at the fences in minute 27 establishes a different sampled state
without demonstrating the guest response to every command.

Neither a guest halt nor sustained queue starvation explains these
counts. The script could have reached a still game screen. Repeated
pixel content upstream, a stale canvas or motion below the 80 × 60
sampling threshold remain possible. A new submission tag cannot show
which pixels reached the display. Before extending the run, verify a
guest-timed sequence through the transition and compare changes at the
renderer output and player canvas. Keep only counts and timing. This
session does **not** qualify 30 minutes of continuous active gameplay.

### Audio and recovery

Boot and first restore had 628.10 and 14.88 ms of uncovered audio
schedule separately. During play, only minutes 1, 4, 28 and 30 had
uncovered time (527.75, 5.66, 56.16 and 47.17 ms). None of 16 complete
interior gaps fell in the 4.30 to under 4.40 ms band. For the largest
interior gap in each affected minute, prior coverage had already ended
when scheduling the next buffer. The worst gap was 239.82 ms in minute
1. In minute 28 the largest gap ended 619 ms into the audio window and
the longest fresh interval ended 615 ms into the observation. These
clocks have separate origins. The proximity warrants tracing the
transition, without assigning a common cause or claiming speaker output.

## Time to try an edit

Three isolated worker edits that forced a different Wasm digest took
343, 333 and 348 ms including incremental Cargo, checks and snapshot
publication. A fresh Rust target plus packaging took 1.74 s. The prior
regular player Ninja link took 57.4 s alone. That historical task is
different and cannot justify a measured end-to-end speedup factor. The
old release flow did not have an independent Rust slot.

On a disposable copy of the verified pair, five warm Vite server
restarts in the same process took a median 22 ms through HTML generation.
Six alternating lab selections through HTML generation took about 29 ms
via the Node API and 56 ms via the Node CLI. This test used Vite middleware
without dependency discovery or file watching. Activation alone gained
no time. The saving comes from avoiding core and frontend rebuilds and
keeping the application running. The automated player still spent roughly
5.6–5.8 seconds reaching first output with sign-in and verification, plus
preparation and about 1.1–1.2 seconds for a slot restore on this fixture.

### Guarded dispatch package

The [inline dispatch comparison](README.md#compare-guarded-dispatch)
reused the existing linked core and the exact worker in the composition
audit. Publishing the two development snapshots from cached artifacts
took 439 ms once. The emitter hash matched both snapshots and the runner
recovered 26 predictions for the available title. Eight local selections
through the ROMD Node API took 17–31 ms each, median 21.5 ms, including
the check against the pinned pair. The dedicated lab returned to release.
These timings exclude compilation, document loading, login, preparation,
restore and gameplay.

An existing live session owned the intended checkout. The second
launcher refused to take it over. No mounted player comparison is
available for this optimization. Keep the [engineering data](../../compiler/dispatch-exit.md)
separate from player evidence, including the observed audio gaps.

The Rust table pass now filters impossible and unprofitable dispatcher
heads before decoding the full body. Successful edits still validate
the complete suffix. The two interpreter oracles passed. Separate synthetic
batch tests compared the new `5ded86e9d28b` worker against `5153a214073d`
for byte, metadata, counter and probe equality. A small synthetic check
on one core exercised the five- and six-label sparse test heads with
512 repeated arithmetic sequences. For 850 batches per arm after 100
warmups, the five-label refusal took 85.0 and 71.1 µs before versus 65.4
and 58.6 µs after. Six-label successes took 79.1 and 77.0 µs before
versus 76.6 and 76.3 µs after. These microtimings do not estimate total
startup time or establish a playback improvement.

## Profile-directed placement

A [separate engineering study](../../compiler/placement.md#matched-gameplay)
measured the effect of a Rust placement policy with C++ translation
unchanged. The first title's regular linked core reproduced all 149,759
entries and both engineering queues in ROMD. The original and weighted
layouts have 143 and 151 modules respectively. Their Wasm code sizes
are 143,340,684 and 143,323,064 bytes. The [link check](../../compiler/placement.md#matching-the-application-link)
explains the three rejected pre-timing attempts and the subsequent
coefficient verification. The approved release and earlier lab remain
separate. Publishing the placement package with cached Cargo outputs
took 0.46 s locally. This excludes core compilation and game startup.

One fresh private checkpoint, a 20-second warmup, a second restore and
20 seconds holding A supplied the four reference trials. All used
the same development manifest, valid CPU isolation and calibration,
an active audio context with positive gain after restore, and no
playback observers. The profile-guided layout was the only intervention.

| Order | Layout | Ready s | Prepare ms | CPU ms / guest s | Speed % | Chained events |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | Original | 12.83 | 7,113 | 153.90 | 100.01 | 13,626,606 |
| 2 | Weighted | 12.95 | 7,142 | 157.28 | 100.01 | 13,732,276 |
| 3 | Weighted | 12.87 | 7,093 | 146.34 | 99.92 | 11,059,254 |
| 4 | Original | 12.91 | 7,119 | 146.66 | 99.76 | 12,950,937 |

The weighted layout used 2.20% more CPU in the first pair and 0.22%
less in the second, or **0.99% more** on average. The two controls
differed by 4.71%. This is inconclusive. The same placement in the
engineering replay of A saved 2.08% at about 518 ms of control CPU
per guest second. The portal checkpoint used much less CPU and its
chaining counts varied. An identical queue cannot establish which
edges executed. Do not transfer the engineering ratio to the portal
or use this result to claim a speedup on lower-end hardware.

### Presentation and audio after placement

Two compatibility suites used one fresh private checkpoint per profile.
Each trial used diagnostic presentation messages, audio observation and
one-second canvas samples during 20 seconds of scripted steering. Compare
layouts within one suite. Each row passed the hardware checks. On four
physical cores the measured serial worker throughput was 99.9–100.1%
at reference and 49.6–50.0% under contention. The profiles simulate
contention on the same host. No additional physical client was tested.

| Profile | Layout | Speed % | New submissions | Fresh Hz | Fresh P99 / P99.9 ms | Repeats | Drops | Restore / play audio gap ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Reference | Original | 98.81 | 1,108 | 55.4 | 34.0 / 231.4 | 54 | 11 | 0 / 114.7 |
| Reference | Weighted | 99.67 | 1,119 | 55.9 | 49.7 / 195.7 | 61 | 7 | 0 / 27.9 |
| Reference | Weighted | 99.34 | 1,112 | 55.6 | 34.4 / 250.2 | 56 | 9 | 3.9 / 43.4 |
| Reference | Original | 99.66 | 1,121 | 56.0 | 34.3 / 249.1 | 52 | 13 | 0 / 22.1 |
| 50% | Original | 99.89 | 695 | 34.7 | 100.0 / 183.4 | 445 | 29 | 0 / 7.6 |
| 50% | Weighted | 99.82 | 705 | 35.2 | 100.1 / 150.1 | 427 | 25 | 0 / 16.8 |
| 50% | Weighted | 99.58 | 669 | 33.4 | 100.1 / 150.0 | 436 | 29 | 105.0 / 57.1 |
| 50% | Original | 99.80 | 694 | 34.7 | 100.0 / 216.7 | 426 | 28 | 39.8 / 37.4 |

All eight launches changed on each of 19 canvas comparisons and had
a running audio context with positive gain after restore. That sparse
sampling misses short freezes. At half throughput, 1,194–1,198 XFB
outputs yielded only 669–705 fresh worker submissions. Page animation
callback P99 was 19.1–19.4 ms, well below the 100 ms fresh submission
P99. Fewer new pictures and many repeats persisted in both launch orders.
Instrument the choice to generate or reuse a picture, the worker queue
and GPU completion separately. The counters do not establish which stage
caused the misses or what the monitor displayed.

Weighted placement had fewer drops but more repeats at reference. Its
50% profile had more uncovered play time in both comparisons and one
105 ms restore gap. Keep the adverse audio signal and repeat before
attributing it to the layout. None of the 19 complete interior gameplay
holes across these eight trials fell in the 4.30 to under 4.40 ms band.
This does not resolve the earlier observations. After first output, the
startup schedule was uncovered for 2.11–2.15 s at reference and
7.15–7.59 s at half throughput. Diagnostic hashing runs during startup.
The measurements describe scheduled audio only.

Ready time rose from 12.86–12.99 s at reference to 28.65–30.47 s with
contention. Wasm capacity stayed at 1.50 GiB. Final JS heap estimates
were 476–477 MB at reference and 480 MB with contention. These measures
exclude much of the GPU and compiled code footprint. Chain counts and
guest work varied with the script. A lower CPU reading during the
diagnostic run does not establish improved throughput.

**Keep profile-guided grouping off by default.** It consistently saved
CPU on the five trained engineering scenes. This title at a different
checkpoint showed no dependable benefit for player CPU or presentation.
Preserve a grouped C++ control for direct Rust comparisons and measure
the hot edges reached by guest-timed input in the player. Track the
rate of new submissions and audio separately from emulator speed.

## Cumulative grouping and lowering in ROMD

The [fresh engineering comparison](../../compiler/composition.md)
found a median 5.24% paired CPU reduction for grouped modules with
five Rust passes. Will the combined candidate help at another checkpoint
of the same title as engineering scene A?

The [combined lab](README.md#compare-grouping-and-batch-lowering-together)
used the same C++ translation, locally linked core and private placement
profile in A and D. It changed eight groups with 114 moved members.
D lowered 16,132 of 17,436 claimed fragments and matched all five stage
receipts. Queue sizes were 144,227,456 and 140,244,264 bytes. The
post-lowering comparison verified 15 reciprocal and 652 reciprocal
square-root table sites as well as every other byte and relocation
in the unassembled bodies. The archived worker hash, original translation,
ownership and installed queue all matched the corresponding engineering
evidence. The approved release remained separate.

Each suite created its own private checkpoint with the baseline through
the normal portal. Four fresh launches in A, D, D, A order restored that
slot and played for 20 seconds each. A and D are the original and
cumulative arms. Compare rows only within a suite. Selection returned
to the approved release after each suite. Host, Chromium, WebGPU and
the reference CPU mask matched the [hardware setup](hardware/README.md).

### Performance without playback observers

Each arm primed one window and restored again before scoring. All four
loads advanced the applied checkpoint generation once. The guest clock
at load matched across launches. The generation and presentation epoch
held at both drains. The pre/post throughput checks were 99.9–100.0%.

| Order | A CPU ms/guest s | D CPU ms/guest s | D/A change | CPU messaging bounds | Guest overlap | Start / end offset ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A then D | 150.2 | 155.1 | +3.28% | +3.10 to +3.57% | 99.25% | +33.4 / +116.8 |
| D then A | 150.9 | 146.8 | −2.75% | −2.87 to −2.60% | 99.67% | 0 / +66.7 |

The mean paired change was **+0.26%**. CPU messaging bounds used
four scheduler-clock reads around the two field drains. This variation
alone cannot account for the sign reversal. The bounds exclude kernel
accounting granularity and run-to-run variation. Guest overlap is the
intersection divided by the span of the two intervals since load.
It cannot establish identical input polling or code paths. Output
counts ranged from 1,187 to 1,196 and chain counts from 9.80 to
10.93 million. The player control ran at about 150 ms per guest second
versus 517 in engineering scene A. Do not use the engineering native
denominator for these runs.

Baseline preparation took 7.08–7.17 seconds and D took 13.66–13.70.
Time from portal launch to readiness rose from 12.91–12.95 to
19.39–19.42 seconds. Launch to first output took 5.8–5.9 seconds in
both arms. The preparation penalty includes the independent output
proof and table scan used for comparison.

### Playback diagnostics

The reference and four-core budget runs below sampled the canvas once
a second. All eight observed 19 changes across 20 samples. The budget
profile delivered 49.5–50.1% of measured worker throughput on the
same CPU and GPU. This models contention on the selected physical cores.
It cannot predict performance on a specific laptop.

| Profile | Arm | Guest % | Fresh Hz | Fresh P99 / P99.9 ms | Repeat / drop | Restore / play audio gaps ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Reference | A | 98.5 | 55.9 | 33.6 / 283.6 | 50 / 7 | 0 / 166.5 |
| Reference | D | 99.6 | 55.7 | 48.9 / 224.0 | 58 / 6 | 0 / 37.6 |
| Reference | D | 99.3 | 56.0 | 50.0 / 169.8 | 56 / 6 | 3.9 / 37.6 |
| Reference | A | 99.4 | 56.4 | 33.7 / 150.1 | 53 / 5 | 3.9 / 14.4 |
| Budget | A | 99.9 | 35.3 | 100.0 / 133.3 | 430 / 27 | 50.6 / 39.0 |
| Budget | D | 99.7 | 34.4 | 100.0 / 133.3 | 433 / 24 | 17.8 / 20.2 |
| Budget | D | 99.8 | 35.2 | 100.0 / 117.0 | 433 / 17 | 21.8 / 34.0 |
| Budget | A | 100.0 | 33.9 | 100.0 / 166.6 | 447 / 26 | 0 / 1.5 |

At half throughput, guest progress stayed close to real time while
fresh worker submissions fell to roughly 35 Hz. Browser animation
callbacks still had P99 intervals of 18.8–19.5 ms. Measuring animation
callbacks alone would miss the problem. The shorter samples cannot
establish physical display continuity, speaker output or long-term
memory behavior. Wasm capacity held at 1.50 GiB. Final JS heap estimates
were about 477–480 MB for A and 482–484 MB for D.

Startup is the clearest regression. After first output, scheduled
audio was uncovered for 2.10–2.13 s in A and 6.96–6.98 s in D at
reference. The budget profile widened this to 7.32–7.42 s and
18.57–18.79 s. These are cumulative gaps. The longest startup main
thread task rose from 226 to 470–486 ms at reference, and from
464–475 to 976–1,003 ms under contention. Budget time to readiness
rose from 29.22–29.27 s to 40.71–41.19 s. The timing is consistent
with contention during inline work. The experiment cannot separate
batch execution from output verification or browser compilation.

With canvas sampling disabled, fresh P99 intervals were 35.4, 50.0,
45.8 and 50.0 ms in A, D, D, A order. The difference changed sign
on reversal. The first reference run had worse P99 in both D launches,
but the additional suite did not reproduce that pattern consistently.
Its independent checkpoint limits what we can infer about sampling
overhead. Startup audio remained uncovered for 1.98–2.12 s in A
and 6.93–6.97 s in D. Peak startup tasks again rose from 213–231 to
466–478 ms. Playback gaps were 73.9, 0, 95.5 and 0 ms in order.

Across all twelve diagnostic playback windows the observer recorded
19 complete interior schedule gaps. None fell in the 4.30 to under
4.40 ms band. This sample leaves the earlier 4.35 ms observations
unresolved. The largest measured reference playback gap was 161.1 ms
in A. There was no consistent ordering for gameplay gap time.

### Decision for the player

**Keep the cumulative candidate experimental.** Its engineering CPU
advantage did not hold reliably here. Startup became substantially
worse, especially under contention. Separate preparation verification
from the user-facing path and test off-thread lowering with the same
output evidence before considering a default. For constrained clients
trace new-picture production, worker delivery and GPU completion
separately. Guest speed is insufficient to qualify smoothness.

## Direct Rust compilation in the player

On December 21 the [direct compiler lab](README.md#compare-direct-powerpc-compilation)
ran the paired-single path through ROMD on the same development hardware.
This was the authorized title from scene A at a **different checkpoint**.
The [engineering run](../../compiler/paired-body.md#five-scene-execution-probes)
replaced eight bodies in A. This comparison changes only the verified
51-operation body. D and E's cross-function paths still require additional
analysis coverage and application fixtures.

### What changed

* A separate regular-frontend link added a bounded, versioned analysis
  trailer to successful translations after both source checks. At most
  one complete block and 256 guest instructions are eligible. A length
  of zero retains C++. The core exported no test functions. The regular
  JS, Wasm and archive remain separate. No player activation, media,
  authorization or save contract was changed in ROMD.
* The [44,615-byte module](../../compiler/paired-worker/src/exports.rs)
  scans the original Wasm shell and emits the guarded direct body. It
  shares the compiler's planner and emitter. Both documents build and
  verify the same draft. C++ discards it and Rust substitutes it after
  entry selection. The original fallback is retained. These startup
  differences exclude the cost of adding translation to an ordinary
  release.
* The separate core build and archive took 64.7 s using existing
  libraries. Incremental Cargo build and lab publication took 0.53 s
  with a newly compiled worker and 0.49 s with warm outputs. Both
  publications reused the linked core. Neither duration includes
  signing in or starting a game.
* The linked paired-single suite ran 96 cases in each FPRF mode.
  The player worker produced the same combined draft or refusal as
  the differential oracle. FPRF-on refuses this path. The
  [known control differences](../../compiler/paired-body.md) on three
  uncached writes remain covered.

### Execution and lifecycle

The approved release saved to a new slot in a private browser profile.
A fresh direct player restored it twice, used Save & quit, resumed
in another document and saved to a second empty slot while preparation
was still running. Restoring the second slot after readiness preserved
the paused and silent acknowledgement. Two complete smoke suites passed.
An earlier smoke failed at the empty-slot step during Resume. Its
combined check could not localize the failure. The harness now
distinguishes empty selection, successful acknowledgement and refreshed
slot state, and requires all three. A missing check of the observation
mode in the resumed player was also corrected. Keep the first failure
open until the cause can be established.

The first successful 12 s observation counted 48,866 fast completions.
After adding the private function digest, a fresh suite recorded
215,041 over 11.995 guest seconds, with zero exceptional completions,
original fallback entries or interpreter entries. The second smoke
observed 11 changes in 11 adjacent canvas comparisons, 58.57 fresh
worker pictures/s and 33.33 ms P99 spacing. Scheduled audio gaps
totaled 793.69 ms during startup, 29.17 ms after restore and zero
during the gameplay window. Separate suites have different checkpoints.
The counters bracket gameplay only. Neither observation is a CPU score.

### CPU with the observers off

The first two orders recorded 4.07% and 3.78% lower CPU. That pilot
predates the selected-owner digest. Keep its ledger as exploratory
evidence. Only the fresh comparison below passed the stronger check.
Each process ran for 20 s after an initial 20 s warmup, a second
restore and the usual settling interval. Use the emulation thread's
CPU time divided by actual guest seconds. Negative changes favor Rust.

| Order | C++ ms/s | Rust ms/s | Change | Guest window overlap | Clock bounds |
| --- | ---: | ---: | ---: | ---: | ---: |
| C++ first | 155.68 | 151.45 | −2.72% | 99.41% | −2.73 to −2.21% |
| Rust first | 149.57 | 150.37 | +0.53% | 99.92% | +0.08 to +0.53% |

Each launch used the same verified source range and the same
heap-normalized original and candidate functions, including relocations
and position. Both arms saw 17,500 successful translation calls, 3,389
nonempty analysis packets, one match, 17,436 claimed fragments,
143 queued modules and 149,759 entries. The candidate added 12,253
fragment bytes and 12,331 queued Wasm bytes. Neither arm reported
stale, declined or invalid queue entries. Mean preparation grew by
336 ms. The global chain count and a queue receipt cannot establish
how often this owner executed. Only the separate marked runs can do that.

The [bounds](romd/window.mjs) bracket CPU reads around each timing fence.
They exclude input and benchmark variation. The two C++ measurements
differ by 3.93% relative to the first, more than either paired change.
**No reliable speedup follows.** The local results have no matched
native denominator. The five-scene median stays at
[3.830× native](../../compiler/composition.md#five-scene-results).

### Playback quality

Fresh counts refer to new pictures submitted by the worker. Each
20 s suite restored its own shared slot, alternating C++, Rust, Rust,
C++ in separate processes. Both suites sampled the canvas once per
second. All rows passed the calibration and isolation checks. The
budget profile achieved 49.58–49.87% throughput on four physical
cores with the same GPU. This is a contention experiment on one host.

| Profile | Arm | Ready s | Guest % | Fresh Hz | P99 / P99.9 ms | Repeated / dropped | Startup / restore / play gaps ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Reference | C++ | 10.59 | 98.92 | 55.14 | 33.79 / 316.27 | 59 / 12 | 645 / 0 / 72 |
| Reference | Rust | 10.86 | 99.72 | 55.53 | 36.15 / 249.71 | 62 / 9 | 799 / 0 / 0 |
| Reference | Rust | 10.83 | 99.05 | 55.73 | 49.33 / 264.20 | 51 / 8 | 770 / 0 / 98 |
| Reference | C++ | 10.47 | 98.78 | 55.16 | 33.44 / 334.52 | 58 / 9 | 545 / 0 / 166 |
| Budget | C++ | 24.15 | 99.99 | 28.94 | 116.67 / 183.32 | 567 / 4 | 2989 / 0 / 4 |
| Budget | Rust | 25.59 | 99.79 | 29.78 | 116.76 / 283.32 | 553 / 3 | 3869 / 0 / 28 |
| Budget | Rust | 25.10 | 99.63 | 28.68 | 149.89 / 286.68 | 552 / 3 | 3637 / 17 / 37 |
| Budget | C++ | 24.34 | 99.82 | 29.69 | 133.35 / 249.99 | 532 / 3 | 3323 / 18 / 31 |

The reference counted 19 canvas changes across 20 samples in every
run. Budget runs saw 18 or 19. The budget profile maintained guest
speed but repeated 532–567 pictures and produced only about 29 fresh
pictures/s. That gap is much larger than the variation between builds.
Rust's P99 was longer in both orders on each profile. The first budget
difference was under 0.1 ms. Both Rust rows in each suite took longer
to reach readiness and had more uncovered startup audio than their
paired C++ controls. Wasm capacity remained 1.50 GiB, with
end-of-window JS heap estimates around 440–445 MiB. These measures
cannot establish physical display continuity, audible gaps, input lag
or long-term memory growth.

On the reference profile the four longest fresh-picture intervals
ended 18.08–18.60 seconds into the window. In three runs a canvas read
took 62–139 ms near this point. The longest gap on the other run was
267 ms with a maximum read of 11 ms. An independent observer control
was warranted.

### Effect of canvas reads

A further eight reference launches shared a fresh checkpoint. The
first four used C++ with reads, Rust without, Rust with, C++ without.
The next four reversed that sequence. Each cell below lists the first
and second observations. All retained the other playback observers.

| Arm | Canvas reads | Fresh P99 ms | Worst fresh interval ms | Scheduled play gap ms |
| --- | --- | ---: | ---: | ---: |
| C++ | On | 34.09 / 66.50 | 290.15 / 249.85 | 103.91 / 156.44 |
| C++ | Off | 36.82 / 41.38 | 302.49 / 268.28 | 44.77 / 68.64 |
| Rust | On | 62.60 / 36.66 | 451.17 / 304.78 | 280.09 / 81.34 |
| Rust | Off | 46.47 / 47.97 | 316.29 / 299.65 | 20.32 / 0 |

The worst fresh interval in every run ended 18.04–18.55 s into
gameplay. Disabling reads left 268–316 ms stalls. In the worst Rust
run a 146.8 ms read and a 147 ms main-thread task overlapped the
451 ms stall. Reads may amplify an interruption. Their removal did
not eliminate it. Input and the game scene still need to be aligned
to guest time before attributing the common stall to a particular
transition. Rust's P99 remained worse in both comparisons without
reads. With reads the difference changed sign.

All 21 fingerprinted records across smoke, timing and quality
matched one original and replacement function and one paired module.
All passed the hardware checks. Across the 16 quality launches the
observer counted 41 complete interior audio gaps and zero in the
4.30 to under 4.40 ms band. The earlier 4.35 ms observations remain
unresolved.

### Decision

Keep the development integration. Leave this substitution off by
default. The direct path demonstrably ran on the mounted game.
It has yet to establish dependable CPU or presentation gains there.
Before qualifying the player, correlate guest-tick progress, input,
fresh worker pictures, shader work and GPU completion near the common
stall. Measure CPU separately. Continue the compiler study with the
[register-save path in D](../../compiler/word-context.md), where the
interpreter can check a shared memory guard and precise exits.

## Moving the last steering input

The [steering diagnostic](README.md#diagnose-a-recurring-picture-stall)
tested whether the last direction change triggered the interruption
near 18 seconds. Each four-launch set used the paired lab's unchanged
C++ control, one restored checkpoint, a 20 s window, no canvas reads
and the same input up to 16 s. Only the final switch moved from 18 s
to 19.3 s. The order was standard, delayed, delayed, standard. Both
sets passed the calibration, isolation, restore and input checks.

| Reference run | Release request s | DOM release s | Longest fresh worker gap s | Duration ms | Fresh/s | Uncovered audio ms |
| --- | ---: | ---: | --- | ---: | ---: | ---: |
| Standard | 18.005 | 18.005 | 17.802–18.116 | 314.8 | 55.1 | 194.0 |
| Delayed | 19.302 | 19.304 | 18.134–18.551 | 416.7 | 55.2 | 130.0 |
| Delayed | 19.303 | 19.304 | 18.101–18.426 | 325.2 | 56.1 | 62.0 |
| Standard | 18.002 | 18.003 | 17.851–18.152 | 301.3 | 55.7 | 51.5 |

**The large interruption persisted without the switch at 18 s.**
Both delayed gaps ended at least 750 ms before the request. Both
standard gaps straddled it. The preceding worker submission alone
cannot date the onset or rule out an effect on the duration. The
clock brackets were under 0.5 ms on the reference. Guest progress at window start was
2.553–2.569 s from restore. The two guest fences give no exact guest
tick for an individual submission or guest input poll.

These are complete observed intervals. Across both profiles the first
and last partial intervals were each below 33 ms. All windows recorded
fresh submissions after the switch. DOM deliveries were within 10 ms
of their scheduled offsets using the estimated clock alignment.
This diagnostic uses absolute deadlines. The usual gameplay script
also incurs a little command overhead between inputs.

The reference's worst animation-frame intervals lasted 91–178 ms and
ended around 18.37–18.53 s. In each launch the worst scheduled audio
gap ended within 7 ms of that offset on the audio clock. The clocks
have separate origins. No main-thread long task was reported during
play. Earlier inputs, a guest transition, worker and GPU stalls are
still possible. Capture a short synchronized trace before assigning a
cause. A scheduled gap alone cannot establish audible output.

| Four-core profile | Serial worker % | Guest speed % | Fresh/s | Repeats in 20 s | Drops | Fresh P99 ms | Worst fresh ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Reference | 99.9–100.1 | 98.6–99.6 | 55.1–56.1 | 48–59 | 8–11 | 33.6–44.5 | 301–417 |
| Budget | 49.5–49.8 | 99.8–100.0 | 32.7–35.8 | 414–475 | 14–30 | 99.9–116.8 | 133–200 |

Contention on the development host changed the presentation pattern.
The longest budget gaps were scattered from 8.15 to 17.86 s. Gameplay
audio scheduling missed 6.2–28.2 ms in total per run. No complete
play gap across either profile fell in the 4.30 to under 4.40 ms
band. The budget profile sustained guest time with much less frequent
fresh submissions. A shorter maximum alone would misrank it. These
are worker observations on the same GPU. Physical display timing,
visible motion and hardware equivalence remain unverified.

## What the worker did during the interruption

Three fresh 30-second observations used the approved 4.2.3-5 runtime
through ROMD, each with a new slot and the generic input sequence. The
first verified that the observer could collect the existing renderer
counters in a live player. During play it saw 131,764 draws and 1,743
present commands. The longest fresh interval was 751.06 ms, ending at
18.814 s. The first minute of the separate [30-minute run](#thirty-minutes-on-the-release)
had a 703.55 ms interval ending at 18.873 s. Neither recording has
renderer counts for the specific interval.

The next two observations also sampled the cumulative statistics
already delivered with each fresh picture. The observer retains the
differences across the first longest interval. All three runs passed
the reference hardware and restore checks. These were independent
diagnostics. Differences in slots and instrumentation preclude a
performance comparison.

| Run | Longest fresh gap s | Duration ms | Repeats | Queue drops | Draws | Present commands | Delivery at start / end ms | Worst audio gap ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 18.085–18.853 | 767.66 | 10 | 2 | 60 | 14 | 0.07 / 0.15 | 317.46 |
| 2 | 18.153–18.837 | 683.17 | 11 | 1 | 14 | 13 | 0.04 / 0.07 | 185.54 |

The worker reported repeats between the new pictures. Neither interval
included an older or unknown tag. The endpoint messages reached the
page in under 0.2 ms. Delayed delivery of those two messages cannot
explain the gap measured between worker timestamps. There were no
reported pipeline misses, bind group misses or skipped draws during
play. The renderer counters can include work for other frames. A
present command need not queue a backbuffer. These data cannot locate
draws within the interval or rule out a shorter worker stall.

Guest speed was 97.22% and 97.69%. All 29 sampled canvas pairs per
run changed despite both long gaps. Uncovered audio scheduling totaled
649.00 and 464.76 ms. The largest gaps ended at 18.827 and 18.773 s
on the audio clock. In each case the preceding buffer coverage had
expired before the next scheduling call. No complete gap was in the
4.30 to under 4.40 ms band. Clock origins differ. No main-thread long
tasks were reported during these windows.

This interruption recurs even when the [last direction change moves](#moving-the-last-steering-input).
Measure when the guest produces a new XFB, when the renderer queues it,
and when the presenter selects it. Separate time waiting for a new
source picture from presenter reuse and shader work. The longer static
episode in minutes 26 and 27 had frequent fresh worker tags and needs a
separate check of image content.

### Guest output during the longest interruption

The [picture diagnostic](README.md#trace-a-gap-back-to-the-guest)
uses the same approved 4.2.3-5 package and normal ROMD restore. Four
30-second launches shared a new private slot. All passed the hardware
checks. The first and last used the normal playback observer with
canvas readback off. The inner two additionally recorded the guest
video outputs, video-thread swap requests and cumulative EFB-to-XFB
copy commands. Input timing was wall based. No compiler selection
changed during this test.

| Recording | Speed | Worker gap, s | Gap, ms | Repeats | Drops | Uncovered audio, ms | Largest audio gap, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Off | 97.70% | 17.994–18.725 | 731.17 | 13 | 0 | 517.95 | 221.46 |
| On | 96.51% | 18.317–19.383 | 1,066.57 | 11 | 1 | 901.73 | 379.43 |
| On | 97.26% | 18.238–19.137 | 899.51 | 11 | 0 | 655.53 | 314.49 |
| Off | 97.63% | 18.069–18.834 | 764.86 | 12 | 0 | 507.50 | 262.10 |

Repeats and drops refer to the interval between worker submissions
of new pictures. Audio scheduling statistics cover the entire window.
Both traced interruptions were longer than either control. Enabling
VI and source tags can end a render pass and adds commands. Headroom
accounting adds clock reads. Treat the recording as intrusive.

| Traced gap, ms | VI outputs | Longest VI silence, ms | Swap pulls | Fresh decisions | Held | Positive FIFO backlog | Max VI to pull, ms | Copy commands |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,066.57 | 14 | 421.10 | 14 | 1 | 0 | 2 | 7.29 | 1–1 |
| 899.51 | 16 | 364.36 | 15 | 1 | 1 | 4 | 1.13 | 1–1 |

Both traces saw only one new picture decision and one copy command
in the interval including the terminating worker submission. The
inner and outer sample brackets agreed. The other swaps reused
pictures. The end-to-end silence in new swap decisions lasted
1,059.93 and 883.02 ms. The source VI to swap delay was short for
observed pulls. CPU output also stopped for hundreds of milliseconds
within each gap. Multiple upstream stages were already short of new
pictures. Waiting for page delivery alone cannot explain this.

The interval includes pulls by host timestamp. A CPU output near
an edge can have its pull outside that edge. Video source IDs match
the two core streams but cannot identify individual worker messages.
Neither the cause of the guest pause nor a physical display or speaker
gap follows from this evidence. This is a separate symptom from a
static canvas while new worker tags continue to arrive.

### Work posted during the interruption

A second reference suite repeated the four launches from a new slot
and included cumulative texture, shader, pipeline, wait and guest
clock counters. All four hardware checks passed. The outer controls
had 687 and 769 ms gaps. The inner recordings had 884 and 817 ms
gaps ending 19.170 and 19.282 seconds into their observer windows.
Their longest pauses in CPU video output were 267 and 349 ms.
For each recording, compare the gap against an interval of the
same duration immediately before it.

| Run | Window | Copies | Guest progress, ms | GPU thread work, ms | Synchronous pipeline misses | Pipeline work, ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | Before | 45–46 | 752–802 | 25.55–26.81 | 0 | 0 |
| 1 | Gap | 1 | 234–316 | 2.89–3.23 | 0–8 | 0–52.78 |
| 2 | Before | 35–37 | 601–652 | 20.13–20.89 | 0 | 0 |
| 2 | Gap | 1 | 184–233 | 6.24–18.23 | 0–12 | 0–62.09 |

Only one fresh decision appeared in each interval. Neither CPU time
waiting in FlushGpu nor video-thread time waiting on the replay worker
increased in these brackets. Neither interval required an interior
shader compile. Including the two uncertain edges allowed up to 10
and 15 compiles. The recorded texture decoding and upload increments
were each under 2 ms. These are differences of counters posted when
work finishes. GPU thread work excludes time outside the measured
loop and does not measure the GPU device. Asynchronous compilation,
an unfinished operation and waits elsewhere remain possible.

### The emulation thread was busy

The third four-launch comparison added independent Linux task-clock
samples and disc and EFB counters. The same diagnostic bracketed each
observer reset. The hardware checks passed. Controls showed gaps of
753 and 767 ms. Within the two recorded gaps, the thread used
roughly 68% or more of wall time on CPU. In the same-length intervals just
before them it used at most 24.1%.

| Run | Window | Wall ms | Emulation thread CPU ms | Guest ms | Copies | Disc reads | CPU wait for disc, ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Before | 865.72 | 152.45–170.84 | 717–785 | 43–46 | 78 | 5.53 |
| 1 | Gap | 865.72 | 588.31–621.96 | 232–267 | 1 | 0 | 0 |
| 2 | Before | 834.15 | 185.31–200.70 | 635–701 | 36–37 | 77 | 2.68 |
| 2 | Gap | 834.15 | 572.22–591.46 | 182–249 | 0–1 | 0 | 0 |

The reset brackets spanned 14.80 and 0.93 ms. Each gap had one fresh
decision. The longest silent interval between VI outputs was 323 ms
in the first and 337 ms in the second. Neither trace saw an increment
in disc wait, EFB copy and flush time, synchronous pipeline creation,
FlushGpu wait or video-thread wait on the replay worker during the gap.
Those counters post on completion. An unfinished operation can remain
invisible. The rise in task CPU together with reduced guest progress
makes code running on the emulation thread the next profiling target.

### Sampling the busy thread

The [fourth suite](README.md#identify-code-running-during-a-picture-gap)
restored a new common slot four times for 30 seconds each. All launches
recorded the picture pipeline and Linux task clock. Only the two inner
launches sampled the worker's V8 stacks. All four passed the reference
hardware checks. These are diagnostic runs with canvas reads off.

| Run | V8 | Gap ms | Previous thread CPU ms | Gap thread CPU ms | Gap guest ms | Fresh decisions |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 0 | Off | 919.2 | 99.7–114.5 | 625.7–649.8 | 183–267 | 1 |
| 1 | On | 934.4 | 131.1–155.0 | 621.7–654.9 | 233–333 | 1 |
| 2 | On | 851.0 | 150.9–179.7 | 571.2–599.1 | 183–233 | 1 |
| 3 | Off | 1,002.1 | 76.7–94.1 | 669.9–690.8 | 185–266 | 1 |

The CPU spike reproduced before and after V8 sampling. Disc reads,
disc waits and EFB RAM copy or flush time again stayed flat in the
gaps. This time the counters recorded pipeline misses in three gaps
and possibly the fourth. The upper estimates for posted pipeline
time ranged from 49 to 74 ms. These durations can overlap other work.
They cannot by themselves explain the extra thread CPU.

| Run | Window | V8 samples | Unknown | Of those, `(program)` | Generated fragments | JIT | Longest silence ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Before | 842 | 785 | 784 | 35 | 0 | 4.7 |
| 1 | Gap | 679 | 535 | 515 | 120 | 4 | 6.6 |
| 2 | Before | 751 | 687 | 686 | 40 | 0 | 6.7 |
| 2 | Gap | 639 | 486 | 472 | 117 | 2 | 6.0 |

The sampler excluded uncertain edges using reset brackets of 25.4
and 26.0 ms. These are wall-clock samples. The profiler classified
no samples as idle even in the relatively quiet preceding intervals.
Generated fragments appear more often in both gaps, but **76–79%
of gap samples remain unattributed**. Assigning that remainder to
execution, runtime compilation or waits would overstate the evidence.
Keep this interruption separate from steady-state throughput scores.

### Timing compilation on the emulation thread

The fifth four-launch release suite kept the same design and added
Chromium's Wasm trace on the two profiled launches. All four hardware
checks passed. The unprofiled controls had gaps of 917 and 950 ms.
The current task clock remained available throughout. Only events
completely inside each interval contribute to the durations by class.
The span column merges selected emulation-thread events, including
clipped edges. It measures wall time. Background compilation is separate.

| Run | Interval | Selected Wasm span ms | Complete lazy events | Lazy wall ms | Lazy CPU ms | Sync compile CPU ms | Instantiate CPU ms | Other threads' top-tier CPU ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Before | 2–21 | 51 | 2.4 | 2.3 | — | — | 9.7 |
| 1 | Gap | 781–819 | 2,755 | 755.4 | 466.8 | 6.6 | 1.4 | 1,578.3 |
| 2 | Before | 44–52 | 301 | 44.0 | 40.4 | 0.1 | 0.04 | 48.9 |
| 2 | Gap | 681–693 | 2,301 | 662.3 | 428.9 | 6.0 | 1.2 | 1,482.2 |

The gaps lasted 1,067 and 933 ms. They consumed 658–701 and 630–654 ms
of thread CPU. Both had exactly one copy command and one fresh decision.
The distinction between synchronous module creation and first execution
matters here. Chromium recorded far more time in `wasm.CompileLazy`
than in `wasm.SyncCompile` and `wasm.SyncInstantiate`. The first
recording did not check same-class nesting before reducing the trace.
Do not add the event times or infer an exclusive share from this suite.
The trace cannot identify a guest address or distinguish compilation of
the core from compilation of translated PowerPC code. Its background
events can include unrelated work in the same renderer.

### Disabling lazy compilation for diagnosis

The [sixth suite](README.md#separate-browser-policy-from-the-optional-warmup-worker)
restored one new checkpoint in four fresh browsers. All four used
the approved release with picture counters, worker stack sampling and
Wasm tracing. The inner launches requested `--no-wasm-lazy-compilation`.
The browser command line, hardware checks and task clocks passed in
all four. The player reported 143 modules and 143,379,663 code bytes
each time. Complete lazy events had no missing CPU clocks or mutual
overlap. Exclude 51 and 61 events at uncertain edges in the two
default gaps. The eager gaps had no lazy events even at the edges.

| Run | V8 policy | Gap ends, s | Longest gap ms | Thread CPU in gap, ms | Complete lazy events | Lazy CPU ms | Longest VI silence ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | Default | 19.101 | 887.01 | 592–627 | 2,214 | 418.02 | 335 |
| 1 | Eager | 18.266 | 283.68 | 183–246 | 0 | — | 38 |
| 2 | Eager | 18.362 | 301.13 | 190–254 | 0 | — | 32 |
| 3 | Default | 19.096 | 1,000.78 | 642–680 | 2,347 | 436.75 | 348 |

Under default policy, time inside the recorded lazy compilation events
accounts for about **67–71% and 64–68%** of thread CPU in the two gaps.
This is inclusive time within those events. The task clock and trace
durations use different clocks. The intervention shortened the longest
interruption by **603 and 700 ms** across the two launch orders.
The game still made only one new picture decision and issued only
one copy command in each of the four intervals. A 284–301 ms gap
remained even with no observed lazy compilation and much shorter
pauses between VI outputs.

| Run | Ready s | Prep s | Boot audio ms | Play audio ms | Speed | CPU ms/guest s | Fresh Hz | P99 ms | Drops |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 10.25 | 4.59 | 638 | 927 | 96.30% | 286.9 | 54.16 | 49.69 | 12 |
| 1 | 10.60 | 4.90 | 856 | 26 | 99.78% | 253.4 | 55.99 | 48.83 | 15 |
| 2 | 10.45 | 4.92 | 897 | 0 | 99.92% | 243.6 | 55.96 | 34.43 | 13 |
| 3 | 11.36 | 5.64 | 782 | 575 | 97.53% | 275.1 | 54.82 | 33.54 | 18 |

Play audio covers the full 30 seconds. Boot starts after first output.
Both measure uncovered scheduling time. Eager compilation increased
boot gaps by 218 and 115 ms. Readiness and preparation changed in
opposite directions across orders. Wasm memory stayed at 1.5 GiB.
Final JS heap estimates were 462–464 MB. Neither measures executable
memory or the GPU. Tail and drop changes were mixed.

**Treat first-use compilation as a major contributor to this transition.**
The change in browser policy affects all Wasm, other threads, tiering
and startup. The selected gap can cover different guest work across
arms. Neither the paired wall difference nor the change in average
CPU exclusively measures the lazy compiler. Keep ordinary settings for
performance comparisons. These diagnostic clocks do not change the
native ratio. A browser flag is unsuitable as a client requirement.

### Warmup in the ordinary development backend

The approved 4.2.3-5 manifest lacks the development player's
[region warmup worker](../../browser/region-warmup.js). Test whether
its availability matters within a single **4.2.3-12 C++ baseline**.
Use the [worker comparison](README.md#separate-browser-policy-from-the-optional-warmup-worker)
with Chromium's normal compilation policy. No stack sampling, Wasm
tracing, picture rings or canvas reads ran during play. Retain audio,
submission and guest clocks. The disposable browser profile shared
one new checkpoint across four 30-second launches. Each launch
routed exactly one optional worker script request. The outer two
simulated an unavailable script. The inner two allowed it through.

The full manifest digest and browser matched. All reference hardware
checks passed. Each run reported 143 queued modules, 149,759 entries,
143,340,684 code bytes and 144,227,456 queued bytes. All six deferred
groups remained deferred. There were no invalid, refused, stale or
declined submissions. Matching totals alone cannot prove identical
generated bytes or guest instruction streams.

| Run | Worker | Warmed | Ready s | Prep s | Gap ends, s | Longest gap ms | Speed | CPU ms/guest s | Boot audio ms | Play audio ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | Unavailable | 0 | 10.31 | 4.64 | 18.614 | 650.05 | 97.68% | 280.6 | 666 | 499.66 |
| 1 | Normal | 142 | 11.42 | 5.83 | 18.013 | 300.37 | 99.90% | 251.6 | 556 | 2.32 |
| 2 | Normal | 139 | 10.61 | 4.87 | 18.113 | 299.26 | 99.45% | 249.7 | 639 | 84.17 |
| 3 | Unavailable | 0 | 10.33 | 4.65 | 18.689 | 684.19 | 97.92% | 272.2 | 546 | 442.99 |

**Keep the optional worker in the development build.** In the two
launch orders, availability shortened the longest interval between
fresh submissions by 350 and 385 ms. Uncovered gameplay audio fell
by 497 and 359 ms. Readiness cost 1.11 and 0.28 seconds more. Boot
audio moved in opposite directions. Fresh rates varied only from
56.0 to 56.6 Hz. P99 went from 34.74 to 36.10 ms and from 33.74
to 33.81 ms. Queue drops went from 13 to 20 and from 12 to 8.
The ending JS heap estimate stayed around 463–465 MB and Wasm
capacity stayed at 1.5 GiB.

These results measure worker **availability** on one development
artifact. The comparison includes any cost of failed fetches,
compilation contention and timing changes. Completed scratch calls
do not identify the code V8 reused. The two packages have different
core links, code sizes and measurement settings. Comparing their
absolute gaps cannot isolate the worker's contribution to a release
upgrade. The earlier 4.35 ms audio observation also remains separate.

### Warmup under two-core contention

Repeat the worker comparison on the [stress profile](hardware/README.md)
using a new checkpoint. One logical CPU per physical core and a
contender on each reduced measured serial worker throughput to
49.56–49.72% of the idle two-core reference. The four pre- and
post-play checks passed, with no CPU quota, at most 1.2% residual
activity and at most 0.3% activity on sibling threads. All four
launches matched the baseline manifest and preparation totals.

| Run | Worker | Warmed | Ready s | Speed | Fresh Hz | P99 ms | Longest gap ms | Repeats | Drops | Play audio ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | Unavailable | 0 | 27.84 | 99.14% | 16.10 | 233 | 517 | 1,109 | 5 | 231 |
| 1 | Normal | 139 | 29.05 | 99.85% | 14.66 | 333 | 433 | 1,111 | 8 | 53 |
| 2 | Normal | 139 | 28.66 | 99.27% | 19.25 | 183 | 200 | 1,041 | 23 | 93 |
| 3 | Unavailable | 0 | 27.19 | 99.22% | 15.13 | 317 | 700 | 1,102 | 6 | 236 |

Warmup finished on both launches. Readiness cost 1.20 and 1.47
seconds more. Scheduled gameplay audio improved in both orders,
but boot had 3.42–3.83 seconds uncovered and run 2 had a further
193 ms uncovered in the initial 2.5 seconds after restore. Fresh
rate and P99 moved in opposite directions across orders. The longest
gaps ended 2.12, 8.38, 7.66 and 12.72 seconds into the window. Do not
assume a shared transition. In particular, the longest interruption
no longer identified the reference machine's event near 18 seconds.

**Do not qualify this simulation for smooth playback.** With 59.4–59.9
guest video outputs and about 60 animation callbacks per second, all
four arms still produced fewer than 20 fresh worker submissions per
second. The small drop counts miss most of the loss. The task clock
reported just 31.0–63.8 ms per guest second. The same 30-second input
script produced 4.27–6.07 million chain events here versus 38.27–41.72
million in the four-core reference suite. The suites seeded different
slots. This is evidence of different work, unsuitable for a compiler
speed comparison or extrapolation to a particular device.

Next, align the guest workload and measure fresh copy decisions,
queue pressure and controller delivery under contention. Check the
remaining 300 ms reference interruption separately. A game transition
can keep outputting fields while intentionally holding one picture.
There is no physical display or speaker observation here. Keep
steady-state compiler scoring independent of these transition tests.

## Register-save compiler in the player

The [standalone compiler](../../compiler/word-context.md) targets a
high-frequency save in scene D. The available ROMD fixture is the
title from scene A. A previous sample assigned no CPU samples to the
corresponding function in A. This trial checks the development loop,
execution, compatibility and regression risk on that title. It cannot
replicate D's CPU opportunity.

### Build and restore

Using the existing LAB1 link and warm Cargo outputs, publishing a new
register-save lab with both snapshots took **0.506 s**. This includes
the build command and checks, with no compiler source edit or core
relink. See [edit timings](#time-to-try-an-edit) for changed worker
bytes. Both manifests used the same direct module (`56fa8cf97692`
SHA-256 prefix). The release remained available. The diagnostic
checkpoint came from the release. Saving, quitting, resuming, creating
a second slot during preparation and restoring after readiness passed.

The 12 s marked test found two candidate packets and exactly one
installed replacement. It counted **3,365** successful guard decisions
and **zero** refusals after restore. The marker is separate from the
1,877 added fragment bytes in the unmarked trial. No other owner
changed. The candidate added 1,897 bytes of queued Wasm across the
143 modules. The independent keyboard probe measured 16.9 ms median
dispatch to synchronized snapshot. Neither the probe nor the counter
run estimates ordinary input-to-display latency or CPU cost.

### Quality without canvas reads

Four fresh launches restored one new slot. All passed the reference
hardware checks. Both arms performed the same owner check. Only Rust
installed the direct expression. Each 20 s run used scripted driving,
with observations enabled and execution counters disabled.

| Arm | Guest % | Fresh/s | P99 / P99.9 ms | Worst ms | Repeats / drops | Boot / load / play uncovered ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| C++ | 99.2 | 55.9 | 50.0 / 178.2 | 283.2 | 53 / 12 | 629.5 / 0 / 86.3 |
| Rust | 99.3 | 55.3 | 50.1 / 215.2 | 284.5 | 60 / 12 | 802.2 / 0 / 3.0 |
| Rust | 99.8 | 55.2 | 48.2 / 215.4 | 269.7 | 64 / 7 | 709.0 / 0 / 1.2 |
| C++ | 99.6 | 56.0 | 33.7 / 247.2 | 284.5 | 50 / 10 | 592.8 / 0 / 42.4 |

The longest intervals between fresh submissions ended 18.086–18.134 s
into play. Rust recorded more repeats and less uncovered gameplay audio
in both orders. The pattern reversed for startup audio. Preparation
took 4.871–4.885 s for C++ and 5.050–5.074 s for Rust. Wasm capacity
stayed at 1.50 GiB and ending JS heap estimates were 461–462 MB.
Two short comparisons cannot attribute those differences to the
replacement. The interruption remains a player quality issue.

The final C++ replay had two complete schedule gaps, one in the
4.30–4.40 ms band and a larger one of 38.0952 ms ending at 18.315 s
on the audio clock. Total uncovered time was 42.4490 ms. Subtraction
leaves 4.3537 ms including any boundary fragments. That recording
does not locate the shorter gap or determine when its next packet
was scheduled.
This reproduces the band in an ordinary C++ body as well as the
[earlier Rust observation](#what-changed-for-players).

The local observer now brackets the next buffer submission for the
largest complete gap and separately for the first in the narrow band.
In a fresh C++ diagnostic with canvas sampling, playback had four
complete holes, 67.7 ms uncovered in total and none in the band.
The longest ended at 18.379 s on the audio clock. Both samples
bracketing the next `start()` were 50.5034 ms past the end of prior
coverage. This is direct evidence of late scheduling for that larger
gap. The cause of the delay and of the shorter gaps is still open.
The additional run is excluded from the four-way playback table.

### Repeated restore with playback observers off

The separate performance suite restored one new checkpoint, primed
each browser for 20 s, restored again and held the same input for the
20 s measurement. The four reference hardware checks passed. One
verified replacement appeared in each candidate and none in C++.

| Launch order | C++ CPU ms/guest s | Rust CPU ms/guest s | Change | C++ / Rust preparation s |
| --- | ---: | ---: | ---: | ---: |
| C++ first | 150.0 | 155.3 | +3.57% | 4.855 / 5.146 |
| Rust first | 155.5 | 157.1 | +1.04% | 4.905 / 5.074 |

**Keep the substitution off by default.** The direction was unfavorable
in both orders. The 5.5 ms/guest s span between C++ runs was slightly
larger than either paired difference. Wall-timed inputs and a common
save do not guarantee the same guest path. At the marked smoke rate
of 281 visits/s, charging even the smaller difference entirely to the
save would require roughly 5.7 extra microseconds per visit. The
timed path has no counters. This comparison motivates caution about
startup and overall variation. It cannot isolate a per-visit cost or
provide a matched native ratio. See the [engineering study](../../compiler/word-context.md)
for the high-frequency case with a fresh native control.

## Cold startup with floating-point result flags

An additional privately verified title, Super Monkey Ball, reached
gameplay while the development player reported failed regions. The
approved release prepared 36 modules. The earlier direct lab failed on
both baseline and Rust. Those snapshots also had different compiler
assets, so we repeated the test with matching workers and core.
Only the two shared JavaScript adapters differed between the old and
corrected versions of either arm. All four launches used separate
profiles. These short observations carry no CPU score.

| Adapter | Arm | Region state | Frame increase | Chain increase | Direct edits |
| --- | --- | --- | ---: | ---: | ---: |
| Old | Baseline | Failed | 153 | 0 | No receipt |
| Old | Rust | Failed | 153 | 0 | No receipt |
| Corrected | Rust | Ready | 180 | 343,286 | 0 |
| Corrected | Baseline | Ready | 180 | 541,427 | 0 |

The shared adapter rejected a known FPRF-enabled translation layout
before installing regions. The corrected lab validates that version,
mask and layout, retains C++ for every region and withholds direct
proof. Both arms prepared 36 modules with 4,699 captures and 717
analysis packets. The applied arm reported `unsupported`. Repackaging
the two immutable snapshots with existing workers took 0.39–0.41 s
locally. No core rebuild was needed.

The [maintained startup diagnostic](README.md#diagnose-cold-startup)
repeated both launches with chain progress and zero edits. On the
original fixture with FPRF disabled it observed one changed function
on Rust and zero on baseline. These are three-second observations
of worker counters. No claim follows about visible motion, audio,
physical presentation or execution of the changed function.

### Five-title development lab check

The subsequent matrix used a second verified local demo, isolated
profiles and a fixed pair of register-save manifests. All ten launches
reported ready regions, verified adapter identity, active direct
presentation and increases in both frames and chains. No launch
reported invalid, stale or declined regions. The two snapshots in
each launch were 3.001–3.003 seconds apart. Numbers identify local
observations only and have no mapping to the performance scenes.

| Observation | Modules in either arm | Baseline frame increase | Rust frame increase | Rust edits |
| --- | ---: | ---: | ---: | ---: |
| 1 | 40 | 180 | 178 | 1 |
| 2 | 113 | 179 | 180 | 1 |
| 3 | 148 | 153 | 171 | 1 |
| 4, FPRF enabled | 36 | 178 | 178 | 0 |
| 5 | 135 | 165 | 155 | 1 |

The C++ arm changed no functions. Its shadow matches agreed with
the applied arm for every title. The runner restored the previous
selection after every pair and exited through the ordinary UI without
saving. Early frame counts vary. These short cold launches used no
shared checkpoint, input script or execution markers. They cannot
rank the arms or qualify sustained play.

## Why the 4.35 ms duration can repeat

The [offline audio check](README.md#check-repeated-audio-gaps)
examined 91 local suite and seed files covering 194 launches. It
excluded three duplicate final window reports. The observations mix
different experiments, launch settings and durations. They support
a scheduling hypothesis. They cannot establish relative failure
rates for a backend or predict an audible interruption.

| Phase | Valid windows | Windows with gap counts | Complete gaps | Gaps from 4.30 to under 4.40 ms | Next start bracketed in band |
| --- | ---: | ---: | ---: | ---: | ---: |
| Startup after first output | 159 | 149 | 6,237 | 15 | 9 |
| First restore | 159 | 149 | 82 | 0 | 0 |
| Play | 202 | 192 | 517 | 2 | 0 |

Each phase also had 35 unavailable observations. The startup events
in the band included nine release, five local C++ and one Rust.
All nine with timing brackets were already late by the full gap
before the next `start()`. The two gameplay events were one local
C++ and one Rust. Both predate the brackets, so the immediate cause
during play remains open.

The local RetroArch OpenAL driver queues 1,024 bytes of stereo
16-bit audio, or 256 frames. At its Emscripten default of 44,100 Hz
that gives 5.805 ms per whole packet. A candidate audio clock step
of 512 frames at 48,000 Hz gives 10.667 ms. If starts fall on those
steps and previous coverage spans whole packets, the difference is
a multiple of 32/441 ms. Only one such multiple fits the measured
band. For example, 20 steps minus 36 packets gives 4.3537415 ms.
Other packet counts can produce exactly the same duration.

All 520 valid window lengths and 281 available worst-gap endpoints
fit the proposed clock step. All 351 positive worst gaps and 112
available largest interior gaps fit the difference grid within
0.00001 ms. These are overlapping summaries. None of those older
windows recorded source and context rates directly. A finer clock
can also fit the observations. Future local observations record
packet lengths, rates and clock advances so the model can be tested
on the actual device. Retain late scheduling, playback interruptions
and physical speaker output as separate questions.

## Device coverage and release decision

| Platform and browser | ROMD gate | Wasm module probes | Observed playback |
| --- | --- | --- | --- |
| Linux Chromium 145, hardware test settings | Isolated, shared memory, JSPI, WebGL 2, transferable canvas and WebGPU all present | SIMD, atomics, combined SIMD and atomics, tail calls all validated | One title, real portal and player, four-core reference plus simulated contention |
| Other desktop browsers, integrated graphics, laptops, handhelds and Apple Silicon | Unmeasured | Unmeasured | Unmeasured |

The capability probe reported all 11 features in both the portal
and the isolated player during the last smoke test. The gate corresponds
to ROMD's `supportsDolphin` in
`web/packages/romd-player-protocol/src/disc.ts`. Check both the portal
and the isolated player. The presence of a WebGPU API alone cannot
establish adapter availability, supported device limits or presentation.
A successful module probe cannot establish that the browser can allocate
the game, state, compiler and renderer together.

No release threshold follows from this sample. Require a verified
artifact and slot, successful lifecycle acknowledgements, a visible
active window, nonzero guest progress, and valid instrumentation before
using a result for its intended comparison. Keep failed launches and
calibration misses in the device record. Separate an unsupported client,
an invalid measurement and a quality regression.

Before expanding support, repeat representative gameplay and transitions
on at least one additional title and on real lower-end hardware. Include
warm and cold launches. Observe process and GPU memory, shader work and
submission-to-display timing separately. Test physical controllers,
memory cards, background recovery and title switching. Resolve the
static minutes in the 30-minute run before extending a verified route
to 60 minutes. Overnight stability and software updates remain untested.
Verify the exact deployed image and origin policy
independently of Vite before a release decision.
