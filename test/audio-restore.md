# Diagnose sound after a save restore

Use the [continuous test setup](endurance.md) and the same private
checkpoint for each restore. For a controlled comparison, choose the same
CPU affinity, browser and package as the regular run. Capture a baseline
without diagnostics, then collect the timing trace.

```sh
export ENDURANCE_SECONDS=90 ENDURANCE_SEGMENT_SECONDS=30
node test/endurance.mjs > /private/baseline.jsonl
ENDURANCE_AUDIO_TRACE=1 node test/endurance.mjs > /private/audio.jsonl
```

Each invocation uses one worker for three restores. Compare the first
restore with both later ones inside each process. Verify all three
segments passed. Repeat in fresh browsers to check variability. Leave
display diagnostics off when measuring the audio schedule.

For a dedicated comparison of fresh mixer input, post-resampler packets,
listener signal and worklet delivery, use the [audio production probe](audio-delivery/README.md).

The timing run below uses the unchanged regular package. It observes the
existing browser callbacks without changing the refill policy or asking
the core to advance. The first 30-second window of each segment includes
`audio.restore`. Its clocks have two distinct origins.

- `startup` starts at the presentation reset immediately after the driver
  clears the old audio. It ends at the playback baseline after the core
  and presenter acknowledgments. `startupGapMs` covers this interval
  only. `firstMs` and `firstSignalMs` are measured from the same reset
  to the start of the first scheduled buffer and the first buffer with
  detectable signal. These can extend into playback.
- `gameplay` covers the first normal window, which the trace must
  reproduce. `firstSecondGapMs`, `nextFourSecondsGapMs` and `remainingGapMs`
  partition the window's uncovered time at one and five seconds.
  Differences up to 0.02 ms can result from rounding.

In both summaries, `first` describes the first hole lasting at least
50 ms, with its offset relative to that summary's origin. Repeated
timely scheduler ticks with empty queues and no intervening producer
calls contribute to `emptyNoPollMs`. This means OpenAL received no new
work over the measured span. It cannot identify which part of the
emulator stalled. `emptyWithPollMs` counts empty ticks with intervening
polls or submissions. `pendingMs` counts unscheduled backlog. Time in
excess of two 25 ms scheduler periods contributes to `lateTimerMs`.
`otherMs` holds ambiguous edges. The five bins sum to uncovered time.
`fences` overlaps those bins and measures time inside existing synchronous
waits, including the generation check. Never add it to the total.

Only aggregate counts and timings are written. The timing trace observes
the first window and sends event timestamps to the local runner at the
window boundary. That overhead can affect subsequent windows. Use the
ordinary run for sustained speed. This test measures the audio schedule
and cannot establish listener gain, speaker output or perceived quality.

## Separate browser waits from producer stalls

Run a third comparison using the same exports as above.

```sh
ENDURANCE_AUDIO_TRACE=passive node test/endurance.mjs > /private/passive.jsonl
```

Reading the checkpoint generation waits for the worker. During that wait
the browser can service proxied calls but its usual timers may stop.
`passive` records the Web Audio clock on the matching presentation
acknowledgement event, the signal used by ROMD to restore listener gain.
The harness then leaves the player alone for at least five audio seconds.
It checks the original generation change and runs the full playback test
afterwards. A missing acknowledgement, interrupted clock or overlapping
worker fence invalidates the measurement.

Read `audio.restore.passive`. The `ackMs` offset starts at reset.
`durationMs` measures the observed interval after acknowledgement and
includes any timer delay at its end. Compare `uncoveredMs`, `worstGapMs`,
`emptyNoPollMs` and `lateTimerMs` with the original trace. This interval is
part of `startup`. Never add the two. The normal input sequence starts
later in the restored scene, and earlier inputs can remain held between
segments. Use this diagnostic to locate stalls. Compare gameplay speed
with ordinary runs. An overlapping wait alone cannot establish what caused a gap.

## Measure producer work during the passive interval

```sh
ENDURANCE_AUDIO_TRACE=producer node test/endurance.mjs > /private/producer.jsonl
```

This variant enables the regular package's v2 load counters before
restore. It reads shared words at acknowledgement and at the end of the
same five-second audio interval, then disables collection. Compare with
`passive` to check diagnostic overhead. No extra guest polling is involved.

