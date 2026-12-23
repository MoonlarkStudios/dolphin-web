# A browser host for Dolphin

The [default player](src/frame.ts) uses the pinned port's `EmulatorHost`.
The [direct browser player](browser/README.md) implements the same private
[`Engine` interface](src/session.ts) behind [`openGameCube`](src/index.ts)
and `GameCubeSession`. It links the [engine contract](engine/engine.h)
used by the [Libretro adapter](libretro/core.cpp) in both the reference
frontend and EmulatorJS's RetroArch build.

Keep the port as an engine dependency for now. Its [pinned snapshot](scripts/check-dolphin.mjs)
includes 151 Dolphin patches. Replacing the standalone host leaves the
PowerPC compiler, threading support and WebGPU command stream available.
[Direct staging](scripts/stage-direct.mjs) uses an [explicit module list](browser/devices.txt).
The patched replay decoder imports several diagnostics and compiler helpers
statically. Staging those dependencies does not enable region compilation.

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

## Deployment targets

Applications can reuse the engine through different frontends. Each
frontend owns its own lifecycle and asset layout. Keep the engine's
state format distinct from the frontend's save envelope and the host
application's durable save identity.

| Consumer | Integration point | Current scope |
| --- | --- | --- |
| ROMD and other EmulatorJS applications | [Versioned local package](emulatorjs/README.md#qualify-a-local-player-package) | Primary integration. The package pairs the frontend, linked RetroArch worker, browser assets and checksums. ROMD pins its manifest. |
| Applications that own their player UI | [TypeScript session API](README.md#embed) | Local library. The default build uses the upstream host. The [direct build](browser/README.md) exercises the shared engine and serves as a performance reference. |
| Other Libretro frontends | [Libretro API](libretro/README.md) | The adapter is linked into RetroArch. The separate software demo tests the adapter. Compatibility with arbitrary Wasm loaders or native frontends is unverified. |

For a standalone SDK, test a second application through the public
session API, including asset resolution, input, sound, save and restore,
and close followed by a fresh launch. For a separate core distribution,
exercise a second frontend's loader, threading model and device callbacks.
Keep application-specific routing and account data outside both interfaces.

### First ROMD integration checkpoint

The [ROMD integration](https://github.com/MoonlarkStudios/romd/pull/278)
uses its existing EmulatorJS player. Keep guest execution and compiler changes in
the shared engine or Dolphin sources so either frontend can exercise them.
The Libretro adapter translates callbacks, controller state and serialized
state. The browser platform owns worker scheduling, WebGPU presentation
and audio output. ROMD owns content authorization, profile selection,
save identity and launch controls.

Check the installed package and the consumer flow together.

1. Stage the verified local package before building the player. Confirm
   the player advertises Dolphin automatically and omits it in a build
   without that package. Use an isolated desktop browser with WebGPU.
2. Launch scene A from the library under a test profile. Confirm that
   controller input changes visible gameplay and that sound is audible.
3. Save at a recognizable point. Advance, close the player, relaunch from
   the library under the same profile and restore. Verify the saved point,
   controller and sound again. Check that a different profile cannot see
   the save. Verify that compiled transfers advance before and after
   restore. Rehearse an upgrade with the previous compatible save format.
4. Before promoting a compiler change, replay all five checkpoints through
   both hosts with matching compiler settings. Compare guest work, fresh
   pictures, audio continuity and state round trips. Keep that comparison
   separate from the manual launch and restore checks.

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

## Phase 4E direct host

The [browser build](browser/target.cmake) links the engine directly with
[WASM bindings](browser/bindings.cpp). The [worker](browser/worker.js) owns
admission deadlines and serializes commands across JSPI suspension. Input
uses a shared snapshot per port. The worker reads the latest stable value
after waiting for a slot. This still permits a running field to observe a
new pad value. The profiling build injects deterministic polls downstream,
so its measurements cannot establish interactive input latency.

The frame starts both workers. The engine sends the shared heap and forwards
the command ring descriptor. The [renderer](emulatorjs/gpu.js) starts the
replay worker directly from the window so it receives the canvas display
clock. The port's AudioWorklet consumes a separate ring. Both output paths
change epochs on restore. The frame rejects pending commands and retires
the session on a terminal worker failure. A routine rejected state transfer
leaves the worker available for the next command.

[Regular CMake builds](libretro/target.cmake) leave
`DOLPHIN_WEB_BUILD_PROBES` off. The [build script](scripts/build-libretro.mjs)
sets it explicitly on each configure because both modes share a cache.
Guest profiling requests a configure-only pass before building the chosen
[comparison targets](test/targets.cmake).

Only the profiling build includes deterministic input, VI timing, code
emission counters and guest thread marks. The [loader](scripts/browser-engine.mjs)
checks binary exports, instrumentation, shared memory limits and the final
JS/WASM digests. [Staging tests](test/direct-build.mjs) compare the manifest
with the actual static module graph and worker entry points.
The [comparison harness](test/desktop/README.md#include-the-direct-browser-host)
substitutes the probe on loopback. Both player demos use ordinary binaries.

Keep the guest loop inside WASM. Use JavaScript for browser APIs and coarse
commands. Avoid a JavaScript call per guest instruction, block or sample.
For code that benefits from checked parsing or explicit ownership, Rust can
link into the same module through the C interface, as the port already does
for [shader translation](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/tools/naga-spirv-wgsl/Cargo.toml).
Require a concrete safety or performance benefit before replacing working C.

### Phase 4F block dispatch

The [direct probes](test/targets.cmake) vary two compile-time decisions
in Dolphin's cached interpreter. The block option calls `RunWasmBlock`
directly when the callback matches. The compiled guest function still runs
through its WASM table handle. The exit option calls `EndBlock<false>`
directly, then leaves the callback loop. Profiled exits keep the ordinary
callback path. The combined build enables both options in the same loop.

A completed compiled block owns its PC update, cycle charge, performance
counters and static exit publication. A compiled prefix returns the distance
to its next callback. Its interpreted tail can either reach the normal exit
or take an exception first. On a halt, `RunWasmBlock` returns without
performing those actions. All configurations keep the same outer checks on CPU
state, timing budget, profiling, regions and static link validity.

The [differential fixture](test/dispatch/run.py) compiles the staged scanner
and callbacks for wasm32. Only this fixture counts indirect calls. A separate
[oracle](test/guest-oracle.mjs) runs generated instructions in the linked
engines and checks guest state against the interpreter. The [comparison
runner](test/desktop/README.md#compare-direct-dispatch-and-block-exits)
checks each mode reported by the interpreter. No browser API, runtime
toggle, additional JS callback or RetroArch change is required.

## Phase 4G field scheduling

The [platform clock](platform/field-clock.h) is pure C shared by the two
browser frontends. It accepts timestamps, holds fractional time and makes
no calls to Dolphin, timers, threads, graphics or audio. Each host owns
its clock state and the wake source determines which calculation to use.

| Caller | Input | Decision | Caller responsibility |
| --- | --- | --- | --- |
| [EmulatorJS loop](emulatorjs/platform/loop.c) | Animation callback time and guest field rate | Request zero, one or two fields | Apply the existing queue limit and signal the RetroArch worker |
| [Direct binding](browser/bindings.cpp) | Worker turn start and guest field period | Target the next absolute deadline | Run at most one field, subtract work already done and arm the browser timer |

Scheduling a wake does not reserve a field. The engine still enforces one
running field and at most one continuation. The controller snapshot is read
after slot admission. An asynchronous command cancels the timer and a new
timeline starts when the command queue drains and playback is active.
Neither clock changes the audio device's buffering policy.

The ordinary direct player discards past deadlines. The [timer experiment](test/desktop/README.md#compare-timer-policies)
retains at most one extra period of lateness and starts fresh after a clock
reversal or a gap over 100 ms. A short stall can cause two consecutive
zero-delay requests on separate turns. The engine's queue bound still
applies. The recovery switch and per-turn marks exist only in probe builds.

The [clock replay](test/pacing-wasm.mjs) compares native and freestanding
WASM decisions in CI without game data. A local upgrade uses the port's
compiler. [Timing analysis](test/guest-admission.mjs) connects worker turns
to guest stops by sequence number. It measures elapsed intervals and
cannot distinguish scheduler preemption from work on the host thread.

## Phase 4H guest work and repeated pictures

The [direct profiling build](test/guest-pictures.h) reuses the pinned
port's swap ring. Each VI output gets an ID on the CPU thread. A queued
swap carries that ID to the video thread, which records its progress
through the command FIFO and the presenter's decision. At each field
boundary the guest samples the latest output ID, the published ring head,
block count, skipped idle cycles and an atomic count of XFB copy events.
The guest reads the completed prefix after measurement. The test requires
a fresh browser and one restore so the ring cannot wrap.

The [reader](test/guest-pictures.mjs) matches swaps by output ID. It
rejects missing IDs, torn records, unknown FIFO distances and counts
inconsistent with the independent presentation counter. A field with no
output and a swap still pending at capture end remain separate from
confirmed duplicates. CPU attribution uses the interval containing
scanout. A game may have started work for that picture much earlier.
The [trace](test/guest-trace.mjs) also summarizes adjacent fields.

The test runner owns the [diagnostic controls](test/desktop/README.md#trace-repeated-pictures).
It verifies the probe's symbol map locally and selects the emulation
pthread by browser context, entry URL and active execution loop. Only
the local comparison can wrap the module factory to request idle
synchronization. Dolphin reports the effective setting after restore.
The ordinary host, engine ABI and Libretro adapter remain unchanged.

## Phase 4I bounded idle synchronization

The direct profiling build can give the video thread time to catch up
before the cached interpreter skips a guest idle loop. The
[adapter](test/guest-sync-probe.h) runs on the emulation pthread only
when the guest still has cycles to skip. It leaves Dolphin's idle and
event handling intact. The hook is compiled out of ordinary builds.

The adapter samples one target from the port's graphics FIFO. The video
thread can consume a chunk between the two reads, so the sampled target
can fall short. Reaching it indicates progress through the software
queue. Hardware execution and presentation may still be pending.
Single-core, deterministic and synchronous GPU modes bypass the wait.
The adapter checks for pending interrupts, disabled reads and breakpoints
before sleeping and between pauses so the CPU can service the device.

The [policy](test/guest-sync.h) owns no Dolphin or browser state.
Every idle call in a video field draws on the same time allowance
and 32-pause limit. A pause requests at most 50 µs on a private WASM
atomic word. The video thread needs no wakeup code. The policy charges
the larger of requested and observed time, stops on a bad clock and
discards unused credit at the field boundary. A late wake can still
exceed the allowance. The [comparison](test/desktop/README.md#compare-bounded-idle-synchronization)
reports this excess separately from requested time and full flushes.
Restore and the end of warmup reset counters. Measurement end disables
the policy.

## Phase 4J guest CPU experiments

The [direct build](test/targets.cmake) adds one change at a time to
the combined dispatch and exit control. The [staged interpreter](emulatorjs/patches/CachedInterpreter.cpp.patch)
reports the active mode after restore. These options are local profiling
builds. The normal browser host and the Libretro adapter have no new
settings or runtime branches.

- **Lookup** keeps the address of the pinned cache's fallback array
  for one chain. Only an unresolved static exit can take this shortcut.
  It rereads the slot after each block and compares both guest address
  and feature flags. Collisions and misses go through Dolphin's dispatcher.
  The initial lookup, large entry map and timed sampling paths stay
  unchanged. Review `JitBaseBlockCache::Dispatch`, its index calculation
  and slot lifetime on a Dolphin upgrade.
- **Select** emits two WebAssembly selects and one 64-bit store for
  ordinary integer comparisons and record-form updates to CR0. It uses
  Dolphin's internal condition register encoding and copies the summary
  overflow bit from XER. Region emission keeps its own lazy representation.
- **Masked** reuses the [eager single-precision guard](BENCHMARK.md#guarded-single-precision-arithmetic).
  It leaves recording operations, paired singles and exceptional cases
  on their existing paths.

The [scanner fixture](test/dispatch/scan.cpp) exercises redispatch,
including replacement of a live cache slot between blocks. The
[instruction oracle](test/guest-oracle.mjs) bypasses that scanner and
compares generated block results with the PowerPC interpreter. The
[matched runner](test/desktop/README.md#compare-guest-cpu-time-at-matched-picture-counts)
pins a common set of build manifests and requires complete picture
delivery with full idle synchronization. Equal picture counts and guest
clock progression still allow the guest to execute different numbers
of blocks between interrupts.

## Phase 4K generated blocks and linked pairs

Three [direct probes](test/targets.cmake) each change one part of
`both`. The [compiled mode](test/guest-variant.h) identifies the actual
switches in the [staged interpreter](emulatorjs/patches/CachedInterpreter.cpp.patch).
The ordinary engine, browser API and Libretro configuration stay unchanged.

- **Frame** assigns [local indices](test/guest-frame.h) when the emitter
  first needs them. The state parameter and seven fixed scratch slots
  retain their numbers. The emitter prepends the type runs when the body
  is complete. Region fragments keep the pinned layout and relocations.
- **Loads** omits a register load only if the emitted span unconditionally
  writes that register before reading it. Check inputs before outputs of
  the same instruction. Skip omitted instructions and stop the proof at
  the first possible exit, exception, helper or non-integer operation.
  Preserve the allocated local and the ordinary dirty register flush.
- **Chain** keeps consecutive complete compiled successors in a loop.
  Each iteration still invokes the original `RunWasmBlock` through a
  typed C++ call. The generated function runs through its table slot.
  Check the CPU state, budget and region eligibility after every call.
  Resolve links against the source epoch before using a descriptor.
  Return prefixes and interpreted tails to the original scanner.

The [instruction oracle](test/guest-oracle.mjs) compares guest state and
memory. Its [module checks](test/guest-frame.mjs) also inspect the actual
local types and entry loads. The [scanner tests](test/dispatch/scan.cpp)
exercise the callback sequence separately, including a third block,
invalidation during the second callback and restoration of the caller's
link context.

### Counting execution and pairing opportunities

The [census](test/guest-census.h) combines compact locals and entry load
elimination. It retains a shape per installed table handle on the guest
thread. The end of warmup clears hits while preserving earlier installations.
Each entry adds one hit. The final reduction weights the generated shape
by its hits and checks the total against Dolphin's block counter.
The diagnostic records no executable bytes or guest addresses in its output.

The [pair counter](test/guest-pairs.h) considers only live static links
between entries that start with a complete compiled block. It copies the
source handle before execution and reads the target only after Dolphin
resolves the link. A fallback, prefix or new scanner invocation breaks
adjacency. The first body completed normally. The second may still halt.
No prediction controls execution.

After restore, track the first two distinct target handles per source
during warmup. Count any observations beyond those two separately.
Keep the more frequent target per source and freeze the 256 highest
counts before timing. Ties favor the first target seen and then the
lower source handle. During measurement, score each correct prediction
once. For disjoint coverage, consume both entries and skip the overlapping
edge. Score each rule for the first body's allowed helper calls separately.
This permits a later pair when a stricter rule rejects an earlier one.

## Phase 4L bounded execution paths

The [profiling build](test/guest-census.h) and the [compiler
prototype](test/multiblock/module.mjs) answer different questions.
The first observes ordinary game execution. The second joins real
generated instructions for a small set of synthetic programs.

### Observing live transitions

[Guest-thread counters](test/guest-paths.h) record entry to the six
integer memory helpers, the nine other stateful helpers and the pure
fused multiply-add helper. The scanner snapshots the counters before
calling the source block. It reads the destination only after Dolphin
resolves the static link. This preserves the original budget, CPU state,
region, feature and cache epoch checks. Any call in a category the source
did not emit invalidates the measurement.

Each scanner invocation owns its path counters. Missing links, fallback
dispatch and partial blocks end adjacency. Reject a link if its source
ran a stateful helper, changed MSR, has performance monitoring or regions
enabled at the boundary, or had a pending exception on entry or exit.
Classify overlapping rejection reasons in that order. The destination
can still fault. An admitted transition estimates an opportunity to
enter the next block directly.

The [predictor](test/guest-pairs.h) freezes two nested sets of 256 and
1,024 sources using the same warmup observations. Each set follows
one successor per source. A misprediction breaks only the affected
path. With a limit of N blocks, every Nth consecutive edge requires
another dispatch. Count the other edges as internal. Also score a
separate path with no prediction requirement to estimate coverage if
every eligible successor were known.

For the 256-source, eight-block path, intersect target entry loads with
the preceding block's allocated registers, dirty registers and all registers
seen since the last dispatch. These are overlapping estimates of loads
that could be removed. Dirty tracks emitted writebacks and can include
conditional writes. The counters never change the generated instructions.
Only aggregate results leave the worker.

### Joining generated blocks in the oracle

The [differential fixture](test/guest-multiblock.mjs) captures four
ordinary four-instruction bodies with a common local layout and imports.
The builder joins two, three or four bodies in one function. It drops
a register initializer only when an earlier block used the same
initializer and local slot. The full register cache updates those
slots on writes. Even write-only registers have an incoming initializer
in this configuration.
Each body retains its dirty flush and exceptional returns. Normal exits
commit the PC and debit four cycles for these specific instructions.
Continue only on the expected successor with a positive signed budget
and no stop or stateful helper. A fault keeps its own partial cycle debit.

For the four-block fixture, the first body stores a word and the last
body reads it at the same displacement from the same base register.
The builder checks the original store block, both emitted guard prefixes
and the absence of that register from the two intervening bodies.
It saves the offset in a fresh local on the direct RAM branch. The
slow store calls a helper and cannot reach the last body in the same
invocation. The last body uses the saved offset for a fresh load.
An aliasing store between the two accesses tests that the value is
read again. A change to the address proof rejects the join.

The fixture checks which blocks ran, their final PC before the oracle
resumes, cycle balance, helper calls, guest state and memory. Its synthetic
globals and JavaScript helper observers belong to the tests. A game
compiler should consume structured emitter output and actual block
charges. It must revalidate each live link, its handle, CPU state,
features and cache epoch before crossing a boundary. A predicted handle
alone can never authorize execution.

## Phase 4M four-block gameplay

The [direct replay probe](test/desktop/README.md#run-the-four-block-gameplay-probe)
compiles a few hot paths on the guest CPU worker. Only `join` sets
`DOLPHIN_GUEST_JOIN=1`. The ordinary browser player, Libretro and
RetroArch keep their existing interfaces and individual block dispatch.

1. **Capture.** The staged interpreter copies sections, fixed local
   declarations, per-register loads and the instruction body at emission
   boundaries. Only complete direct blocks with the full register cache
   qualify. A [session](test/join/session.h) retains up to 64 MiB of
   bodies and their vector storage, plus a separate handle index. It can
   reuse blocks compiled before restore. Each replay uses a fresh worker.
2. **Learn.** From restore through field 240, the [selector](test/join/select.h)
   counts eligible live links. It keeps two targets per source and ranks
   the best successor of each source by frequency. From the 1,024 hottest
   sources it selects up to 128 paths of exactly four blocks. The least
   frequent of the three predicted edges sets a path's rank, followed by
   entry frequency and handle. Loops are allowed. An edge count alone
   cannot establish that the whole path ran.
3. **Compile.** The [emitter](test/join/emit.h) validates the pinned
   imports, frame and register initializers. It keeps each dirty flush,
   memory guard and fault exit. It omits only identical register loads
   shared with the immediately preceding body. The intermediate block in
   a longer gap could have changed memory without caching that register.
   Other scratch locals start at zero again at each taken edge. The
   [installer](test/join/install.inc) adds a synchronous `path_next`
   import and keeps these modules out of the persistent JIT cache. Failed
   installation leaves ordinary dispatch intact. Captures and training
   data are released before the remaining 60 warmup fields.
4. **Run.** Only an initial complete compiled callback can start a path.
   The [scanner](test/join/dispatch.inc) copies its timing charges before
   execution. Each interior boundary commits PC, cycles and performance
   counts and publishes the completed link. A stateful helper, a mode
   change, a pending exception, a stop or an exhausted budget ends the
   path. Profiling, single stepping, region execution and performance
   monitors exclude entry. The ordinary resolver checks ownership,
   cache epoch, features and actual PC before using a descriptor. Only
   a complete matching target can start another block. All charges and
   descriptors come from live callbacks, even when handles repeat.

The [invocation](test/join/run.h) distinguishes a normal final exit
(charge the fourth block), a fault (the fault owns its partial charge)
and a rejected continuation (already charged). Every exit returns to
the ordinary scanner. A prediction never supplies a callback pointer.
The [scanner tests](test/dispatch/scan.cpp) compare the same loop with
and without joining, including exits at each interior edge and faults
at all four positions.

## Phase 4N measuring dispatch costs

The [matched runner](test/desktop/README.md#isolate-four-block-dispatch-costs)
uses one `join` engine for four settings. The host reads the requested
policy at boot. The guest CPU keeps executing joined paths until field
300, including 60 fields after installation. At that boundary it records
the warmup attempts, snapshots its helper counter, clears the execution
counts and switches policy. This happens between calls to the scanner.
Restoring a new scene starts again with joined execution enabled.

The [session](test/join/session.h) suppresses helper marking only in
`Idle`. Both `Idle` and `Track` return before plan lookup. In `Lookup`,
the [scanner](test/join/dispatch.inc) checks the real plan, eligibility
and function handle. A successful check increments `bypassed` and sends
the block through ordinary dispatch. The count makes this work observable.
The [validator](test/join/check.mjs) rejects any joined entries in those
three settings and any bypass in `Execute`. Overlapping paths can produce
more eligible starts in `Lookup` than attempts in `Execute`.

Comparing `Idle` with `both` includes code layout, warmup and the
remaining branches. `Track` adds the helper counter update. `Lookup`
adds callback inspection, plan lookup, eligibility checks and hit
counting. `Execute` replaces the bypass with the complete guarded
path and can change how many later lookups occur. The final difference
is the net cost of that change. It cannot price a single guard in
isolation.

## Phase 4O compiled block entry

The [direct replay experiment](test/desktop/README.md#compare-compiled-block-entry)
keeps the four-block compiler and changes where the scanner decides to
enter a path. Mode 18 (`join`) probes the first callback before scanning
the block. On a miss the ordinary loop decodes the same callback again.
Mode 19 (`entry`) waits for the existing `RunWasmBlock` branch to decode
the callback. Only a complete compiled block at the original entry
address can look up a plan. Interpreted blocks, prefixes and callbacks
after a prologue continue through the scanner. A miss uses the operands
already in hand.

The scanner reads the training and lookup settings once per dispatch
loop. During training a successful static link can carry the source
handle to the next iteration. The scanner records an edge only when it
sees a complete compiled target there. A fallback, helper call, changed
machine state or ineligible source breaks the chain. No callback pointer
survives the handoff.

Both modes share the [guarded execution path](test/join/dispatch.inc).
It reads the live cycle and performance charges on entry and resolves
each internal link against the current cache. The [scanner fixture](test/dispatch/scan.cpp)
counts lookups separately from hits and exercises interrupted training.
Those extra counters stay out of the [timed engines](BENCHMARK.md#phase-4o-compiled-block-entry).

## Phase 5A compiler ownership

The [backend audit](compiler/README.md) selects Rust for the new
PowerPC-to-Wasm compiler. Dolphin owns instruction analysis, the
reference interpreter, guest memory, timing, invalidation and live
links. The compiler works on a snapshot. Only the emulation thread
can install a result against the current engine. The browser owns
machine code generation and physical register allocation.

The [memory contract](compiler/audit/memory.md) separates transport,
worker storage and installed code. The first Rust implementation
exercises the workspace in isolation. Neither playback adapter loads it.

## Phase 5B compiler measurements

Both probes operate on staged test builds. The [standalone
experiment](test/desktop/README.md#compare-warm-regions-and-count-conditional-branches)
uses the inherited region optimizer. The direct host keeps its ordinary
block compiler and adds counters to the existing census. The Rust
workspace stays isolated. No measured trial sends guest code, addresses
or cache keys to the report.

The [region probe](test/guest-region.h) reads installation totals and
live mappings on the CPU thread at both edges of the replay. Preparation
can finish in the browser before the CPU accepts the queued modules.
Reject ongoing installation and report invalidation separately.
Installed bytes sum accepted Wasm payloads. They exclude compiled
machine code, retained browser references, temporary copies and the
on-disk cache.

Only the diagnostic requests region statistics. The CPU applies the
reset at the starting boundary, reads the separate cumulative mode
counters and subtracts their initial values at the end. Region cycles
are changes in guest downcount inside outer region calls, including
chained work. Subtract recorded idle skips from total downcount to
estimate active coverage. Use guest ticks for elapsed emulated time.
Neither counter measures host CPU cost.

The [branch classifier](test/guest-fallthrough.h) records the shape of
each installed block. The [scanner](emulatorjs/patches/CachedInterpreter.cpp.patch)
observes its completed PC and existing resolver result. It never
performs a second lookup or changes the next target.

* `complete` counts entries with a full-block descriptor, including
  bodies that could stop early. `branches` counts those with a direct
  conditional branch at the tail. Exclusions are first-match in order
  of control, memory, floating point and other. Control includes count
  register use, link updates, unconditional forms, idle branches and
  indistinguishable targets. Other includes helpers, merged blocks,
  exceptions and instructions outside the integer and CR subset.
* The eligible outcomes are taken or fallthrough. For fallthrough
  the [census](test/guest-census.h) separates exhausted budgets, stops,
  unsafe boundaries, unresolved links, incomplete targets and unsupported
  target bodies. A usable target must already have a live static link
  and a complete integer or CR body. A plain non-linking branch may
  end that body. `continued` counts every such edge. `disjoint` consumes
  adjacent pairs greedily so a block cannot serve twice.
* For every usable edge, `writes` counts distinct dirty source GPRs,
  `forwarded` counts those with a corresponding target entry load and
  `overwritten` counts those the target writes without an entry load.
  The latter depends on the emitter's conservative proof of overwrite
  before read. A forwarded load need not be semantically necessary.
  A stop at the boundary still requires the first value to be visible.
  These counts estimate opportunities across overlapping pairs. No
  instructions or dispatches are removed by the census.

## Phase 5C direct region adapter

The [experimental direct build](browser/README.md#experimental-region-compilation)
selects its own manifest and worker modules at staging time. The normal
direct host, standalone package and EmulatorJS do not opt in. The direct
host accepts a file through the existing session API. There is no public
entry point for loading executable bytes.

1. The [adapter](browser/regions.js) uses the pinned disc planner and
   translator with the active engine's compiler identity, code generation
   mask, layout, helpers and heap bases. It checks these assumptions at
   submission and skips stale work. The direct host has no persistent
   store. The regular player supplies its own [module store](emulatorjs/README.md#saved-modules).
2. The [session](browser/region-session.js) waits for exclusive access
   after asynchronous yields. Closing cancels preparation. A fatal or
   incomplete pass cannot enable regions. A completed pass may submit
   only a subset. `ready` describes submission. Live CPU coverage
   requires a separate measurement.
3. The [Rust policy](compiler/audit/memory.md#direct-region-transfers)
   sees counts only. The JS queue owns marshaling and cumulative charges.
   Only Dolphin installs, verifies and retires executable code. Restore
   retains submission totals and leaves validation to the CPU.
4. The [direct comparison](test/desktop/README.md#compare-direct-region-execution)
   requires every compiled module to be submitted, installed and live.
   The diagnostic scanner counts visits without priming lookups. It
   cannot authorize different exception semantics. The extra display
   trace maps worker submissions onto the guest interval with two page
   clock samples. Guest pictures, canvas submissions and physical display
   refreshes are distinct measurements.

### Compiler and execution research

Keep compiler policy fixed while comparing hosts. Separate changes to
the engine revision from changes to scheduling or generated code.

1. **Check tail latency.** The [previous two-core experiment](BENCHMARK.md#phase-3t-compiled-block-dispatch)
   saved guest CPU time but increased slow fields in A. Compare stop
   frequency, restart latency and fresh picture delivery under contention
   before enabling any dispatch shortcut by default.
2. **Preserve region eligibility checks.** The [standalone measurements](BENCHMARK.md#what-the-regions-ran)
   show that installation counts alone cannot predict execution. The
   [direct measurements](BENCHMARK.md#phase-5c-direct-region-execution)
   reproduce that gap. Preserve exception behavior and cache identity
   when evaluating any new mode.
3. **Preserve link validation.** A generated continuation still needs
   the current link. The pinned block cache can rewrite a cell's entry
   through `WriteLinkBlock` without advancing the invalidation epoch.
   Comparing only an epoch and a predicted PC could enter the wrong
   callback. Keep `Scope::Resolve` and the complete handle check until
   a replacement covers same-epoch rewrites, helper invalidation,
   signed cycle limits and partial faults.

## Phase 5D floating-point exception modes

The [direct probe](test/targets.cmake) reserves variant 23 for
`region-fe`. The ordinary compiler, both demo builds and the scanner
keep their original mode restrictions. The new code changes the
compiler identity and salts the layout hash so the engine rejects old
modules at installation. The [Rust transfer policy](compiler/src/regions.rs)
continues to bound submissions. Dolphin owns PowerPC exception semantics.

* **Admission.** With either MSR.FE bit set, entry requires a clear FPSCR
  exception enable mask, clear FEX and no pending CPU exception. Existing
  endian, translation, performance monitor, XER and paired-single checks
  remain. The shared predicate covers entry, block chaining decisions
  and both cached and uncached region links. Lazy FPU checks still apply.
* **Translation.** Arithmetic can set sticky flags. Dolphin computes
  FEX from those flags and the individual enables. To keep the enables
  fixed, the [staged compiler](emulatorjs/patches/CachedInterpreter.cpp.patch)
  cuts the prefix before every `OpType::SystemFP` and `FL_SET_MSR`
  operation, including inline helpers. This also applies when FE is
  clear. Reanalysis restores register liveness at the new boundary.
  Ordinary dispatch handles the writer and any exception it triggers.
* **Verification.** The [differential tests](test/region-fe-oracle.mjs)
  check the 248-word state including scratch memory and exception
  registers, plus NPC and downcount. They exercise both FPRF settings,
  sticky exceptions, targeted control operations, MMU refusal, chain
  caching and invalidation. Revisit the instruction classification and
  exception summary in the pinned port on upgrades.

The [replay protocol](test/desktop/README.md#compare-guarded-floating-point-regions)
keeps compiler, presentation and diagnostic comparisons separate.

## Phase 5E playback probes

The direct benchmark keeps [presentation recovery](test/display-split.mjs)
in the renderer and [audio service](test/audio-mixer.mjs) in the engine
worker. Both run behind benchmark switches. The default demos, Libretro
adapter, compiler policy and upstream source stay unchanged.

### A present split across drains

The producer can publish the end of the backbuffer pass, retire resources
and publish the present in separate steps. The renderer can finish and
submit the encoder at an intervening drain boundary. A subsequent present
then finds no encoder even though the texture was submitted.

The probe remembers a successful explicit backbuffer close only if its
own encoder submits at the boundary. It checks the next command position,
texture, device, command ring and restore epoch. It can advance the cursor
over confirmed removals of unrelated resources on the queue transport,
including a whole drain of those removals. Any other intervening command
breaks the sequence. Restore clears the proof. A missing encoder with a
valid proof goes through the ordinary queue once. The probe never repeats
the render submission. An accepted picture can still be dropped or carry
a repeated tag.

Submission errors can arrive asynchronously. A [validation barrier](test/display-validation.mjs)
after the measured window waits for the replay worker's outstanding error
scopes. An error invalidates the trial, including any earlier recovery
counts. No drain waits for validation. The probe checks API errors and
picture tags. It makes no pixel comparison.

### Audio during admission waits

An occupied continuation slot can hold the engine worker longer than the
entire PCM buffer. A JavaScript timer on that worker cannot run meanwhile.
The [scheduler](engine/slot-wait.h) returns a pending status after about
eight milliseconds of waiting. Pump and scheduling overhead can extend
a slice. The original ten-second deadline spans all slices of one wait.
The engine releases its command reservation before the direct worker
refills the ring. The worker then retries admission on the same synchronous
turn. It samples input and steps only after admission. No additional
field, command or audio thread is created. The sliced export is compiled
only into browser probes. Both arms boot normally before restoring.

The [worklet](test/audio-startup.mjs) accounts for exactly 240,000 stereo
frames at 48 kHz from the restore flush acknowledgement, including the
flush quantum and prefill. First signal means either channel was nonzero.
An uninterrupted ring can contain silence, repeated samples or a mixer
fade. The longest quiet interval includes every consecutive pair of
zero-valued channels after first signal. Initial ring fill is sampled
just before the first consume and can race a producer write.

Mixer skips and fills cover five worker-clock seconds from unmute.
Attribute each pull by start time and clip wait durations at the end of
that interval. Separately, the existing browser profile begins after
restore and GPU epoch confirmation and includes guest warmup. Its late
count starts five seconds into that profile. These three windows have
different clocks and start points. None measures speaker latency.

## Phase 5F mixer and CPU diagnostics

Regular builds and diagnostic builds link the same [staged mixer](emulatorjs/patches/Mixer.cpp.patch).
The `region-audio` direct probe and the `region-service` worker probe
add counters for their respective tests. The direct probe uses the same
floating-point guards and compiler as `region-fe`. The browser checks its
two extra exports against the probe name and the benchmark checks
dispatch mode 24.

### Follow the input through the mixer

Dolphin saves each mixer input's divisor and volumes. Its partially filled
input, resampling windows and rewind history belong to the old timeline.
After a successful load the [shared engine](engine/engine.cpp) discards
that history while the guest and output are stopped. Both browser hosts
use this boundary. Failed loads and saves leave the mixer alone. A pull
before the first publication emits silence without advancing the read
cursor. The [native fixture](test/mixer-restore.cpp) checks the staged
mixer against a fresh one with the same settings, including gap filling.

The [probe](test/mixer-provenance.h) tags each accepted DMA and streaming
window before the queue head is published. A window contains 256 stereo
input frames and overlaps the preceding window by 128. The mixing thread
counts the actual slot copied, including overflow jumps. A refill can
still copy a fresh window before moving the next read position backwards.
Each FIFO has its own clock. Do not add the two counts or equate either
with worklet frames.

| Counter | Meaning since the last successful, drained restore |
| --- | --- |
| Published | Accepted input windows, including the first two |
| Dropped | Rejected publications to a full FIFO |
| Fresh | First read of a fully post-restore window, which may contain silence |
| Replayed | Another read of the same tagged window |
| Stale | Explicit zero replacement, empty slot, untagged history or either of the first two windows, conservatively excluded for comparison with older runs |
| Skipped | Unseen post-restore windows up to the highest observed tag, excluding the first two and pending future input. A rewind can reduce this gauge. |

Both arms service admission waits. For the first five seconds after
unmute, [reserve](test/audio-reserve.mjs) limits each pull using the
staged producer's shorter nonempty FIFO estimate less its 4 ms allowance.
It also permits a top-up to 40 ms in the ring and preserves the existing
startup threshold. Rate control stays off. The estimate uses the last
mix rate and a mirror of the queue indices. It starts at zero until both
indices are known. A pending enqueue can lead publication by one slot,
and a rewind can make the queue look full of repeated input.

The worker takes cumulative snapshots before the first pull or telemetry
sample at or after five and six seconds. Record the ring occupancy and
sampling delay at both. Guest publication continues until each snapshot.
The extra second exposes refills deferred until the cap expires. Compare
with the [independent worklet clock](#audio-during-admission-waits).

### Locate waits and region exits

[Admission timing](test/admission-stalls.mjs) covers the first 300 waits
after restore. The first two credits may precede the CPU's response, so
waits 0–2 form the opening group. The remaining waits are grouped by
whether the guarded block JIT was observed before, during or after the
wait. The peak is the first longest wait. The full span includes work
between waits. Completed compilation, disc and graphics operations can
cross sample boundaries or overlap. Shader translation is part of pipeline
creation. Neither subtraction nor addition gives an exclusive time profile.

Only a separate diagnostic run [summarizes transitions](test/guest-transitions.h).
It counts destinations that stop a region chain and entries that stop a
block chain. The CPU thread reads one aligned instruction per canonical
MEM1 destination at capture end. Changes to code or mappings can affect
classification. The report contains weighted opcode families and the
combined hits of the busiest one, eight and 64 sites. No addresses or
instruction words leave the probe. An exit count measures frequency.
It cannot tell us how long a fallback took.

## Phase 5G guarded machine-state writes

The direct `region-msr` probe (25) builds on `region-fe` (23). The
[staged compiler](emulatorjs/patches/CachedInterpreter.cpp.patch)
can continue a region after a PowerPC `mtmsr` instruction. EE is the
machine-state bit that enables external interrupts. A guest can clear
it, update data, and restore it in one region. Dolphin retains control
of privilege checks, page tables, exception delivery and cycle accounting.
The ordinary browser engine, Libretro and the Rust transfer policy are
unchanged.

* The existing FE entry checks stay in place. Only a direct, unskipped
  `mtmsr` at the end of a block can qualify, with code generation bit
  27 enabled. The compiler still cuts the prefix before `rfi`, all
  other machine-state writers and all floating-point control operations.
* The pinned emitter saves the old MSR and executes the write. Its
  normal system helper handles privilege checks, deferred page-table
  updates and exceptions. If the helper stops execution, its exit
  takes precedence. Otherwise the region advances the PC and charges
  the block before checking the remaining budget.
* Before a successor or a link can run, the generated code checks
  `((old_msr ^ new_msr) & ~0x8000) | pending_exceptions`. A nonzero
  result writes back the live frame and returns to dispatch. Even an
  unchanged MSR can leave a masked interrupt pending. Continuing on
  the register comparison alone would miss that case.
* The candidate has its own compiler version and layout hash. The host
  and CPU reject incompatible modules. On upstream upgrades, revisit
  the exception field offset, opcode classification and block terminator
  assumptions together with the emitter.

The [differential cases](test/region-msr-cases.mjs) compare the
interpreter and generated code at the first exit, including 248 state
words, scratch memory, next PC and remaining cycles. The test CPU also
exposes a [read-only flag](test/msr-oracle.cpp) for the deferred page-table
update that the state snapshot omits. The [replay protocol](test/desktop/README.md#compare-guarded-machine-state-writes)
measures live execution separately from transition counting.

## Phase 5H scheduler and scanout evidence

The [direct replay experiment](test/desktop/README.md#trace-runnable-waits-and-picture-repeats)
keeps three measurements separate. All instrumentation stays in profiling
builds and the local runner. The compiler, pacing policy and regular player
are unchanged.

### Time ready to run

Chromium's User Timing marks give wall and thread CPU clocks at both
ends of each field. Their difference includes time waiting for a core,
time blocked and the player's own pacing. The [Linux sampler](test/guest-scheduler.mjs)
opens scheduler and status files for tasks in this browser's renderers
after restore. It holds the descriptors, so a recycled thread ID cannot
silently replace a task. The trace identifies the emulation thread by
renderer PID and TID. The kernel's `NSpid` list reconciles sandbox-local
and host IDs. Missing or ambiguous matches invalidate the run.

Every 50 ms the sampler timestamps both sides of a read. It brackets
the first and last VI marks with completed and subsequent reads, rejecting
brackets wider than 250 ms. At a mark the guest is running and Linux has
already accounted for the preceding run-queue wait. Subtracting the
inner counters gives a lower bound. Subtracting the outer counters gives
an upper bound, capped at total off-CPU time. The sampler also checks
affinity, monotonic counters and agreement with the thread CPU clock,
allowing 10 ms for a delayed scheduler tick.

The remainder is unclassified. Resume spans can overlap runnable delay
and CPU work, so subtracting them again would double count time. The
affinity change covers the whole browser and the Node benchmark child.
The sampler reports its own synchronous polling CPU across the capture,
including warmup. This experiment cannot identify which competing thread
ran or assign a run-queue delay to a particular picture.

### Scanout and replay

The [picture tap](test/guest-pictures.h) compares each CPU scanout's
buffer pointer, width, stride and height with the previous selection.
Only a change code leaves the CPU. The video thread snapshots the copy
counter at each VI `before_present_event`, including skipped duplicates
and excluding immediate presents. The swap ring's release store publishes
the corresponding count. The reader acquires the completed prefix and
joins by VI number, using the last warmup swap as the first baseline.

[Repeat cohorts](test/guest-repeats.mjs) compare fresh and repeated
fields and their predecessors across period boundaries. A presenter
duplicate, explicit stale hold, reused scanout target and absence of a
copy between swaps describe different observations. Reusing a target
does not establish identical contents. A copy can belong to a different
target. With early XFB output, scanout can precede much of the CPU work
in the same field.

### Compiler destinations

In a separate diagnostic replay, the [MSR classifier](test/guest-transitions.h)
subdivides special-register moves, exception returns and other system
instructions using the same aligned word as the original exit histogram.
It decodes the swapped halves of the register field and exports counts,
site totals and concentration at the busiest one and eight sites per
group. [Reconciliation](test/guest-boundaries.mjs) checks the subtotals
against the original classes. The destination is read after the measured
window. A hit does not identify the preceding branch, measure instruction
cost or establish that the compiler can safely continue past it.

## Phase 5I guarded XER writes

The experimental direct probe `region-xer` (26) adds a guarded
`mtxer` to [the MSR control](#phase-5g-guarded-machine-state-writes)
(25). Both use the same guest mask and host. The [build target](test/targets.cmake)
enables `DOLPHIN_GUEST_REGION_XER` only for the candidate. A distinct
compiler version and layout hash prevent either probe from installing
the other's code. The Rust admission policy and ordinary player are
unchanged.

### Where to cut the block

Dolphin can analyze past a write to the fixed-point exception register
(XER). The region compiler uses lazy condition-register comparisons
that assume the summary overflow bit (SO) is clear. An entry check alone
cannot protect a comparison that follows an XER write in the same
fragment.

The [staged compiler](emulatorjs/patches/CachedInterpreter.cpp.patch)
keeps the cut before the instruction. At the next block start it accepts
only a canonical, direct, unskipped `mtspr` targeting XER. It isolates
the write and reanalyzes the prefix if the original block was longer.
The resulting block must contain one fallthrough instruction with its
successor at PC + 4. The existing emitter writes carry (CA), overflow
(OV), SO and the masked string-control fields. Other instructions that
can set SO, including `mcrxr` and arithmetic with overflow enabled,
retain the original cuts. Exception return (`rfi`) remains outside.

### When to leave the fragment

The shared block tail advances the PC, charges two guest cycles and
checks the remaining budget. The candidate then tests the committed SO
bit and pending exceptions. Either sends execution to the same frame
flush as budget exhaustion. It writes back PC, NPC and downcount and
returns zero through nested callers to the dispatcher. Pending exceptions
remain available to Dolphin. CA and OV by themselves permit continuation.
The extra block boundary can change when the guest reaches a timing
event, so replay comparisons still check work and picture cadence.

The [differential cases](test/region-xer-cases.mjs) compare the first
exit against the interpreter, including scratch memory, XER, condition
registers, PC, NPC and budget. They exercise the unoptimized cut, a
dirty source register, mixed guards, warm cross-module links and nested
calls. The [five-scene comparison](test/desktop/README.md#compare-guarded-xer-writes)
separates scheduler observations from compiler counters.

## Phase 5J dispatch attribution

The [diagnostic compiler](emulatorjs/patches/CachedInterpreter.cpp.patch)
`region-returns` (27) uses the same eligibility rules as `region-xer` (26).
It has its own version and layout hash. Only this build emits private
return codes or exports the single-threaded test snapshot. The regular
XER build supplies the timings in the [paired campaigns](test/desktop/README.md#trace-region-dispatch-returns).

### One result per outer call

A successful chain transfers control to another fragment within a call.
Only the final return crosses the CPU dispatch boundary. Nested calls
already propagate every status except a guest return to the expected
continuation. This lets the [counters](test/guest-returns.h) observe the
final reason once, then convert tags 5–8 to the original status zero.
The [replay checker](test/guest-returns.mjs) reconciles the results
against Dolphin's existing call, refusal, stop and chain totals.

| Raw result | Meaning at the outer boundary |
| --- | --- |
| 0 | In chained gameplay modules, a missing, refused or out-of-time successor lookup |
| 1 | The module did not accept the entry |
| 2 | A helper stopped execution, for example by taking an interrupt |
| 3 | A guest return propagated past all compiled callers |
| 5 | The completed XER write left SO set, exceptions pending or both |
| 6 | The machine-state guard stopped continuation |
| 7 | A completed block exhausted its guest cycle budget |
| 8 | A statically terminating block returned directly |

A helper can stop execution before the block's normal tail. At the
tail, the budget check precedes both dynamic guards. Guest cycle
exhaustion is independent of host scheduling delays. An unchained
single-step test module can return zero without calling the lookup
helper. The exact chain reconciliation applies only to live playback.

For XER exits the counters distinguish SO alone, pending flags alone
and both together. Among pending cases the exact masks for the external
interrupt, decrementer and both are disjoint. Mixed faults stay in
the remaining bucket. The EE count overlaps these buckets. No flags
are consumed or suppressed.

### Observing return from interrupt

The [miss observer](test/guest-region.h) checks for the canonical
`rfi` instruction at a missing destination using a bounded MEM1 read.
It projects the MSR change from SRR1, checks SRR0 against the live entry
map without warming the lookup cache and compares the target with the
previous observation. Only totals leave the CPU. Mapping alone cannot
establish that dispatch would accept the restored mode.

Independently, the cached interpreter samples MSR, SRR0 and SRR1 just
before executing a canonical `rfi`. On return it checks the actual MSR
and next PC against the expected restoration. User-mode traps are
separate. One instruction can fail both comparisons. Pending flags here
are sampled after execution. A miss need not execute immediately, and
the interpreter can reach the same instruction from other paths.
Neither observer pairs events or estimates the time saved by a future
compiler change.

The follow-up probe partitions MSR changes for each population.
It distinguishes no change, EE alone, setting the recoverable interrupt
bit (RI) alone, setting RI while toggling EE, clearing RI with or
without an EE change, and all remaining combinations. When another
bit changes, that observation always goes into the last group.
The execution breakdown excludes user-mode traps. The union of changed
bits across a run reveals which bits changed at least once without
recording individual register values. The offline checker accepts
the earlier campaign without this detail and rejects a mixture of
the two report formats. New live captures require both partitions.

The [differential cases](test/region-return-cases.mjs) exercise generated
code, chained misses, priority, nested unwinds, snapshots and resets.
The interpreter step used for comparison bypasses the cached callback.
The [native fixture](test/guest-returns.cpp) tests its outcome accounting,
and live replays exercise the callback itself.

## Phase 5K guarded return from interrupt

The experimental [direct probe](test/targets.cmake) `region-rfi` (28)
extends [guarded XER writes](#phase-5i-guarded-xer-writes). It uses its
own compiler version and layout hash. The [staged Dolphin compiler](emulatorjs/patches/CachedInterpreter.cpp.patch)
owns admission, code generation and exit semantics. Rust still limits
the installation queue. No Libretro, browser presentation or player
changes are needed for this experiment.

### Admission and execution

Only a canonical, unskipped `rfi` at the start of a one-instruction
block can enter a region. An earlier prefix retains its existing cut
before the machine-state write. Ordinary direct blocks retain their
original eligibility rules. The restored address has no implicit
fallthrough edge.

The emitter computes the masked restoration from MSR and SRR1 and
clears bit 18 using Dolphin's existing operation. It can update MSR,
the derived feature flags and NPC inline only when all of the following
hold.

- The current state is privileged and RI is clear.
- The restored value differs only by setting RI.
- No exception or deferred page-table update is pending.
- The saved target in SRR0 is word-aligned.

All other admitted cases use Dolphin's existing system helper. This
preserves privilege checks, updates to memory translation, the original
SRR0 value including its low bits and Dolphin's interrupt timing.
Restoring EE does not by itself trigger an immediate exception check
like the one in `mtmsr`.

### Returning to the CPU

A completed restore commits PC, NPC and the two-cycle charge exactly
once, even when it exhausts the remaining guest budget. The internal
status 9 unwinds every compiled caller. A matching continuation address
cannot turn it into a normal guest return. A helper that already took
an exception exits earlier with status 2. The CPU loop dispatches
the next instruction under fresh guards. The single-step test entry
converts status 9 to its normal success result.

The [CPU counters](test/guest-rfi.h) collect completions, helper calls,
helper halts and cached interpreter executions in a separate diagnostic
window. Each successful helper contributes a completion. Subtracting
successful helpers from completions gives the inline count under the
pinned direct-only block policy. The [validator](test/guest-regions.mjs)
checks that the counts fit the existing call and stop totals. Timed
runs turn collection off. The compiled terminal exit and the checks
around the helper and interpreter hooks remain in the binary.

The [differential suite](test/region-rfi-cases.mjs) compares the register
and scratch image, NPC, budget, derived flags and pending page-table
updates. It primes derived CPU state independently before both halves
of the restore tests. A [test export](test/msr-oracle.cpp) classifies
the selected memory base when one exists. The isolated CPU has no active
base on this build, so these checks cannot establish live JIT memory
remapping. The [paired replays](test/desktop/README.md#compare-guarded-return-from-interrupt)
provide additional gameplay evidence.

## Phase 5L unmatched guest returns

The region compiler can lower a guest call into a nested Wasm call. A
return to the expected PC resumes the caller. A different PC propagates
status 3 toward the next caller. An outer status 3 means no compiled
continuation matched. It differs from an instruction that cannot enter
compiled code and from a return from interrupt, which must unwind even
when the PC happens to match.

The [observer](test/guest-unmatched.h) records one status per outer region
invocation. The six counters must account for all calls, with separate
checks against native entry refusals, stops and completed interrupt
returns. An unknown status fails verification. Existing rejected-frame
and depth-limit counters are sampled as unsigned 32-bit differences over
a short window. Every escape rejects at least one frame. A return may
reject several frames and still match higher up, so frame misses count
more than just escaped calls.

### What the probe can establish

Only status 3 triggers [destination inspection](test/guest-region.h).
Reading the region map directly avoids filling the dispatch cache or
verifying a cold region. The probe records live mappings, verification,
positive budget and the CPU predicates used by the chain helper. It
counts their intersection at the instant the return reaches the outer
dispatcher. Global enable switches, invalidation epochs and pending work
still matter. A positive observation grants no permission to execute.

The instruction immediately before the destination is classified as a
direct or indirect link, another word or unavailable. This is only a
proxy for a possible caller. A guest can change its link register or code.
Target addresses stay in memory. Reports contain population counts and
the cumulative hits of the busiest one, eight and 64 destinations.

Mode 29 uses mode 28's compiler identity. The [oracle](test/region-unmatched-cases.mjs)
executes both engines and checks against the interpreter. The two CPUs can
allocate RAM and L1 at different addresses. The [paired installer](test/region-pair.mjs)
verifies each module's recorded bases against its CPU and requires zero
heap relocation sites for these register-only programs. It compares every
byte after normalizing the two bases in the metadata, then installs each
original module. The engines keep separate fragment handles and temporary
slot lists even when they share a JS realm.

### Bounded continuation

Phase 5M mode 30 (`region-continue`) adds a [bounded continuation](compiler/runtime/region-continuation.h)
to mode 28's dispatcher. Both modes share generated guest code, compiler
identity and layout. The [regular EmulatorJS WebGPU worker](emulatorjs/README.md#automatic-compilation-on-the-webgpu-worker)
now uses this path automatically when region compilation succeeds. The
[comparison builds](test/guest-continuation.h) still select it explicitly.
It runs only after status 3
has escaped every compiled caller. A return that matches a higher caller,
a completed `rfi` (9) or a synchronous trap (2) cannot take this path.

The dispatcher checks the live CPU state, cycle budget, pending exceptions,
deferred page-table work, block profiling and redispatch policy. Single
stepping disables continuation. Dolphin's existing `RegionChainNext` then
looks up the actual guest PC and applies its chaining switches, mode checks,
verification and invalidation rules. A refusal leaves normal dispatch in
charge. Only normal dispatch can reverify code after a cache clear.

The same invocation helper resets the compiled call depth, executes guest
code and accounts for cycles on both entries. The second entry may use
ordinary in-region calls and links within the remaining slice. It cannot
start another continuation. Control returns to the CPU loop even if the
second entry declines to execute a floating-point block. A first call
that made progress still counts as having run.

Mode 30 inlines the shared helper at both call sites. With fragment
handles enabled, the initial call can enter the verified code fragment
directly. This skips the module's PC dispatch and tail call. The outer
Wasm call is still indirect. The 8,192 existing PC lookup slots each
gain a 32-bit handle in this mode. Resolve a handle only after checking
the PC, owner, code and mode. Missing fragments use the module entry.
Slot replacement clears the cached target and dropping or installing
a region invalidates the cache. An invalidation that preserves a mapping
still needs reverification. The memory accounting lookup on continuation
runs only when both region and memory counters are active.
The oracle exercises the uninstrumented path before enabling counters
and sampling because those requests latch on the test CPU.

The mode 30 chain resolver keeps allocation and full region lookup in
`RegionChainSlow`. A hit in `RegionChainNext` must match the PC, epoch
and fragment policy and still pass the live execution guards. This
separates the expensive stack frame from the common path. The caller
still invokes a Wasm table entry. In diagnostics, subtract
`continuation.slowChains` from `regions.chained` for the number of
successful cached transfers. Refused transfers contribute to neither.

Diagnostic runs count initial and fragment entries, fragment refusals,
first escapes, additional invocations, second escapes and additional
entry refusals. Both invocations contribute to
the region call count. The [validator](test/guest-regions.mjs) checks
those totals and rejects diagnostic counters in timed reports. Separate
timing runs measure the effect on elapsed time.

The [native fixture](test/guest-continuation.cpp) exercises CPU stops and
service gates. The [differential suite](test/region-continuation-cases.mjs)
compares one candidate dispatch with the corresponding control dispatches
and interpreter steps. Build both `region-rfi` and `region-continue` together
with `npm run build:browser-dispatch -- region-rfi region-continue`, then run
`npm run test:region-continue` for both floating-point result flag settings.

### Repeated pictures

The [picture summaries](test/guest-repeats.mjs) group each swap by the
outcome and whether the previous CPU field observed any copies. Each group
records prior scheduling and backlog, the swap target relationship,
copy activity between swaps and the CPU and wall times two fields back.
Pairs cross period boundaries, never the ends of a replay. Six duplicate
counts and a gap histogram distinguish clustering from an expected
half-rate cadence. A copied buffer may differ from the displayed buffer.

Mode 29 additionally [records copy destinations](test/guest-xfb.h) on
the video thread. A fixed array associates each copy with the FIFO chunk
being decoded. At each VI the CPU samples the selected framebuffer base,
the consumed count on either side of the pending distance read and a
one-chunk allowance for the publication gap. Classification happens after
capture, through the last published swap. Addresses stay in the process.
Overflow or out-of-order records invalidate the sample.

The [report](test/guest-xfb.mjs) separates fresh and repeated swaps. For
each group, `matched` counts intervals with a copy to the selected base,
`otherOnly` counts copies exclusively to other bases and `noCopy` counts
the remaining intervals. Matching a base cannot establish pixel changes.

- `after` looks for the first later copy to the current base before the
  trace ends. Reuse several fields later is normal with double buffering.
- `next` considers a change in the selected base. It searches from the
  prior swap through the following swap. A copy already processed by
  the current swap is `bySwap`. An unchanged base and the final field
  are recorded separately.
- For either search, a copy processed after the current swap can belong
  to work already submitted at the VI (`queued`), work beyond the upper
  submission bound (`later`) or the unresolved interval (`uncertain`).
  No matching copy in the search window is `missing`.

FIFO order alone cannot establish GPU completion or guest buffer selection.
In mode 29 the [CPU trace](test/guest-vi.h) records VI interrupt edges
and writes to either half of the left XFB registers. For pixel engine
tokens and draw finishes it separates CPU delivery, masking, rising
interrupt causes and guest acknowledgement. Polling-only token counts
are a lower bound because a token rewriting the same value can share a
callback with a finish. Only the diagnostic target links the two
instrumented source files.

The [reader](test/guest-vi.mjs) joins these events to the scanout IDs,
including the first interval after warmup. It groups intervals ending
in a fresh or repeated picture and the neighbors of repeats. It orders
events relative to the last VI edge, using callback order for equal
guest ticks. An interrupt cause can precede entry to the guest handler.
Register writes include rewrites. A field with no write and the same
selected base provides no reason to present a different buffer.

Mode 29 also marks the first interrupt-bearing token request after one
or more observed framebuffer copies. It carries that marker through
the PE's existing synchronization to the CPU latch, MMIO reads and
acknowledgement. At VI it samples queued and latched work without
waiting. Read runs record one additional event on the first reread.
The tag describes order only. Token requests can coalesce, a later
value can replace a latched one, and an interrupt need not signal
completion of the preceding copy.

The [FIFO diagnostic](test/guest-deadline.h) samples retired chunks
on either side of a pending-byte read at the VI interrupt and a nominal
eight guest half-lines earlier. Each callback must be less than a half-line
late to pair the samples. The earlier sample is a candidate only if work
is pending, the previous output has had no tagged acknowledgement and
there is no queued or latched marker. The bounds leave the chunk that
could be decoding unresolved. This inference assumes uninterrupted FIFO
progress. A guest rewriting the FIFO registers could reuse an ordinal.

The [reader](test/guest-deadline.mjs) pairs queued candidates with their
own VI observations. It treats the next changed base after a held base
as a hypothesis, keeps shared requests separate and counts fields.
Adjacent fields may refer to the same copy. Retirement measures software
FIFO progress. Neither sample establishes WebGPU completion or proves
what the guest intended to display. The timed comparison rejects these
diagnostics.

Mode 29 can also [wait on that earlier sample](test/guest-handoff.h).
There is at most one offer per scanout interval. Its target stays fixed
at the initial submission count. Zero budget records natural progress.
Positive budgets recheck whether the CPU must resume after each pause,
including for a queued token or an interrupt. The policy limits requested
time. The OS can wake late, so record actual elapsed time and overshoot
even when the interrupt prediction never pairs.

### Restores and audio refill

On an accepted restore, the [browser bridge](emulatorjs/dolphin.c)
replaces RetroArch’s resampler, clears OpenAL and increments the
presentation epoch. The [audio driver](emulatorjs/platform/openal.h)
allocates the replacement before releasing the old filter. If allocation
or dispatch fails, the live filter stays usable but may retain a short
audio tail. The bridge reports a warning. Pausing or pressing the reset
button leaves the filter alone.

The [replay worker](emulatorjs/gpu-worker.js)
acknowledges after clearing queued pictures and resetting cadence. The
window accepts only its current epoch. A paused player can use
`appliedEpoch` without waiting for a swap or enabling frame diagnostics.
It confirms queue reset, without claiming a hardware fence or a visible
new picture.

The session's optional `resetEvents` target emits `change` after a
reset request, a current acknowledgement or shutdown. Subscribe before
checking the state. On each wake read the active flag and both epochs
again. Unsubscribe on completion, cancellation or timeout. Hosts can
poll older packages that lack the event target.

Only worker probes link the optional low-water
[refill policy](emulatorjs/platform/pacing.h). When less than a field
is scheduled, it requests enough mixer frames to cover two fields in
whole OpenAL packets. It includes partial packet credit in the request
and retains the adaptive target and free-space checks. The regular
player has no switch. The [probe](test/refill.mjs) checks policy
selection, counts larger pulls and distinguishes time before reset,
time to the first new packet and uncovered time after reset. Gameplay
queue lead measures how far ahead Web Audio scheduled each buffer.

The separate [worker service diagnostic](test/worker-service.h) checks
for fresh queued input during the first 300 admissions. The worker owns
the outstanding source-frame credit. The browser reconstructs the
scheduled lead and partial packet without the advance, computes adaptive
demand once, then fits the unpaid part to available slots. This avoids
lowering demand in response to the same packet twice. Both arms use a
dedicated archive. No mixer instrumentation or early grant enters the
timed worker comparison.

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
3. **Test both hosts.** Exercise boot, input, pause, save, restore and close
   with `npm run test:browser` and `npm run test:direct`. Run
   `npm run test:libretro` and `npm run test:emulatorjs` to catch
   adapter regressions. Keep the existing host selectable for rollback.
4. **Decide on evidence.** Replay the [same checkpoints](BENCHMARK.md)
   in alternating order under normal load and CPU contention. Require
   matching input hashes, guest progress and state round trips. Compare
   sustained guest speed, p99 field and presentation times, slow fields,
   audio gaps and CPU time against repeated baseline runs. Investigate any
   regression outside baseline variation before changing the default.
   Evaluate a Dolphin upgrade separately with compatible checkpoints.
