# Packaged ROMD checks

For a non-GameCube regression check, use a separate verified NES demo
receipt and a fresh browser. Set the same host, image revision and port
variables as below. Select the NES fixture with `QUAL_FINGERPRINT` and
remove any GameCube title or saved profile selection. Run
`node test/romd/candidate.mjs default nes` and repeat on the platform-off
port using `disabled nes`. The control uses the normal EmulatorJS CDN,
requires the FCEUmm data response and both playing states, and rejects
Dolphin requests before startup. Use the release harness's synthetic
NES demo. This checks launch only and closes the disposable context
without saving. The GameCube checks still require actual guest output.

Run these from a Linux Dolphin Web checkout with the Playwright dependencies
installed. Use an isolated ROMD source session with the matching player pin,
dedicated verified demo receipts and authorized media. Keep all receipts,
profiles and logs private. This harness uses the ordinary local consumer
login and a dedicated browser profile. It never accepts a remote origin,
loads a raw state or changes the host's selected runtime.

Build the ROMD `romd-player` image from the pinned archive. Run disposable
containers on different loopback ports with the source portal origin as
`ROMD_PLAYER_ALLOWED_PARENTS`. Keep the defaults on one. On another set
`ROMD_PLAYER_DOLPHIN_RUST_ENABLED=false`. For a third set
`ROMD_PLAYER_GAMECUBE_ENABLED=false`. Record the image revision and digest.
Set `ROMD_ROOT` to the absolute source checkout and `QUAL_TITLE` to one
verified local GameCube title ID. Use `QUAL_FINGERPRINT` to disambiguate
receipts if necessary. Do not put their values in a public report.

```sh
umask 077
export DOLPHIN_LINUX_GPU=1
export ROMD_IMAGE_PORT="$default_port"
node test/romd/candidate.mjs default smoke
export ROMD_TEST_PROFILE="$new_profile_name"
node test/romd/candidate.mjs default save
ROMD_IMAGE_PORT="$cpp_port" node test/romd/candidate.mjs cpp resume
node test/romd/candidate.mjs default resume
```

For a same-tab check, set `QUAL_SECOND_TITLE` to a different GameCube
title in the same verified account, choose a new unused `ROMD_TEST_PROFILE`
and run `node test/romd/candidate.mjs default switch`. The new profile
saves both titles to their respective slot 1, then resumes the first.

The profile name accepts 1–64 letters, digits or hyphens. Use a unique
name for each title. Save refuses existing profiles and occupied slot 1.
Resume requires the same profile. Both load slot 1 twice, check paused
and silent restore acknowledgement, confirm advancing output and chaining,
then use Save & Quit. The portal and player keep their original origins.
A browser-local resolver rule directs the configured player port to the
specified nginx port. Check the returned server, config and manifest before
launch. Keep the separate full HTTPS packaged rehearsal mandatory.

For new builds, pass the full ROMD commit ID as the
`ROMD_SOURCE_REVISION` build argument. Lifecycle checks require
`ROMD_IMAGE_REVISION` set to the same ID. They check the exact set
of fields at each level in the schema 3 download and compare the
downloaded revision, package, compiler and preparation data against
the expected inputs and live player. Check planned modules deferred
or refused, queue declines, invalid or stale submissions and inline
assembly retries separately from Rust fallback. For a known schema 2
player such as ROMD RC.4, set `ROMD_DIAGNOSTIC_SCHEMA=2` only for that
invocation. Select the schema from the ROMD image under test. A Dolphin
package can be used by multiple player revisions. Legacy schema 1 remains readable
for upgrade checks of `4.2.3-16` through `4.2.3-18`.