`audio.restore.passive.producer` reports unsigned 32-bit deltas for texture
loads, shader compiles, pipeline misses and shader translation. Times ending
in `Us` are microseconds. Work is counted as it completes and can cross
sample boundaries. Pipeline time includes shader work, and shader translation
includes glslang, Naga and queue submission. These timings overlap. Use
them to investigate correlation with gaps, without adding them or
attributing a specific gap to an individual operation.

## Locate the first four VI outputs

```sh
ENDURANCE_AUDIO_TRACE=fields node test/endurance.mjs > /private/fields.jsonl
```

This adds `audio.restore.passive.fields` to the producer report. The regular
worker timestamps valid guest scanouts in its VI ring. A scanout can repeat
an image and does not establish when RetroArch admitted a field or the GPU
displayed it. `atMs` uses host time relative to acknowledgement, so early
outputs can be negative. `intervalMs` starts at reset for VI 1 and at the
previous output thereafter.

`before` and `after` bracket each output using existing OpenAL polls and
timers plus reset, acknowledgement and the end of the passive interval.
`audioMs` uses the Web Audio clock relative to acknowledgement. Compare it
with the gap offsets. Work counters accumulate **from reset** and can
overlap. Several outputs can share a bracket. Use wide brackets as bounds
only. The run rejects stale, overwritten or incomplete observations.
This mode also enables the worker's EFB wait counters. Compare with a
separate `producer` run to check overhead.

Additional summaries cover the full passive interval. `longestVi`
measures the longest complete pair of consecutive post-acknowledgement
scanouts on the host clock, starting at `fromVi`. `largestGap` describes
the longest uncovered interval on the audio clock, taking the first on a
tie. Each offset starts at acknowledgement. Missing pairs and gaps that
round to zero at 0.01 ms resolution yield `null`.

`viInside` counts scanouts strictly inside the gap. Up to `viAmbiguous`
more could fall on either side of the sampled boundaries. `inner` and
`outer` bound graphics counter increases using snapshots inside and
around the hole. Check their host `spanMs` for timing uncertainty. When
there is no reliable interior pair, `inner` is `null`. A long operation
may complete outside the gap. These counters cannot establish its cause.

`viStalls` counts complete post-acknowledgement VI intervals strictly
longer than 50 ms before rounding. `durationMs` sums those host intervals.
`withInner` counts intervals with two separated snapshots strictly
inside. Their combined `inner` deltas give a lower bound on completed work.
`outer` includes uncertain edges, merging overlapping sample ranges before
counting increments. The earliest longest stall has its own timing and
bounds in `longest`. It is already included in the totals. Missing bounds
are `null`. Without any complete pair, `viStalls` itself is `null`.
These intervals can overlap audio gaps and can also occur during
continuous scheduled audio.

## Profile a cold restore against a repeat

Use the same checkpoint and regular package in a fresh Chromium session.
This example adds one repeat after 30 seconds of measured play.

```sh
ENDURANCE_SECONDS=60 ENDURANCE_SEGMENT_SECONDS=30 \
  ENDURANCE_AUDIO_TRACE=fields ENDURANCE_RESTORE_PROFILE=1 \
  node test/endurance.mjs > /private/restore-profile.jsonl
```

Compare the first and second `restored` records and their matching
`window.audio.restore.passive` reports. A repeat reuses the browser,
worker and graphics device. It can benefit from multiple caches at once.
Run a separate control without `ENDURANCE_RESTORE_PROFILE` to measure
observer overhead. The compiler trace flush and the final worker reads may delay first
input. Compare the passive intervals for attribution. Use an unprofiled
run for startup and gameplay decisions. A replay series cannot qualify
as sustained play.

- `compiler` counts Chromium Wasm tasks in the player renderer. Two page
  marks bracket the passive interval on the host clock. `elapsedMs` may
  differ from the Web Audio duration. `topTier`, `lazy` and `sync` report
  observed complete events and their thread CPU time. Parallel tasks
  can total more CPU time than elapsed time. Events crossing a mark are
  counted separately and excluded from CPU totals. Missing thread clocks
  yield `cpuMs: null`. A task still in flight when tracing ends might never
  produce a complete event. Keep categories separate because they can nest.
- `io.dvd.cpuWaitUs` measures guest CPU waits for disc results.
  `readUs` covers DVD thread work that can overlap those waits.
  `io.elapsedMs` spans instrumentation setup, state load, passive audio
  observation and generation acknowledgement.
