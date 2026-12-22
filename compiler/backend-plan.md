# A selective Rust backend for PowerPC regions

**Current status.** A [two-block experiment](two-blocks.md) emits both
standalone Wasm and a [complete Dolphin fragment](two-blocks.md#emitting-a-dolphin-fragment)
for integer programs. The standalone version also handles a
[guarded word load](guarded-load.md) and resumption at a faulting
instruction. A [gameplay diagnostic](gameplay.md)
measures two opportunities in the existing compiler. The experimental
[live Rust pass](live-regions.md) lowers C++ region bodies after entry
selection. A [separate gameplay test](analysis.md#live-block-handoff)
now compiles individual blocks directly from Dolphin's final analyzed
PowerPC operations. A [paired-single experiment](paired-body.md)
emits an entire single-entry body inside the existing dispatch loop.
The [guarded call pilot](call-region.md) replaces a public caller and
specializes one runtime-checked indirect target across two original
functions. It retains four independently callable entries. Keep
the C++ translator as the control and fallback. Dolphin owns PowerPC
analysis, guest state, timing and installation. The browser generates
machine code. The [existing Rust policy](README.md#module-boundaries)
continues to limit transfer sizes in both players.

The [checked restore](call-region.md#reusing-a-checked-address-across-the-call)
shares validated addresses across a leaf while retaining ordered memory
operations. The separate [chain experiment](chain-stub.md) moves the
existing resolver's common path into each module. It requires exact
local links and lives outside the player. Keep these two controls
separate when measuring how much state handling a region can remove.

The [whole-function placement experiment](placement.md) gives Rust
ownership of which functions share a module before assembly. Its Linux
median was 4.012× native versus 4.225× in the paired control. The
[ROMD replay](../test/qualification/results.md#profile-directed-placement)
found no dependable gain on a different checkpoint. Keep the ordinary
grouping, the profile-guided grouping and direct lowering as independent
experimental choices. No placement profile enters the approved package.

## 1. Select work from measurements

The [compiler baseline](baseline.md) puts the median at 4.31× native.
Even halving the cost of the 100 hottest named bodies per scene would
leave a modeled median of 3.51×. Use a few hot paths to test correctness,
then measure whether the transformation applies broadly enough to matter.
Separate steady gameplay from preparation and first restore. Rank paths
by the **host CPU time** an optimization could remove. Counts of transfers,
guest cycles in compiled code and wall-clock samples can identify
candidates but cannot establish that share. Collect this evidence
before expanding the offline emitter. Keep private training inputs
separate from evaluation launches.

The [current emitter](../emulatorjs/patches/CachedInterpreter.cpp.patch)
loads general-purpose registers at block entry. Its experimental
`DeadGprInputs` skips region fragments. The
[gameplay counters](gameplay.md#what-the-counters-measure) distinguish
overwrites in a direct integer prefix from matching inputs across a
conditional fallthrough. The [integer-only branch study](../BENCHMARK.md#could-one-conditional-fallthrough-cover-enough-work)
had too little coverage to justify an emitter on its own.

In the median scene, 10.84% of prologue loads passed the integer-prefix
test. Only 1.52% matched a dirty register on the selected branch paths.
The separate [Rust timing runs](live-regions.md#matched-results) found
little repeatable CPU benefit from reducing prologue loads or skipping
residual dispatch after some conditional branches. Neither pass is a
new control. Both added preparation time.

The [execution counters](live-regions.md#where-the-generated-code-goes)
show frequent memory checks and word swaps. The median upper bound on
checks removable by sharing one range test across qualifying adjacent
word accesses was 6.85%. A [broader forwarding experiment](live-regions.md#forwarding-on-direct-edges)
also reached millions of direct branches. Its additional entry labels
increased CPU time in the stress scene in both orders. Keep both
specializations out of the shipped player. Replacing sparse dispatch
chains with shorter tables reduced paired median CPU by just 0.41%.

The [sampled coverage study](live-regions.md#cpu-time-in-functions-each-pass-can-change)
found at least one applicable edit in functions accounting for a median
99.3% of named body CPU. Increasing the number of eligible functions
alone offers little room. The next candidate should remove work across
an entire common path. Evaluate bodies at least 4 KiB first. They account
for a median 49.9% of whole-thread CPU. Preserve small and unrecognized
bodies as controls and report how much of each function the path covers.

The [loop diagnostic](live-regions.md#how-often-can-a-block-repeat-locally)
found that only 1.06% of counted events in the median scene chose a
recognized self-edge. A [local loop](live-regions.md#repeating-a-block-without-another-dispatch)
can carry registers and avoid redispatch there. Test it alongside
broader edits. In C, 11.82% of events chose a possible two-block
cycle. Measure actual completed cycles and interior starts separately.
Across the five scenes, 33–49% of events were opaque block entries.
The [exit study](live-regions.md#which-exits-and-address-calculations-recur)
identified direct calls and returns in a median 33.34% of all block
entries. The [actual transfers](live-regions.md#following-actual-calls-and-returns)
show that a median 0.33% of calls target small same-module bodies with
only dispatch and hint relocations. Defer inlining that subset. A median
99.17% of marked returns miss the fragment. A [range check before
long sparse lookups](live-regions.md#indirect-exit-timing) increased
CPU in both orders in A and D. Keep it separate. Counted exits alone
are insufficient evidence for further specialization.

In the same study, 36.21% of the selected word accesses in the median
scene reused a base across intervening operations or adjacent words.
[Folding the sign bit](live-regions.md#word-address-timing) reduced code
size but increased CPU in A in both orders. Keep it out of the pipeline.
Verify the generated machine code before extending that approach to
several addresses.

The [combined passes](live-regions.md#combined-pipeline) and the
[single worker call](live-regions.md#batched-pipeline-timing) reduced
CPU in all ten pairs of their respective comparisons. The latter
sorts and transfers relocations once. On the
[corrected control](live-regions.md#five-passes-on-the-corrected-core)
it matched all 92,159 fragments in the separate probes and added
a median 3.47 seconds of preparation against C++. Reducing preparation
alone cannot close the 26.1% gameplay CPU gap from 4.060× to 3×. The
[direct register study](live-regions.md#register-traffic-across-direct-branches)
found matching flushes without intervening target barriers for only
2.25% of recognized stores in the median scene. Defer a separate
store pass. The [source profile](live-regions.md#which-powerpc-instructions-would-a-full-fragment-require)
found no exact two-add fixtures among 74,996 classified bodies. The
integer families together reached functions accounting for a median
22.20% of sampled thread CPU. Including scalar and paired floating point
raised this to 52.10%. Those are function weights. The removable CPU
cost within a given function still needs measurement.

### Separate compilation from execution

Use a diagnostic launch to find out which Wasm tier executes the
expensive paths. In Chromium 145, two synthetic integer loops gave the
same sampled function locations in the tracing CPU profile with
baseline-only and optimizing-only compilation. The default run
recorded top-tier compilation, but that event says nothing about how
long the new code ran.

The [calibration script](../test/rust-regions/tier-check.mjs) runs
three fresh Chromium processes with the browser sandbox enabled.
Run `node test/rust-regions/tier-check.mjs` separately from gameplay.
It verifies both numeric results, rejects overlapping code ranges
and keeps raw profiles in memory. In Chromium 145.0.7632.6 all 224
samples inside the two functions in the baseline-only run matched
unmarked code ranges. All 115 in the optimizing-only run matched
ranges marked with an asterisk. The default run sampled two baseline
and 110 optimized executions. These are synthetic controls.
Two attempts to use the same V8 profiler log for gameplay yielded no
usable Wasm records. A two-worker reproduction stopped logging after
the first worker ended. A [separate compilation trace](live-regions.md#when-the-optimizing-compiler-reached-sampled-functions)
found that the functions with a TurboFan event before gameplay
accounted for 89.76–95.40% of sampled body CPU. Neither that trace
nor sampled function locations establish the tier executing at a given
sample. Prioritize the generated instructions in those bodies. Keep
logging and tier overrides out of timings.

### What work does native Dolphin avoid?

The [first five-scene study](machine-code.md) matched 93 sampled
browser functions to individual native blocks in guest instruction
order. The highest ranked difference in four scenes was a 51-operation
paired-single path. Native handles a common GQR mode at entry and
uses byte-swapping memory instructions. Chromium selected packed
multiply-adds too, but retained repeated GQR reads and many exits.
The browser evidence ends at register allocation in an offline
compilation. Live code ranges, tier lifetimes and dynamic costs
inside those functions remain open.

Use the [paired guard](machine-code.md#the-rust-entry-predicate) to
test the first complete memory path. A passing guard covers addressing
and GQR0 only. Prove FP state, arithmetic, aliases, cycle accounting
and return behavior before substituting any body. Expand to larger
regions only where measured CPU weight supports that work.

1. Rank matching guest paths by excess emulation-thread CPU per guest
   second over native. Use the same scene, warm interval and guest work.
   Match by guest instructions and control flow across different host
   block boundaries. Include helpers exactly once. Report unmatched
   samples and uncertainty. A whole-function weight only bounds the
   cost of a smaller path inside it.
2. In separate diagnostic launches, map samples to the actual JIT64
   and optimized browser code for the same paths. Verify code ranges
   and lifetimes, including tier changes. Compare address translation,
   RAM guards, byte swaps, spills, guest-state stores, cycle checks,
   helper calls and dispatch. Distinguish work eliminated by V8 from
   instructions that survive and consume measurable time. Account for
   cold exits separately. A compilation event alone cannot do this.
3. Use the largest supported difference to choose one complete region.
   Prefer a memory-heavy loop with a cold interior entry and an observable
   side exit. Have Rust construct control flow, track live and dirty
   registers across the region and materialize state at each exit.
   Keep Dolphin's helpers and fallback. Compare state to the interpreter
   at every observable boundary, then repeat matched gameplay without
   instrumentation. Estimate how much of the gap the measured change
   could close across all scenes before expanding instruction coverage.

### Keep a reproducible C++ control

Use the same replay script and exit fixtures for both backends.
Freeze one control revision per comparison. When a C++ change
lands, regenerate both arms from that revision before judging the Rust
candidate. Compare a C++ version of the same transformation to separate
the value of the optimization from the cost of a second backend.

Measure destination-only loads separately. Removing them from the
[synthetic C++ output](two-blocks.md#comparison-with-dolphin) accounted
for 426 of the 522 loads saved compared with optimized Rust. A register is
only safe to omit if every path to an earlier observation is excluded.

Before expanding forwarding, distinguish an actual use before a helper
from a register in a static input mask. Record direct entry, guard
failure, helper call and ordinary fallthrough separately. The whole
cost of eligible fragments is an optimistic ceiling. Repeat without
counters to measure thread time.

The current C++ control already includes bounded continuation, direct
entry and cached dispatch. The [combined change](../BENCHMARK.md#phase-5p-queue-progress-and-dispatch)
reduced median paired CPU by 2.01% against guarded RFI, with gains in
23 of 24 pairs. That saving is already in the baseline. In two D
diagnostics, 99.80% of successful chain transfers hit the
[dispatch cache](../BENCHMARK.md#indirect-dispatch). Refusals do not
enter that denominator. Scene E spends about 19% of sampled CPU in
region control and chaining combined. Even removing that entire cost
would leave E above 3×. Before grouping fragments, identify removable
work inside their bodies and measure code size, install time and first
restore alongside gameplay.

## 2. Prove one transformation offline

The [Cargo workspace](Cargo.toml) separates the offline compiler from
the experimental player pass.
Dependencies point from each row to its inputs. The optimizer owns a
typed plan so the emitter cannot accidentally combine the register
decisions for one region with another region's operations.

| Directory | Responsibility | Direct workspace inputs |
| --- | --- | --- |
| `powerpc-ir/` | Validate operands, branch directions and targets | None |
| `region-optimizer/` | Decide which register reads and writes to retain | `powerpc-ir` |
| `wasm-emitter/` | Encode a standalone module or a Dolphin fragment | `powerpc-ir`, `region-optimizer`, root crate for bounded output |
| `compiler-jobs/` | Decode a snapshot, run passes and package the result | All three libraries and the root crate for [job storage](src/job.rs) |
| `compiler-worker/` | Publish the result synchronously from a private Wasm instance | `compiler-jobs` |
| `region-lowering/` | Decode and rewrite a copied region, remap labels and relocation sites | None |
| `region-worker/` | Transfer private buffers to the live pass in tests | `region-lowering` |

Keep the root crate and `region-policy/` independent of new passes. Inherit
workspace metadata and lints, update members, default members and the single
lockfile together. Preserve the pinned offline [checks](check.sh). Keep the
libraries safe, independent of browser APIs and testable on native and Wasm
targets. Isolate Wasm exports in the worker adapter.

Follow the [Google Rust style guide](https://google.github.io/styleguide/rustguide.html#code-organization).
Adopt its small-crate and flat-layout recommendations here. In each
multi-file crate, `lib.rs` declares modules and reexports the public API.
Implement types in leaf modules such as `region.rs` for `Region`.
Use distinct types for guest addresses, byte offsets and
cycle counts, named fields for records and enums for exit reasons.

### Layout under `compiler/`

```text
Cargo.toml, Cargo.lock, rust-toolchain.toml, check.sh
src/                    lib.rs, job.rs, regions.rs
region-policy/src/      lib.rs
region-placement/src/   lib.rs, planner.rs, tests.rs
powerpc-ir/src/         lib.rs, region.rs, register.rs, condition.rs, second.rs,
                        add_immediate.rs, load_word.rs, decode_error.rs, tests.rs,
                        vocabulary.rs, vocabulary_tests.rs, integer_block.rs,
                        integer_block_tests.rs, call_region.rs, call_region_tests.rs
powerpc-ir/examples/    source_profile.rs
region-optimizer/src/   lib.rs, plan.rs
wasm-emitter/src/       lib.rs, body.rs, probe.rs, word_load.rs, fragment.rs, fragment_tests.rs,
                        expression.rs, expression_tests.rs, word_state.rs,
                        call_region.rs, call_region_tests.rs
wasm-emitter/examples/  call_region.rs, chain_stub.rs, paired_guard.rs, word_return.rs
compiler-jobs/src/      lib.rs, request.rs, fragment.rs, analysis.rs, analysis_tests.rs,
                        analysis/expression.rs
compiler-jobs/tests/    two_blocks.rs
compiler-worker/src/    lib.rs, exports.rs
compiler-worker/examples/ analysis_worker.rs
region-lowering/src/    lib.rs, lower.rs, decode.rs, dispatch.rs, edits.rs,
                        registers.rs, branches.rs, guards.rs, updates.rs, tables.rs,
                        forward.rs, labels.rs, paths.rs, repeat.rs, access.rs,
                        frame.rs, edge.rs, escape.rs, scratch.rs, word.rs, writer.rs,
                        expression.rs, expression/condition.rs, expression_tests.rs,
                        census.rs, bases.rs, exits.rs, calls.rs, carry.rs, swap.rs,
                        effects.rs, tests.rs, *_tests.rs
region-worker/src/      lib.rs, exports.rs
region-worker/examples/ region_census.rs
```

Keep packet decoding at the worker boundary. Pass validated IR to the
optimizer, then encode it with the same emitter whether optimization is
enabled or disabled. Check that the unoptimized body passes the interpreter
comparison first. This isolates bugs in lowering from bugs in the pass.
Unit tests live with the code they exercise. Put tests that cross crate
boundaries under the consuming crate's `tests/` directory. Run
`npm run check:compiler` for each change. Use `npm run test:compiler-oracle`
for the [full comparison with Dolphin](two-blocks.md#reproduce).

### First correctness fixture

The first fixture has two blocks. A writes a register and branches.
B can read it on fallthrough. The tests cover A → B, the taken exit,
a budget exit before B, and a
[direct entry at B](../test/region-split-cases.mjs) with a different initial
value. Only the first path can use A's local in B. The tests compare the
next instruction, cycles charged, visible registers and flags at each exit.

The [second fixture](guarded-load.md) replaces B's addition with a word
load. A delayed write is observable until the load completes. A miss
returns to B with its full cycle budget intact. Tests resume both valid
and faulting accesses in the pinned interpreter.

### Before admitting other instructions

Model ordered memory effects at every exit. For RAM access, guard the
full width and preserve byte order. Exit to
Dolphin before an unsupported operation. A helper that halts owns its final
program counters and remaining cycles.

Compare Dolphin's interpreter with unoptimized IR, optimized IR and emitted
Wasm from identical initial states. Check each entry, partial completion,
exceptions, pending interrupts, helper exits and both floating-point result
flag settings. Include malformed packets and exhausted buffers. Follow the
[differential testing strategy](audit/prior-art.md#how-to-distinguish-compiler-bugs).

## 3. Move from a synthetic fragment to gameplay

The [first live passes](live-regions.md) simplify code Dolphin already
emitted. The [direct compiler](two-blocks.md#emitting-a-dolphin-fragment)
builds its own control flow and relocations from four copied PowerPC
words. It passed 2,324 synthetic comparisons, including 20 with linked
C++ successors. The original host keeps its independent layout checks.
The [continuation comparison](analysis.md) now repeats those cases
against the corrected core in both fused floating-point modes.

Use a separate [comparison target](../test/targets.cmake). Keep the
regular player free of experimental imports, switches and counters.
The [test assembly hook](../test/rust-regions/routes.mjs) runs after
entry ownership is final. The earlier `beforeTranslate` callback controls
pacing between slices and supplies no decoded operations. A planned
source range can include instructions that the final translated prefix
never reaches. The test-only analysis overlay captures the final prefix.
For larger functions, use [direct compilation by fragment](analysis.md#batching-direct-compilation-by-fragment).
Keep the Wasm rewriting passes available as experimental controls. The
direct compiler translates proven arithmetic blocks from the original
PowerPC instructions. Dolphin still owns the surrounding function,
ordinary entry points, queue, exceptions, invalidation and installation.

The [first direct comparison](live-regions.md#compiling-integer-blocks-during-gameplay-preparation)
recorded 37.7 million entries into Rust output across five probes.
The median paired saving was only 0.28%, and B regressed twice.
The [same-window probes](live-regions.md#where-direct-compilation-loses-coverage)
found that checking for exactly one analyzer occurrence per source
word excluded many candidates. [Independent source verification](analysis.md#verifying-the-complete-source-separately)
allows gaps and shared instruction suffixes without synthesizing an
operation. Each block still needs its own validated analyzer record.

### Extending the direct path

The [machine-code comparison](machine-code.md) identified repeated
quantization checks and state accesses in a function shared by the five
scenes. The [direct body](paired-body.md) tests how much one entry check,
ordered RAM operations, local arithmetic and one writeback can save.
The original function accounted for a median 2.85% of browser thread CPU.
Even eliminating all of it would leave most of the gap to 3×.
The [split function](paired-split.md) reduced the public path to one
GQR0 read in an isolated optimized listing. Its control comparison
measured a median paired saving of 1.78% across ten gameplay pairs.
Within this test the split result was 4.157× native. Keep the C++
translator, combined body and Wasm rewrites as separate controls.

The [structural comparison](fallback-study.md) found that splitting
alone cost 0.25% at the median, while the complete split version
saved 1.32% over C++ in that campaign. Keep explicit exits for
correctness and choose physical function boundaries by measurement.
The [five-scene census](fallback-census.md) attributes 10.56% of median
thread CPU to control and chaining combined, reaching 18.83% in E.

Multiple-entry functions containing displacement memory operations
accounted for a median 52.04% of thread CPU. Treat those whole-function
weights as a screen. A sample in a function cannot identify which entry
or path executed. The [block study](multi-entry.md) retained analyzer
boundaries and checked block starts, function activations, dispatch
misses and explicit returns in separate launches. The same functions
often reached multiple kinds of block. Do not apportion time by visit
count.

The [two-entry return experiment](word-return.md) matched two word
loads, a conditional return and a second entry to one JIT64 block.
In E, the new public function was smaller in Wasm but larger in the
default optimized browser listing. It increased thread CPU in both
orders. Keep it disabled. Two [return probes](word-return.md#where-does-the-callee-return)
found a stable indirect target and a frequent depth-zero return to the
caller. The [four-block pilot](call-region.md) executes this path with
a private original for entry refusals. Its independent placement control
shows why future work must include a C++ grouping with the same member
order, entry map and invalidation lifetime. The live-register variant
reduced state writes. Its CPU difference from the variant publishing
at each boundary changed sign. Revisit register carry on paths with
more reused values. Measure address guard reuse separately.

Use the [transfer screen](call-region.md#how-far-does-this-reach) to
select the next sites by CPU. Include direct linked branches and LR
returns in B and C. Distinguish local transfers already handled by the
assembler from true chain crossings. Confirm each edge with a separate
runtime probe and reject stale owner pairs.

Use the [cumulative comparison](composition.md) to hold the group
proposal, queue, post-claim inputs and independently checked output
fixed across engineering and application trials. The five-pass batch
added a median 2.46% saving to grouped C++, with eight of ten orders
favoring the combination. A new direct path needs both a grouped C++
control and a separate comparison with the cumulative candidate.
Retain startup and tail regressions alongside the CPU results.

The [remaining crossings](placement-profile.md) in D and E were
dominated by internal dispatcher misses and external calls. Outward
jumps accounted for under 0.1% of stub visits after grouping.
The [direct compiler within fixed groups](placed-calls.md) reduced
thread CPU across the parent, caller and callee in E by 2.63% against
grouped C++ and 3.32% against the batch. Keep the D return as a
separate control. Its 2.02% gain against the batch varied by campaign
and it won only once against grouped C++ alone.

Capture source and destination pairs including local hits, separately
mark returns and charge all continuations to their originating member.
Start with the [single-entry register save](word-context.md) in D
and check whether a shared guard can also serve the multi-entry restore.
Preserve both grouping controls and use held-out checkpoints.
On the portal, record guest-timed input and check executed path
coverage independently of installation.
Wall-timed input and matching region queues were insufficient to establish
the same path mix on the first title.

For larger functions, give selected paths separate names in a
diagnostic build. Measure how splitting affects thread CPU, helper
calls and dispatch against the unchanged sample. Compare the hottest
paths with the native JIT instructions, checking the guest words and
control flow before attributing a cost difference. Select a direct
region only when the path has enough measured CPU to matter.

In that region let Rust own the control flow, register lifetimes and
exits. Keep values in locals on internal edges, honor alternate entries
and charge the budget even when skipping a dispatch. A helper, fault
or side exit must see the precise guest state. Once a store has executed,
resume at the correct instruction instead of replaying the region.
Use the following fixtures to build and check this incrementally.

1. The [two-block experiment](analysis.md#inlining-a-second-integer-block)
   reuses GPRs on one forward transfer. It keeps the second entry
   callable with an unrelated register file. Preserve the same budget,
   missed prediction and cold entry checks for a whole region.
2. The [grouped load fixture](analysis.md#grouped-word-loads) covers
   one narrow memory interface. In the [traffic study](gameplay.md#results),
   88.1–98.3% of matching reloads on successful conditional fallthroughs
   involved at least one block containing a memory operation.
   A mixed fixture could use `addi r3,r3,4`, then `lwz r5,0(r3)`
   and a conditional branch. Regenerate just the integer prefix. Prove
   the complete register interface at the handoff, including dirty
   values that the C++ suffix can flush. Leave translation, bounds,
   byte order, slow helpers, cycle reloads and exceptions in Dolphin.
   Compare both RAM aliases, the last aligned word, unaligned addresses,
   helper arguments, fault state and both branch outcomes.
3. Test an FP-gated block with the same integer prefix followed by
   `fmr`. With FP disabled, the guard must precede even the integer
   assignment. With FP enabled, compare raw lanes including NaN bits,
   condition fields and FPSCR in both FPRF modes. Extend to arithmetic
   and paired operations after measuring which full paths are hot.
   The [instruction study](live-regions.md#which-powerpc-instructions-would-a-full-fragment-require)
   measured whole-function CPU shares, so it cannot predict instruction
   savings.

### Requirements for integration

1. Extend the synchronous capture of Dolphin's analyzed operations before
   [`BuildWasmCachedInterpreterBlock`](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/patches/dolphin-wasm/snapshot/0075-region-translator.patch#L1544).
   Include ordered entries, source ranges and hashes, mode assumptions,
   layout, helper ABI, compiler identity and session, generation and job IDs.
   Transfer a copy to a worker with private memory. Apply the
   [ownership contract](audit/memory.md#proposed-handoff).
2. Return a body, updated relocations and exit metadata or an explicit refusal.
   Derive offsets for calls, jumps, imports, dispatch, heap sites and branch
   hints from the new encoding for the [assembler](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/src/aot-region-module.js#L345).
   Verify lengths, imports, layout, identity and entry ownership. After
   claiming entries, substitute only an intact logical fragment before
   assembly, as in the [split probe](../test/region-split/translator.mjs).
   Keep the C++ body if ownership changed or Rust declined. A later upload
   cannot replace an already [mapped entry](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/patches/dolphin-wasm/snapshot/0189-region-fragment-handles.patch#L165).
3. Use the [shared queue](../browser/region-queue.js) and existing transfer
   limits. Discard stale replies on restore or shutdown. Only the emulation
   thread may revalidate and install against live code and heap bases.
   Recheck external links even within one epoch. Invalidate all dependent
   paths on a source change. Resume ordinary dispatch on refusal.
4. Prove the selected body actually executed. Exercise mixed C++ and Rust
   calls, a relink, an invalidated target, a late result and restore during
   translation. Keep [region exit codes](audit/wasm.md#region-compiler)
   distinct from block exits and propagate [completed interrupt returns](runtime/region-status.h)
   through nested calls. A correct result through fallback alone fails this test.

## 4. Decide whether to expand

Repeat the [matched playback comparison](../test/desktop/README.md#pair-native-and-emulatorjs-worker-playback)
against current C++ and native Dolphin. Alternate launch order, keep CPU
allocations fixed and run timings separately from diagnostic captures.
Report per-scene emulation-thread CPU milliseconds per guest second and the
ratio to native. The initial goal is 3×, with 2× a stretch goal. Report
worker CPU and retained memory separately to expose costs moved elsewhere.

Expand only if the saving exceeds repeated control variation in both orders
and correctness holds. Check field-time tails, fresh pictures, controller
polls, audio gaps, preparation time and restore separately. Investigate any
regression before promotion. Repeat on both hosts and run the
[endurance checks](../test/endurance.md) before changing the default.