For a comparison on a fixed source portal, select each local image by
its own `ROMD_IMAGE_PORT` and full `ROMD_IMAGE_REVISION`. Both commits
must be available in the portal's local Git repository. The harness
reads the expected manifest digest from that commit. It refuses changes
to the surrounding EmulatorJS pin or reuse of the current package version
with different digests. A published pin must include both versioned release
URLs, the source size and its digest. This offline check does not download
the source. Run ROMD's separate public source verifier before qualification.
Keep the registry of images and their revisions
private. The source checkout still controls account, media and save access.
Without an image revision, checks that do not need a diagnostic download
use the checkout's current pin.

On an update or rollback, keep one disposable profile and the same player
origin. Use ordinary `reloads` before any request interception, since
Playwright routing disables HTTP caching. Preview and gameplay must open
the entry advertised by the image. A revision mismatch can leave an old
script requesting runtime files that have been retired. Retain the failed
visit and check the HTML and configuration cache headers before retrying.
Never clear site data to make a save compatibility check pass.

Run `default resume-retry` and `cpp resume-retry` on a disposable
profile with a known save. Only these diagnostics hold the first
launch manifest request. The portal must time out without fetching
media or opening the player, then issue a fresh request for the same
release when the harness clicks **Try again**. The document must
survive. The usual player checks then require a restored slot, running
frames, compiler evidence, pause and resume, and Quit without saving.
Exclude these deliberately delayed launches from performance results.

The ordinary launch report includes `delivery.manifests` and
`delivery.transfers`. These count successful manifest POST and game
content GET responses on the portal and consumer API origins. The
harness requires a fresh grant even when the portal reuses local
media. It does not record the URLs or file identities. A zero transfer
count alone cannot identify where the browser found the bytes.

For a cache check set `ROMD_TEST_PROFILE` to a new, unused name and
run `node test/romd/candidate.mjs default cache` on a portal with
game caching. It refuses existing profiles because clearing the
cache affects every account on that browser origin. Choose a single
disc smaller than the default budget. The three visits require one
manifest each, a transfer on the cold launch, no transfer on a warm
launch, and another transfer after clearing the game cache from the
account menu. Require the same save to load throughout. Keep cold and
warm results separate. A change of representation or a second large
game may legitimately require a new transfer.

Use `resume-discovery` with the same two compiler settings and slot to
interrupt the earlier player configuration fetch on the title page.
The portal must offer **Check playability** and fetch the configuration
successfully in the same document. One click must lead to **Resume**
before any grant or disc request. This separate diagnostic
uses a network failure without delaying or intercepting the manifest.
It also disables the browser HTTP cache for the visit.

To investigate an intermittent slot failure, use `default reloads`
and `cpp reloads` with the same disposable profile. Each visit resumes,
loads slot 1 twelve times through the pause menu and requires successive
worker epochs with pause and listener silence at every acknowledgement.
Check progress after the final load and leave without saving. Preserve
the original failure even if the subsequent repetitions succeed.

The reload diagnostic buffers Node timings for launch, pause, each
restore and Quit. Keep the `session-stages` rows, including failed
operations. Each records fixed stage names, rounded milliseconds
and an outcome of `passed`, `timeout` or `failed`. A click includes
Playwright's wait for the element to become actionable. In particular,
`paused slot actions` opens the row before the Load command. A timeout
there says nothing about whether the emulator can restore the file.
The failure duration excludes the later check for an alert. The overall
`launchMs` includes sign-in and title selection. Stage timing begins
at playability, after those prerequisites.

If the ready frame and the portal alert both fail to appear before
the handoff deadline, the harness takes one snapshot after timing ends.
It reports only the visible stage (connecting, preparing, verifying or
iframe not ready) or unknown if the page has moved on or the snapshot
fails. An explicit portal deadline alert is a playback metadata timeout.
The snapshot adds at most 250 ms of waiting after a timeout. Keep the
failed row even if a subsequent attempt succeeds. This identifies where
the wait ended without establishing which request caused it.

On success, compare total `ms` with `armedToAckMs` on the `reloaded`
row. The latter starts in the player immediately before the Load click
and ends when the target epoch is acknowledged. It includes the click
and delivery time and overlaps the Node stages. Do not add it to them
or interpret it as isolated worker CPU time. The `slot resume` stage
waits for unpause. The later acknowledgement checks inspect observations
already made in the player. Keep launch and shutdown failures separate
from failures during a slot load.