- `io.efb` measures immediate and deferred EFB copy waits on the video
  thread during the fields observation. `behindUs` includes waits that
  ended with a FIFO backlog. These totals can overlap CPU and compiler
  work. They cannot establish which operations caused an individual gap.

The profile retains aggregate timings and counts. It discards trace
arguments and identifiers. Missing trace categories, dropped trace data
and invalid counter snapshots invalidate the observation. A zero count
only rules out recorded completions within the observed interval.

## Separate region execution from guarded single blocks

Use this paired experiment on a fresh player with the same disc, save,
host CPU placement and package for both runs. Set the normal endurance
inputs first. Use a private directory for the results.

```sh
for regions in 1 0; do
  ENDURANCE_SECONDS=30 ENDURANCE_AUDIO_TRACE=fields \
    ENDURANCE_RESTORE_PROFILE=1 ENDURANCE_RESTORE_REGIONS="$regions" \
    node test/endurance.mjs > "/private/regions-$regions.jsonl"
done
```

Both settings keep translation, installation and scratch warmup enabled.
Immediately before loading, both defer guarded single-block execution to
600 emulated fields after the checkpoint. Setting `1` permits dispatch
into generated regions. Setting `0` suspends it through the passive
interval. Both enable region dispatch afterwards. Omitting the variable
leaves normal execution and the standard 60-field policy alone.

Compare the first `restored.compiler` totals and `window.audio.restore.passive`
in each process. The first window's `audio.restore.regions` reports the
requested setting, verification transfers and observed guarded activation
offset. After profiling, both arms hold the setting for an additional
100 ms check before starting gameplay. The guest must advance. Only the
enabled arm may make transfers and it must make at least one. The check
avoids counting a prior slice carried through the load. It can delay first
input and shift work outside the reported intervals. Premature activation
or a missing activation at the requested offset fails the trial.

Changing execution changes guest progress and the work reached in five
seconds. The comparison measures sensitivity to region dispatch. It cannot
assign individual Chromium compiler batches to modules. Check the following
gameplay window for deferred costs. Use an ordinary run for qualification.

## Compare generated Wasm function sizes

Set the [endurance inputs](endurance.md) first. Use separate Chromium
launches with the same checkpoint, browser, package, CPU affinity and
duration. Reverse the order on a repeat. For an unprofiled comparison,
omit `ENDURANCE_RESTORE_PROFILE` in both arms.

```sh
for bytes in 0 24000; do
  ENDURANCE_SECONDS=30 ENDURANCE_AUDIO_TRACE=fields \
    ENDURANCE_RESTORE_PROFILE=1 ENDURANCE_FUNCTION_BYTES="$bytes" \
    node test/endurance.mjs > "/private/functions-$bytes.jsonl"
done
```

An unset target serves the ordinary package. Explicit zero runs the
instrumented control with the default formation. Values from 1 to 96000
request a fragment body size in bytes through the pinned translator.
The harness changes only the region adapter served on loopback. It passes
the same target into the module key. The verified package remains intact.
`start.manifestSha256` identifies the input package and
`start.regionAdapterSha256` identifies the experimental response.
These runs cannot qualify a release. Leave `ENDURANCE_RESTORE_REGIONS`
unset to retain cross-region dispatch and normal guarded activation.

Read `restored.regionFunctions` alongside `prepareMs`, `modules` and
`warmed`. The harness reads body lengths from the queued Wasm code
sections once during preparation. It reports the number of fragments,
their nearest-rank `p95` and `max` sizes, and the largest dispatcher
separately. `codeBytes` counts complete modules. A single oversized first
block can survive the target. `aboveTarget` counts surviving exceptions
and is null in the control. The translator can leave oversized continuation
blocks as exits. `budgetRefused` counts refusals under the continuation
budget and excludes those oversized blocks.

Compare queued `entries`, module counts and refusals before interpreting
a size reduction. Lost entries can move work into other execution paths.
Equal counts cannot prove identical guest coverage. Check `window.chained`
per emulated second, speed, motion and both audio intervals. A positive
transfer count proves some handoffs succeeded. The separate
`npm run test:region-continue` CPU differential checks specific entry sets,
taken branches, return state and invalidation against the interpreter.

## Split previously discovered blocks

Build the [regular worker](../emulatorjs/README.md) first. Keep its
frontend response file and objects in place. With the same toolchain
and source pins, run the following from the repository root.

