# Dolphin Web in ROMD

The Linux runner exercises the ordinary portal and player in a temporary
Chromium profile. Start with one prepared GameCube fixture and a dedicated
local source session. A successful run never needs a grant URL, ROM, user
save, state dump or credential passed on the command line. Treat the lab
as trusted executable code and all raw local evidence as private.

For a first edit, use the [build and selection workflow](#build-and-select)
and [smoke test](#run). Read the [hardware matrix](results.md#what-the-short-matrix-established)
before interpreting guest speed. For a long interruption around first
use of code, start with the [browser and worker comparisons](#separate-browser-policy-from-the-optional-warmup-worker).
The [measured effects](results.md#disabling-lazy-compilation-for-diagnosis)
are for one title on the reference machine.

## Build and select

Use the pinned Node, Cargo, Playwright Chromium, 7-Zip and Dolphin sources
from the [contributor guide](../../CONTRIBUTING.md). Start from a verified
regular [EmulatorJS build](../../emulatorjs/README.md) in this checkout.
Keep the matching linked Wasm and Emscripten symbol file available for CPU
identification. The approved release uses the sibling
`dolphin-web-libretro/emulatorjs-build` for its matching symbols. Missing
or mismatched binaries leave the CPU field unavailable.

```sh
export ROMD_ROOT=/absolute/path/to/romd-gamecube
export ROMD_DOLPHIN_LAB="$PWD/test-results/lab"
export DOLPHIN_LINUX_GPU=1
export DOLPHIN_SOURCE=/absolute/path/to/pinned/wasm-dolphin
npm run package:qualification -- "$ROMD_DOLPHIN_LAB" --build-worker
pnpm --dir "$ROMD_ROOT/web" dolphin:select "$ROMD_DOLPHIN_LAB" release
```

In another shell with the same lab directory, follow the ROMD web
development guide to stage the approved player and run `mise run dev`
from that checkout. Use an already verified demo receipt with its normal
local test account. Inspect the consumer library before timing. In the
event of unavailable media, check the manifest through the normal portal
and the current decoder's verification status. Follow ROMD's media
reconciliation runbook on the isolated test fixture. Never edit a receipt,
skip an integrity check, copy a login session, or reset a library to fix it.

| Selection | Code under test |
| --- | --- |
| release | ROMD's approved 4.2.3-5 snapshot |
| baseline | Local 4.2.3-12 player with normal C++ translation |
| rust | Same local core plus the region batch worker before assembly |

The publisher verifies the regular archive and shared files, stages only
allowlisted assets, links unchanged files from the immutable baseline and
atomically publishes a descriptor. An isolated Rust change rebuilds only
`region-worker` and dependencies with Cargo's existing target directory.
Omit `--build-worker` to repack an already built worker. A core or frontend
change still needs the affected upstream build steps. Keep the old worker
around to test byte-preserving changes.

```sh
pnpm --dir "$ROMD_ROOT/web" dolphin:select "$ROMD_DOLPHIN_LAB" rust --diagnostics
```

The selected player document pins its build. Launch normally, save to a
new slot, quit, change selection, relaunch and restore that slot. Repeat
the selection after publishing a new worker. Sessions use in-memory
translations only. A new document gets a new instance, and an incompatible
worker or layout fails the diagnostic. The runtime has no persistent
translation loader here. Never carry artifacts into production or treat
the local descriptor as a release verification signature.

## Diagnose cold startup

Use the same local server and lab as above. Run this before timing a
new title, especially if pictures continue while region preparation
appears stuck. The default uses the checkout's verified demo. To use
a second local demo, specify its canonical absolute directory and an
explicit title from its verified library. Keep both values private.

```sh
npm run qualify -- startup release
npm run qualify -- startup pair
QUAL_DEMO="$demo" QUAL_TITLE="$title" npm run qualify -- startup pair
```

`pair` launches baseline and Rust in separate disposable profiles.
Single-arm `baseline` and `rust` also work. The runner uses the normal
ROMD sign-in, checks the selected document and runtime, samples
preparation and presentation, pauses to read the compiler mode, quits
without saving and restores the previous selection. It creates no
checkpoint. Normal play activity can still be recorded by ROMD.
Alternate demo selection is confined to this diagnostic. Reserve the
lab while testing because each selection also affects new manual launches.

Read the two snapshots in the private `<suite>.startup.json` file.
Sampling starts once both documents signal playing, even if no guest
frame has arrived. The three-second interval starts after preparation
leaves its pending state or the diagnostic wait expires. A successful command records an
observation even when the region state is `failed`. Inspect the state,
module count and chain progress separately from frame progress.
`missing` is expected for the Rust compiler hook on the C++ control.
In the [direct lab](#compare-direct-powerpc-compilation) a known
FPRF-enabled layout can report `ready` regions with an `unsupported`
compiler and zero edits. That combination preserves C++ execution.
Neither installed edits nor advancing frames establish direct execution,
playback quality or CPU savings. Use the stricter smoke and performance
levels for those questions.

## Diagnose a recurring picture stall

The local baseline diagnostic isolates the last steering switch on the
20-second demo route. Start a dedicated development session as above.
Use the same lab and verified checkpoint workflow. Run

```sh
npm run qualify -- compatibility baseline 20 reference --compare-steering
npm run qualify:report -- "$REPORT"
node test/qualification/report.mjs --steering-json "$REPORT"
```

Set `REPORT` to the completed suite file under `test-results/qualification`.
A disposable profile carries a newly created slot through four launches.
The sequence is standard, delayed, delayed, standard. All arms use C++,
keep motion reads off and hold the same button. Switch direction at fixed
two-second deadlines through 16 s. Switch once more at 18 s or 19.3 s.
A late command, incomplete delivery, poor clock alignment or failed
hardware check limits interpretation. The observer measures the times
of trusted direction events only during the scripted window. No key
values are stored. The driver estimates the offset to the observer
clock with one bracketed sample. Field synchronization stays at the two
window boundaries and the loaded guest clock must match across the suite.

Compare the start and end of the longest fresh worker interval with
the request to release the old direction, its DOM delivery and the
next direction's DOM delivery. The report flags delivery more than
100 ms behind schedule including clock uncertainty, a leading or
trailing partial interval at least as long as the largest complete gap,
and missing submissions after the final switch. A gap ending before
the request cannot have been triggered by that switch. A gap spanning
the request is inconclusive. The observer cannot identify the
guest poll or prove which frame reached a display. These diagnostics
do not enter CPU comparisons.

### Trace a gap back to the guest

Use the pinned 4.2.3-5 release through the same development player.
The following comparison measures the effect of enabling diagnostics.
It cannot score a compiler change.

```sh
npm run qualify -- compatibility release 30 reference --trace-pictures
npm run qualify:report -- "$REPORT"
```

After the seed, the four new browser launches run without, with, with
and without extra recording. They share a disposable slot, the generic
input sequence and normal presentation observation. All four omit
canvas readback. The two instrumented launches enable the core's video
output and swap rings and sample EFB-to-XFB copy commands about every
25 ms. Enabling video tags can end an open render pass and adds commands.
Headroom accounting adds clock reads until the disposable player exits.
Check that the same gap still occurs before interpreting the trace.

The report locates events inside the longest complete interval between
new worker submissions. The initial submission is excluded, the final
one included. Each stage shows a count and the longest silence within
that interval, including the edges.

* VI is a guest video output. Multiple outputs can reuse the same image.
* Swap marks the video thread pulling the corresponding request. Match
  it to the VI by source ID. Fresh counts pulls that later returned a
  new image. Held means a stale image was suppressed. A backlog means
  the GPU had yet to replay all FIFO chunks written before this VI.
  An unknown backlog is tracked separately.
* Copies are commands issued before copy completion. The lower bound
  uses two samples wholly inside the interval. The upper bound uses
  samples on either side. With no interior pair the lower bound is
  zero. With incomplete outer coverage both bounds are unavailable.

Version 2 records the same bounds for guest ticks, throttle sleep,
GPU work, waits, texture loads, shader compilation and pipeline misses.
Compare the gap with the preceding interval of equal duration. The
report uses milliseconds for durations and counts for copies, shaders
and misses. A counter posted inside the interval can include work
started earlier. Pipeline time includes shader work. GPU work can
include waits. Never add these numbers to reconstruct wall time.
Texture upload includes command-ring pushes and waits for space.
The producer counters exclude asynchronously compiled pipelines.
Neither a shader command nor a pipeline miss measures the time the
physical GPU spent rendering.

Version 3 also reads disc totals, the CPU's disc waits and the time
for deferred and immediate EFB copies to RAM. The core's `efbWaitUs`
counter includes active copy and flush work. The diagnostic owns the disc
recording switch in the isolated player. It never resets existing
totals or reads media data. It retires the sampling timer, recording
switches and scratch allocation before leaving the disposable player.
Only headroom accounting has no off switch.

On Linux the runner samples the verified emulation task's cumulative
CPU time every 20 ms. The observer reset happens within a bracketed
round trip. Each sample uses that entire uncertainty span. The lower
and upper values come from samples wholly inside the measured window
and from samples bracketing it respectively. Missing task clocks and
insufficient coverage stay unavailable. Execution time cannot identify
which function ran. Subtracting it from wall time cannot by itself
distinguish a blocked thread from one waiting to be scheduled.

### Identify code running during a picture gap

Use a separate local suite for V8 profiling. Each arm records the
picture pipeline. The two inner arms also sample the emulation
worker and collect Chromium Wasm timing events. Run on the reference
machine with the verified release,
matching Wasm and Emscripten symbol map.

```sh
npm run qualify -- compatibility release 30 reference --profile-pictures
npm run qualify:report -- "$REPORT"
```

The [adapter](romd/picture-profile.mjs) checks the browser context,
player origin, worker identity and monotonic clock against the
profile's start and end. The [interval reader](romd/picture-stacks.mjs)
discards uncertain samples at both ends of the gap and the preceding
interval. Read the sample count and longest unsampled time before
comparing the leading groups. The category definitions are shared
with the [engineering sampler](../guest-cpu.mjs). V8 samples on wall
time. A stack can represent a blocked thread. Do not convert a
percentage of samples to CPU milliseconds.

The private JSON stores the most frequent linked core symbol indices
and counts for exclusive leaves and inclusive frames. The latter
count each symbol at most once per sample. Resolve them only against
the exact release symbol map. Generated code can reuse core indices.
Its names, script IDs, raw stacks, URLs and addresses are discarded.

The [compiler interval reader](romd/picture-compiler.mjs) uses the
same renderer and thread IDs that identified the Linux task. It
verifies that trace marks from the player bracket both intervals.
On the emulation thread it tracks synchronous module compilation,
instantiation, lazy compilation and top-tier compilation. OtherTop
counts top-tier work on other threads in that renderer. It cannot
identify which game module triggered the work.

Each class reports complete events entirely inside the certain
interval, edge events that may straddle it, and instants without
duration. Wall and thread time by class include only complete
durations. Missing thread clocks leave the CPU total unavailable.
Do not add nested classes. The repeated span column merges recorded
emulation-thread durations after clipping them to the inner and outer
boundaries. This bounds wall coverage of those events, excluding
instants. It cannot measure all time in the JIT, linking or browser.
Reject lost trace batches. Discard trace arguments, thread IDs and
individual event timestamps before recording results.

The pre-roll and a short tail bracket the observation. No extra guest
drain occurs during the window. Reject partial ring entries, missing
identities, resets and a gap whose end is still awaiting publication.
Absolute timestamps remain inside the frame. Local records retain
only aggregate results. No source ID links the release's worker
submissions to individual swaps. The trace cannot establish queue
admission, GPU completion, image content or physical display timing.

### Separate browser policy from the optional warmup worker

Use two independent comparisons. Each command creates its own slot.
Both use the normal control mapping and 30-second scripted input.

```sh
npm run qualify -- compatibility release 30 reference --compare-lazy
npm run qualify -- compatibility baseline 30 reference --compare-warmup
npm run qualify -- compatibility baseline 30 stress --compare-warmup
```

The first command profiles all four release launches. Only the inner
two ask Chromium to disable lazy Wasm compilation. The browser command
line must match. Check for lazy events in the result even when the
request is present. A browser-wide flag affects every module and can
change startup, memory and tiering. Reject overlapping completed lazy
compilations on the emulation thread. Compare the CPU cost of complete
events only. Allow extra time for the first picture and preparation.

The worker comparison requires an ordinary development baseline pair.
It takes any single named hardware profile, keeps V8 defaults and
omits CDP gameplay profiling and the picture
rings. It [routes](romd/warmup.mjs) one exact worker request in all
four browser contexts, which also disables the HTTP cache. The outer
arms simulate a failed optional worker fetch. The inner arms allow
the original request. Require one request per launch, no completed
scratch passes on failure and at least one pass when available. The
code, manifest and game are unchanged. Compare the manifest, browser,
ordered arms and reported module, byte, entry and admission totals.
Matching counts cannot prove byte equality of the generated code.
This tests the entire effect of worker availability, including any
contention or network cost. Compare arms within the same suite and
profile. Keep pre- and post-play calibration and isolation failures
visible. The seed checkpoint is created on the reference profile.
Neither comparison qualifies an uninstrumented performance score.

## Compare direct PowerPC compilation

Use a fresh lab directory and the same pinned build prerequisites as
above. The [dedicated link](../../emulatorjs/target.cmake) reuses the
ordinary frontend and emits a bounded analysis record at the end of
a successful translation. The ordinary core cannot supply this
record. Keep this experiment out of release packages. From the
Dolphin Web root run

```sh
umask 077
export ROMD_DOLPHIN_LAB="$PWD/test-results/lab-direct"
npm run build:qualification-direct
npm run check:compiler
node test/compiler-oracle.mjs
node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
npm run package:qualification -- "$ROMD_DOLPHIN_LAB" --build-worker --direct
pnpm --dir "$ROMD_ROOT/web" dolphin:select "$ROMD_DOLPHIN_LAB" release
```

The [register-save experiment](../../compiler/word-context.md) reuses
this same LAB1 core. Select its compiler at package time in a separate
directory. The command builds the same standalone Wasm example used by
the engineering runner. Verify the package and restore the default
release selection before bringing up the dedicated dev host.

```sh
export ROMD_DOLPHIN_LAB="$PWD/test-results/lab-save"
npm run package:qualification -- "$ROMD_DOLPHIN_LAB" --build-worker --direct=register-save
pnpm --dir "$ROMD_ROOT/web" dolphin:select "$ROMD_DOLPHIN_LAB" release
```

The manifest pins one of two ABIs, `paired_v1` or `register_save_v1`.
The packager checks an allowlist of static adapters, imports and
exports and refuses an ABI change in an existing lab. A game never
chooses a worker. Start the dedicated ROMD source session with the
selected lab as described above. For an isolated worker edit, rerun
the corresponding package command and select the new snapshot before
launching the next game. Rebuild the dedicated link after changing
the core, frontend objects or translation packet format. Monitor the
separate link receipt at `emulatorjs-build/direct/link.json`.
The package requires byte agreement with the linked JS, Wasm, symbols
and staged interpreter. Only the verified core archive and allowlisted
runtime assets are served. Keep symbols and raw results private.

* `baseline` compiles the candidate for comparison and installs only
  the original C++ translation.
* `rust` installs the verified paired-single body or the guarded
  register-save prefix. The original C++ expression remains available.
  Other owners are unchanged.
* Both documents load the same core and selected worker.
  The candidate also contains the batch assets required by ROMD's
  development pair contract. The direct planner leaves them inactive.
  The descriptor's `direct.sha256` and the candidate's measured
  `worker` field name the selected direct compiler.
* `release` selects the ordinary approved snapshot. A new launcher
  document pins its own immutable selection.

Use the ordinary slot workflow for manual comparisons. For automation,
the following commands exercise one title with one matching owner.
Use the private, verified demo set and run only one suite at a time.

```sh
npm run qualify -- smoke rust 12
npm run qualify -- performance rust 20
npm run qualify -- compatibility pair 20 reference
npm run qualify -- compatibility pair 20 budget
npm run qualify -- compatibility pair 20 reference --compare-motion
```

Only direct Rust smoke requests execution counters. Read the marked
counts across the post-restore gameplay window separately from
preparation. An installation can succeed with zero execution.
Timed comparisons use fresh unmarked browser processes, two launch
orders and one shared checkpoint per suite. Check the CPU clock,
hardware isolation and guest progress on each run. The
[direct comparison](direct.mjs) verifies the compiler, queue
counts and byte differences before producing paired estimates. It checks
a private digest of the original function, source identity, its ordinal
in the plan and the replacement before marker insertion. Heap addresses
are normalized. This does not check every neighboring function. To
generate a compact comparison from the performance suite, run

```sh
npm run --silent qualify:report -- --performance-json "test-results/qualification/$SUITE.json"
```

This excludes source and artifact digests. Retain the supporting
artifacts privately and review the `clean` field before using a result.
The renderer and controller workload can still change with input
timing. Do not compare a ROMD window with an unrelated native replay
or use it to update the five-scene ratio.

## Compare assembly placement

For an explicit two-way test of the same Rust worker, publish an
additional development snapshot before launching a suite.

```sh
npm run package:qualification -- "$ROMD_DOLPHIN_LAB" --build-worker --isolate-assembly
npm run qualify -- smoke rust 10
npm run qualify -- performance assembly 20
npm run qualify -- compatibility assembly 20 reference
```

The smoke run independently assembles every group received by the
worker on the player thread. It compares the returned bytes and module
counts on both initial launch and Resume. Only the first launch's totals
are stored. Optionally set `BENCH_CALL_RECIPE` to a local three-function
parent recipe from the transfer study for this smoke command. The report
then counts matching primary addresses, exact ordered entry sets, duplicates
and grouping in the worker requests. A match alone cannot prove live source
identity or executed transfers. This extra compilation invalidates smoke
timings. Other levels leave the comparison disabled.

Both comparisons request inline, worker, worker, inline. The performance
run primes and restores again, with the observers off. Its report requires
matching compiler counters and installed code size. The compatibility run
measures startup, first restore and playback with observers enabled.
Append `--no-motion` to a one-profile `pair` or `assembly` comparison
to keep worker, audio and page measurements with no canvas reads.
Use `--compare-motion` to run all four combinations of build and
sampling, then reverse them, restoring one slot across all eight launches.
Read the maximum sampling cost before attributing any stall to the game.

Both arms validate the same compiler digest. The dedicated module worker receives copies
of the fragment bodies, owned entries, relocations, heap bases and
assembler options. It returns assembled bytes and cumulative counters.
Original installation, invalidation, state handling and memory ownership
stay with the player. Only one group can be outstanding. A worker error,
layout mismatch, cancellation or failed counter check invalidates that
candidate. Republish without the option to restore the default pair.
Use `rust-inline` in ROMD's selector to try the inline control when the
additional snapshot is published.

## Compare profile-directed placement

Use the [placement study](../../compiler/placement.md) to train and measure
a candidate on private engineering fixtures. Complete the separate audit
and retain its output next to the study as `$BENCH_PLACEMENT_STUDY-audit.json`.
Keep the ordinary lab. Create
a second **development-only** lab with the same local linked core for this
comparison. Set `ROMD_DOLPHIN_LAB` to this second directory in both shells
before starting the source host. Keep its initial selection on release.

```sh
export ROMD_DOLPHIN_LAB="$PWD/test-results/lab-placement"
npm run package:qualification -- "$ROMD_DOLPHIN_LAB" --build-worker --placement
pnpm --dir "$ROMD_ROOT/web" dolphin:select "$ROMD_DOLPHIN_LAB" release
export BENCH_PLACEMENT_STUDY="$PWD/test-results/placement"
export BENCH_PLACEMENT_SCENE=A
npm run qualify -- performance placement 20
npm run qualify -- compatibility placement 20 reference
npm run qualify:report -- "test-results/qualification/$SUITE.json"
npm run --silent qualify:report -- --placement-json "test-results/qualification/$SUITE.json"
```

Use the printed suite identifier for `SUITE` after each run. Compatibility
accepts one hardware profile at a time. Append `--no-motion` to measure
without canvas reads. Performance uses the reference mask and keeps
observation off during playback. Do not start a build or another GPU
workload during a comparison.

The two arms select **one** content-addressed development baseline.
The normal C++ translator, linked player and all placement assets are
identical. The approved release contains no placement hook. The lab
descriptor prevents an ordinary pair from being overwritten with a
placement pair. A normal launch has no bound profile. The automated
runner supplies only the selected profile's owner and edge arrays and
the apply decision to the origin-checked isolated player, after portal
authorization and before the normal Start action. Nothing is put in
query strings, runtime bundles or public reports.

The seed creates a private checkpoint with the original grouping. All four
launches restore it in original, weighted, weighted, original order. Check
the entire ordered queue, guest translation evidence and proposal against
the selected engineering study for each arm. Reject partial coverage or
a mismatched title. Do not substitute a similarly sized translation.
A matching roster establishes that the same grouping was installed. It
cannot establish that the application reached the same code during play.
The portal script creates a different checkpoint from the engineering
fixture. Keep the native comparison with its own matched inputs.

The browser probe and application have different links. Keep the
original translation digest for every launch within a link. For the
cross-link comparison, also check the [coefficient tables](../../compiler/placement.md#matching-the-application-link)
and require an exact match of the secondary digest against the audit.
Reject a missing audit, a changed address within one link, an unrecognized
code difference or a table whose coefficients differ from Dolphin.

### Compare grouping and batch lowering together

Use a complete [factorial study](../../compiler/composition.md) and
its separate preparation audit. Select the same placement lab as above.
The package must contain the audited inline worker. Leave
`--isolate-assembly` for the independent assembly study.

```sh
export BENCH_PLACEMENT_STUDY="$PWD/test-results/composed"
export BENCH_PLACEMENT_SCENE=A
npm run qualify -- performance combined 20
npm run qualify -- compatibility combined 20 reference
npm run qualify -- compatibility combined 20 reference --no-motion
npm run qualify -- compatibility combined 20 budget
npm run qualify:report -- "test-results/qualification/$SUITE.json"
npm run --silent qualify:report -- --placement-json "test-results/qualification/$SUITE.json"
```

Set `SUITE` to the identifier of each completed run before reporting it.
See [the first player results](results.md#cumulative-grouping-and-lowering-in-romd)
for the CPU, startup, presentation and audio tradeoffs.
The seed and both A rows use the ungrouped C++ baseline. D runs the
profile-directed grouping and the verified Rust batch exactly once,
after entry claiming. The four scored launches use A, D, D, A. The
descriptor and both immutable package identities stay fixed. Ordinary
lab launches have no profile. The player rejects a pending composition
unless the selected inline adapter consumes it before preparation.

Verify the installed queue, size, ownership, original translation, and,
for D, the worker identity, all five stage totals and the lowered
fragment digest against the engineering audit. Independently check
live coefficient tables in the pre- and post-lowering comparisons.
Require the unmodified raw digests to repeat within each link.
The player measures the total change between A and D at its own
checkpoint. Use the engineering comparisons to separate the two effects.

For performance runs, verify one applied load and a consistent
generation and presentation epoch at the two field boundaries. The
application records ticks at the successful load on Dolphin's CPU
thread. Use this clock to compare start and end offsets across launches.
The generation query can drain pending frontend work before input.
Both arms still hold A during the scored interval. The reported overlap
is the intersection of the two guest intervals divided by their span.
It is descriptive. No samples are trimmed or rescaled to match targets.

Read the emulation thread's scheduler clock on each side of both field
drains. The primary estimate keeps the original two post-drain reads.
Also compare the shortest candidate interval to the longest control
interval and vice versa. These bounds cover timing uncertainty from the
messages, excluding kernel accounting granularity, scheduling variation
across trials and differences in game behavior. The same elapsed guest
time need not imply identical controller polls, pictures or code paths.

### Compare guarded dispatch

Use a dedicated lab and a completed [guarded exit study](../../compiler/dispatch-exit.md)
with its original composition ledger and audit. Select the same
authorized title. The checkpoint created in ROMD can differ from
the engineering checkpoint. This comparison tests whether the
predictions transfer. It leaves the link-specific FIFO wrappers out.

```sh
umask 077
export ROMD_DOLPHIN_LAB="$PWD/test-results/lab-dispatch"
export BENCH_PLACEMENT_STUDY="$PWD/test-results/composed"
export BENCH_DISPATCH_STUDY="$PWD/test-results/dispatch-study"
export BENCH_PLACEMENT_SCENE=A
export DOLPHIN_PLACEMENT_WORKER="$worker"
npm run check:compiler
npm run package:qualification -- "$ROMD_DOLPHIN_LAB" --placement
pnpm --dir "$ROMD_ROOT/web" dolphin:select "$ROMD_DOLPHIN_LAB" release
```

Set `worker` to the archived inline worker before exporting it.
The explicit worker applies only to inline placement packaging without
`--build-worker`. A new worker needs matching engineering evidence.
Both immutable snapshots contain the same optional dispatcher and
assembler hook. No recipe, counter address or save enters the package.
Verify the normal player and start the dedicated local session as in
[Build and select](#build-and-select). Preserve an existing owner's
active session. Do not redirect its lab.

```sh
npm run qualify -- performance dispatch 20
npm run qualify -- compatibility dispatch 20 reference
npm run --silent qualify:report -- --placement-json "test-results/qualification/$SUITE.json"
npm run qualify:report -- "test-results/qualification/$SUITE.json"
```

Use each completed suite ID for `SUITE`. The runner replays the private
engineering ledger and verifies its receipts. A separate baseline seed
creates a disposable checkpoint. The next launch measures prediction
hits after restore, with CPU scoring disabled. It must record hits before
the four unmarked launches run. Retain the private `.verify.json` file
alongside the seed and results. The snapshots bracket the measurement
and may include some work at its boundaries.

All four comparison launches use the **same** Rust manifest with
grouping and batch lowering enabled. The order is control, timing,
timing, control. Only the two timing arms emit the guards. The player
checks the exact source roster, predictions, generated guards and
ownership. Installed and queued byte totals include real growth.
The isolated frame receives the recipe before Start through the
private runner. Ordinary launches never request that activation.

## Run

On Linux the qualification, matched desktop and Rust gameplay,
placement, placed-call and gather study commands share one advisory
measurement lock per user and temporary directory. They require
`flock` from util-linux. The kernel releases ownership on process exit.
Leave the empty file in place. Offline checks need no reservation.
Manual play, other users, builds, GPU workloads and tools outside
these runners remain independent. Confirm availability separately
and keep any overlapping timing results exploratory.

For Linux comparisons the optional [workload observer](hardware/README.md#observing-background-cpu-load)
records aggregate CPU activity on another core. Use it alongside the
lock and the browser affinity evidence. An idle development server
alone does not establish contention.

Use the same environment as above, with the lab initially on release.
Stop interactive play, compiles and other GPU work. Reserve the chosen
physical cores and their siblings. The default masks are 8-11 and 8-9.
Change `QUAL_CORES_4` and `QUAL_CORES_2` together for a different topology.
The [hardware controller](hardware/README.md) checks browser and worker
affinity throughout. Sandbox, localhost, direct presentation, WebGPU and
cross-origin isolation must all work. This Linux run uses the existing
Dolphin Web hardware flags, plus a browser-local Mesa cache setting to
keep all tasks in the mask. Use a real client to check stock browser
support.

```sh
npm run check:compiler
node test/compiler-oracle.mjs
node test/rust-regions/analysis-oracle.mjs
node --test --test-isolation=none test/qualification-*.test.mjs
npm run qualify -- smoke rust 20
npm run qualify -- performance rust 20
npm run qualify -- compatibility release 20
npm run qualify -- compatibility release 20 constrained
npm run qualify -- compatibility pair 20 reference
npm run qualify -- endurance release 900
# A longer independent session creates its own slot.
npm run qualify -- endurance release 1800
npm run qualify -- release release 30
npm run qualify:report -- test-results/qualification/"$SUITE".json
```

Set `DOLPHIN_REFERENCE_WORKER` to the absolute path to the previous
verified Wasm before running compiler checks for changes that must
preserve output. The synthetic batch tests compare bytes, relocation
metadata, probe points and cumulative totals as well as testing against
the standalone stages. Leave it unset for intentional output changes.

The runner prints a suite UUID. Substitute it for `$SUITE`. Files live in
the ignored `test-results/qualification` folder and are replaced atomically
after each completed arm. The setup run has its own `.seed.json` file.
Each invocation creates one fresh, private disk profile, signs in through
the portal and uses Play Now or Start normally. It creates an empty-slot
save in the running game and keeps the profile across browser restarts
within that suite. Playback restores the same slot, verifies a paused,
silent worker acknowledgement and exits via ROMD. The controller returns
the selector to its previous value unless another operator changed it.
An interrupted profile may contain private data. Never share it.

| Level | Interpretation |
| --- | --- |
| Fast | Rust checks, byte comparisons, interpreter oracles and focused host tests. |
| Smoke | One release-created save into the selected build, another restore, Save & quit and Resume. The resumed document saves to a second empty slot as soon as possible and restores it after preparation. Includes a separate keyboard probe. |
| Performance | Fixed C++ then Rust, Rust then C++ by default. Use `assembly` to compare inline and worker assembly, `placement` for original and profile-guided grouping, or `combined` to add inline Rust lowering to the weighted arm. Each arm opens a new browser, primes one full window, restores again, settles and holds A. No per-frame hooks, diagnostic presentation messages, canvas sampling or audio interception in playback. |
| Compatibility | All six profiles or one named profile. Use `pair`, `assembly`, `placement` or `combined` with an explicit profile for both launch orders. Compare guest progress, submissions and scheduled audio separately. |
| Endurance | 900, 1800, 3600 or 28800 seconds of scripted input with per-minute summaries on reference hardware. Review movement and transitions before treating it as representative play. |
| Release | A diagnostic check of the approved package bytes served by development Vite. Shipping the exact image still requires production-origin and deployment checks. |

The generic keyboard sequence presses Start, then A repeatedly before
saving. Diagnostic play holds A while alternating stick directions.
Use a verified game-specific sequence before drawing conclusions about a
particular scene. A save is common only inside one suite. Compare runs
from the same package pair, scene, settings and profile. A working slot
cannot guarantee identical guest paths after wall-timed input. Keep missed
targets, failed arms and ambiguous results separate from clean comparisons.
An aborted suite retains only completed rows. Do not combine separate runs
to fill holes.

### Compare the beginning and end of an endurance run

The runner labels the last minute, saves the record, then prints a
whole-run summary and any static-window warnings. The ordinary report
keeps every minute, with startup and first restore as separate observations.
Use the saved playback file for a compact comparison with no extra
gameplay instrumentation.

```sh
npm run qualify:report -- "test-results/qualification/$SUITE.json"
npm run --silent qualify:report -- --endurance-json "test-results/qualification/$SUITE.json"
```

Use exactly one restored diagnostic run on the reference profile. The
summary requires a silent, paused restore acknowledgment with matching
epochs. The ordinary table can still display older records without it.
The JSON output includes the validated build and browser fields, the
hardware check (`clean`), the run-wide CPU clock when available, and
`all`, `first` and `last` summaries. The last two span five one-minute
windows each. Check `liveWindows`, measurement availability and the
individual records before interpreting the rates. A live minute requires
two guest fences, a visible active player, ready regions and at least
60 seconds on both the observer and guest fence wall clocks. A clean hardware
check says nothing about whether the scene progressed.

- Guest speed and XFB frequency use summed guest fence intervals.
  Fresh picture frequency uses total observed new pictures divided by
  observer time. Worker tags can arrive late across resets. Repeats,
  older or unknown pictures and queue drops are separate counts.
- New diagnostic runs also keep renderer deltas and counts of RGB changes
  below the motion threshold. See the [portable counters](observe/README.md#interpreting-the-report).
  Compare worker draws, misses and skipped draws with sampled motion.
  These fields are unavailable in earlier runs. No additional messages,
  readbacks or guest synchronizations are needed.
- A missing or invalid channel gives a null aggregate for that channel.
  A valid zero-picture window still counts toward `windowsWithoutFresh`.
  Percentiles use up to the last 4,096 intervals per window. Worst P99
  and P99.9 select the largest such minute values. The longest complete
  gap and time at a window edge are separate. Never join intervals
  across resets.
- Each canvas series starts without a previous image. Each section's
  `staticWithOutput` lists one-based playback minutes with zero detected
  changes despite XFB output and new worker submissions. For each such
  minute, `all.motionContext` includes up to two preceding minutes and
  one following minute. Adjacent end counters include the reset between
  windows. An absent starting count or a counter decrease gives a null
  delta. Key counts measure DOM events. The two guest pad snapshots can
  agree despite many intervening inputs. No key values or pixels are
  exported. One-second samples can miss short freezes or show animation
  on an idle menu. See the [30-minute observation](results.md#thirty-minutes-on-the-release).
- Audio metrics use the scheduling clock. Interior counts exclude clipped
  gaps and include a separate 4.30 to under 4.40 ms band. Do not interpret
  aggregate clock differences as physical A/V synchronization.
- Memory summaries use end-of-minute samples. Check Wasm capacity, JS
  estimates and the per-run change separately. Process and GPU retention
  require additional measurements. No row establishes release readiness.

## Check repeated audio gaps

Use the normal suite report for each launch. The local packet table
shows the observed source frame count and sample rate for whole
packets played at unit rate. Mixed, clipped or partial buffers
suppress those figures. The context rate and greatest common divisor
of observed positive clock advances are separate. Sparse observations
can skip callbacks. No samples or packet metadata enter portable
client reports. Performance runs keep these observers disabled.

To compare earlier observations against the current scheduling
hypothesis, run the aggregate reader on a private results directory.

```sh
node test/qualification/report.mjs --audio-grid-json test-results/qualification
```

The reader validates regular suite and seed arrays with the runner's
UUID filenames. It ignores verification files, links and subdirectories,
counts the final endurance window once and rejects repeated launches.
The JSON contains counts and timing errors only. Compare
`packetClock` observations with the separate fits for spans, endpoints
and gaps. A matching duration alone cannot identify a clock rate.
See [the scheduling analysis](results.md#why-the-435-ms-duration-can-repeat).

## Read the results

- Launch time begins before sign-in and includes portal checks, verified
  download, loading and first output. Ready time includes launch and waits
  for compiled modules and a nonzero chain count. The boot observation
  covers post-first-picture preparation. Restore time includes menu
  navigation and the reset handshake. The load observation starts after
  auto-resume and lasts roughly 2.5 seconds.
- The identified browser emulation thread is matched to the exact linked
  Wasm and a unique interpreter loop in a short pre-measurement profile.
  Linux task accounting is read adjacent to drained guest tick boundaries.
  The profiler is stopped for playback. Scheduling ticks and cross-process
  calls introduce uncertainty. Missing identification yields no CPU result.
  Chain counters prove region activity. Changed fragments count preparation
  and do not identify individual executed instructions.
- The [portable observer](observe/README.md) distinguishes guest ticks,
  XFB output, new worker submissions, repeated submissions, page callbacks,
  sampled pixels and scheduled audio. The keyboard probe measures trusted
  event dispatch to the first observed matching guest controller snapshot,
  including automation, polling and synchronization delay. It does not
  establish game response, scanout, speaker timing or wireless latency.
- The local report brackets the first longest completed interval between
  new worker submissions. Read the `Gap start` and `Gap end` offsets
  against the worker clock mapped to the page. The observer subtracts
  cumulative counters copied with the two submissions, including work
  reported with the second one. `Presents` measures presenter commands,
  which may be queued before a swap. Repeats, older and unknown tags
  count messages received between those submissions. No intervening
  message can establish a time for a draw inside that gap. The delivery
  estimates subtract worker timestamps from page callback times, with
  sub-millisecond negative skew clamped to zero. They include scheduling
  and message delivery. This diagnostic adds no field fence and retains
  no frame history. It is omitted from portable client files.
- The local observer keeps two scheduling examples per window, the
  largest complete interior hole and the first in the 4.30 to under
  4.40 ms band. One hole can be both. Times come from the audio
  context. Before and after bracket the next buffer's `start()` call,
  relative to the end of prior coverage. A positive lower bound shows
  late scheduling. A negative upper bound indicates advance scheduling
  with a hole in coverage. If the clock advanced across the boundary
  during the call, timing is ambiguous. The schedule uses the clock
  after the call to clamp requested start times. Earlier reports and
  the portable client projection carry only aggregate gap counts and
  timing. Neither observation establishes speaker output.
- See the [profile definitions](hardware/README.md) for quota, topology
  and calibration caveats. Keep a real GPU test separate from software
  rendering. A full-speed guest, valid calibration or a moving canvas alone
  cannot qualify a device. Capture more than one title and a representative
  play interval before setting thresholds.
- For a second device, use the authorized portal and isolated player over
  HTTPS or locally. Do not expose the lab server. Follow the portable
  observer procedure and run `npm run qualify:report -- --client client.json`.
  Imported observations are self-reported. The schema discards provenance
  and does not attest the build or provide thread CPU. Keep the browser
  family, broad hardware class and approved build receipt in the test plan.

Read the [initial results and decisions](results.md) before interpreting
short observations. They include calibration misses and startup costs.

The [native comparison](../desktop/README.md#pair-native-and-emulatorjs-worker-playback)
owns the five matched scene ratios. Do not divide this runner's wall-paced
portal observations by a native reference from an unrelated checkpoint.