To isolate the effect of the portal's motion preference on these UI
operations, run the same `reloads` command with
`ROMD_RELOAD_MOTION=no-preference` and `ROMD_RELOAD_MOTION=reduce`.
Hold the player, compiler, profile and slot fixed. Reverse the order
and keep both visits. The `reload-motion` record distinguishes an
emulated preference from the browser default. Both use ordinary clicks
and the same acknowledgement and cleanup requirements. The emulation
applies to the page. It cannot isolate an individual animation, measure
physical controller latency or substitute for default-settings checks.

This diagnostic observes GameManager loads and successful removal
of the temporary state file outside a write before the corresponding
core acceptance. It reports only a fixed event name. A removal can
also happen after RetroArch already opened the file. Check for a
subsequent acceptance before associating it with a failed load. Any
such removal disqualifies the load sequence even if the game recovers.

## Playback

Start each comparison at the same slot. Keep the disk profile above and
run default, cpp, cpp, default with the matching port each time. Save each
command's JSON lines separately. Stop other workloads on the measured CPU
and GPU before making performance claims.

```sh
node test/romd/candidate.mjs default quality
ROMD_SECONDS=900 node test/romd/candidate.mjs default quality
node test/romd/candidate.mjs default display
```

Quality accepts 30, 120, 900, 1800 or 3600 seconds. Use 120 for a short
comparison that includes the first scene transitions after restore.
It uses the shared endurance
sampler for scheduled Web Audio intervals, guest ticks, visible canvas
changes, allocator and Linux process memory, simulated A and alternating
stick input through to the guest controller. Every 30 seconds must have
guest progress, working input, visible motion and active audio. These
checks can reject a stationary scene. Inspect the chosen checkpoint over
the whole session. A pass alone says nothing about audible glitches,
physical controllers or latency. Inspect the reported gaps and trends.
A once-per-second image comparison cannot measure frame pacing.

Display is a separate 30 or 120 second diagnostic. A temporary route verifies
the presenter source against the manifest and enables its existing worker
messages. The worker timestamps fresh, repeated and unknown submissions.
Fresh intervals include the two window boundaries. Compare the longest
interval between any submissions with the longest fresh-picture gap and
the repeats inside that gap. P99.9 is sensitive to
individual events in a short window. These timestamps do not measure
monitor scanout. The main-thread long task counts use the player document's
PerformanceObserver where supported and group tasks by start time. Tasks
in the GPU or emulation workers are outside that signal. Neither this
diagnostic nor the audio observer establishes
uninstrumented CPU savings.

To investigate the interruption after a minute of gameplay, repeat a
120-second display run with `ROMD_SECONDS=120 node test/romd/candidate.mjs default transition`.
Repeat with the C++ port and mode against the same disposable slot. Keep
the ordinary quality and display controls. This additional trace enables
the valid video output ring and graphics counters for the third window,
without requesting GPU capture or another guest fence. Use a fresh player
process. It rejects an already active ring or allocated counters.

All host offsets are relative to the third display window. Read the
longest gap between valid guest video outputs alongside its guest time
and overlap with the longest fresh submission gap. A held picture alone
does not establish a CPU stall. The audio clock is independent. Inner
and outer bounds use observed pairs of audio and browser timestamps.
Missing bounds are unknown. Timer counts and fence overlap help separate
empty queues from late callbacks. The producer deltas cover increments
observed between samples inside the longest VI gap or just outside its
edges. The steering record brackets the scheduled 65-second axis change
with observed browser times and surrounding guest output ordinals.
These measure the host input update. Guest polling can occur later.
Work can start earlier and report later. Shader and pipeline
times can overlap, so do not add them. This diagnostic changes timing
and allocates counters. Exclude it from CPU and memory qualification.