```sh
npm run build:browser-dispatch -- region-xer region-rfi region-continue region-split
npm run test:region-rfi
npm run test:region-continue
node test/region-fe-oracle.mjs --split
node test/region-fe-oracle.mjs --split --no-fprf
export PATH="$DOLPHIN_SOURCE/.tools/python/bin:$DOLPHIN_SOURCE/.tools/emsdk/upstream/emscripten:$PATH"
cmake --build libretro-build/cmake --target dolphin_split_worker
node test/region-split/package.mjs
```

Set the [endurance inputs](endurance.md) and choose the same CPU affinity
for each launch. Leave `ENDURANCE_FUNCTION_BYTES` and
`ENDURANCE_RESTORE_REGIONS` unset. Reverse the order on a repeat.

```sh
for bytes in 0 24000; do
  ENDURANCE_SECONDS=30 ENDURANCE_AUDIO_TRACE=passive ENDURANCE_SPLIT_BYTES="$bytes" \
    node test/endurance.mjs > "/private/split-$bytes.jsonl"
done
```

Both arms load the same test-only RetroArch archive in place of the
bundle archive. `start.split` identifies the trial. Check
`probeArchiveSha256` for the paired worker, `manifestSha256` for the
input package, and `probeTranslatorSha256` and `regionAdapterSha256` for
the loopback modules. These runs do not qualify a player build.

Zero runs ordinary translation on the probe. A target from 1 to 96000
bytes asks the native emitter to group adjacent blocks in discovery
order. The original logical body still determines continuation budgets
and entry claims. Only then does the assembler substitute smaller Wasm
functions. If another member claimed any entries, the original body
remains in place. The target is an estimate. The exit code and dispatch
table change with each grouping, and individual blocks remain intact.

Each split reuses the block expressions from one discovery and lowering
pass. The probe pays for both the logical body and the extra function
wrappers. The ordinary translator can still retry oversized continuations.
The CPU checks compare the unsplit translation byte for byte and test
fragment ownership, nested calls, both branch outcomes, budget exits,
FPU refusal and invalidation against the interpreter.

`restored.regionFunctions.splits` records logical and physical body counts,
expanded fragments, trimmed fallbacks and the largest module by body
count. Compare these with queued entries, continuation refusals and
successful transfers per guest second. Check preparation time and both
audio intervals. For a separate Chromium compiler trace use
`ENDURANCE_AUDIO_TRACE=fields ENDURANCE_RESTORE_PROFILE=1`.

## Sample the guest worker during restore

After packaging the split worker, add these variables to a split trial.

```sh
ENDURANCE_DISPATCH_PROFILE=1 ENDURANCE_RESTORE_PROFILE=1 ENDURANCE_AUDIO_TRACE=fields \
  ENDURANCE_SPLIT_BYTES=0 ENDURANCE_SECONDS=30 node test/endurance.mjs
```

Use a fresh browser per arm. The profiler checks the probe archive and
symbol map against the same package receipt. A short sample identifies
one local CPU worker by its Dolphin execution loop. A second sample runs
across restore. Only samples inside the compiler trace's five-second
window, starting at the presentation reset acknowledgement, count.

`restored.dispatch.counts` partitions wall-clock samples by leaf. Divide
by `samples - counts.outside` for shares inside the guest loop. The
generated code buckets distinguish the external dispatcher, internal
dispatcher, exit stub and fragment bodies. Core leaves distinguish block
execution, cache lookup, region chaining and slow lookup. Inlining can
fold several operations into one leaf. Anonymous Wasm functions have
their own bucket because module-local indices can overlap. The page's
markers supply no CPU clock for this worker. Do not convert sample shares
to CPU milliseconds or treat the profiled launch as ordinary gameplay.

## Select functions seen just after restore

Use one four-core training launch per scene, followed by fresh browser
launches for each comparison. Keep the disc, save, bundle and worker
fixed. Set the ordinary [endurance inputs](endurance.md) first. Choose
a new output path outside the checkout in a private directory.

```sh
export ENDURANCE_SECONDS=30 ENDURANCE_SEGMENT_SECONDS=30
plan="$private/restore.plan"
ENDURANCE_AUDIO_TRACE=fields ENDURANCE_RESTORE_PROFILE=1 ENDURANCE_DISPATCH_PROFILE=1 \
  ENDURANCE_SPLIT_BYTES=0 ENDURANCE_SPLIT_RECORD="$plan" \
  taskset -c 2-5 node test/endurance.mjs
for mode in none sampled all; do
  ENDURANCE_AUDIO_TRACE=passive ENDURANCE_SPLIT_BYTES=24000 \
    ENDURANCE_SPLIT_PLAN="$plan" ENDURANCE_SPLIT_POLICY="$mode" \
    taskset -c 2,3 node test/endurance.mjs
done
```

