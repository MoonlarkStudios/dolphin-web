# Guarded compilation across an indirect call

## What is being tested

[Two independent probes](word-return.md#where-does-the-callee-return)
found a predictable edge between two hot functions in scene E. Both
were expensive relative to their three matching native blocks. Compiling
only the leaf [cost more CPU](word-return.md#scene-e-pilot). This pilot
asks what happens when the compiler can see the caller, the leaf and
the return to the caller together.

The experiment belongs to the local replay harness. No production plan,
cache format, default pass, C++ translator or player setting changes.
The recipe identifies an opportunity from measured CPU ranks and two
separate observations. It contains no instructions. A high target rate
never authorizes a transfer by itself.

| Arm | Translation | Placement | Internal state |
| --- | --- | --- | --- |
| A | C++ | Original groups | Original |
| B | C++ | Caller and leaf together | Original |
| M | Direct Rust caller with an inlined, guarded leaf | Same as B | Publish at each block boundary |
| L | Same direct translation | Same as B | Keep values in Wasm locals across boundaries |
| R | L with verified reuse of stack addresses | Same as B | Keep values in Wasm locals across boundaries |
| N | Native Dolphin | JIT64 | Native control for that order |

B minus A measures the whole change in grouping, including its effect
on the remaining members and dispatchers. M minus B includes direct
translation, guards, the private original caller and elimination of
intermediate dispatch. L minus M measures removing intermediate
publication and the associated changes in instruction selection.
These contrasts are conditional on that order of interventions. There
is no safe ungrouped Rust arm in this experiment. The original two
modules could be invalidated independently.

## Contracts

The [selector](../test/desktop/machine/call-recipe.mjs) requires
exclusive ordered native matches, distinct original Wasm modules and
an unambiguous target. Each probe must show at least 1,000 matching
dispatches, at least 95% target agreement and a depth-zero return count
at least 95% as large as the matching dispatch count. These aggregate
counts need not describe the same calls. Only the guarded path counters
observe actual specialized execution.

The [test adapter](../test/rust-regions/call-groups.js) moves two
complete, disjoint plan members inside one source image before Dolphin
computes module keys. It preserves the relative order of other members.
Dolphin verifies both source ranges together and invalidates the unit if
either changes. Exactly four distinct public entries must survive
ownership selection, each owned once across assembled groups. The
original leaf remains callable. Only the caller receives a private copy
of its original C++ body. There are no cached cross-module pointers.

The [binder](../test/rust-regions/call-region.js) verifies the two
analysis packets, instruction flags, costs, frame layout, dispatch
entries, budget branches and relocations. The harness authenticates the
whole live range of each source before and after compilation and checks
the analyzed instruction sequences against the recipe before playback.
Unbound or partial inputs invalidate the comparison. This avoids
reporting a failed installation as a successful control.

The [Rust decoder](powerpc-ir/src/call_region.rs) accepts one family
of linked CTR calls with at most two stores, a two-load unsigned
comparison with a conditional LR return and an optional add, and a
four-instruction caller continuation. A selected path has 17 or 19
instructions in E. The [worker](wasm-emitter/examples/call_region.rs)
accepts both source sequences in a single bounded copy. The
[emitter](wasm-emitter/src/call_region.rs) owns the intermediate
branches, the register map and the final exit.

1. Require the primary entry, zero call depth, supported translated
   big-endian memory, clear XER.SO and no pending DSI, alignment or
   program fault. Require enough downcount to reach the continuation
   even on the longer branch. Both `mtctr` and `mtlr` cost two cycles.
   In E, entry requires more than 16 cycles. The exits charge 19 or 21.
2. Validate aligned MEM1 words. Permit the uncached alias only for
   reads. Reject stores into either decoded code span. Speculative
   caller loads cannot alias an earlier pending store, including through
   the other mapping. Validate the actual masked CTR target and the
   later load addresses before any guest write. An unsupported operation
   or address, wrong target, short budget or alternate caller entry
   uses the intact original caller.
3. Commit stores in guest order. Read the leaf operands and restored
   stack word after the stores so aliases see the new values. No helper,
   fallible access or return to the original caller may intervene.
   M publishes dirty general registers, PC, NPC, LR, CTR and downcount
   at internal boundaries. L keeps these values live. Both compute the
   same lazy condition field and preserve the skipped add's destination.
4. Publish the final registers, masked return destination and downcount.
   Stop at an exhausted budget, otherwise enter the normal module
   dispatcher. A successful return does not execute a fallback marker.

The [linked oracle](../test/rust-regions/call-region-oracle.mjs)
compares the original, three direct modes and their instrumented versions.
It also inspects state at internal boundaries. With FPRF disabled,
135 scenarios compare to the interpreter. With FPRF enabled the binder
refuses specialization and 107 scenarios check C++ behavior. Four extra
pending-fault or translation-disabled cases check delegation only.
Forced entry in those states can already disagree with single stepping
in C++. The suite includes partial budgets, nested calls, exceptions,
aliases, alternate entries and mismatches, with 28 installed dispatch
checks and six invalidations covering both source members. Fifteen
guard-only probes stop at the decision before guest writes and cover
the last legal word and out-of-range addresses.

## Measurement

Each [study](../test/rust-regions/call-study.mjs) starts with separate
instrumented M and L launches. The five timed arms run in one order
and its reverse. Each launch uses a fresh process and a fixed 1,440-field
replay on CPU cores 8–11. The runner binds the build, input files, core
topology, recipe and ordered reports. It checks original plan inventory,
installed entry counts, fragment counts and original sizes across both
placements. Within each placement it also checks the queue and ordered
fragment digests. The two Rust variants each need their own matching
probe, including all four inserted counter sites. Scored launches use
ordinary Chromium settings without sampling or markers.

Preparation includes experimental validation and compiler setup.
Installed region bytes and startup backing storage are available.
Neither measures peak renderer memory or isolated Chrome compilation
time. Guest thread CPU excludes separate compiler and renderer threads.
The native ratio divides each browser cost by the fresh native cost
in that order. Negative deltas favor the first-named candidate.

## Matched results for E

Two independent schedules produced four matched timing orders. All 16
browser timings had 165,589 entries and 17,328 original fragments.
The original input code totaled 123,752,466 bytes. A installed 148
modules. B, M and L each installed 149. All deferred six. The sampled
B, M and L builds each matched the corresponding four scored launches.

Each of the four instrumented runs observed 63.78–63.85 million
successful entries and 1.18 million refusals during the measured window.
About **98.18%** of entries reached the commit point. The continuation
count matched the successful entry count in every run. Between 13,199
and 13,201 successful executions per run skipped the optional add.
The fallback bin includes direct entries into the caller continuation.
It cannot identify how many refusals were target mismatches.

CPU costs below are emulation-thread ms per guest second. The three
rightmost columns compare the first arm in each heading to the second
within the same order, relative to the second.

| Order | A | B | M | L | Native | B vs A | M vs B | L vs M |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ABNML | 612.67 | 584.59 | 579.34 | 583.29 | 122.80 | −4.58% | −0.90% | +0.68% |
| LMNBA | 629.95 | 583.29 | 579.46 | 579.67 | 123.61 | −7.41% | −0.66% | +0.04% |
| MALNB | 614.45 | 592.83 | 579.94 | 578.04 | 122.52 | −3.52% | −2.17% | −0.33% |
| BNLAM | 614.60 | 586.94 | 580.48 | 578.86 | 123.00 | −4.50% | −1.10% | −0.28% |

**Placement was the largest measured change.** It saved a median
4.54% by itself. M saved another 1.00% relative to B, and L also saved
1.00% relative to B. Both beat B in every order. L saved 5.87% at the
median against A. These are separate paired medians and cannot be added.
The mean absolute savings from A to L were 37.95 ms, with 31.01 ms
from A to B and 6.95 ms from B to L. On this path roughly 82% of that
mean improvement was available to C++ alone.

**Register lifetime remains unresolved.** L minus M averaged +0.16 ms
and changed sign between schedules. Despite the smaller code, this
sample does not establish an independent speedup from removing the
intermediate writes. Four pairs from one replay cannot establish how
a different game or register workload will behave.

### Costs and playback

The ratios are medians of four within-order ratios to native. Times
other than the maximum field are medians. Code bytes are installed
region bytes. Compilation time is the runtime's own compile counter,
which excludes browser work it cannot see.

| Arm | Native ratio | Code bytes | Prepare ms | Install ms | Runtime compile ms | Field p99 ms | Max field ms | Dropped presentations over four runs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 5.006× | 140,995,653 | 5,210 | 247 | 58.45 | 27.42 | 41.67 | 64 |
| B | 4.766× | 140,996,016 | 5,101 | 239 | 57.17 | 26.91 | 46.74 | 46 |
| M | 4.719× | 140,997,151 | 5,221 | 255 | 59.80 | 26.69 | 46.17 | 44 |
| L | 4.712× | 140,996,973 | 5,135 | 254 | 58.75 | 26.87 | 37.60 | 49 |

All timings reported 720 new guest presentations. Matching the guest
clock and presentation count does not prove pixel identity. Startup
backing storage was 1,408 MiB throughout. A, B, M and L recorded 8, 11,
10 and 5 slow fields respectively. The first B and M timings had 1.81
and 0.58 ms of uncovered gameplay audio. All other timed browser runs
in these two schedules recorded zero. Track these as scheduling gaps
alongside the [earlier occurrences](word-return.md#audio-continuity).
They do not identify a repeated Rust-only failure.

## What native and Chromium emitted

The independent CPU profiles and the optimized-code replays answer
different questions. The former sampled the emulation thread during
gameplay. The latter compiled the same retained Wasm bytes in isolation.
No claim about a particular instruction executing on every call follows
from the isolated listing.

| Sample | Caller + public leaf, CPU ms / guest s | Region control | Chain |
| --- | ---: | ---: | ---: |
| B | 31.12 | 7.05% | 8.50% |
| M | 26.63 | 7.20% | 8.83% |
| L | 18.29 | 8.31% | 8.49% |

The leaf appeared separately in all three profiles. In L the named
caller itself cost 18.09 ms. Attribution to the remaining public leaf
was 0.20 ms. Inlined operations can move into a different function's
sample bucket. The original separate-module profile previously placed
9.03% under region control and 9.80% under chaining. The percentages
use each profile's own total. These independent samples do not measure
the paired CPU saving.

The original JIT64 match covers three blocks, 19 guest operations,
368 bytes of near code, no far code, 82 native instructions, **eight
MOVBE instructions** and one call. Its sampled CPU was 7.83 ms per
guest second. This measures the captured native near blocks. It does not exclude
work in shared code outside those blocks.

| Static listing | Wasm bytes | x64 instruction bytes | Allocated instructions | Indirect calls | GPR-like reads / writes | Downcount reads / writes | Stack spills / reloads |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| B, default | 1,712 | 7,664 | 865 | 20 | 33 / 23 | 22 / 28 | 93 / 161 |
| M, default | 1,112 | 4,928 | 614 | 9 | 19 / 20 | 10 / 16 | 40 / 88 |
| L, default | 934 | 3,824 | 475 | 7 | 13 / 12 | 7 / 9 | 28 / 71 |
| B, inlining off | 1,712 | 2,804 | 307 | 8 | 13 / 11 | 10 / 12 | 52 / 72 |
| M, inlining off | 1,112 | 1,216 | 207 | 0 | 4 / 11 | 1 / 4 | 6 / 10 |
| L, inlining off | 934 | 1,036 | 182 | 0 | 3 / 6 | 1 / 1 | 5 / 8 |

B sums the two public bodies. M and L count only the specialized
caller, which contains the leaf. The public C++ leaf and private
original caller still occupy space in the installed module. Default
inlining can duplicate code. The GPR columns classify displacements
without base-register provenance. The stack columns count scheduled
allocation moves, which final encoding may change. V8 allocated
instructions and JIT64 disassembled instructions are different units.

Disabling inlining reveals the cost of the direct function itself.
Keeping state live reduced downcount writes from four to one and
GPR-like writes from eleven to six. Both direct modes still have 57
blocks, 27 conditional decisions, eight left rotates and sixteen right
rotates. The source implements each word swap with two rotates, masks
and an OR, plus a rotate for the combined alignment and range guard.
The native JIT combines byte reversal and memory access in MOVBE for
this path. Improving the byte-swap sequence and eliminating checks with
a proven address relationship are separate experiments. Removing more
publication alone cannot remove these guards or word conversions.

## Separating placement from local transfer

A third schedule holds the C++ translation fixed. The **S** control
puts the caller and leaf in two separate single-function modules. **T**
uses B's exact joint placement and redirects the two dispatch
relocations through the existing chain exit stub. It retains the same
public map, full target PC, normal chain validation and module size.
All other members keep their relative order. S has two public entries
per selected module. B and T have four together. These all meet the
pinned assembler's four-entry limit for a linear dispatcher.

The [synthetic tests](../test/rust-call-groups.test.mjs) compare
real module keys for joint and separate placement. The [linked
oracle](../test/rust-regions/call-region-oracle.mjs) confirms that
the B and T synthetic modules differ at exactly two index bytes. It
checks full state, MEM1 and chain counts in 42 cases per flag mode,
including exact and partial budgets, alternate targets, disabled
chaining and re-entry. With sufficient budget the complete synthetic
path in T takes two successful chain lookups. B handles both locally.
On the final external exit T also skips the ordinary internal search.
Consequently B versus T measures the whole routing decision, including
its effect on browser optimization. S versus B also changes module
membership, dispatcher length and invalidation scope.

| Order | A | S | B | T | Native | S vs A | B vs S | B vs T |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ATNSB | 610.14 | 609.94 | 582.28 | 614.99 | 123.79 | −0.03% | −4.53% | −5.32% |
| BSNTA | 611.11 | 608.43 | 585.47 | 609.26 | 123.62 | −0.44% | −3.77% | −3.90% |

**Local routing mattered in both orders.** Isolating the functions in
two small modules produced changes below half a percent. Redirecting
their dispatches through chaining in the same joint module removed
most of the saving. B and T had identical plans, public entries and
140,996,016 bytes of installed code. B used 4.704× and 4.736× native.
All eight browser launches presented 720 new guest frames with no
uncovered gameplay audio. The maximum field was 46.35 ms in S. Neither
this comparison nor an isolated Chromium compilation can separate the
cost of chain validation from changes in inlining and code layout.

## How far does this reach?

The [transfer screen](../test/desktop/machine/transfer-screen.mjs)
checks the five original CPU samples against the separate
[multi-entry counters](multi-entry.md). It uses known analyzer cuts,
ordered source words and authenticated retained modules. Each column counts
the original CPU weight of functions where the probe recorded a start
of at least one block ending in the indicated instruction. The
denominator includes all emulation-thread CPU. The columns overlap.
A block start proves neither completion of the final instruction nor
a particular destination. Zero means no matching owner in the measured
subset. This screen cannot estimate path-level savings.

| Scene | Matched owners | Linked CTR call | Unlinked CTR jump | Unconditional LR return | Direct linked branch |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 44.54% | 7.83% | 1.61% | 42.98% | 32.37% |
| B | 42.45% | 0% | 1.43% | 41.19% | 29.26% |
| C | 43.74% | 0% | 1.27% | 40.01% | 31.33% |
| D | 42.91% | 5.12% | 0.14% | 37.04% | 28.65% |
| E | 35.31% | 11.20% | 0.69% | 34.20% | 24.99% |

The highest-weight E owner with a reached linked CTR call accounted
for 2.99% of thread CPU and had one such site. In A and D the leaders
accounted for 0.91% and 0.22% and each had four such sites. Selecting
one target per function would mix distinct calls. Probe by site after
the budget and nested-return checks, count actual outgoing destinations
and clear any in-flight path record on intervening transfers or
invalidation. Require an independent repeat before specialization.

The broader candidate is a direct linked branch followed by a return.
At the median the functions containing a reached direct linked branch
accounted for 29.26% of CPU. A large share may already take cheap local
edges. Distinguish a direct tail call, a nested guest call, the inner
dispatcher and a chain lookup before attributing a cost. Start with
the high-CPU owners in B and C where the current CTR specialization had
no observed reach. Compare with the corresponding JIT64 paths and keep
the ordinary C++ groups as an explicit baseline.

### Which direct calls could change placement?

A second screen decodes the signed PowerPC branch displacement and
checks whether the target is in the module's public entries. It requires
one emitted guest Wasm call in that block and a matching function index
for the exit stub or a local guest function. Conflicting or missing
evidence remains unclassified. Weights overlap at the function level
when a function contains both local and nonlocal sites.

| Scene | Owners with local calls | Owners with exit calls | Exit sites | Starts of those blocks |
| --- | ---: | ---: | ---: | ---: |
| A | 25.02% | 25.48% | 1,243 | 34,990,256 |
| B | 17.95% | 22.38% | 646 | 40,686,134 |
| C | 20.41% | 24.56% | 1,233 | 56,058,879 |
| D | 24.17% | 23.05% | 1,396 | 178,051,193 |
| E | 14.96% | 22.46% | 1,283 | 70,657,494 |

The median owner weight of **23.05%** is exposure. It includes all
other work in those functions. The largest single owner in this subset
was D rank 1 at 5.53% with two external sites. Each containing block
started 23,995,507 times. Two other direct calls already resolved
locally and had the same start counts. Combining only the two external
targets with this caller could displace two equally active local
relationships. This makes D a useful test of how to select regions.

## Does placement generalize to direct calls in D?

The [branch selector](../test/desktop/machine/branch-recipe.mjs)
uses retained linked-branch targets, independent block-start counters
and the matching original CPU sample. It requires complete source
occurrences, including overlapping suffixes, a unique primary entry
and a corresponding retained module for each selected callee. Both
external targets in D have a single entry. Their own blocks were
outside the multi-entry counter probe.

In both comparisons A uses the original groups, S moves each selected
member into a separate module and B places all selected members
together. N is a fresh native run. All arms use the existing translation.
The [assembler observer](../test/rust-regions/branch-check.js)
records whether each selected guest call resolves to a module function
or to the standard exit stub. A synthetic comparison verifies unchanged
assembled bytes. The observer runs only during preparation.

One initial diagnostic stopped because an unvisited block contained
another call to a selected local target. The verifier now reconciles
all occurrences against the assembled relocations and separately
reports which sites were in the selected set. The corrected five-owner
probe confirmed four local resolutions. There is no inference of
executed call counts from the relocation totals.

With only the two external targets selected, the caller had no local
calls to those targets in A and two in B. Five of its six other static
call relocations were local in A. All six used the exit stub in S
and B. The second selection also includes the two previously reached
local targets and therefore tests a group of five complete functions.

| Selected targets | Order | A | S | B | Native | B vs S | B vs A | B / native |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Two external | ASNB | 851.61 | 860.89 | 867.82 | 197.67 | +0.81% | +1.90% | 4.390× |
| Two external | BNSA | 861.38 | 875.59 | 859.51 | 200.05 | −1.84% | −0.22% | 4.296× |
| Four reached | ASNB | 839.56 | 876.73 | 860.30 | 199.00 | −1.87% | +2.47% | 4.323× |
| Four reached | BNSA | 840.31 | 867.75 | 847.02 | 198.88 | −2.39% | +0.80% | 4.259× |

With all four targets together, every selected call resolved locally
and one of four other relocations remained local. In A, two selected
and three other relocations were local. This comparison changed which
calls stayed within a module, while keeping five local relocations in
total. The five-member group consistently beat S but **lost to A in
both orders**. The three-member group gave opposite signs. Neither
selection warrants adoption. These are two fresh comparisons with
different baselines. The difference between their absolute CPU times
does not measure the effect of adding the two extra callees.

All D arms kept 193,147 public entries and 1,440 new guest
presentations. The joint groups added 976 and 973 bytes respectively
to 189,621,462 installed bytes. Across the twelve browser timings,
preparation ranged from 6.56 to 7.56 s, installation from 311 to
342 ms and runtime compilation from 31.52 to 36.47 ms. Field p99
ranged from 19.15 to 19.80 ms with 5–12 dropped presentations per run.
Only S in the reverse three-member comparison had uncovered gameplay
audio, 1.96 ms.

## Decision

Keep local control flow and shared invalidation as explicit design
choices in the direct compiler. Keep C++ placement and state
publication controls alongside it. Do not enable automatic regrouping
or guarded specialization in production. In E the direct region ran
frequently and beat the original arrangement, but most of its saving
was available without changing the translation. The most convincing
evidence for locality is that routing two dispatches back through the
chain erased most of that benefit. D shows why counting transfers alone
is a poor rule for choosing groups.

The E live variant still needs about 36% less CPU for 3× native and
58% less for 2× in that scene. The [five-scene measurements](README.md)
remain separate. Do not add this saving to the Wasm rewriting results or
project the whole-owner weights onto the other scenes.

Next, measure actual external calls, chain outcomes and returns by
site in D, B and C. Include incoming calls to displaced callees,
continuation coverage, nested depth and budget exits. A selection
policy must account for the links it will break. Test a direct region
where removing intermediate state synchronization also eliminates
repeated checks of the same unchanged address. Keep helper, fault
and invalidation boundaries precise and retain A as the user-facing
baseline.

## Reproduce locally

Use the [machine setup](machine-code.md#reproduce-locally) and
[return probe commands](word-return.md#reproduce-locally) to prepare
the native and original browser directories `$n` and `$b`, the five-scene
[block study](multi-entry.md#reproduce-locally) and the two
independent return probe directories. Ranks depend on the original
sample. These commands use the original E ranks 1 and 3. Choose new
output names on every run and keep all private inputs, recipes, logs
and binary evidence in ignored storage. Finish builds and diagnostics
before each scored run. Do not update source or artifacts during a run.

```sh
set -e
umask 077
npm run test:compiler-analysis
npm run test:compiler-oracle
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_LINUX_GPU=1
first=test-results/return-first
second=test-results/return-repeat
export BENCH_CALL_RECIPE="$PWD/test-results/call-recipe.json"
node test/desktop/machine/call-recipe.mjs "$n" "$b" "$first" "$second" E 1 3 "$BENCH_CALL_RECIPE"
for host in joint material live
do
  node test/desktop/machine/record.mjs "$host" call-profiles "$INPUTS" 8-11 E
done
recipe=$BENCH_CALL_RECIPE
unset BENCH_CALL_RECIPE
out=test-results/call-pilot
node test/rust-regions/call-study.mjs run "$out" "$INPUTS" 8-11 "$recipe"
node test/rust-regions/call-study.mjs check "$out"
node test/rust-regions/call-study.mjs run test-results/call-repeat "$INPUTS" 8-11 "$recipe" repeat
node test/rust-regions/call-study.mjs check test-results/call-repeat
node test/rust-regions/call-study.mjs run test-results/call-placement "$INPUTS" 8-11 "$recipe" placement
node test/rust-regions/call-study.mjs check test-results/call-placement
profiles=test-results/call-profiles
node test/desktop/machine/call-code.mjs "$n" "$b" "$first" "$second" "$profiles" "$out" test-results/call-default
node test/desktop/machine/call-code.mjs "$n" "$b" "$first" "$second" "$profiles" "$out" test-results/call-no-inline --no-inline
m=test-results/block-study
node test/desktop/machine/transfer-screen.mjs "$b" "$m"
d=test-results/branch-recipe.json
all=test-results/branch-recipe-local.json
node test/desktop/machine/branch-recipe.mjs "$b" "$m" D 1 "$d"
node test/desktop/machine/branch-recipe.mjs "$b" "$m" D 1 "$all" --keep-local
node test/rust-regions/call-study.mjs run test-results/branch-first "$INPUTS" 8-11 "$d" branches
node test/rust-regions/call-study.mjs run test-results/branch-all "$INPUTS" 8-11 "$all" branches
node test/rust-regions/call-study.mjs check test-results/branch-first
node test/rust-regions/call-study.mjs check test-results/branch-all
```

The timed studies recorded here ran before the addition of the
subsequent controls. Capture fresh diagnostics and timings together
when reproducing the experiment. The verifier rejects diagnostic
binaries from a different harness revision.

The [offline comparison](../test/desktop/machine/call-code.mjs)
checks both timed orders against the captured source, plan, worker
receipt and browser. It rechecks module identity, the complete entry map,
the independent public leaf and the private caller after normalizing heap
relocations. Only the original retained binaries go into Chromium.

## Reusing a checked address across the call

The [IR proof](powerpc-ir/src/call_region.rs) follows the restore base
through the caller prefix. It records the last matching store, accounting
for an updating store writing its effective address back to the base.
Any register write that invalidates that relationship clears the proof.
The decoder already rejects a leaf that can write the restore base.
Mode R refuses specialization without the proof. L and M keep their
existing acceptance criteria.

When a first updating store and a second store use the same unchanged
base, a positive aligned displacement can extend the first range check
to cover both words. The lower offset must be aligned and strictly
below MEM1 size minus the displacement. This rules out wrapping and
crossing the cached mapping. Other displacements retain separate
checks. The continuation reuses the last store's checked physical
offset. The saved word is still **loaded** after both committed stores
and the leaf accesses. Each code-overlap check, pending store conflict,
independent leaf load, target check, cycle charge and fallback remains.

On E this removes two address checks without changing state publication.
The public caller shrank from 934 to 890 bytes. The independent private
C++ caller stayed at 1,103 bytes. Separate probes recorded 63,776,696
commits in L and 63,776,685 in R. Each reached its continuation exactly
as often as it committed. The private fallback ran 1,182,482 and
1,182,504 times respectively. These observations are from separate
launches. They establish coverage and do not establish a timing effect.

### Matched measurements for the address proof

The new order was B, L, N, R and its reverse. B keeps the two C++
owners together. The first reverse native process timed out at
90,147 ms with 358 affinity observations and one profile header. We
retained the failed attempt privately, verified the two probes and four
complete first-order reports against the log, original recipe, input
files and build, then repeated the entire reverse order. The original
runner reproduced the score from all ten accepted reports.

| Arm | First CPU ms / guest s | Reverse CPU ms / guest s | Mean native ratio | Installed Wasm bytes |
| --- | ---: | ---: | ---: | ---: |
| Grouped C++ B | 583.61 | 584.31 | 4.805× | 140,996,016 |
| Carry L | 577.15 | 575.63 | 4.743× | 140,996,973 |
| Reuse R | 580.06 | 575.01 | 4.753× | 140,996,929 |
| Native N | 119.75 | 123.35 | 1.000× | — |

R cost 0.50% more CPU than L in the first order and 0.11% less in
reverse. Against B the changes were −0.61% and −1.59% for R, and
−1.11% and −1.48% for L. Each browser launch presented 720 fresh
pictures with zero measured uncovered gameplay audio. The R runs
recorded 26.95 and 26.90 ms at the 99th percentile of field times,
compared with 26.80 and 26.71 ms in L. Preparation took 5.12 and
5.24 seconds in R and 5.13 and 5.18 seconds in L. Installation cost
15 and 20 ms more in R. Two orders give no dependable timing gain
from this proof alone.

### Machine code for the address proof

Separate profiles identified the two owners by their complete
instructions and public entries. Chromium recompiled the retained
modules in isolation with normal inlining and with inlining disabled.
These are static listings. They do not establish which tier ran for
each individual gameplay invocation.

| Caller | x64 instruction bytes | Allocated instructions | Conditional decisions | Left / right rotates | Stack spills / reloads |
| --- | ---: | ---: | ---: | ---: | ---: |
| L, default | 3,824 | 475 | 65 | 12 / 22 | 28 / 71 |
| R, default | 3,760 | 467 | 63 | 12 / 20 | 27 / 70 |
| L, inlining off | 1,036 | 182 | 27 | 8 / 16 | 5 / 8 |
| R, inlining off | 976 | 174 | 25 | 8 / 14 | 4 / 7 |

Both listings lose two conditional decisions, two rotates and one
scheduled spill and reload. With inlining off, each variant still has
one downcount read and one write. The original native match above uses
eight MOVBE instructions over three blocks with 368 bytes of near code.
The remaining gap includes byte conversion, memory guards and exits.
Reducing two checks is real compiler progress, but there is no evidence
here for enabling this mode in the player.

A second set of independent B, L and R captures produced the same
static counts in both inlining modes. The total CPU attributed to the
named public caller and leaf was 32.08 and 30.31 ms per guest second
in B, 18.55 and 17.63 in L, and 19.08 and 19.37 in R. For comparison,
the three original native blocks accounted for 7.83 ms per guest
second in the retained native sample. These separate profiles can
shift work into or out of the named functions. In particular, the
difference between L and R in the sampled functions is not evidence
of a whole-thread speedup.

To repeat the address study, use the [same inputs](#reproduce-locally)
and a fresh output directory. The control and both direct bodies must
match the measured plan. The code comparison requires the same build
of the diagnostics that captured the three sets of modules.

```sh
export DOLPHIN_LINUX_GPU=1
out=test-results/call-addresses
node test/rust-regions/call-study.mjs run "$out" "$INPUTS" 8-11 "$recipe" reuse
node test/rust-regions/call-study.mjs check "$out"
export BENCH_CALL_RECIPE="$recipe"
for host in joint live reuse
do
  node test/desktop/machine/record.mjs "$host" address-profiles "$INPUTS" 8-11 E
done
unset BENCH_CALL_RECIPE
profiles=test-results/address-profiles
node test/desktop/machine/call-code.mjs "$n" "$b" "$first" "$second" "$profiles" "$out" test-results/address-default
node test/desktop/machine/call-code.mjs "$n" "$b" "$first" "$second" "$profiles" "$out" test-results/address-no-inline --no-inline
```

## Combining direct compilation and the shared exit

The [shared exit study](chain-stub.md) found its largest effect in E.
The combined study asks whether that effect survives after eliminating
the common trip from the caller to the leaf and back. It uses the
live-register caller L. The address experiment above is excluded.

| Arm | Placement | Guest translation | Exit |
| --- | --- | --- | --- |
| A | Original | C++ | Original |
| B | Joint | C++ | Original |
| H | Joint | C++ | Inlined cache lookup |
| L | Joint | Live Rust caller | Original |
| F | Joint | Live Rust caller | Inlined cache lookup |

Each campaign has independent probes Q for L and X for F. The latter
counts successful calls, continuations and private fallbacks separately
from resolver outcomes. Timed launches use A, B, H, native N, L, F and
then the exact reverse. The runner verifies identical grouping across
B, H, L and F, the same Rust caller in L and F, the original installed
size after subtracting measured exit growth, and the same exit body
digests for arms with the same placement and exit. There is no
ungrouped Rust arm. Both sources must be invalidated together.

With the chain oracle enabled, the linked comparison adds 36 installed
caller comparisons and six invalidations across original, optimized
and counted exits. These include partial budgets and a transfer to a
separately installed privileged instruction. The first lookup resolves
through Dolphin and the next hits the cache. Both take the same precise
exception after a successful direct return. An exact budget stops before
that transfer. In total the guarded call suite runs 171 interpreter scenarios
with FPRF disabled and 107 with it enabled under this setting.

### Four matched E comparisons

Two independent campaigns used the same build, inputs, topology,
recipe and mirrored schedule. This balances the sequence against its
reverse. It does not exclude all effects of launch position. Each row
below gives medians over four observations. The CPU column measures
emulation-thread milliseconds per guest second.

| Arm | CPU | Native ratio | Preparation ms | Installation ms | Installed Wasm bytes | Field p99 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 609.30 | 4.921× | 5,075 | 243.1 | 140,995,653 | 27.39 |
| B | 581.79 | 4.719× | 5,057 | 248.0 | 140,996,016 | 26.77 |
| H | 572.30 | 4.624× | 5,094 | 248.6 | 141,051,146 | 26.56 |
| L | 574.77 | 4.661× | 5,196 | 245.9 | 140,996,973 | 26.67 |
| F | 564.86 | 4.582× | 5,144 | 253.5 | 141,052,103 | 26.70 |

Each change below divides the difference by the reference in the
same order. The percentages have different denominators.

| Change | First | Reverse | Repeat | Repeat reverse | Median |
| --- | ---: | ---: | ---: | ---: | ---: |
| B vs A, grouping | −4.80% | −5.06% | −4.25% | −2.82% | −4.52% |
| L vs B, live direct caller | −0.47% | −1.26% | −0.99% | −2.37% | −1.12% |
| H vs B, exit with C++ | −2.07% | −1.05% | −1.68% | −2.52% | −1.88% |
| F vs L, exit with Rust | −3.06% | −2.07% | −1.35% | −0.69% | −1.71% |
| F vs H, direct caller with exit | −1.47% | −2.27% | −0.65% | −0.53% | −1.06% |
| F vs B, both changes after grouping | −3.51% | −3.30% | −2.33% | −3.04% | −3.17% |
| F vs A, all changes | −8.14% | −8.19% | −6.48% | −5.77% | **−7.31%** |

Both changes helped on top of the other in all four comparisons. The
interaction, measured as (F − L) − (H − B) in CPU ms per guest second,
was −5.64, −5.73, +2.02 and +10.88. The effect of changing the exit
was larger with Rust in the first campaign and smaller in the repeat.
The data support combining them in E. They do not show that one
amplifies the other.

The two X diagnostics recorded 63.78 million direct completions each.
Every commit reached the continuation. There were 307.96 and 307.92
million shared exits, with about 299.6 million inline hits per run.
The [original-placement probes](chain-stub.md#independent-repeat-and-decision)
recorded about 436 million exits. That difference is close to two
transfers per completed specialization. It is a comparison between
independent probes with different placements. Counts cannot assign
that difference to particular call sites.

### Playback and decision

Every timed browser launch produced 720 fresh pictures and zero
measured uncovered gameplay audio. F's median paired change against A
was −0.57 ms at field p99, but **+4.59 ms for the maximum** and two
additional slow fields. The worst F field was 47.44 ms versus 44.48 ms
in A. Across the four runs per arm, A had six fields longer than two
field periods and F had ten. Total GPU wait within those fields went
from 19.27 to 86.22 ms. This could reflect more time waiting for the
GPU, more fields in the selected subset, or both. The current counters
cannot isolate the cause. Warmup uncovered audio increased by a median
33.42 ms per pair and the GPU drop counter by one. Preparation and
installation increased by a median 68.5 and 10.1 ms per pair.

Keep these arms experimental. The clearest repeatable gain in E is
avoiding the round trip across a predictable caller, callee and return.
Much of that gain is available to grouped C++. Direct compilation
and the shared exit each add a smaller gain. The result leaves about
34.5% more CPU to remove to reach 3× in E. It does not change the
five-scene median or establish equivalent playback tails. Investigate
per-field GPU wait and presentation before promoting a combined policy.
For broader coverage, rank complete transfer paths in the other scenes
by sampled time, including any incoming transfers displaced by a group.

For the combined experiment, use the [audited chain builds](chain-stub.md#reproduce-locally)
and the recipe from [the call setup](#reproduce-locally). Keep the build
unchanged during both campaigns.

```sh
DOLPHIN_CHAIN_STUB=1 npm run test:compiler-analysis
export DOLPHIN_LINUX_GPU=1
for out in test-results/call-compose-first test-results/call-compose-repeat
do
  node test/rust-regions/call-study.mjs run "$out" "$INPUTS" 8-11 "$recipe" compose
  node test/rust-regions/call-study.mjs check "$out"
done
```