The same brackets also report completed DVD reads, CPU waits for the
disc, EFB copy times and transfers published by the emulation thread.
Transfers publish once per slice. EFB counters cover immediate and
deferred copies, excluding other GPU waits. Driver work can overlap
the CPU and span either boundary. For the largest audio gap, `frames`
counts window animation callbacks on the audio clock. `maxFrameMs`
includes the intervals crossing each edge and is null without both
brackets. Animation callbacks cannot establish visible presentation.

For a separate CPU worker profile of that transition, point
`ROMD_TRANSITION_LINK` at the `emulatorjs-build` directory of a clean
**regular** link. The harness reconstructs the gzip payload and loader
from its five members and checks both against the served manifest.
The symbol map is external to the package. Supply its SHA-256 from an
independent matching link. The profile refuses a missing or different map.

```sh
ROMD_TRANSITION_MAP_SHA256="$(sha256sum "$checkout/emulatorjs-build/dolphin_libretro.js.symbols" | cut -d' ' -f1)" \
  ROMD_TRANSITION_LINK="$work/rebuild/integration/emulatorjs-build" \
  ROMD_SECONDS=120 node test/romd/candidate.mjs default transition
```

This mode attaches the Chromium profiler to the single matching emulation
worker in the local player origin before restore. It labels the entire
replay as diagnostic and emits a separate worker summary after all four
windows. Two window marks align monotonic V8
sample times to the VI ring. Inspect drift, sample coverage, largest
sample gap and idle samples before interpreting the count in each group.
Leaf and enclosing frame rankings overlap. These are wall-clock samples.
They cannot measure thread CPU time or identify lock ownership. Linux
also records scheduler counters on that worker every 10 ms, matching
the profiler target to Chromium's thread record captured during launch.
Compare the inner and enclosing sampling spans. Runtime and run-queue
increments can include work charged on a later scheduler tick. These
describe activity around a stall. Field CPU time remains unknown. Keep
profiles out of timing comparisons and symbols out of the player.

On Linux add `ROMD_TRANSITION_PROFILE=compile` to stop CPU sampling
after worker discovery and before restore. Compare scheduler activity
with `v8.wasm` events on the emulation thread. Compare `worker.compilation`
for the peak guest video interval with `worker.freshCompilation` across
the entire longest fresh-picture hold. These intervals may overlap.
Do not add their totals. A clipped interval or an unknown picture tag
leaves the latter measurement unavailable. Count events crossing a
window boundary separately. Durations may overlap. These events cannot
establish what compiled on other threads or account for all worker CPU.
Check `coverage` across the whole trace before interpreting a zero.
Without a matching event elsewhere on the worker, coverage for that
event type is unknown. Run-queue time is null if the counter never
advanced during the capture.

Compare with `ROMD_TRANSITION_PROFILE=compile-warm` in the same setup.
This diagnostic changes one verified module in memory. Resume leaves
the scratch compilation worker active until preparation completes.
The worker still stops on timeout, failure or session close. The
harness requires an acknowledged restore and at least one warmed
module. This is a modified control. Exclude it from package acceptance.

Both compilation modes record the first five seconds of Web Audio
coverage after the harness confirms resumed output. This interval can
overlap preparation and excludes initial silence before that check.
The four gameplay windows still start at the separate slot restore.

For a separate early audio comparison, run `default resume-audio` and
`default resume-audio-warm` against that profile in both orders.
Both intercept the verified presenter in memory to start the five
audio seconds on the first restore acknowledgement. Only the latter
keeps the scratch worker active. These actions skip CDP compilation
tracing, the second slot restore and saving on exit. Compare gaps,
lead time, launch and preparation alongside completed warm passes.
Keep the acknowledgement and first-output intervals separate.

### Translation pacing after Resume

Use the same isolated Resume profile and packaged player as above.
Start a fresh process for each arm, then reverse the order. Repeat
on the C++ image with the matching port and `cpp` mode. Leave transition
profiling variables unset.