Adjust the affinity to the machine. Repeat with four cores and reverse
the order on a second pass. For separate profiled comparisons, use the
same three policies with the tracing variables from the training run.
Keep the record variable unset during replay.

Training selects every distinct named guest fragment on sampled stacks
inside Dolphin's execution loop, including callers of helpers. This is
a sample of one scene. It can miss briefly executed code. The dispatch
report counts only the leaf of each sample. The private plan contains
sorted logical positions and a digest binding the probe archive, disc
key, ordered logical groups, entry ownership, code lengths and admitted
member information. No raw addresses, names or guest code are exported.
A different save with the same roster can use the same plan. Check the
save independently for matched comparisons.

All three policies pay the same native translation cost, including
generating alternative bodies. At assembly, `none` keeps all logical
functions, `sampled` expands only sampled functions with intact entry
ownership, and `all` expands every eligible function. Trimmed claims keep
the original body in all three. A mismatch during preparation prevents
the session from enabling regions. The ordinary zero-byte control omits
the extra native emission and is a different baseline.

Require the recording's `restored.planSha256` to match `start.planSha256`
on each replay. Compare `restored.regionFunctions.selection` for requested,
eligible and sampled counts and `splits.expanded` for actual substitutions.
Reject missing windows and check transfer rates alongside audio coverage
and guest speed. These policies are private tests of the same scene. They
do not learn or store a profile in the shipped browser player.

## Check for hidden startup delays

In passive and field observations, `audio.restore.passive.loadReturnMs` and
`loadAckMs` use wall time from entry to the save-load callback. The
presentation reset acknowledgement can occur before the callback returns.
The existing `ackMs` uses the audio clock and starts at the driver reset.

`passive.firstSignalMs` measures time from acknowledgement to a scheduled
signal-bearing buffer. It is zero if a buffer straddles acknowledgement,
can extend into the gameplay interval, and is null if no such buffer was
observed before the first window ended. Compare `leadP05Ms`, `leadP50Ms`
and `leadP95Ms` within the passive interval alongside uncovered time.
A larger queue can cover stalls while increasing latency. These values
exclude hardware latency and cannot establish speaker output.

## Restore during compilation

Use one fresh session with the regular player and no startup or function
trial. Keep the save, CPU affinity, package and browser version in your
local comparison record.

```sh
ENDURANCE_AUDIO_TRACE=early ENDURANCE_SECONDS=30 node test/endurance.mjs > /private/early.jsonl
```

This stages the checkpoint as soon as the player starts and requires
preparation to still be in progress immediately before loading. The first
15 seconds after reset acknowledgement are passive. The runner checks
the load generation and waits for the compiler before measuring normal
playback. Compare `audio.restore.passive.early.firstFive`, `nextTen` and
`full` separately. The fixed windows exclude timer overshoot. Check the
later interval for displaced gaps and compare the time to readiness.
A silent scheduled buffer still provides coverage.

Use `early.baselineMs` and `early.untilPlayback` to check the entire
interval from acknowledgement until the input test begins. The portion
between 15 seconds and that baseline is `early.after15`, or null for an
exact boundary. Compare `early.first45` across arms to catch a stall moved
into gameplay. Exclude a null result from equal-duration comparisons.
Check `restored.regionCounts` for equivalent work and
`restored.translationPacing` for actual exposure. These counters record
timer waits and elapsed time. They cannot establish audible output or
time to first input in an embedding application.

### Translation pacing

Run the early restore above as the control. Repeat it with
`ENDURANCE_TRANSLATION_PACING=1` on the same package and save, reversing
the order on the next pass. The request appears in
`start.translationPacingRequested`. The runner checks that the worker
created a pacer exactly when requested. Zero waits mean that the trial
did not delay translation, as expected after preparation has finished.

Keep this experiment out of normal playback. Delaying translation can
reduce gaps during the first five seconds yet leave too little guest
CPU time later. Compare the full 45 seconds, preparation time and
gameplay speed before considering a change to the default.
