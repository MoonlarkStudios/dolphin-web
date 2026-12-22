# Comparing native Dolphin with the browser players

The original native comparison uses two NTSC GameCube scenes at one new picture per
field. The [paired worker comparison](#pair-native-and-emulatorjs-worker-playback) uses five scenes. The [five-scene suite](#compare-direct-playback) exercises browser
playback on Linux x86-64 at multiple cadences. Supply your own disc and
a trusted raw state from the pinned browser player. Keep the state, disc
and raw reports private. Use an isolated machine with no competing builds
or GPU workloads when recording timings.

The [JIT64 and browser instruction study](../../compiler/machine-code.md)
uses a separate diagnostic executable and unscored launches. Its raw
profiles include guest instructions and generated code. Keep them private.

## Build

Start with the [EmulatorJS source build](../../emulatorjs/README.md#qualify-an-upstream-change)
including the guest profile and standalone player. For native Dolphin use
Clang or GCC, CMake, Ninja, Python 3, Git, tar and the Linux NoGUI development
dependencies, including X11, XInput, XRandR, libudev and ALSA. Run from the
project root, with `DOLPHIN_SOURCE` pointing at the same port checkout.

```sh
CC=clang CXX=clang++ JOBS=6 npm run build:desktop
python3 -B test/desktop/build.py --verify
```

The [builder](build.py) reads the [nested Dolphin revision](../../scripts/runtime.json)
and exports Git objects recursively at the exact submodule commits. This
keeps the port's modified working files out of the native engine. It applies
the [probe](probe.patch) in a disposable source tree and builds a Release
NoGUI player. The executable, system data and hashes stay under the ignored
`emulatorjs-build/desktop/`. A failed rebuild invalidates the previous
receipt. The native build requires no disc or save.

## Run

Use an X11 display with hardware Vulkan and a browser with hardware WebGPU.
The native window opens at 640 × 480. Each native process gets a temporary
user directory, dual-core JIT64, HLE audio with zero desktop volume, 1×
internal resolution and VSync off. Browser processes use the existing
[guest replay](../../BENCHMARK.md#profiling-by-emulated-field).

```sh
export GAMECUBE_DISC=/absolute/path/to/disc.rvz
export GAMECUBE_STATE=/absolute/path/to/checkpoint.sav
export DOLPHIN_LINUX_GPU=1
npm run --silent bench:desktop -- unlimited forward
npm run --silent bench:desktop -- paced reverse
npm run --silent bench:desktop -- unlimited reverse
npm run --silent bench:desktop -- paced forward
```

Swap the first player on the next scene. `forward` starts with desktop,
then standalone WebGPU and, in paced mode, the EmulatorJS worker. `reverse`
inverts that order. The runner clears inherited `BENCH_*` controls, checks
the same files before and after each trial and emits one JSON record to
stdout only after the comparison passes. It writes progress to stderr.

Append `trace` after the order to collect Chromium's emulation-thread CPU
clock for the same VI window, for example
`npm run --silent bench:desktop -- unlimited forward trace`. Compare these
trials separately. The native probe uses the thread CPU clock in both modes.

### Pair native and EmulatorJS worker playback

Use the verified desktop build above and the `build:guest-hosts` worker
archives with the five [playback inputs](#compare-direct-playback). Supply
canonical nested Linux CPU masks for two and four distinct physical cores.
Use a new private output directory for each campaign.

```sh
DOLPHIN_LINUX_GPU=1 node test/desktop/matched-hosts.mjs run "$OUT" "$INPUTS" 2-3 2-5
node test/desktop/matched-hosts.mjs check "$OUT"
```

The runner alternates the first player within 12 pairs and repeats D at
the end in reverse order. Both players enable idle synchronization. Native
JIT64 uses Dolphin's 1× throttle. EmulatorJS runs mode 30 with normal audio
and RetroArch pacing. Both measure the same 1,440 fields after 300 warmup
fields. The offline check reconciles the six periods, controller poll count
and input hash, arithmetic, installation, core affinity and audio evidence.
It checks the recorded input and build digests without reopening private
files. Keep the suite directory private.

`guestSecondsPerWallSecond` shows paced progress. `cpuRatio` divides
worker emulation-thread CPU milliseconds per guest second by the native
value. It excludes other threads and GPU work. RetroArch's field timer
remains active, so this comparison cannot establish uncapped throughput.
`repeated` counts observed duplicate presentations. C and E normally
repeat 720 times. Native callbacks can straddle sample boundaries by one
swap. A pending swap is excluded from the duplicate count.

### Profile the current region compiler

Use the same [five inputs](#compare-direct-playback) and verified native
build as above. Build the regular player, the region planner and the
instrumented workers from the same source tree. Choose one Linux CPU
mask covering four distinct physical cores. Use a fresh directory for
`OUT` under a private parent. Run from the project root.

```sh
npm run build
npm run build:emulatorjs
npm run build:direct-regions
npm run build:guest-hosts
DOLPHIN_LINUX_GPU=1 node test/desktop/matched-hosts.mjs profile "$OUT" "$INPUTS" 8-11
node test/desktop/matched-hosts.mjs check-profile "$OUT"
```

The [runner](matched-hosts.mjs) launches native Dolphin, an unsampled
mode 30 worker and a separate CPU-sampled worker. It alternates this
order with its reverse across D, A, B, E, C and D again. Only the first
two kinds of launch contribute to `cpuRatio`. The sampled worker must
have the same input, region plan, controller replay and field clock.
Its speed score must be absent (`null`). A capture that lacks named
fragments or fails to account for the thread clock fails the check.

The [summary](region-profile.mjs) reports `attribution.percent` and
`top1`, `top10` and `top100` as percentages of the **entire sampled
emulation thread**. The three ranks overlap. They describe the hottest
named fragments within that launch. Never add them together. See the
[baseline](../../compiler/baseline.md) for interpretation. Keep every
report private, including partial runs. Leave the inputs, scripts and
builds unchanged until the campaign finishes.

### Include the direct browser host

Build the [direct player](../../browser/README.md) and its separate instrumented
engine. Use `--direct` for paced comparisons. This adds a fourth player after
the EmulatorJS worker in forward order and before it in reverse order.

```sh
npm run build:direct
npm run build:browser-probe
npm run --silent bench:desktop -- paced forward trace --direct
npm run --silent bench:desktop -- paced reverse trace --direct
```

The runner checks the probe digest before substitution in a fresh Playwright
context. Only this context sees the instrumented engine. The direct host and
the EmulatorJS worker budget fields externally with Dolphin's throttle off.
Both report the guest CPU clock, break and resume marks, and code generation
counters. The direct target supports ordinary, traced and CPU-sampled
runs with host pacing.

Use the six guest intervals for speed and CPU comparisons. The browser profile
also observes swaps and AudioWorklet underrun events after restore, including
warmup. The first five wall seconds can span fewer fields on slow machines.
Each underrun counts a short worklet callback, so a single gap can account for
many events. The timer does not measure audio fidelity or input latency.

### Compare direct dispatch and block exits

Build the ordinary direct player as above, then run the four instrumented
configurations against the same three reference players.

```sh
npm run build:browser-dispatch
npm run test:dispatch
node test/guest-oracle.mjs --direct
npm run --silent bench:desktop -- paced forward trace --direct block exit both
npm run --silent bench:desktop -- paced reverse trace --direct block exit both
```

| Direct probe | Reported mode | Compiled block callback | Unprofiled block exit |
| --- | ---: | --- | --- |
| Baseline | 0 | Indirect | Indirect |
| `block` | 8 | Direct | Indirect |
| `exit` | 9 | Indirect | Direct |
| `both` | 10 | Direct | Direct |

Each name adds one trial after the direct baseline. Build and check a
subset with matching arguments, for example `npm run build:browser-dispatch -- both`
and `node test/guest-oracle.mjs --direct both`. Both commands include the
baseline. Omitting the names selects `block`, `exit` and `both`.
The runner verifies the requested mode against the staged
interpreter after restore and watches each manifest throughout the comparison.
The direct experiments require paced playback. For CPU attribution replace
`trace` with `cpu` to sample **all** browser players. Rebuild older probes
first. Each direct probe now pins its own symbol map in the manifest.
Only the local runner reads the map. Timer comparisons remain trace-only.

The [WASM test](../dispatch/run.py) stages the pinned source in a temporary
directory. It compiles Dolphin's callback loop, operand layouts, interpreter
callback, compiled block callback and exit code with the real static link
resolver. The [fixture](../dispatch/scan.cpp) supplies deterministic instruction
bodies, CPU, cache and performance counters. It checks indirect call counts
separately, then compares architectural state, cycle accounting, profiling
and cache activity with the baseline. This includes a compiled prefix followed
by an instruction that faults before the normal exit. The call counters stay
out of timed builds. The [instruction oracle](../guest-oracle.mjs) loads the
selected engines under Node with JSPI enabled. It compares generated
code with the PowerPC interpreter separately because it bypasses the scanner.

### Compare guest CPU time at matched picture counts

Use the same local disc, checkpoint and GPU setup. Run from the repository
root with two distinct physical cores. These commands need the direct
player and the pinned compiler. There is no native desktop replay here.

```sh
npm run build:direct
npm run build:browser-dispatch -- both lookup select masked
npm run test:dispatch
node test/guest-oracle.mjs --direct both lookup select masked
taskset -c 2,3 npm run --silent bench:desktop -- matched forward both lookup select masked
taskset -c 2,3 npm run --silent bench:desktop -- matched reverse both lookup select masked
```

| Probe | Mode | Change relative to `both` |
| --- | ---: | --- |
| `both` | 10 | Control with direct block dispatch and optimized exits |
| `lookup` | 12 | Check the live fallback cache slot after an unresolved static link |
| `select` | 13 | Emit WebAssembly selects and one store for integer comparison results |
| `masked` | 11 | Reuse the [eager floating-point guard](../../BENCHMARK.md#guarded-single-precision-arithmetic) |

Build all probes for a comparison together. The builder publishes
`comparison.json` after the requested links succeed. The direct oracle
and comparison runner verify the baseline and requested manifests against
that list. Rebuild the group after switching to a different subset.

The matched runner accepts at least two distinct direct probe names.
It enables full idle synchronization and the [picture trace](#trace-repeated-pictures)
on the regular timer. Both the completed swap trace and Dolphin's counter
must show 1,440 fresh pictures. Period and cumulative counts may each
differ by one picture at a 240-field boundary and must agree at the end.
Input, guest time, arithmetic mode, engine identity
and synchronization are checked before comparing results. A failed check
aborts the comparison.

Compare `guest.thread.all.cpuMs` along with `guest.blocks`, speed,
slow fields, canvas gaps and audio. For separate CPU sampling, use the
single-player trace below with `BENCH_CPU=1 BENCH_CONTROL=sync-idle`.
Sampling perturbs timings and is excluded from the matched runner.

### Measure generated blocks and linked pairs

Use the same setup as the [matched comparison](#compare-guest-cpu-time-at-matched-picture-counts).
Build these probes together. Run the two orders and the separate
diagnostic for each checkpoint.

```sh
npm run build:browser-dispatch -- both frame loads chain census
npm run test:dispatch
node test/guest-oracle.mjs --direct both frame loads chain census
taskset -c 2,3 npm run --silent bench:desktop -- matched forward both frame loads chain
taskset -c 2,3 npm run --silent bench:desktop -- matched reverse both frame loads chain
BENCH_HOLD_A=1 BENCH_TRACE=1 BENCH_PROFILE=guest BENCH_PICTURES=1 \
  BENCH_CONTROL=sync-idle BENCH_VARIANT=census \
  taskset -c 2,3 node test/benchmark.mjs direct
```

| Probe | Mode | Change relative to `both` |
| --- | ---: | --- |
| `loads` | 14 | Omit incoming integer register values proven dead |
| `frame` | 15 | Declare only the additional locals the block uses |
| `chain` | 16 | Dispatch complete compiled successors from a typed loop |
| `census` | 17 | Count executions with `frame` and `loads` together |

The [diagnostic](../../ARCHITECTURE.md#counting-execution-and-pairing-opportunities)
sets `speedPercent` to null and cannot enter a timed comparison.
It requires eligible links during warmup and measurement. Zero prediction
hits are valid when both phases saw links.
Divide `guest.census` totals by `entries` for execution-weighted averages.
`ops` counts the source span, including skipped operations. `locals`
excludes the state parameter. `present - loaded` counts omitted prologue
loads. `skipped` counts entries that omit at least one.

Within `guest.census.pairs`, `linked` counts eligible adjacent entries,
`self` counts backedges to the same handle and `returns` counts A→B→A
returns with distinct A and B. `predicted` includes overlapping hits.
Divide `disjoint`, `disjointNoCalls` and `disjointSimple` by **all**
compiled entries to estimate the fraction of dispatches a bounded pair
could avoid. The last two restrict the first body to no emitted calls,
or at most integer memory helpers and fused multiply-add. Even calls
behind cold guards count. These totals measure opportunities only.

### Measure bounded paths and test the compiler

Use the same disc, state and direct host as above. To build just the
control and diagnostic, run the following from the repository root.

```sh
npm run build:browser-dispatch -- census both
npm run test:dispatch
node test/guest-oracle.mjs --direct census both
BENCH_HOLD_A=1 BENCH_TRACE=1 BENCH_PROFILE=guest BENCH_PICTURES=1 \
  BENCH_CONTROL=sync-idle BENCH_VARIANT=census \
  taskset -c 2,3 node test/benchmark.mjs direct
```

The oracle runs the [two- to four-block prototype](../../ARCHITECTURE.md#joining-generated-blocks-in-the-oracle)
on `both` with floating-point result flags off and on. The last command
collects [ordinary transitions](../../ARCHITECTURE.md#observing-live-transitions)
in a fresh browser. Repeat it with each checkpoint in both orders.
Rebuild the full comparison set together before switching experiments.

Within `guest.census.paths`, divide `stateful`, `cold` and `admitted`
by `linked` to describe resolved links. For estimated dispatch coverage,
divide `two`, `four` and `eight` by **all** `guest.census.entries`.
`wide4` and `wide8` use up to 1,024 sources. `any4` and `any8` omit
the prediction check. `loads` counts target prologue loads on the
eight-block paths with up to 256 sources. Compare `adjacent` and
`retained` against that count or against all `guest.census.loaded`
loads, stating the denominator. None of these counters measures speed.

### Run the four-block gameplay probe

Use the same local disc and restored state as the matched CPU comparison.
Select the experimental direct build explicitly. Build the ordinary
dispatch control and candidate together and run both orders per save.

```sh
npm run build:browser-dispatch -- both join
node --test test/native.mjs test/guest.test.mjs
npm run test:dispatch
node test/guest-oracle.mjs --direct both join
taskset -c 2,3 node test/desktop/run.mjs matched forward both join
taskset -c 2,3 node test/desktop/run.mjs matched reverse both join
```

Mode 18 adds `guest.join` to the [direct CPU comparison](../../ARCHITECTURE.md#phase-4m-four-block-gameplay).
Check `captured` bytes, `denied` captures, `missing` observations with
unavailable bodies and `untracked` target observations before interpreting
coverage. `installed`, `rejected`, `bytes` and `skipped` describe modules
and omitted initializers at compile time. `compileMs` includes selection,
installation and freeing the captured bodies during warmup. Capture and
training costs precede that timer.

During measurement, `attempts = full + stops + halts`. Divide `inside`
by all compiled block entries (`guest.blocks`) to measure how often the
next block started inside the same function. Divide `full` by `attempts`
for the four-block completion rate. `barriers` counts stops before link
resolution. The remaining stops missed a live target. Compare the whole
experiment, including its extra helper and dispatch checks, against
`both`. Keep the original fresh-picture and input checks enabled.

For separate sampling, repeat this command for `both` and `join` with
each input. Keep sampled trials out of the speed comparison.

```sh
BENCH_HOLD_A=1 BENCH_TRACE=1 BENCH_CPU=1 BENCH_PROFILE=guest BENCH_PICTURES=1 \
  BENCH_CONTROL=sync-idle BENCH_VARIANT=join \
  taskset -c 2,3 node test/benchmark.mjs direct
```

`guest.thread.all.cpuProfile.estimatedMs.joinBoundary` counts samples
in the core's `advance` import and its typed scanner callback. Check
their names against the linked symbol map when changing toolchains.
An internal transition calls the import once whether it proceeds or
stops, so its invocation count is `inside + stops`. Code inlined into
the outer scanner remains in `dispatch`. Samples in generated functions
remain in `generated`, including any work inlined into them.

### Isolate four-block dispatch costs

Build `both` and `join` together as described above. The three additional
names below are matched replay settings for the same `join` binary. Use
the names only with `matched`. The build and oracle commands still take
physical engine names.

| Trial | Measured work after warmup | `guest.join.policy` |
| --- | --- | ---: |
| `both` | Direct block dispatch and optimized exits | — |
| `join-idle` | Keep the scanner and helper branches, skip marking and lookup | 3 |
| `join-track` | Also record stateful helper calls | 2 |
| `join-lookup` | Also look up and count eligible paths, continue through ordinary dispatch | 1 |
| `join` | Execute eligible paths with all boundary guards | 0 |

Use fresh processes and the same local disc and state for both orders.
For the [Phase 4N comparison](../../BENCHMARK.md#phase-4n-four-block-dispatch-costs)
we ran A forward, B reverse, B forward and A reverse. The two lists
put different settings in the middle position.

```sh
# Scene A
for order in forward reverse; do
  taskset -c 2,3 node test/desktop/run.mjs matched "$order" both join-idle join-track join-lookup join
done
# Scene B, after switching both input variables
for order in reverse forward; do
  taskset -c 2,3 node test/desktop/run.mjs matched "$order" join-track join-lookup join both join-idle
done
```

Group by `row.target`. All four experimental settings have
`row.variant === 'join'` and `guest.dispatch === 18`. The runner checks
the policy reported by the CPU, real warmup attempts and measured
activity. It also compares installation counts, rejected paths, module
bytes and omitted initializers. These totals cannot establish identical
machine code. Keep the same build and host scripts across orders.

Use `guest.thread.all.cpuMs` for the emulation thread. For each scene
average both orders per setting before computing differences. Check
the sign of each difference in each order too. The [design notes](../../ARCHITECTURE.md#phase-4n-measuring-dispatch-costs)
explain what each comparison can establish.

### Compare compiled block entry

Build the control, original four-block scanner and new scanner together.
`entry` is a direct replay probe (mode 19). It shares the `join`
compiler, training budget, execution policies and input checks. Only
a complete compiled callback at the block's entry address can trigger
lookup.

```sh
npm run build:browser-dispatch -- both join entry
npm run test:dispatch
node test/guest-oracle.mjs --direct both join entry
```

For the [Phase 4O comparison](../../BENCHMARK.md#phase-4o-compiled-block-entry),
use the same local inputs and two physical CPU cores as above. Run each
list in forward and reverse order. We ran A forward, B reverse, B
forward and A reverse. Keep the same host and build for all four groups.

```sh
# Scene A, repeat with reverse
taskset -c 2,3 node test/desktop/run.mjs matched forward \
  both join entry entry-lookup join-lookup join-track entry-track

# Scene B, repeat with forward
taskset -c 2,3 node test/desktop/run.mjs matched reverse \
  entry-lookup join-lookup join-track entry-track both entry join
```

The runner resolves `entry-track`, `entry-lookup` and `entry-idle` to
the physical `entry` engine. They use the [same policies](#isolate-four-block-dispatch-costs)
as the corresponding `join` trials. Use `row.target` to distinguish
them. Check preparation totals, warmup and measured attempts, internal
transitions, picture delivery and audio before interpreting speed.
Compare `entry` with `join` for the effect on joined execution and
with `both` for the remaining gap to ordinary dispatch.

### Compare warm regions and count conditional branches

Use the same checkpoint and underlying disc for both probes. The pinned
standalone optimizer reads the raw disc header to key its cache. A
compressed image can boot without activating that optimizer. Supply a
local raw image to both standalone arms. If converting, preserve the
entire disc and compare the logical digest before using the copy. Keep
images, checkpoints and raw results outside version control.

Start from the regular standalone and direct builds described above.
Set `GAMECUBE_DISC`, `GAMECUBE_STATE` and a private, empty `OUT` directory
for this scene. Keep the inputs, browser and build digests fixed between
invocations. Use the same two physical cores throughout.

```sh
npm run build:guest-regions
npm run build:browser-dispatch -- both census
node test/guest-oracle.mjs regions
node test/guest-oracle.mjs --direct both census
npm run check:upgrade

region_trial() {
  BENCH_PROFILE=guest BENCH_TRACE=1 BENCH_CONTROL=unlimited BENCH_HOLD_A=1 \
    BENCH_VARIANT=regions BENCH_REGIONS="$1" \
    taskset -c 2,3 node test/benchmark.mjs webgpu > "$OUT/$1-$2.json"
}
region_trial diagnostic 1
region_trial off 1
region_trial on 1
region_trial on 2
region_trial off 2
node test/compare-regions.mjs "$OUT/off-1.json" "$OUT/on-1.json" \
  "$OUT/on-2.json" "$OUT/off-2.json" "$OUT/diagnostic-1.json"
```

For a second scene, use a separate output directory. Run its on-first
pair before its off-first pair. Always give the [comparison](../compare-regions.mjs)
the two pairs in the argument order above. Negative changes mean less
time. Each invocation prepares its own cache in a fresh context, closes
the cold player, then opens the measured player. The enabled arm waits
for the warm optimizer pass before the common three-second settling
interval. The 300-field replay warmup starts after restoring the save.
For a paced check set `BENCH_CONTROL=sync-idle` in the function above.
Keep paced observations separate from the unlimited comparison.
Only the diagnostic enables the execution counters. It reports no speed.

The comparison checks the plan counts, warm loads, installation snapshots,
browser, replay identity, arithmetic, guest clocks and fresh pictures.
It cannot verify that two separate files represent the same disc or state.
Check those identities independently. The standalone player exposes
Dolphin's fresh presentation count per period. Only the direct host has
the additional picture trace.

For the branch counts run the [direct census](#measure-generated-blocks-and-linked-pairs)
twice per scene, in opposite scene order. The original compressed disc
works here. Verify that the same input and clock checks pass across both
hosts with `compareGuest` and that all 1,440 pictures are fresh. Under
`guest.census.fallthrough`, divide `disjoint` by `guest.census.entries`
to estimate the dispatch opportunity. The register counts use every
eligible continuation, including overlaps. See the
[definitions and limits](../../ARCHITECTURE.md#phase-5b-compiler-measurements).

### Compare direct region execution

Use the [direct region build](../../browser/README.md#experimental-region-compilation)
and the same raw disc, state, private `OUT` directory and CPU affinity
rules as the standalone test above. Set `GAMECUBE_DISC` and
`GAMECUBE_STATE` for each scene. On the Linux hardware WebGPU setup
use `DOLPHIN_LINUX_GPU=1`. Record and verify the inputs and staged
engine digests before and after each replay. Run serially.

```sh
npm run build:direct-regions
npm run build:browser-dispatch -- region-modes regions both
node test/guest-oracle.mjs --direct both regions region-modes

direct_region_trial() {
  BENCH_PROFILE=guest BENCH_TRACE=1 BENCH_HOLD_A=1 BENCH_PICTURES=1 \
    BENCH_CONTROL=sync-idle BENCH_VARIANT="$1" BENCH_REGIONS="$2" \
    taskset -c 2,3 node test/benchmark.mjs direct > "$OUT/$3.json"
}
direct_region_trial region-modes diagnostic modes
direct_region_trial regions diagnostic diagnostic
direct_region_trial regions off off-1
direct_region_trial regions on on-1
direct_region_trial regions on on-2
direct_region_trial regions off off-2
node test/compare-regions.mjs "$OUT/off-1.json" "$OUT/on-1.json" \
  "$OUT/on-2.json" "$OUT/off-2.json" "$OUT/diagnostic.json" "$OUT/modes.json"
```

Reverse the order of the two pairs for the second scene. Keep the arguments
to the comparison in the order shown. The off and on trials use the same
probe engine with combined dispatch and exits. Preparation precedes restore.
Use only the two diagnostic runs for region coverage and scanner counts.
They intentionally omit speed. The oracle checks individual compiled
programs, leaving full region transitions to separate verification.

For a separate pair, prefix each timing invocation with `BENCH_DISPLAY=1`
and use fresh output names. Inspect `profile.display` for canvas submissions
and reported drops during the 1,440 fields. Substitute the pair in the same
order in the comparison to recheck eligibility. Keep these runs separate
from the primary timings. The ordinary profile includes warmup.

### Compare guarded floating-point regions

Start with the [direct setup](#compare-direct-region-execution), including
the raw disc, matching checkpoint, private output directory, browser
and CPU affinity. Pick a picture cadence from independent baseline
replays **before** comparing builds. Use `full` for 240 new pictures per
240 fields and `half` for 120. The latter requires the other 120 fields
per period on average to be explicit duplicate decisions. A pending or
missing picture fails either comparison.

```sh
npm run build:direct-regions
npm run build:browser-dispatch -- region-fe regions region-modes both
node test/guest-oracle.mjs --direct both regions region-fe region-modes
npm run test:region-fe

run_direct_region() {
  BENCH_PROFILE=guest BENCH_TRACE=1 BENCH_HOLD_A=1 BENCH_PICTURES=1 \
    BENCH_CONTROL=sync-idle BENCH_VARIANT="$1" BENCH_REGIONS="$2" \
    taskset -c 2,3 node test/benchmark.mjs direct > "$OUT/$3.json"
}
observe_region() {
  BENCH_DISPLAY=1 BENCH_QUEUE=observe run_direct_region "$1" on "$2"
}
cadence=full
run_direct_region region-fe diagnostic fe-diag
observe_region regions base-1
observe_region region-fe fe-1
observe_region region-fe fe-2
observe_region regions base-2
run_direct_region regions diagnostic base-diag
node test/compare-region-fe.mjs compiler "$cadence" \
  "$OUT/base-1.json" "$OUT/fe-1.json" "$OUT/fe-2.json" "$OUT/base-2.json" \
  "$OUT/base-diag.json" "$OUT/fe-diag.json"

observe_region region-fe queue-base
BENCH_DISPLAY=1 BENCH_QUEUE=bounded run_direct_region region-fe on queue-bounded
node test/compare-region-fe.mjs queue "$cadence" "$OUT/queue-base.json" "$OUT/queue-bounded.json"
```

Reverse pair order between scenes. The compiler comparison expects the
baseline-first pair first, regardless of execution order. It checks plan
consistency within each variant because the two compilers can emit
different entries. Both variants enable region execution. `region-fe`
is a probe available only in the direct benchmark. Its separate
[region oracle](../region-fe-oracle.mjs) checks CPU state, memory, PC,
NPC and cycle budget against Dolphin. Run it before replay.

Use the final two trials to investigate the presenter independently.
The [queue probe](../display-queue.mjs) runs in the Playwright worker
only. It distinguishes rejected submissions, queue drops and hidden-tab
losses. Report how long frames waited alongside the rate of new pictures.

### Compare direct playback

Use the [guarded build and both oracles](#compare-guarded-floating-point-regions).
The [suite](../playback-suite.mjs) launches twelve fresh Chromium processes
in sequence. Run on an idle host with two physical cores selected as above.
In a private input directory, supply five matching pairs of uncompressed
disc images and raw browser saves. Use filenames `A.iso` and `A.sav`
through `E.iso` and `E.sav`. Symlinks work. Check the scenes and input
response visually before timing. Keep the inputs, identifiers, captures
and individual reports outside version control.

| Scene | Replay | Required picture evidence |
| --- | --- | --- |
| A | Race in progress | 1,440 fresh |
| B | Active fight | 1,440 fresh |
| C | Indoor room | 120 fresh every 240 fields |
| D | First-person exterior with effects | Stress only, count explicit repeats |
| E | Outdoor lookout over water | 120 fresh every 240 fields |

Set `INPUTS` to that directory and `OUT` to a new directory name. For example,
with the Linux hardware adapter and the same affinity as the measurements,

```sh
DOLPHIN_LINUX_GPU=1 taskset -c 2,3 node test/playback-suite.mjs run "$OUT" "$INPUTS"
node test/playback-suite.mjs check "$OUT"
```

The runner checks game headers and file identities, freezes the probe
manifest and host sources, and writes a private digest list after a complete
run. The offline check compares the saved reports with that list and repeats
the evidence checks. Keep the whole directory together.

Both arms use `region-fe`, regions on, sync on idle and the bounded queue.
The control uses `BENCH_SPLIT=off BENCH_AUDIO_START=observe`. The candidate
uses `BENCH_SPLIT=on BENCH_AUDIO_START=serviced`. A second pair on A changes
one switch at a time. The [comparison](../compare-playback.mjs) fixes the
schedule and cadence before launch. It requires the same input trace,
arithmetic, guest clocks, browser, compiler plan and full CPU installation
within a scene. D uses the existing paced picture check with at most 10%
shortfall per period, accounts for all swaps and always suppresses speed.
Missing or pending pictures fail all five scenes. Never reclassify a
failed fixed-cadence scene as D.

Compare first nonzero output, total signal and the longest stretch of zeros
alongside underruns and mixer fills. See the [measurement boundaries](../../ARCHITECTURE.md#phase-5e-playback-probes)
and [results](../../BENCHMARK.md#phase-5e-playback).

### Compare mixer input after restore

Use the [same five inputs and cadence checks](#compare-direct-playback)
and the [guarded build prerequisites](#compare-guarded-floating-point-regions).
Build the direct probes in one invocation. Use a new private output path.

```sh
npm run build:direct-regions
npm run build:browser-dispatch -- region-audio region-fe both regions region-modes
node test/guest-oracle.mjs --direct both regions region-fe region-modes region-audio
npm run test:region-fe
DOLPHIN_LINUX_GPU=1 taskset -c 2,3 node test/playback-suite.mjs run-audio "$OUT" "$INPUTS"
node test/playback-suite.mjs check "$OUT"
```

The ten replays alternate the first arm across A, B, E, C and D.
Both arms use the instrumented mixer, bounded presentation, split recovery
and audio service during admission. `measured` leaves the refill policy
alone. `reserve` caps pulls during startup. Compare both
[mixer snapshots and the worklet evidence](../../ARCHITECTURE.md#phase-5f-mixer-and-cpu-diagnostics).
An offline check uses the suite recorded in the manifest. Keep different
suites in separate directories.

For a separate transition diagnostic, start with a clean benchmark
environment and one input. Do not compare speeds from diagnostic runs.

```sh
GAMECUBE_DISC="$INPUTS/D.iso" GAMECUBE_STATE="$INPUTS/D.sav" \
  DOLPHIN_LINUX_GPU=1 BENCH_PROFILE=guest BENCH_TRACE=1 BENCH_HOLD_A=1 \
  BENCH_PICTURES=1 BENCH_CONTROL=sync-idle BENCH_VARIANT=region-audio \
  BENCH_REGIONS=diagnostic taskset -c 2,3 node test/benchmark.mjs direct > "$OUT-transition.json"
```

### Compare direct and EmulatorJS region playback

Follow the [Linux scheduler prerequisites](#trace-runnable-waits-and-picture-repeats),
[EmulatorJS build](../../emulatorjs/README.md#build-and-play) and
[direct compiler setup](../../compiler/README.md). Use the same five
private disc and save pairs for both hosts. Set `INPUTS` to the directory
containing `A.iso`, `A.sav` through `E.iso`, `E.sav`. Select the cadence
before the test. A and B must deliver 240 fresh pictures per period, C
and E deliver 120, and D is a full-rate scene where repeats are measured.
Use a fresh private output directory and replace the nested masks below
with two and four physical cores on the test machine.

```sh
npm run build:direct-regions
npm run build:browser-dispatch -- region-continue region-rfi region-unmatched region-xer
npm run build:guest-hosts
npm run test:region-continue
npm run test:region-unmatched
npm run test:region-rfi
node test/guest-oracle.mjs --direct region-continue region-unmatched region-rfi region-xer
npm run check:upgrade
export DOLPHIN_LINUX_GPU=1
node test/host-suite.mjs run "$OUT/matrix" "$INPUTS" 2-3 2-5
node test/host-suite.mjs check "$OUT/matrix"
```

Before timing, `test:region-continue` also checks graphics FIFO stores
against the interpreter with both floating-point flag settings. The
[probe](../region-gather-cases.mjs) checks both sides of a 32-byte burst,
end-of-buffer wrap, leftover bytes, and a same-block read after a store.
It uses an unlinked command processor so no video thread consumes the
test data. Live CPU and GPU scheduling needs separate browser checks.

The [runner](../host-suite.mjs) compares guarded RFI (28) with a single
checked continuation (30). Each of the 24 scheduled trials runs once
per frontend in a fresh browser. Host order alternates, and the second
D pass reverses the complete opening sequence. Allow about an hour.
Avoid other workloads or rebuilds until the suite exits. It fingerprints
both build manifests, frontend assets, the test scripts and input file
identities. Keep the reports private. The offline command verifies the
recorded sequence, report digests, task affinities, controller replay,
compiler plans, clock samples and picture counts again.

To isolate the worker audio policy, use the following pair of commands
in place of the final two commands above. Keep the machine awake while
testing. A system suspend can invalidate the audio clock comparison.

```sh
node test/host-suite.mjs run-refill "$OUT/refill" "$INPUTS" 2-3 2-5
node test/host-suite.mjs check-refill "$OUT/refill"
```

This keeps the 48 compiler trials on normal audio and adds 12 fresh
worker launches on guarded RFI, each beside its normal control. Across
affinities and stress passes the refill pair reverses order. Check
`continuity.refill.policy` and `boosts` before attributing a difference
to the new policy. A zero count means no larger pull occurred.
`resetMs` runs from the restore request to the queue reset. `firstMs`
is the delay from reset to the first scheduled packet. `startupGapMs`
counts all missing time from reset to field zero, including that delay.
`leadP50Ms` and `leadP95Ms` use packets overlapping measured gameplay.
These figures cover scheduling only. Include the gameplay gaps and
queue lead when evaluating the latency cost.

Elapsed and emulation-thread times cover the same 1,440 fields after
300 warmup fields. Presentation and the original audio totals include
warmup. Use `continuity.warmup` for the interval from the restore request
to field zero and `continuity.gameplay` for the measured fields. The
[audio probe](../audio-continuity.mjs) aligns each context clock to the
same Chromium field markers. It counts missing worklet frames in the
direct player and holes in the OpenAL schedule in the worker. A queued
or consumed buffer can contain repeated or silent samples. Neither
measurement verifies speaker output. The [worker harness](../worker-regions.mjs) installs the same Rust
policy and planner as the direct host for these experiments only.

The direct probe arms before the first restore clock sample. It records
duplicate boot timestamps separately and invalidates their slots. Any
overlap with the replay, duplicate after arming, malformed quantum or
missing coverage fails the run. The worker starts native profiling
before loading the checkpoint. Timed worker results must report
`profile.nativeProfileBeforeLoad`.

Collect copy and return evidence in separate processes. For example, run
the following on D for each CPU mask, repeating the narrow allocation.
Set `REPORT` to a fresh path prefix for each pass. A diagnostic run cannot
provide timings.

```sh
(
  export GAMECUBE_DISC="$INPUTS/D.iso" GAMECUBE_STATE="$INPUTS/D.sav"
  export BENCH_PROFILE=guest BENCH_TRACE=1 BENCH_PICTURES=1 BENCH_HOLD_A=1
  export BENCH_CONTROL=sync-idle BENCH_REGIONS=diagnostic
  BENCH_VARIANT=region-unmatched BENCH_SCHEDULER=1 taskset -c "$MASK" \
    node test/benchmark.mjs direct > "$REPORT-xfb.json"
  BENCH_VARIANT=region-continue taskset -c "$MASK" \
    node test/benchmark.mjs direct > "$REPORT-returns.json"
)
```

Mode 29 reports `guest.thread.vi` for guest interrupts and framebuffer
writes and `guest.thread.xfb` for FIFO copies. The first match after the swap
(`after`) and the first copy to the next selected buffer (`next`) answer
different questions. See the [copy classifications](../../ARCHITECTURE.md#repeated-pictures).
Mode 30 reports `guest.regions.continuation` only with diagnostic counters.

To measure queue progress, repeat the mode 29 command above with
`BENCH_PRE_VI_US=0` and `BENCH_PRE_VI_US=250`. Write separate reports.
Reverse the order on alternate pairs. The budget accepts integers from
0 to 500 µs. Read `guest.thread.deadline.handoff` alongside the repeat
count. Check offers, interruptions, progress by VI and actual overshoot
even if fewer pictures repeat. See the
[FIFO experiment](../../BENCHMARK.md#waiting-for-the-software-fifo).

#### Trace worker scheduling after restore

Repeat this diagnostic with `BENCH_LATE_PROFILE=1` for the old profiling
order. Use a different output file and keep these runs outside the
timed suite. Compare the same scene and affinity on both passes.

```sh
GAMECUBE_DISC="$INPUTS/D.iso" GAMECUBE_STATE="$INPUTS/D.sav" \
  DOLPHIN_LINUX_GPU=1 BENCH_PROFILE=guest BENCH_TRACE=1 BENCH_HOLD_A=1 \
  BENCH_PICTURES=1 BENCH_CONTROL=sync-idle BENCH_VARIANT=region-rfi \
  BENCH_REGIONS=on BENCH_SCHEDULER=1 BENCH_REFILL=normal BENCH_REFILL_TRACE=1 \
  taskset -c 2,3 node test/benchmark.mjs emulatorjs-worker > "$OUT/early.json"
```

Read `profile.continuity.refill.trace.startup.first` for the first gap
of at least 50 ms. Compare empty timer callbacks, offset polls, buffer
submissions and animation frames. The synchronous call overlaps in
`fences` can explain an unresponsive window. Do not add those durations
to the scheduler categories. Check actual uncovered time as well.

#### Diagnose worker audio during admission waits

For separate startup diagnostics, finish the timing suite first. The
following commands add a dedicated worker archive with the mode 28 compiler,
instrumented mixer and a choice of observing or serving delayed admissions.
Keep both reports outside the suite directory.

```sh
python3 -B scripts/build-emulatorjs.py --guest-profile --hosts --service
node scripts/package-emulatorjs.mjs --guest-profile --hosts --service
for mode in observe pull; do
  GAMECUBE_DISC="$INPUTS/D.iso" GAMECUBE_STATE="$INPUTS/D.sav" \
    DOLPHIN_LINUX_GPU=1 BENCH_PROFILE=guest BENCH_TRACE=1 BENCH_HOLD_A=1 \
    BENCH_PICTURES=1 BENCH_CONTROL=sync-idle BENCH_VARIANT=region-rfi \
    BENCH_REGIONS=on BENCH_SCHEDULER=1 BENCH_REFILL=normal BENCH_REFILL_TRACE=1 \
    BENCH_SERVICE="$mode" taskset -c 2,3 node test/benchmark.mjs emulatorjs-worker \
    > "$OUT/service-$mode.json"
done
```

Read `profile.continuity.refill.service`. Both arms slice the first 300
worker admissions after restore. `peak` records the longest wait and its
zero-based admission index. `dmaPublished` and `streamPublished` count
accepted source windows during that wait. `pairedReady` is the largest
number of consecutive unseen windows sampled together on both FIFOs.
It excludes the newest publication and any pre-restore overlap. Each
window allows 128 source frames at 48 kHz under this conservative policy.
Multiplying by 128/48 gives a simultaneous budget in ms. Do not sum
snapshots across slices or interpret a zero as proof the guest was idle.

Only `pull` can advance audio. `pulls` counts early batches sized to
complete one packet, at most one per delayed admission. The resampler
can change the actual output. The next ordinary grant is calculated
against the lead and partial packet that would remain without the
advance. Only unpaid frames need space in the real output queue.
`frames` and `debited` must match. Unpaid frames block another advance.
`dma` and `stream` count actual dequeues during
early pulls, while `allDma` and `allStream` include ordinary pulls through
the first 300 admissions. There are no new advances after that point.
A final balance can still reduce the next ordinary pull. Check for
displaced repeats and stale reads alongside the startup and gameplay
schedule gaps. The guard checks upcoming dequeues. Existing interpolation
windows can still contain earlier samples, and short pulls can use those
alone. Fresh input can be silent. The service lead check also counts as
a poll even when no packet is sent. Compare total gaps independently of
the empty-queue bins.

### Trace unmatched returns and repeated pictures

Follow the [scheduler prerequisites](#trace-runnable-waits-and-picture-repeats).
Use the five private disc and checkpoint pairs, a fresh private `OUT` and
nested CPU masks on distinct physical cores. Substitute your own masks.
Keep the same inputs and build throughout. Stop unrelated work before
the timing pass.

```sh
npm run build:direct-regions
npm run build:browser-dispatch -- region-unmatched region-rfi region-xer region-returns region-msr region-fe regions
npm run test:region-unmatched
npm run test:region-rfi
node test/guest-oracle.mjs --direct regions region-fe region-msr region-xer region-returns region-rfi region-unmatched
export DOLPHIN_LINUX_GPU=1
node test/playback-suite.mjs run-unmatched-diagnostic "$OUT/exits" "$INPUTS" 2-3 2-5
node test/playback-suite.mjs run-unmatched "$OUT/schedule" "$INPUTS" 2-3 2-5
node test/playback-suite.mjs check-unmatched "$OUT/schedule" "$OUT/exits"
```

The first command after the export runs 12 diagnostic launches on mode 29.
Only the second pass supplies timings. Its 24 launches pair XER and RFI on
both allocations and repeat the stress combinations in reverse. Each
process records 1,440 fields. The offline checker binds both passes to
one build, input set and pair of actual CPU masks. It compares the
unmatched plan with the RFI control, permits the XER plan to differ and
requires predecessor data for every trial. Earlier saved campaigns retain
their original checks.

Read [the observer contract](../../ARCHITECTURE.md#phase-5l-unmatched-guest-returns)
before interpreting destination counts or copy activity. Keep individual
reports private. Publish only anonymous aggregates.

### Compare guarded return from interrupt

Use the [Linux scheduler prerequisites](#trace-runnable-waits-and-picture-repeats)
and the same five private checkpoint and disc pairs. Select two physical
cores and a group of four containing the same pair. Replace both example
masks as needed. Use a private parent `OUT` and fresh child paths. Keep
the build, scripts and inputs fixed throughout both campaigns.

```sh
npm run build:direct-regions
npm run build:browser-dispatch -- region-rfi region-xer region-returns region-msr region-fe regions
npm run test:region-rfi
npm run test:region-returns
npm run test:region-xer
npm run test:region-msr
npm run test:region-fe
node test/guest-oracle.mjs --direct regions region-fe region-msr region-xer region-returns region-rfi
export DOLPHIN_LINUX_GPU=1
taskset -c 2-3 node test/playback-suite.mjs run-rfi-diagnostic "$OUT/exits" "$INPUTS" D
node test/playback-suite.mjs run-rfi "$OUT/schedule" "$INPUTS" 2-3 2-5
node test/playback-suite.mjs check-rfi "$OUT/schedule" "$OUT/exits"
```

The [paired schedule](../compare-scheduler.mjs) compares `region-xer`
with `region-rfi`. Each of A, B, E and C runs once per combination of
compiler and allocation. D runs all four combinations at the start and
again in reverse at the end. The separate D pair collects diagnostics
with scheduler tracing off. Use only scheduler runs for timing.

The [offline check](../playback-suite.mjs) requires the same build and
inputs, replay order, distinct reports, matched guest work and a stable
compilation plan per compiler. In the candidate diagnostic, subtract
successful helper calls (`slow - trapped`) from `completed` to get the
inline count. `interpreted` counts separate cached callbacks. Compare
the absolute CPU time and fresh pictures from both orders before
interpreting a drop in unmapped lookups as a performance improvement.

### Trace region dispatch returns

Use the [Linux scheduler prerequisites](#trace-runnable-waits-and-picture-repeats)
and the same five private input pairs. Choose two physical cores and then
four including the first pair. Adapt both commands to that pair of masks.
Use a private parent directory and two new output paths. Build all probes
together. Leave the host, harness, build and inputs unchanged through the
last run.

```sh
npm run build:direct-regions
npm run build:browser-dispatch -- region-returns region-xer region-msr region-fe regions
npm run test:region-returns
npm run test:region-xer
npm run test:region-msr
npm run test:region-fe
node test/guest-oracle.mjs --direct regions region-fe region-msr region-xer region-returns
export DOLPHIN_LINUX_GPU=1
node test/playback-suite.mjs run-returns-diagnostic "$OUT/exits" "$INPUTS" 2-3 2-5
node test/playback-suite.mjs run-returns "$OUT/schedule" "$INPUTS" 2-3 2-5
node test/playback-suite.mjs check-returns "$OUT/schedule" "$OUT/exits"
```

Each [schedule](../compare-scheduler.mjs) starts with D on both masks,
then runs A, B, E and C with alternating mask order. D repeats with the
masks reversed. The timing campaign uses the existing XER build. The
diagnostic campaign reverses each mask pair and uses the return probe.
Both verify the guest thread's CPU affinity. Only the XER runs supply
timings. Neither campaign produces a speed score.

The [offline checker](../playback-suite.mjs) requires 12 distinct reports
per campaign from one build with matching inputs, guest settings and
compilation plans. Tagged exits can change generated sizes. Module and
entry counts must still match across builds, and the same compiler must
reproduce its sizes. For the interpretation of the two independent
`rfi` populations see [dispatch attribution](../../ARCHITECTURE.md#phase-5j-dispatch-attribution).

To examine the additional machine-state counts alone, repeat the following
single-scene diagnostic under each mask with the same build. Choose a fresh
output file per launch. Keep the results separate from the paired suite.

```sh
for cpus in 2-5 2-3; do
  GAMECUBE_DISC="$INPUTS/D.iso" GAMECUBE_STATE="$INPUTS/D.sav" \
    BENCH_PROFILE=guest BENCH_TRACE=1 BENCH_HOLD_A=1 BENCH_PICTURES=1 \
    BENCH_CONTROL=sync-idle BENCH_VARIANT=region-returns BENCH_REGIONS=diagnostic \
    BENCH_SCHEDULER=1 taskset -c "$cpus" node test/benchmark.mjs direct > "$OUT/restore-$cpus.json"
done
```

Read `guest.regions.returns.changes` for the projected and executed
partitions. Compare the guest input hash, clocks, compiler plan and
observed affinity with the corresponding D diagnostic before drawing
conclusions. Keep all reports private.

### Compare guarded XER writes

Use the [scheduler prerequisites](#trace-runnable-waits-and-picture-repeats)
and the five existing input pairs. Select two physical cores and then
four including that pair. Change the example masks to match the machine.
Use a private parent `OUT` and new child directories. Build the control
and candidate together, complete the differential checks and leave all
input, build and test files unchanged for both campaigns.

```sh
npm run build:direct-regions
npm run build:browser-dispatch -- region-xer region-msr region-fe regions
node test/guest-oracle.mjs --direct regions region-fe region-msr region-xer
npm run test:region-fe
npm run test:region-msr
npm run test:region-xer
export DOLPHIN_LINUX_GPU=1
taskset -c 2-3 node test/playback-suite.mjs run-xer-diagnostic "$OUT/exits" "$INPUTS" D
node test/playback-suite.mjs run-xer "$OUT/schedule" "$INPUTS" 2-3 2-5
node test/playback-suite.mjs check-xer "$OUT/schedule" "$OUT/exits"
```

The [XER schedule](../compare-scheduler.mjs) pairs the guarded
`region-msr` control with `region-xer`. D runs with both compilers and
affinities at the start and again in reverse order at the end. A, B,
E and C each run four times between those passes. Each compiler and
affinity combination occupies each launch position once across those
four scenes. The separate D pair enables exit diagnostics and leaves
scheduler sampling off. Compare actual region calls as well as unmapped
exits. A direct exit from a guard can bypass the missing-target counters.

The [offline checker](../playback-suite.mjs) requires 24 scheduler
reports and two diagnostics from the same build and inputs. It checks
each compiler's plan across the two allocations, repeated passes and
diagnostic runs. Use the CPU, field timing and picture measurements as
diagnostics. A speed score is intentionally absent from both comparisons.

### Trace runnable waits and picture repeats

Use the same build, differential checks, five input pairs and Linux GPU
environment as [the compiler comparison](#compare-guarded-machine-state-writes).
The scheduler campaign runs in fresh Chromium processes. It requires
Linux per-task scheduler accounting, readable procfs for those renderers
and four available physical cores. Choose canonical CPU lists as shown
by `Cpus_allowed_list`. The second set must include the first pair.
Keep Chromium's sandbox enabled.

```sh
node test/playback-suite.mjs run-scheduler "$OUT/schedule" "$INPUTS" 2-3 2-5
node test/playback-suite.mjs check "$OUT/schedule"
taskset -c 2-3 node test/playback-suite.mjs run-msr-diagnostic "$OUT/exits" "$INPUTS" D
node test/playback-suite.mjs check "$OUT/exits"
```

The [scheduler runner](../compare-scheduler.mjs) sets `BENCH_SCHEDULER=1`
and wraps each Node child in `taskset`. D runs with both compilers under
both masks at the beginning and in reverse at the end. The other scenes
use MSR with both masks and alternate the order within each cadence.
Do not change the host, probes, test scripts or inputs between launches.
Each output directory must be new and private. The separate exit diagnostic
uses both compilers without scheduler sampling. Only MSR subdivides the
exit classes by register and system instruction.

Compare scheduler bounds, CPU and wall time, picture counts and copy
patterns. Keep these instrumented runs out of speed comparisons. An absent
clock or ambiguous thread invalidates the run. See the
[measurement design](../../ARCHITECTURE.md#phase-5h-scheduler-and-scanout-evidence).

### Compare guarded machine-state writes

Use the [same five checkpoints and affinity](#compare-direct-playback).
Set `INPUTS` to the private input directory and `OUT` to an existing
private parent directory. Use fresh subdirectories for each pass.
Complete the build and differential checks before any timing.

```sh
npm run build:direct-regions
npm run build:browser-dispatch -- region-msr region-fe regions
node test/guest-oracle.mjs --direct regions region-fe region-msr
npm run test:region-fe
npm run test:region-msr
export DOLPHIN_LINUX_GPU=1
taskset -c 2,3 node test/playback-suite.mjs run-msr-diagnostic "$OUT/diag" "$INPUTS" D
taskset -c 2,3 node test/playback-suite.mjs run-msr "$OUT/forward" "$INPUTS"
taskset -c 2,3 node test/playback-suite.mjs run-msr-reverse "$OUT/reverse" "$INPUTS"
node test/playback-suite.mjs check-msr "$OUT/forward" "$OUT/reverse" "$OUT/diag"
```

The [comparison](../compare-msr.mjs) pairs `region-fe` and `region-msr`
on each scene, alternating which runs first and reversing those choices
for the second pass. Both arms run the direct player with regions and
idle synchronization enabled. Display and audio experiments are off.
Keep the same probe set, browser and input files across passes. Plans
may differ between compilers but must match on repeated runs of the
same compiler. The runner checks field counts, guest clocks, controller
traces, GPU counters and CPU period totals.

Use `ABCDE` in place of `D` to collect all five diagnostic pairs.
The diagnostic directory is optional for `check-msr`. Use `check DIR`
to revalidate one completed pass. Keep all raw reports private. Report
CPU time separately from wall time and withhold speed for D and for
all diagnostic runs.

### Compare timer policies

Use the local disc, raw state and hardware setup above. Build the direct
host and its instrumented binaries. This mode needs no desktop executable
or RetroArch build. It runs two fresh browser processes with one fixed
compiler configuration and trace collection enabled.

```sh
npm run build:direct
npm run build:browser-dispatch
npm run --silent bench:desktop -- timers forward both
npm run --silent bench:desktop -- timers reverse both
taskset -c 2-5 npm run --silent bench:desktop -- timers forward both
taskset -c 2-5 npm run --silent bench:desktop -- timers reverse both
taskset -c 2,3 npm run --silent bench:desktop -- timers forward both
taskset -c 2,3 npm run --silent bench:desktop -- timers reverse both
```

Choose logical CPUs on distinct physical cores for each restricted run.
Use `both` for combined dispatch and exit shortcuts, `block` or `exit` for
one shortcut, or omit the name to use the ordinary compiler. Forward runs
the regular timer first, then bounded recovery. Reverse swaps them. Only
the probe can enable recovery. Each result includes the active policy
in `guest.recovery` and the compiled mode in `guest.dispatch`. The runner
checks the disc, state, engine manifest and staged timer scripts throughout
the pair and compares controller input, guest clock spans, arithmetic, field
cadence and fresh-picture progress. Keep the raw JSON private.

The [analyzer](../guest-admission.mjs) matches each resume to the worker
turn that requested it. `guest.thread.admission.all` covers stopped fields
and `slow` covers the subset over the guest threshold. Time is clipped to
the interval from the guest stop to the request to resume.

| Metric | Elapsed time inside that interval |
| --- | --- |
| `priorTurnMs` | Before the preceding turn armed the timer |
| `plannedMs` | From arming until the requested deadline or an earlier wake |
| `overshootMs` | From a missed deadline until the callback starts |
| `inTurnMs` | After callback entry, including slot admission, input and stop acknowledgement |
| `resetMs` | Entire interval for a turn starting a new timeline with no scheduled deadline |

The five components sum to the corresponding `beforeResumeMs`.
`p95OvershootMs` describes clipped delays for matched resumed turns.
These estimates use the fractional requested delay and Chromium's trace
timestamps. They include stalls and timer rounding. They measure neither
worker CPU usage nor the delay after the resume request, which is recorded
separately under `restart`.

When a pair fails its picture gate, these single-player diagnostics retain
the six period counts for inspection. Keep them separate from accepted
comparisons. Clear any other `BENCH_*` variables before running.

```sh
BENCH_PROFILE=guest BENCH_TRACE=1 BENCH_HOLD_A=1 BENCH_VARIANT=both taskset -c 2,3 node test/benchmark.mjs direct
BENCH_PROFILE=guest BENCH_TRACE=1 BENCH_HOLD_A=1 BENCH_VARIANT=both BENCH_RECOVERY=1 taskset -c 2,3 node test/benchmark.mjs direct
```

### Trace repeated pictures

Use the same local disc, checkpoint and hardware setup as the timer tests.
Build with `npm run build:direct` and `npm run build:browser-dispatch`.
Run a single instrumented direct player in a fresh browser each time.

```sh
unset BENCH_CPU BENCH_CONTROL BENCH_RECOVERY BENCH_SECONDS BENCH_SEGMENTS
export BENCH_PROFILE=guest BENCH_HOLD_A=1 BENCH_TRACE=1 BENCH_VARIANT=both
BENCH_PICTURES=1 taskset -c 2,3 node test/benchmark.mjs direct
BENCH_PICTURES=1 BENCH_CPU=1 taskset -c 2,3 node test/benchmark.mjs direct
BENCH_PICTURES=1 BENCH_CONTROL=sync-idle taskset -c 2,3 node test/benchmark.mjs direct
```

Use two distinct physical cores or omit `taskset` for unrestricted runs.
Repeat in reverse order. The first command traces the guest thread. The
second also samples V8 stacks on that thread. The third asks Dolphin to
flush queued graphics work before skipping idle cycles. The browser still
paces the guest. The runner checks the active settings after restore.
All three turn on the port's swap diagnostics, including extra EFB timing.
Keep the raw results private and use these runs for diagnosis only.

`guest.thread.pictures` groups fields by the output the guest requested.

| Group | Meaning |
| --- | --- |
| `fresh`, `duplicate` | The swap selected a changed or repeated XFB respectively. |
| `noOutput`, `pending` | The field issued no output, or its swap was unfinished at capture end. |
| `beforeFresh`, `afterFresh`, `beforeDuplicate`, `afterDuplicate` | Adjacent fields within the measured window. These overlap the four primary groups. |

Use `fields` for average CPU time, guest idle cycles and block counts.
Use `observedSwaps` for video statistics. `behind` counts swaps pulled
while the video thread was short of the FIFO target. `held` counts
explicit reuse of the last picture to avoid showing a stale buffer.
`late` counts swaps still unpublished at the end of their source field
that finished during capture. `copies` counts XFB copy events observed
during the interval, which can belong to a different output.

The single-player runner returns diagnostics even when fresh pictures
fall short. Use the existing [picture checks](metrics.mjs) on each
period before making speed comparisons. The asynchronous presentation
counter can differ at a boundary from the count by source field.

For example, redirect the first and third commands to two private JSON
files outside the repository. Check the input, clock, arithmetic and
picture counts before comparing the pair. A rejected pair can still
help diagnose repeated output.

```sh
node --input-type=module - /path/to/trace.json /path/to/sync.json <<'JS'
import {readFileSync} from 'node:fs';
import {compareGuest} from './test/guest.mjs';
import {checkPictures} from './test/desktop/metrics.mjs';
const rows = process.argv.slice(2).map(path => JSON.parse(readFileSync(path)));
compareGuest(rows[0].guest, rows[1].guest);
for (const row of rows) checkPictures(row, false);
JS
```

### Compare bounded idle synchronization

Use the setup above with a freshly built direct probe. The following
commands run three new browser processes in sequence, then reverse the
order. The only player is the direct host. No native Dolphin or RetroArch
runtime is required for this comparison.

```sh
npm run build:direct
npm run build:browser-dispatch
taskset -c 2,3 npm run --silent bench:desktop -- sync forward both
taskset -c 2,3 npm run --silent bench:desktop -- sync reverse both
```

Forward runs the ordinary idle policy, full synchronization and then
bounded waits. Reverse runs bounded waits first. Full synchronization
stays in the middle as a reference. All three use the same engine,
regular field timer and [picture trace](#trace-repeated-pictures).
The runner checks disc and state identity, build manifests and timer
scripts throughout. It verifies the active settings and matched guest
progress after the run. Each `results` entry reports its `sync` policy.
A picture-count failure sets `pictureError` and clears `speedPercent`.
Other errors abort the comparison. The existing timed comparisons
still reject a picture shortfall.

The bounded policy defaults to 1,000 microseconds per field. Append
`--budget-us=250` after the variant to change it. The supported range
is 1–1,500 whole microseconds. To inspect one bounded replay, set
`BENCH_SYNC_US` to the same value on a single direct picture trace.
Leave `BENCH_CONTROL` and `BENCH_RECOVERY` unset. Replays with no
bounded waits cannot establish that the candidate ran and are rejected.

Read `guest.syncStats` over the measured interval only.

| Metric | Meaning |
| --- | --- |
| `waitedFields`, `spentFields` | Fields with a wait and fields that exhausted the shared credit |
| `waits`, `reached`, `timeouts`, `interrupted` | Waits and their outcomes across all idle calls |
| `pauses`, `requestedUs` | Short sleeps and their total requested duration |
| `elapsedUs`, `maxFieldUs` | Measured time inside the waits and the largest per-field sum |
| `overshootUs` | Sum of per-field elapsed time above the budget |

The budget bounds deliberate sleep requests. A worker can wake late.
The existing `guest.gpuWaitMs` counts Dolphin's full flush waits separately.
Reaching the sampled FIFO target establishes command consumption only.
Check the picture, canvas and audio measurements alongside these counters.

### Sample CPU time or compare compiler variants

Use `cpu` in place of `trace` for sampled browser CPU profiles. The profiler
identifies the active emulation pthread before restore and verifies its
WASM script again during replay. Sampling affects timings. Use the ordinary
or trace-only comparisons for throughput.

To compare the standalone interpreter with the optional
[`EndBlock<false>` shortcut](../../emulatorjs/patches/CachedInterpreter.cpp.patch),
build the extra guest binary and append `fast`. This inserts a second
WebGPU trial beside the first with identical pacing and input. Each trial
uses a fresh browser and verifies the interpreter mode during playback.

```sh
npm run build:guest-fast
npm run --silent bench:desktop -- unlimited forward trace fast
npm run --silent bench:desktop -- unlimited reverse trace fast
npm run --silent bench:desktop -- unlimited forward cpu fast
```

For the independent code generation experiments, `swap` uses the region
byte-swap encoding for ordinary blocks. `fp` calls three existing Dolphin
arithmetic handlers directly in the interpreter fallback. Neither includes
the `fast` exit. Add either or both names after the order and optional probe.
The runner includes the baseline exactly once and reverses the entire
sequence for `reverse`. Each binary reports its own mode inside the replay.

```sh
npm run build:guest-codegen
npm run check:upgrade
npm run --silent bench:desktop -- unlimited forward trace swap fp
npm run --silent bench:desktop -- unlimited reverse trace swap fp
npm run --silent bench:desktop -- paced forward trace swap fp
```

The `--guard` build packages two standalone variants for `fmadds`, `fmuls`
and `fsubs`. Both keep the baseline byte swap and interpreter. They extend
the original machine-state check to allow exact arithmetic when the FPU
is on, traps are masked and no data-storage or program fault is pending.
The existing checks for exceptional values still apply.

- `guard` (mode 6) evaluates the extra conditions on every eligible operation.
- `fallback` (mode 7) checks them only when the original test fails.

Rebuild older Phase 4C `--guard` packages once. Their manifests contain only
the eager control. The runner requires both variants to be present with
distinct WASM digests even when selecting just one. Repeat the comparisons
on each checkpoint, alternating the order.

```sh
npm run build:guest-guard
npm run check:upgrade
npm run --silent bench:desktop -- unlimited forward trace guard fallback
npm run --silent bench:desktop -- unlimited reverse trace guard fallback
npm run --silent bench:desktop -- paced reverse trace guard fallback
```

Each build command writes a fresh manifest. To package all experiments
together, pass the same flags to the builder and packager in sequence.

```sh
python3 -B scripts/build-emulatorjs.py --guest-profile --fast --codegen --guard --dispatch
node scripts/package-emulatorjs.mjs --guest-profile --fast --codegen --guard --dispatch
```

The upgrade check runs the [differential tests](../guest-oracle.mjs) on
the baseline and every packaged standalone experiment. To repeat just
the guard comparison, run `node test/guest-oracle.mjs guard fallback`. These synthetic
programs need no disc. Each must compile in full and agree with Dolphin's
interpreter on the resulting state and memory. The swap build must also
produce a smaller WASM module for the mixed load/store program.

The same tests count actual calls to the generated block's `env.fp` import
on selected inputs. This catches an inactive optimization even if the
result is correct. The two guards should make the same import calls, so
the tests also check the emitted instructions around the three branches.
Each guard runs a seeded sweep of the three operations with varying MSR
exception bits, individual trap enables and pending faults. It runs with
fusion off and repeats with fusion on when the Node runtime supports it.
These checks finish before timed browser trials.

To repeat the broader Phase 4D sweep, run the pinned differential driver
with `fused=0`. Add the `swap` and `fp` folders for the Phase 4C codegen
comparison. Repeat with `fused=1` only when the targeted test reports
`fused=true` on that Node runtime. Check the compared, exception and
uncompiled counts independently. The sweep allows programs to fall back
to the interpreter.

```sh
fused=0
for folder in emulatorjs-build/guest emulatorjs-build/guest/guard emulatorjs-build/guest/fallback
do
  node "$DOLPHIN_SOURCE/tests/jit-oracle-fuzz.mjs" --core "$folder" \
    --seed 2060 --per-instruction 12 --programs 300 --fma 512 \
    --regalloc both --fused "$fused" --fprf || exit 1
done
```

| Mode | What runs | Question |
| --- | --- | --- |
| `unlimited` | Native and standalone with Dolphin's throttle off and `SyncOnSkipIdle` on | How quickly can each complete the same work with GPU progress synchronized? |
| `paced` | All three with `SyncOnSkipIdle` off, desktop and standalone at 1×, RetroArch admitting worker fields | How close to real time is each player and how many fresh pictures does Dolphin produce? |

The two modes differ in both pacing and GPU synchronization. Use the following
standalone control to change only synchronization from the paced baseline.

```sh
BENCH_PROFILE=guest BENCH_HOLD_A=1 BENCH_CONTROL=sync-idle npm run --silent bench:gamecube -- webgpu
```

## What the checks establish

- The desktop reader handles two signed 32-bit offsets in the browser's FIFO
  state. It bounds them, requires complete consumption of the state and
  leaves the ordinary native and undo formats alone. This narrow adapter
  applies only to the test build and the requested browser replay.
- Both probes start after successful restore and [share the input generator](../guest-replay.h).
  They warm up for 300 fields, then measure six 240-field periods. The runner
  compares controller polls, input hash, fused arithmetic capability and each
  period's emulated ticks with the [browser tolerance](../guest.mjs). The input
  hash covers delivered commands. It cannot identify a game or prove identical
  guest memory, pixels, sound or controller latency.
- `newPresents` counts nonduplicate Dolphin XFB presentations. A guest can
  finish every field and controller poll while rendering only duplicates.
  [Comparison checks](metrics.mjs) allow one picture of boundary variation
  for the native reference and for every uncapped player. A paced browser
  period must stay within 24 pictures of both 240 and the corresponding
  native count. The runner checks each capture before starting another
  player and compares all periods with native before reporting a batch.
  These checks are specific to 60 Hz
  scenes. Use [the stability measurements](../../BENCHMARK.md#measuring-audio-and-presentation)
  to measure browser delivery and scheduled audio.
- Speed is emulated time divided by elapsed wall time. Each field interval
  runs from one emulated video interrupt to the next. A slow field exceeds
  twice the mean emulated duration. Native `cpuMs` measures only the emulation
  thread. Never divide it by browser wall time to infer a compiler speedup.