```sh
node test/romd/candidate.mjs default resume-unpaced
node test/romd/candidate.mjs default resume-paced
```

Both actions intercept the same two verified modules in memory. Only
the paced arm enables the existing [translation pacer](../audio-restore.md#translation-pacing).
It must actually wait. If the pacing request has no effect, keep the
unexposed record for diagnosis and exclude the failed run from comparisons.
Scratch warming still stops on Resume. Neither
action loads the slot a second time, sends input or saves on exit.
Keep these diagnostics separate from release acceptance.

The passive observation starts at the first applied restore. The
presenter's messages confirm output without an extra CPU wait. Compare
`exposure`, preparation time and admitted modules alongside `windows`
(0–5, 5–15, 15–45 seconds) and `total` (0–45 seconds). Look for
interruptions displaced into later windows. Audio gaps use scheduled
Web Audio buffers. Fresh picture tags and valid guest video outputs
(VI) use browser time. The reported `audioMs` and `wallMs` include
polling overshoot, which the fixed windows exclude. `viSpeedPercent`
uses guest ticks between the first and last valid outputs in each
window. Check `firstViMs`, `viSpanMs` and `guestMs` for missing time
at either edge. A silent buffer still covers scheduled time. Check
`firstSignalMs` for the first overlapping signal-bearing buffer and
the lead percentiles for how far ahead buffers were queued. A buffer
straddling acknowledgement can count before listener gain returns.
These measurements cannot establish physical display timing, the first
audible sample or speaker output.

For a separate Rust-only test, run `default resume-batch` and
`default resume-sliced` in both orders. These actions also verify and
intercept the compiler wrapper. Both keep the translation pacer off
and record the same stages. The sliced arm yields to the page after
two milliseconds at a complete fragment boundary, then checks cancellation.
Neither arm interrupts a Rust call, changes direct proof checks or
allows partially rewritten inputs into assembly. A single fragment
can overrun the budget.

Require the same profile, image, installed modules, fragments, rewrites
and direct counts. Reject compiler and assembler fallback. The sliced
arm runs throughout preparation and must start at least one yield
in the first five seconds after Resume. Compare `stages.batch`
(synchronous rewrite work), `wait` (yields), `directAttempts`
(including the check when direct translation is absent),
`changedAssembly` (changed batches only, including response waits)
and `validation`. Each stage records elapsed time, overlap and starts
within the first five seconds and the longest single interval.
These are page clock durations. They cannot
establish compiler CPU time or physical audio continuity.

#### Worker placement

Use the same checkpoint with `default resume-worker-check` first.
This test-only probe intercepts three hash-verified scripts in the
loopback player. For groups without a direct draft, clone the verified
batch module to the existing assembler worker. Retain one private
instance there. Send the original claims through the existing transport.
Direct candidates stay on the page with their source and ownership
checks. The page validates changed modules and accounts for rewrites
only after queueing. The verification visit repeats the moved groups
through the page compiler. Require byte equality and the same number
of changes in every group. Never time this duplicate work.

For diagnostic comparisons run `default resume-page` and
`default resume-worker` in both orders. Keep delivery counts, image,
profile and CPU settings fixed. Check the returned `worker` counts
against the verification visit. The page control shares the same
module and worker instrumentation but sends no groups for rewriting.
Reject fallback, missing responses and changes to installed counts.
Inspect the first five seconds separately from recovery. These visits
modify code at launch and cannot qualify an unchanged player.

### Delaying background compilation after Resume

Use the private image, dedicated browser profile and one numbered slot
from the packaged checks. Compare `off` and `delayed` with the same
compiler in both orders. Run each command in a fresh browser.

```sh
ROMD_WARMUP_STUDY=off node test/romd/candidate.mjs default resume-unpaced
ROMD_WARMUP_STUDY=delayed node test/romd/candidate.mjs default resume-unpaced
ROMD_WARMUP_STUDY=off ROMD_SECONDS=120 node test/romd/candidate.mjs default transition
ROMD_WARMUP_STUDY=delayed ROMD_SECONDS=120 node test/romd/candidate.mjs default transition
```

The [test adapter](delayed-warmup.mjs) changes the verified session
module in memory. Both arms observe every offer. They require no offers
before the restore request, one acknowledged restore and closed warmup
at the end of preparation. The control keeps the ordinary stop. In
`delayed` the existing worker can receive a new offer only after five
seconds from the applied restore and with at least 17 ms of contiguous
scheduled audio. The test takes a sample at each offer. It never keeps
skipped modules, starts a timer or waits to install a region. Existing
worker byte, queue, stall and termination limits remain in effect.
The slot reload follows preparation and worker shutdown.

Inspect the `warmup` event for offers awaiting acknowledgement, early
offers, low or unavailable audio lead, eligible modules, attempts and
completions. An attempt can consume time even if the worker never
replies. A run with no attempts tests eligibility only. Compare module,
direct and rewrite counts, refused and deferred work, assembly fallback,
version, slot and hardware calibration before comparing timing.

Use `resume-unpaced` for the passive 45 seconds and the 5–15 second
interval in particular. Use `transition` for the subsequent steering
change, or `quality` for a longer or constrained visit. These last two
record the initial five seconds from the applied restore and then reload
the slot for gameplay. They omit the intervening period. Do not combine
the study with CPU tracing or use it for release acceptance. Unset
`ROMD_WARMUP_STUDY` to return to the unmodified player.

### Constrained playback

On Linux the hardware controller can constrain a quality run or either
pacing arm. Display and transition actions require the unloaded reference profile.
Use distinct physical cores, one logical CPU per core.
Check topology first. The following mask is an example for this test host.

```sh
ROMD_CPUS=8-9 ROMD_HARDWARE=constrained taskset -c 8-9 node test/romd/candidate.mjs default quality
```

The profiles in [settings](../qualification/hardware/settings.mjs)
describe a serial Wasm throughput target under scheduling contention.
Neither frequency nor system-wide settings change. The harness checks
browser descendants, thread masks, observed workers, sibling activity,
quotas, residual load, pre/post calibration within five percentage points
and contender shutdown. A calibration failure invalidates the profile.
Mesa disk caching is disabled for this browser only to preserve affinity.
The contenders have a 30-minute safety stop. Limit contention runs to 15
minutes. Report the observed rates and flags. No simulated result
establishes equivalence to a particular device.

## Independent diagnostics

Unset `ROMD_TEST_PROFILE` and the hardware and duration variables. These
checks use temporary profiles.

```sh
node test/romd/candidate.mjs default execution
node test/romd/candidate.mjs default fallback
ROMD_IMAGE_PORT="$disabled_port" node test/romd/candidate.mjs disabled unavailable
DOLPHIN_LINUX_GPU=0 node test/romd/candidate.mjs default unavailable
node test/romd/candidate.mjs default webgl-unavailable
```

Execution verifies two original modules and instruments only their
responses. It checks hot PowerPC completions and rewritten function
entries independently. The other counters distinguish cold paths,
interpreter use and original fallback. Atomic markers perturb generated
code. Fallback blocks only the batch worker and requires C++ gameplay
with one reported compiler failure. Unavailable requires either the
disabled player or a browser actually missing WebGPU or an adapter.
The separate `webgl-unavailable` check requires a working adapter and
simulates a null WebGL 2 context with the constructor still present.
Both checks reject grant and runtime requests. Linux GPU mode uses the flags in
[chromium.mjs](../chromium.mjs), including WebGPU overrides. Qualify
ordinary browser settings on real clients separately.

Only trust a zero exit and the final passed record. An intermediate
summary can precede a calibration or shutdown failure. Keep raw output
private. Report aggregate findings with no paths, account or library
identities, profiles, media, credentials or save contents.
