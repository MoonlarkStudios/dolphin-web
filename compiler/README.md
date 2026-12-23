# PowerPC-to-Wasm compiler

Dolphin owns PowerPC analysis, translation, interpretation and execution.
The [EmulatorJS worker](../emulatorjs/README.md#automatic-compilation-on-the-webgpu-worker)
and [direct host](../browser/README.md#experimental-region-compilation)
use Rust to bound the module transfers they submit to the CPU.

**Guarded dispatch, December 23 UTC.** The [two-target study](dual-dispatch.md)
measured **3.799× native** for both guard classes against **3.836×**
for their matched cumulative control. The median paired CPU saving
was 0.91% over 20 orders. Keep the intervention experimental.
The next compiler test should measure what keeping live state through
a boundary can save beyond skipping the destination lookup.

**Batch preparation, December 22.** The [worker replay](live-regions.md#faster-five-pass-preparation)
matched every intermediate result across 22,671 recorded fragments.
In the private player's adapter, median paired CPU time fell 53.49%
and 58.03% in two sequences. This is preparation cost. It leaves the
measured five-scene gameplay result below unchanged.

The [register visitor replay](live-regions.md#register-read-tracking-during-preparation)
then saved 6.65% and 4.99% of compiler thread CPU against its own
research control. Compare only within each replay. The additional
change remains outside the release player.

The [returning entry screen](native-paths.md#which-callees-can-an-integer-only-compiler-cover)
found no assignment-only targets among 91 verified native round
trips or the 98 additional browser boundaries. For a caller and
callee experiment, prioritize measured memory and floating-point
costs over the frequency of calls alone.

**Floating-point register stores, December 22.** Replacing two
identical scalar writes with one [vector store](lanes.md) increased
median emulation CPU by 1.22% on the cumulative control and 0.78%
with both word reversal templates active. Each comparison regressed
in nine of ten matched orders. Keep the optimization disabled.

**Direct scalar compilation, December 22.** Holding single-precision
values across [loads and arithmetic](scalar-run.md) saved a median
0.95% of emulation-thread CPU in 20 paired orders. The five-scene
median was **3.732× native**, versus **3.780×** for the cumulative
control. Preparation increased by 388 ms. Also compiling separate
arithmetic sequences raised the median to **3.823×** and slowed
scene D in all four orders. That combination showed a 4.50 ms
scheduled audio gap in E and a 5.30 ms gap in a separate diagnostic.
Keep the load variant experimental. Reaching 3× still requires
about 19.6% less CPU. Production and ROMD are unchanged.

**Earlier repeated engineering result, December 22.** The
[signed MEM1 experiment](bias.md) moved a sign-bit adjustment from
each word address to the heap constant. On top of the SIMD reversals
it saved a median 0.37% of emulation-thread CPU in 20 matched orders
and increased preparation by 877 ms. The combined median was
**3.750× native**, versus **3.761×** for SIMD alone and **3.814×**
for the cumulative control in the same campaign. Keep the standalone
pass disabled. A [precision analysis](native-paths.md#locally-defined-factors)
identifies where the direct compiler could remove rounding and
intermediate register traffic together.

**Word reversal, December 22.** The [SIMD comparison](endian.md)
measured **3.714× native** with both SIMD rewrites against
**3.772×** for the unchanged cumulative
control. Median paired CPU fell 1.50%. Preparation increased by
753 ms, and two scenes raised pacing concerns. Keep this treatment
in the research harness. Reaching 3× still requires another 19.2%
reduction from this result.

**Previous engineering result, December 21.** On the
[five-scene comparison](native-paths.md#repeated-five-scene-comparison),
weighted placement, five passes, the integer FIFO helper and one
direct paired-single callee measured **3.757× native**. The same
configuration without the direct callee measured 3.800×. The direct
callee saved a median 1.35% in those matched orders. Reaching 3×
still requires about 20.2% less thread CPU. Preparation took longer,
and two scene E runs left small gaps in scheduled audio. This
configuration remains an engineering experiment. See the separate
[ROMD player results](../test/qualification/results.md).

The [CPU baseline](baseline.md) measures the cost of running the current
compiler's output. A separate [two-block Rust compiler](two-blocks.md)
emits and executes Wasm in a CPU-only comparison with Dolphin. Its
[guarded word load](guarded-load.md) handles a private RAM snapshot
and returns to Dolphin before unsupported accesses and faults.
A [second output format](two-blocks.md#emitting-a-dolphin-fragment)
supplies complete integer fragments to Dolphin's own Wasm assembler.
The [analyzer comparison](analysis.md) uses Dolphin's final operations
and checks both floating-point flag modes against the interpreter.
The whole-fragment translator uses synthetic programs. The
[direct block experiment](analysis.md#live-block-handoff) now compiles
integer blocks from PowerPC during gameplay preparation, with Dolphin
handling the rest of each function. The [paired-single experiment](paired-body.md)
gives Rust the memory operations, arithmetic, state writes and return
of a complete single-entry body inside Dolphin's dispatch loop. The
[split version](paired-split.md) gives Rust control of the public
function and keeps the original dispatch and fallback in a private one.
The [gameplay probe](gameplay.md) measures how often the two register
patterns from that comparison occur in the current worker.
Direct compilation is the primary experiment. The
[fragment job](analysis.md#batching-direct-compilation-by-fragment)
validates a single snapshot for multiple integer blocks. The
[experimental player](live-regions.md) retains the Wasm rewriting
passes as independent controls. The
[backend plan](backend-plan.md) covers further work on direct translation.

**The split direct compiler measured 4.130× native** in the
[five-scene structural comparison](fallback-study.md#matched-gameplay).
It saved 1.32% at the median against C++ (4.209×) and cost 0.25%
more against the same direct translation with its fallback rejoined.
The [broader C++ test](fallback-study.md#testing-the-c-generator-at-scale)
found no dependable CPU saving. Reaching 3× requires another 27.4% cut.
The [multi-entry study](multi-entry.md) looks at memory operations
in larger functions using separate CPU profiles and execution counts.
The [two-entry return pilot](word-return.md) gave Rust both blocks of
a hot word comparison and return. It used 1.92% more CPU on average
in two orders on E and remains disabled. A separate probe found that
99.74% of the hottest caller's measured indirect dispatches targeted
that comparison in another module. The [return probes](word-return.md#where-does-the-callee-return)
found that 99.46% of callee misses were depth-zero returns to the same
continuation.

The [guarded call experiment](call-region.md) now spans both functions
and the continuation. In four E comparisons the live-register variant
saved a median 5.87% over the original C++ placement. Regrouping the
two C++ functions alone saved 4.54%. The direct path saved another 1.00%
against regrouped C++. Its median ratio was 4.712× native in E. This
is a single-scene result. Neither state publication policy consistently
won. A [routing control](call-region.md#separating-placement-from-local-transfer)
showed that the same two functions lost most of the benefit when forced
back through chaining. Grouping the hottest direct-call targets in
[D](call-region.md#does-placement-generalize-to-direct-calls-in-d) gave
no consistent gain over the original placement. Keep both C++ controls
in future direct region studies.

The [shared exit experiment](chain-stub.md#matched-results) keeps C++
translation fixed and inlines the linked resolver's common cache path.
The five-scene median changed from 4.334× to 4.317×. Scene E saved a
median 3.84% over four orders, but A regressed twice. The
[address reuse experiment](call-region.md#reusing-a-checked-address-across-the-call)
removed two checks in E's direct caller. Chromium kept the savings
in machine code. The two gameplay orders disagreed on CPU cost.

In [four matched E comparisons](call-region.md#four-matched-e-comparisons)
the live Rust caller with the inlined exit saved a median **7.31%**
against the original C++ placement and 3.17% against grouped C++.
The median was 4.582× native in E. The slowest fields got longer
despite a better 99th percentile. Neither this result nor the link-specific
stub justifies a production change.

The [transfer study](transfer-sites.md) follows individual calls and
their actual returns. In D, guarding two calls to a one-instruction
leaf saved a median 2.01% against original C++ in four comparisons.
In [E](transfer-sites.md#matched-gameplay-in-e) grouping three C++
functions saved 9.03%. Embedding the guarded Rust path in the parent
saved 2.85% against that grouped control. The full change saved
**11.62%**, from 4.977× to 4.382× native in E. A separate probe
counted 63.67 million direct continuations. The worst field got
longer and one Rust launch had a 6.39 ms audio gap. A
[second comparison](transfer-sites.md#matched-frame-comparison)
confirmed that deleting three extra state stores gave no consistent
CPU gain. More [audio measurements](transfer-sites.md#separate-openal-diagnostic)
found gaps in multiple arms. Keep these scene-specific experiments
disabled by default.

The [profile-directed placement study](placement.md) tests a single Rust
policy for grouping complete owners across all five scenes. It prices
both newly local transfers and displaced links, keeps translation fixed
and checks module membership separately from translated bodies.
The candidate used less CPU in ten of ten fresh comparisons. The
median paired reduction was **3.00%** and the median native ratio
moved from 4.225× to **4.012×**. Those medians come from different
scenes. The [ROMD comparison](../test/qualification/results.md#profile-directed-placement)
used one of those titles at a different checkpoint. Performance there
changed direction with order. Keep grouping experimental.

The [combined study](composition.md) measures both interventions
against the same fresh controls. Applying Rust grouping and all five
Rust passes to C++ translations moved the median from **4.227× to
3.830× native**, with a 5.24% median paired saving. Grouping accounted
for most of the gain in D and E. Median preparation grew by 4.95 seconds
including diagnostic hashing. The 3× target still requires another
21.7% reduction. In the [player](../test/qualification/results.md#cumulative-grouping-and-lowering-in-romd)
the two orders disagreed and startup audio suffered. Retain this as
an experimental control.

The [follow-up profiles](placement-profile.md) put control and chaining
at 9.68% of thread CPU in the median scene after both passes. In D and E
the internal dispatcher still accounted for 5.66% and 7.89% respectively.
The predictable caller and callee in E are already local.

The [guarded dispatch experiment](dispatch-exit.md) specializes
the final destination after state publication. Its paired controls
hold grouping and batch lowering fixed and vary FIFO handling
independently.

The [register transfer experiment](register-run.md) crosses two
function boundaries in E and shares the RAM guard. Both scalar and
SIMD versions passed interpreter comparisons. SIMD saved 19 allocated
operations in each of four optimized Chromium functions. In
[matched E gameplay](register-run.md#matched-scene-e-results) the
joined SIMD path saved 3.64% against separate groups and 1.49%
against the joined control. SIMD and scalar traded places. Retain
both for replication. No production path selects this compiler.

The [word span screen](word-spans.md) found most potential shared
checks in pairs and triples. Two D captures reproduce the original
module and accept the same two direct load groups after the five
passes. Both groups together saved CPU in four matched orders in
[scene D](word-spans.md#results-on-the-five-pass-control). Mean savings
were 3.53% and 2.11% in the two rotations. Each group alone was
inconsistent. On the [cumulative compiler](word-spans.md#equal-size-control-on-the-cumulative-compiler)
these direct groups traded wins with equal-size padding and averaged
only 0.027% less CPU. Retain them as research controls.

The [conditional store study](deferred-cr.md#five-scene-repeat-december-22-utc)
skips materializing a condition register field on an in-budget edge
to a proven overwrite. Three scenes changed direction with launch
order and preparation increased by a median 959 ms. Keep this
rewrite in the research worker only.

The [two-block cycle study](cycles.md#matched-result-december-22-2026)
kept all guest state transfers and bypassed the dispatcher on the
return to the first block. Five probes counted 214.3 million such
transfers. The rewrite cost a median 0.87% more CPU in paired gameplay
and added 542 ms of preparation. Keep it as an experimental control.

The [native path comparison](native-paths.md) found substantial
cross-function work in every scene. Reordering the two arms of a
call in D changed which arm eager Chromium inlined at constant Wasm
size. A [synthetic caller](native-paths.md#does-the-order-effect-survive-execution-feedback)
reproduced the choice. With normal tiering and enough inlining
budget, Chromium followed the exercised arm across all three
layouts. Keep the reversal diagnostic only.

The [retained register copies](native-paths.md#register-copies-at-native-matched-calls)
match PowerPC argument or result use at 73 of 91 verified boundaries.
One [paired-single callee](native-paths.md#one-public-paired-single-callee-across-five-scenes)
qualified in every scene. The engineering and ROMD lab compilers
produced identical direct bodies. The [public callee comparison](native-paths.md#public-callee-with-and-without-fifo-acceleration)
now crosses that substitution with FIFO acceleration on the same
five-pass control. It passed synthetic installation and interpreter
checks. In two campaigns the direct path used less CPU in 37 of 40
comparisons. Changes in D were smaller than the control range.

The [scalar register analysis](native-paths.md#scalar-register-lifetimes)
matched 1,609 arithmetic instructions in retained Wasm. Each published
both lanes on success and 477 results were overwritten within the
same sequence. One of each pair of helper references was unreachable.
In isolated Chromium the counts of stores to the selected lane
offsets survived allocation in all five scenes. The [direct scalar
prefix](scalar-prefix.md) passed synthetic interpreter comparisons with
both guard layouts. The [five-scene check](scalar-prefix.md#five-scene-coverage)
verified six independent edits in four multi-entry functions. Their
whole-function CPU share was only 0.19% at the median. Both layouts
grew the code. Retain them as controls and prioritize larger regions.

The [private return experiment](private-return.md) passes the remaining
cycle budget across a verified local call. It passed interpreter and
depth-cap checks. Rechecking the dispatch rewrite expanded the offline
screen from 96 to 193 independently assembled edits across five
captures. In both complete D modules the copy control preserved
optimized caller size. The budget change added 960 instruction bytes.
It also increased optimized caller size in the synthetic tier tests.
Both saved D captures passed the [admission check](private-return.md#admission-probe)
for the short callee. The marked module adds 544 bytes including
84 bytes of counters. The [matched orders](private-return.md#result)
gave +1.24% and −0.80% thread CPU versus the five passes alone.
Keep the change off and focus on eliminating state writes and dispatch together.

An opt-in [integer FIFO path](gather-store.md) delegates every burst
to Dolphin. It saved a median **1.23%** over the cumulative backend
and **1.53%** over grouped C++ in fresh paired comparisons. The
five-scene cumulative median moved from 3.887× to **3.808× native**.
The repeat confirmed savings in C and D. A and E had more uncovered
warmup audio in both cumulative comparisons. Only the two audited
engineering links can use this implementation.

With that grouping fixed, [direct Rust compilation](placed-calls.md)
across the parent, caller and callee in E saved a mean **3.32%** on
top of the five passes and **2.63%** without them. The return shortcut
in D saved **2.02%** with the passes but only **0.25%** without them.
The combined paths averaged 4.343× native in E and 3.828× in D.
These are two checkpoints on the engineering core. Keep the C++
and batch controls available. The five-scene median and the ROMD
qualification decision remain unchanged.

The [paired-single lab](../test/qualification/README.md#compare-direct-powerpc-compilation)
now runs the same Rust planner and emitter through the ROMD player.
The [mounted comparison](../test/qualification/results.md#direct-rust-compilation-in-the-player)
verified execution after restoring a release slot. The two timed
orders disagreed. In a separate [register-save experiment](word-context.md#matched-results-in-d),
one shared RAM guard reduced CPU by a mean 0.24% over grouped C++
and 1.64% over the batch in D. Both effects reversed in the last order.
The [player trial](../test/qualification/results.md#register-save-compiler-in-the-player)
on the available title used more CPU in both orders. Keep this
substitution experimental.

The [overlapping register restore](word-context.md#matched-restore-results-in-d)
saved 1.88% of thread CPU on average when added to the five-pass batch
in D. The independent effect changed sign twice. The extra 806 ms of
preparation and narrow coverage keep this a research-only comparison.
The combined arm measured 3.898× native on this checkpoint. It does
not include the other cumulative direct paths.

The [return analysis](placement-profile.md#local-calls-with-stable-returns)
found 23–51 stable local sites per scene with a possible GPR match
across a plain return path. The [paired-call experiment](paired-call.md)
then tested one of those paths each in A and B, with the cumulative
worker held fixed. Direct compilation of B's 51-operation callee saved
**2.46%** across four comparisons, moving B from 3.299× to 3.218×
native. A's 13-operation callee cost **1.68%**. In B, adding the caller
and forwarding three arguments cost **1.66%** relative to the direct
callee. Keep the larger direct target for replication. Leave this
caller expansion disabled. The ROMD trial used a different function.

**The separate five-pass result was 4.060× native.** The Rust worker
used less CPU than C++ in all ten pairs on the
[corrected core](live-regions.md#five-passes-on-the-corrected-core).
The median paired saving was 2.64%. The median extra
preparation time was 3.47 seconds. Keep the Rust passes experimental.

The first eleven experiments below predate the
[control corrections](analysis.md#why-the-control-changed). Each ran independently
against fresh native and C++ controls. The values are the median across
five scenes of the two paired emulation-thread CPU ratios per guest
second, averaged within each scene. See the [timing results](live-regions.md#matched-results)
for launch order, playback measures and excluded attempts.

| Experimental pass | C++ / native | Rust / native |
| --- | ---: | ---: |
| Register cleanup | 4.240× | 4.209× |
| Conditional exits | 4.310× | 4.318× |
| Memory guards | 4.203× | 4.145× |
| Register forwarding | 4.224× | 4.332× |
| Sparse dispatch tables | 4.256× | 4.230× |
| [Five passes together](live-regions.md#combined-pipeline) | 4.253× | 4.118× |
| [Word addresses](live-regions.md#word-address-timing) | 4.220× | 4.281× |
| [Deferred PC updates](live-regions.md#direct-edge-timing) | 4.199× | 4.128× |
| [Five passes in one worker call](live-regions.md#batched-pipeline-timing) | 4.254× | 4.114× |
| [Indirect exit range check](live-regions.md#indirect-exit-timing) | 4.184× | 4.274× |
| [Vector word loads](live-regions.md#vector-word-load-timing) | 4.235× | 4.179× |
| [Five passes on the corrected core](live-regions.md#five-passes-on-the-corrected-core) | 4.217× | 4.060× |
| [Direct integer blocks](live-regions.md#compiling-integer-blocks-during-gameplay-preparation) | 4.215× | 4.212× |
| [Direct blocks with shared suffixes](live-regions.md#direct-compilation-with-shared-instruction-suffixes) | 4.213× | 4.209× |
| [Two-block direct paths](live-regions.md#two-block-direct-paths) | 4.245× | 4.224× |
| [Direct paired-single bodies](paired-body.md#matched-gameplay) | 4.219× | 4.148× |
| [Direct paired-single functions with private fallback](paired-split.md#matched-gameplay) | 4.245× | 4.157× |
| [Same direct path with structural controls](fallback-study.md#matched-gameplay) | 4.209× | 4.130× |

The first direct block compiler replaced 7,021 blocks across 4,268 functions.
Separate probes recorded 37.7 million visits across all five scenes.
Median paired CPU savings were 0.28% and B regressed in both orders.
This demonstrates execution in gameplay. It leaves the performance
target open. Independent source verification and shared suffixes
increased reach to 69,948 blocks across 21,627 functions. The median
share of recognized visits entering generated code rose from 0.674%
to 11.008%. The median paired CPU change was only −0.052%.

The [two-block compiler](analysis.md#inlining-a-second-integer-block)
executed 25.5 million inlined successors across five probes. The median
paired CPU change was −0.728% against C++. Four of five scenes changed
direction between orders. The [grouped memory fixture](analysis.md#grouped-word-loads)
has only run on synthetic programs. The [CPU and instruction comparison](machine-code.md)
found a paired-single path with one GQR0 test in native near code
and 19 reads in an optimized Chromium compilation. The read-only Rust
probe checks its 26 accesses with five RAM ranges and always executes
the original Dolphin body. The separate [direct version](paired-body.md)
reuses those checked offsets and keeps register values in Wasm locals.

On the earlier core the median paired savings were 2.08% with
independent workers and 2.41% with one worker call. Both implementations
produced identical bodies in the comparison probes. The differences
between campaigns include control variation.

The [sampled coverage study](live-regions.md#cpu-time-in-functions-each-pass-can-change)
shows how much CPU time lies in functions eligible for these rewrites.
In a [separate trace](live-regions.md#when-the-optimizing-compiler-reached-sampled-functions),
functions with a TurboFan compilation event before gameplay accounted
for a median 91.91% of sampled region CPU. The active tier at each
sample remains unknown.
None of the experiments replaces the production translator.

## Module boundaries

- The [browser queue](../browser/region-queue.js) validates ranges, tracks
  cumulative charges and copies accepted payloads into engine memory.
- The [Wasm adapter](region-policy/src/lib.rs) exposes one function,
  `region_bytes`. It maps the seven unsigned counts to the Rust types and
  encodes a refusal as zero. No guest or host pointer crosses this boundary.
- The [transfer policy](src/regions.rs) owns the size calculation, overflow
  checks and limits. Change these here and check the independent arithmetic
  in [the Wasm test](tests/region-policy.mjs).
- The [job workspace](src/job.rs) reserves the private snapshot, scratch
  and bounded output for one offline compilation.
- The [IR](powerpc-ir/src/region.rs) validates the instructions and exits.
  The [optimizer](region-optimizer/src/plan.rs) decides which register
  accesses to retain. The [emitter](wasm-emitter/src/probe.rs) encodes
  both the ordinary and optimized plans. The [fragment emitter](wasm-emitter/src/fragment.rs)
  uses the same plans to write a body with two tail calls. The
  [job library](compiler-jobs/src/lib.rs) owns compilation and packaging.
  The [worker adapter](compiler-worker/src/exports.rs) publishes finished
  Wasm modules or unassembled fragments to the test host.
- The [live passes](region-lowering/src/lib.rs) accept a copied Wasm
  body and relocation list. The [region adapter](region-worker/src/exports.rs)
  keeps those buffers separate from emulator state. The
  [test pipeline](../test/rust-regions/pipeline.js) composes five
  individually checked passes and keeps the original entry ownership.
- The [block adapter](../test/rust-regions/live-blocks.js) uses the
  scanner to verify an original interval, then calls the independent
  [analysis worker](compiler-worker/examples/analysis_worker.rs) for
  instruction decoding and emission. Only the test host enables it.

The [crate root](src/lib.rs) declares modules and reexports types. Keep
APIs in leaf modules and use named fields for pass data, following the
[Google Rust style guide](https://google.github.io/styleguide/rustguide.html).
The root library, decoder, optimizer and emitter forbid unsafe code.
Keep Wasm imports and exported symbol declarations at the adapters.

## Compiler research

The [Phase 5B replays](../BENCHMARK.md#phase-5b-region-execution-and-conditional-branches)
found too few eligible integer fallthroughs to justify starting a Rust
backend with that optimization. Keep the branch case as a correctness
fixture.

### What each backend buys us

| Backend | Unit of compilation | What happens at a branch | Lesson for Rust |
| --- | --- | --- | --- |
| [JIT64](audit/jit64.md) | Analyzed PowerPC instructions lowered to x86-64 | A forked register cache can write back the taken exit while retaining values on fallthrough | Compute the values visible on each exit before eliminating writes |
| [JITArm64](audit/jitarm64.md) | Analyzed instructions lowered to AArch64 | The taken exit can flush registers while keeping the compiler's current bindings | Separate the state a guest observes from the compiler's knowledge of live values |
| [Browser block JIT](audit/wasm.md#block-jit) | One eligible block or prefix | A complete block returns to the scanner for accounting and link resolution | Reuse its fallback and timing rules |
| [Optional regions](audit/wasm.md#region-compiler) | Function fragments assembled into region modules | Generated code can continue internally or transfer to another function | Measure guest work reached per installed byte under each mode |
| [Four-block probe](../ARCHITECTURE.md#phase-4m-four-block-gameplay) | Four previously emitted bodies | Each interior transfer checks a live target through an import | Select the compilation unit before emitting its instructions |

Native references use the unpatched Dolphin commit and browser references
use the port snapshot from [runtime.json](../scripts/runtime.json).
The audit distinguishes that snapshot from our own staged sources. Neither
native backend was timed in this phase. See the [prior art review](audit/prior-art.md)
for comparisons with v86, QEMU, PPSSPP and static PowerPC recompilers.

### First candidate

A direct link can avoid a lookup after a block has paid to exit. Both
native compilers can avoid creating that exit on the common path in
the first place. Our [four-block experiment](../BENCHMARK.md#phase-4o-compiled-block-entry)
still committed state at interior boundaries and used more CPU time
than ordinary dispatch in both scenes.

Consider an integer operation writing a register, a conditional branch
and a fallthrough operation that overwrites the same register. On the
taken exit the first value is observable. On fallthrough the compiler
may keep it in a Wasm local. If a stop, exception or exhausted budget
forces an exit at the branch, it must still publish the first value.
The second operation must never be charged on any of those exits.

1. Ask Dolphin for a bounded analysis of the branch and its fallthrough.
   Recompute liveness for the exact range. Exclude count register changes,
   link updates, idle loops, helpers, memory and floating point initially.
   Reject unsupported shapes before emission. Leave unselected entries
   on the ordinary path.
2. Give Rust owned input values and code dependencies. Build a small
   intermediate representation with explicit register effects, next PC,
   cumulative cycles and the values to publish on each exit. Keep every
   required interrupt and budget check. Browser engines choose physical
   registers.
3. Have the emulation thread revalidate every source range, mode, entry
   and live external target. Invalidate the whole unit on a change to
   either source range. Check both paths against Dolphin's interpreter,
   including partial progress, invalidation and a stop before fallthrough.

### Phase 5B decision

The [standalone comparison](../test/desktop/README.md#compare-warm-regions-and-count-conditional-branches)
found 97.66% coverage of non-idle guest cycles in A and 6.31% in B.
Both scenes installed every cached module. In B, both floating-point
exception bits were set at every recorded mode refusal. An integer-only
fallthrough could remove at most 0.103% and 0.289% of compiled entries
under the [measured restrictions](../ARCHITECTURE.md#phase-5b-compiler-measurements).

1. Test an opt-in region adapter in the direct host before committing to
   a new emitter. The [Phase 5C adapter](../ARCHITECTURE.md#phase-5c-direct-region-adapter)
   limits submitted bytes. Installed memory remains an open measurement.
2. For B, measure the cost of mode changes and the work reachable
   before the next sensitive instruction. A mode-specific path must
   preserve exception behavior and return to ordinary execution before
   unsupported operations. Test both exception bits, exact exit state,
   memory faults, budget exhaustion and invalidation against Dolphin.
3. Use Rust for bounded analysis of owned snapshots. Compare coverage
   per installed byte for hot paths with guarded memory operations
   before building another emitter. A successful tiny integer compiler
   alone would say little about the workloads measured here.

Use the [matched protocol](../test/desktop/README.md#compare-compiled-block-entry)
for the direct control. Keep diagnostic runs separate from timings.
Reject mismatched state, input, clocks or picture delivery. Report CPU
and elapsed time in both orders, tail field duration, audio continuity
and [memory by owner](audit/memory.md). Keep a candidate experimental
if its benefit reverses with order or costs playback quality.

### Guarded region experiment

The [Phase 5D probe](../ARCHITECTURE.md#phase-5d-floating-point-exception-modes)
extends the pinned compiler under an explicit execution contract. This
is separate from the direct region demo. A mode restriction at a hot
entry can outweigh the cost of dispatch itself. Measure region cycles,
live code and elapsed time together, and keep the block interpreter
available at the first unsupported instruction.

The [assembled-region tests](../test/region-fe-oracle.mjs) use small
PowerPC programs with no commercial game assets. They cover more than
individual arithmetic instructions. For example, a conversion sets
an inexact flag inside a region, then a guest instruction enables that
exception. Resuming one instruction too late would miss the trap.
The test checks the exception vector and saved state against Dolphin.

## Verify the Rust workspace

The job borrows one caller-supplied buffer. It checks
the complete layout, copies the input snapshot and clears scratch.
An overflow rejects the entire output. The borrow checker prevents
reuse while the caller still uses a result. These guarantees apply to
the job's byte buffers only. The [host contract](audit/memory.md#proposed-handoff)
covers queues, stale work, installation and retirement separately.

From the repository root, run the same [checks](check.sh) as CI. Use
Node.js 22 or later and rustup. The [compiler toolchain](rust-toolchain.toml)
pins Rust 1.93.0, rustfmt, Clippy and the Wasm target for this workspace.
The upstream shader compiler has its own separate nightly toolchain.
All crates inherit the [workspace lints](Cargo.toml). Clippy checks
every target for both the host and Wasm.

```sh
npm run check:compiler
```

The [native tests](tests/workspace.rs) cover exact fits, oversized
requests, failed output, cancellation and reuse across passes and jobs.
Rustdoc checks a successful write and an invalid borrow. The
[adapter test](region-policy/src/lib.rs) checks argument order at the
session boundary. The [Wasm fixture](examples/workspace_probe.rs)
exports one test function. Its [Node runner](tests/wasm.mjs) checks
1,369 combinations of sizes, including 32-bit overflow boundaries,
and verifies zero imports and unchanged memory length. The separate
[admission test](tests/region-policy.mjs) checks the sole function export,
its arity and memory isolation. It compares results against independent
arithmetic over 20,480 cases, including overflow, zero-sized jobs and
exact limits.

The [two-block suite](tests/two-blocks.mjs) executes plain and optimized
Wasm, checks state on every exit and counts actual register accesses.
The [load suite](tests/guarded-load.mjs) checks big-endian reads, bounds,
delayed writes and retries in the same instance.
The [fragment suite](tests/direct.mjs) links each exit to a distinct
stub and checks the complete backing memory after execution.
Run `npm run test:compiler-oracle` with the [pinned port](two-blocks.md#reproduce)
to include the Dolphin interpreter and C++ controls.
Run `npm run test:compiler-analysis` for the linked direct block,
grouped load and paired-single comparisons in both FPRF modes.
Set `DOLPHIN_CHAIN_STUB=1` only with the
[audited chain probes](chain-stub.md#reproduce-locally).
Use `DOLPHIN_GATHER_STORE=1` with the
[audited integer store link](gather-store.md#reproduction).
The portable gather fixture runs in `check:compiler` for every link.
Add `DOLPHIN_DISPATCH_EXIT=1` for the linked
[dispatch checks](dispatch-exit.md#reproduction).
