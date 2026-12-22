# Which calls actually leave a compiled region?

The [first placement study](call-region.md#does-placement-generalize-to-direct-calls-in-d)
moved the leading caller in D and some of its direct targets. Moving the
group displaced other local calls. A count of blocks ending in calls
also missed a distinction that turned out to matter in D. Two sites
can call the same target and require different return behavior.

The [placement study](placement.md) uses the reconciled sites and owner
samples below to choose groups before assembly. It keeps a C++ control
for the same proposal in the original order.

## Evidence

The [Rust scanner](region-lowering/src/calls.rs) checks the original
dispatch map, each call and the shared exit before reporting any sites.
The [diagnostic](../test/rust-regions/transfer-probe.js) binds sites to
internal block labels and byte offsets after the assembler resolves
entry ownership. Two blocks can share their last guest instruction. In
D an unvisited block ended in the same call as a hot block.

* For a direct linked branch, observe the taken budget exit, capped tail
  and normal Wasm invocation separately. Sample depth after incrementing
  it. At depth one there was no pending Wasm call. Count three outcomes
  for the current frame. The callee can propagate another status, return
  status 3 at a different PC, or resume at the expected PC. The last
  class includes resumes that go back through the dispatch head.
* At an external invocation a [marker](../test/rust-regions/transfer-markers.js)
  sets a one-use counter pointer. Its next instruction is the original
  call to the shared stub. The stub consumes and clears the pointer before
  the resolver runs. Count nonzero and zero handles separately. This
  relies on one emulation thread. Other stub visits have no such pointer.
  A successful lookup may still reach an entry that refuses execution.
* At an unconditional linked LR or CTR branch, record the actual masked
  destination at the last branch to the dispatch loop. The sample is
  **after** the budget test and the direct check for a continuation.
  A destination that took the direct branch bypasses the marker. Keep
  exact counts for the first two distinct targets per site, and an
  aggregate for all others. Once populated, a slot never changes its key.
  Empty keys use an impossible unaligned destination. No estimate assumes
  a dominant target within the residual bin.

The [reconciliation](../test/desktop/machine/transfers.mjs) pairs each
counter run with a fresh, unmodified CPU profile from the same scene,
inputs, browser, compiler, affinity and installed plan. It requires
matching owner order, names, entries, pre-edit lengths and source
occurrences at every sampled rank. It checks final routing against
the public entry roster. Missing analyzer evidence is explicit. The
[linked comparison](../test/rust-regions/transfer-oracle.mjs) made 72
checks across both FPRF modes, including nested mismatch, cap, budget,
disabled chaining, invalidation, alternate entries and three targets.

CPU samples cover 1,440 fields after warmup. Sequential counter reads
also span some warmup and host messaging. Counts are diagnostic totals,
never rates per scored guest second. All modules installed in each run.
The largest sum of absolute per-site discrepancies between direct
invocations and their three outcomes was three in the five-scene run.
The two stub outcomes accounted for every measured external call.
The independent D repeat had six and two discrepancies, respectively.

## Direct calls

Counts in millions. The last three columns partition external
invocations, subject to the snapshot differences above. Nested and
resolved are overlapping subsets of those invocations. A local call
does not visit the stub.

| Scene | All invoked | External | Nested external | Resolved | Resumed | Wrong PC | Other status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 99.505 | 48.527 | 31.246 | 48.330 | 44.157 | 2.856 | 1.514 |
| B | 109.451 | 48.505 | 35.675 | 48.394 | 44.280 | 1.929 | 2.296 |
| C | 110.696 | 65.828 | 45.844 | 65.762 | 64.044 | 0.792 | 0.991 |
| D | 359.768 | 199.341 | 114.237 | 198.924 | 161.218 | 36.519 | 1.604 |
| E | 144.960 | 87.078 | 45.894 | 87.005 | 81.118 | 4.377 | 1.583 |

The scanner skipped 69, 20, 0, 52 and 13 direct call relocations out
of 44,326, 76,261, 34,194, 65,160 and 63,235 in A through E. These
figures cannot bound missing indirect calls. No instrumented site hit
the depth cap. A budget stopped between 45,905 and 102,414 direct
calls per scene. In D one local call to the top CPU owner ran 24.002
million times and returned to the wrong PC in 23.807 million cases.
For that edge a predicted return to the lexical continuation would be
a poor choice.

## Indirect destinations

Screen each site for at least 100,000 dispatches and at least 99% to
one recorded key. The last two count columns include matched transfers
to single-entry targets ending in an unconditional return. Short means
at most eight operations. The final column sums sampled CPU for **whole
calling functions** meeting the frequency and concentration screen,
once per function. It includes other paths and excludes time attributed
to the target. It is not the cost of these sites.

| Scene | Observed redispatches, M | Selected sites | Dominant, M | Short, M | Just a return, M | Caller CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 24.793 | 56 | 14.375 | 6.752 | 0.167 | 4.46% |
| B | 7.938 | 8 | 4.047 | 0 | 0 | 1.45% |
| C | 2.493 | 4 | 1.063 | 0.421 | 0 | 0.33% |
| D | 80.398 | 11 | 51.022 | 49.179 | 47.972 | 5.87% |
| E | 149.524 | 20 | 139.668 | 0.467 | 0 | 8.33% |

The leading sites in D and E favor different translations. In D
two linked LR branches in the top CPU owner reached the same one-word
return 23,994,729 and 23,976,849 times. The independent repeat found
23,970,411 and 23,952,500. Neither replay saw another target at either
marker. In E two linked CTR sites form a candidate chain across the
three highest-ranked functions. One saw 64,271,322 dispatches to the
[direct caller](call-region.md), and the other saw 64,077,693 to its
comparison leaf. Separate counts cannot establish consecutive execution.

## Guarding a one-cycle return in D

The [selector](../test/desktop/machine/leaf-recipe.mjs) requires two
different captures with identical build receipts and the same selected
blocks and destination. The [binder](../test/rust-regions/leaf-region.js)
rechecks the original analyzed occurrences and hashes, live sources,
instruction flags, target and caller ownership, layout and padded
relocations. The only placement edit moves the leaf to the end of
the caller's existing group. This experiment allows that group to
grow from 100 to 101 planned members. The leaf and caller can now be
invalidated together. Other members keep their relative order inside
each group. This does not pin the order in which modules are compiled.

The [Rust backend](region-lowering/src/return_inline.rs) requires a
one-entry target containing exactly the one-cycle return, including the
expected frame, dense dispatch, unconditionally taken branch and shared
writeback. It rejects a saved MSR or FP gate. On the parent side it
requires a recognized linked register transfer to a later continuation
with an existing unconditional forward test. It keeps the C++ caller's
arithmetic, LR assignment, dirty register stores, first cycle charge
and budget check. In particular the selected path runs **after** the
preceding budget exit.

The original loop branch remains. Each insertion is 66 bytes.

1. On a target mismatch or XER.SO refusal, fall through to that branch
   with the frame unchanged. The selected target must be outside the
   caller's internal dispatch map.
2. On a match the callee would load the aligned LR just assigned by the
   caller. Set both frame PCs to that continuation and charge one cycle.
   On exhaustion branch to the original budget exit.
3. With a pending call, set the return flag and force the shared miss.
   This flushes the frame and returns status 3. The continuation would
   have missed in the standalone leaf even though the caller's own
   dispatcher could find it. The outer caller can propagate a mismatch
   and Dolphin can resume through its CPU loop.
4. Only at depth zero take the direct continuation. The original
   forward branch already admits entry with the caller's frame.

The [installed oracle](../test/rust-regions/leaf-oracle.mjs) made 228
interpreter comparisons across both flag modes and four invalidation
checks. It tests both LR and CTR, including low bits, different targets,
a continuation that writes memory, separate markers at each site,
alternate entries, exact and partial budgets, unwinding one and two
pending frames, changes to either owner, late installation and recovery.
The first expectation stopped at the nested mismatch. The C++ control
showed that a top-level status 3 triggers a lookup and further guest
execution. The corrected test requires that additional lookup even
when the two owners share a module, checks the call counters and
compares the state after resumption.

### Native comparison

The two sites end separate sampled native blocks. They cover 6 and
33 guest operations and 23 and 77 x86 instructions respectively. The
one-operation leaf has a 44-byte, 13-instruction JIT64 match. The
retained code shows predicted returns and fallback dispatch, with
separate continuation blocks. A linked LR branch replaces the guest
LR without pushing an ordinary host return. Native can check the
previous LR and feature flags against an existing return key. The
static listings do not say which predictions succeeded in gameplay.
Rust's guarded shortcut exploits the measured target and the guest
semantics. It does not require native to have inlined this leaf.

### Matched gameplay in D

A keeps the C++ plan, B moves the leaf only, L adds both guarded
sites to B, and N runs native JIT64. Each cell is a fresh process
on cores 8–11. The table gives emulation-thread CPU milliseconds
per guest second. Changes use the reference in the same order.
Each campaign also ran one separate marked L diagnostic.

| Order | A | B | L | N | L vs B | L vs A |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| ABNL | 838.02 | 860.46 | 818.52 | 198.59 | −4.88% | −2.33% |
| LNBA | 833.53 | 834.96 | 818.35 | 198.54 | −1.99% | −1.82% |
| BLAN | 841.99 | 824.33 | 823.53 | 196.27 | −0.10% | −2.19% |
| NALB | 833.82 | 824.29 | 820.46 | 198.12 | −0.46% | −1.60% |

L saved a median **2.01% against A** and **1.23% against B**.
The corresponding median ratios were 4.214× for A, 4.203× for B
and 4.132× for L. The grouping effect changed sign, and the two
smallest L vs B savings were below half a percent. Four orders
give stronger evidence for the complete change than for the size
of either contribution. It would take a further 27.4% reduction
in L to reach 3× in D.

The first diagnostic counted 47,844,282 guarded matches, including
23,743,843 nested returns and 3,536 budget exits. Only 24,096,903
took the direct continuation. The repeat counted 47,993,305 matches,
23,817,816 nested returns, 3,628 budget exits and 24,171,861 direct
continuations. The two sites share these counters. Almost half the
matched calls still had to unwind. A destination histogram alone
would have missed that cost.

All arms installed 173 modules and 193,147 entries. A generated
189,621,462 bytes of module code. B added 21 bytes and L added
another 132. Queue size increased by the same amounts. Startup
backing was 1,408 MiB. This reports the configured
backing. Peak resident memory was not measured. Preparation includes diagnostic
verification even for C++.

| Arm | Median prep / install, ms | Median runtime compile, ms | Median field p99, ms | Worst field, ms | Slow fields | GPU drops | Gameplay audio uncovered, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 6,634 / 343 | 34.24 | 19.34 | 40.40 | 9 | 35 | 0.51 |
| B | 6,679 / 326 | 34.12 | 19.20 | 38.56 | 5 | 32 | 0 |
| L | 6,622 / 330 | 34.93 | 19.28 | 40.60 | 4 | 41 | 0 |

The last three columns are sums over four launches. All produced
1,440 fresh pictures each. Keep the guarded return experimental.
The drop counter increased even though slow fields decreased. Neither
a systematic regression nor equivalent playback is established.

## Three functions in E

E has a different opportunity. A parent calls the middle function
indirectly. That function saves its return address, follows a table
and calls the comparison leaf indirectly. The original modules put
each function in a different group. Two further [transfer replays](../test/desktop/machine/parent-recipe.mjs)
had to confirm the same unique sites, target concentration, original
functions and forward continuations. The inner two functions must also
match the independently selected [call recipe](call-region.md#reproduce-locally).
The parent's 14 entries account for 39 analyzed operations, including
repeated suffixes. Only one specific transfer is specialized.

| Arm | Placement | Code reached by the selected path |
| --- | --- | --- |
| A | Original | All three C++ bodies in their original groups |
| B | Middle and leaf together | Original C++ bodies |
| T | All three together | Original C++ bodies |
| M | Same as B | Public Rust middle function with a private C++ fallback |
| L | Same as T | Guarded Rust path inside the original parent |
| N | Native | JIT64 |

The [binder](../test/rust-regions/parent-region.js) checks live code,
original ownership, frame layout and the existing forward test.
The original parent still sets LR and consumes the budget for its
prefix. The [Rust emitter](wasm-emitter/src/parent_region.rs) reserves
46 i32 locals and one i64 after the existing frame, keeping original
indices intact. It reuses the direct four-block translation from the
[public caller](wasm-emitter/src/call_region.rs). It leaves all three
public entry points and every alternate entry available. This is one
insertion into a C++ function. General parent translation and global
allocation across every entry remain open.

Before changing guest state, check the actual masked target, zero
pending call depth, sufficient remaining cycles, direct RAM, both
pending stores against all three source ranges, any read that could
see a pending store, and the second actual masked target. On refusal
the parent takes the original branch. After committing, finish the
inner path without calling a helper, restore the link, publish state
and update both frame PCs and the frame budget. Test for exhaustion
first. A changed final destination goes to public dispatch. Only the
expected continuation goes to the parent's forward label.

The [installed test](../test/rust-regions/parent-oracle.mjs) initially compared
all five browser variants to stepped execution, including both leaf arms,
budget cuts, misaligned and aliased data, nested calls, unexpected
returns, partial execution, alternate entries and joint invalidation
with late installation. There were 537 comparisons, three invalidation
cases and 19 checks that stopped at the commit or refusal boundary.
The parent proof accepts the measured FPRF-off compilation mode only.
The FPRF-on run checks rejection of all five arms for both fixtures.
The original call emitter also matched the saved build byte for byte
on 3,024 accepted synthetic cases, with identical refusals on 2,580
others across its three modes. That is a local compatibility check.

Compare M with B and L with T to isolate the added direct paths.
L versus M also changes grouping, incoming caller coverage and
fallback structure. In particular, M specializes other invocations
of the public middle function. L specializes only this parent's
outgoing branch. Even A includes preparation-time validation and a
discarded compilation of the inner pair. The installed A code is the
original C++ control.

### Matched gameplay in E

The first and reverse orders and a second pair with different initial
positions used fresh processes and the same cores as D. Each campaign
also launched a marked M and L outside timing. The tables use the same
units as D.

| Order | A | B | T | M | L | N | L vs T | L vs A |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ABTNLM | 617.27 | 586.99 | 553.41 | 576.07 | 538.52 | 122.83 | −2.69% | −12.76% |
| MLNTBA | 606.97 | 588.80 | 553.57 | 579.88 | 537.08 | 124.43 | −2.98% | −11.51% |
| TABMLN | 607.92 | 592.52 | 558.86 | 574.66 | 541.43 | 121.74 | −3.12% | −10.94% |
| NLMBAT | 610.29 | 580.70 | 553.72 | 574.21 | 538.69 | 123.01 | −2.71% | −11.73% |

The median ratio within orders fell from **4.977×** in A to 4.755×
in B, 4.503× in T, 4.679× in M and **4.382×** in L. All four orders
favored the same direction for each comparison below. Compute changes
within an order before taking the median. The reference varies by row.

| Intervention | Paired median | Range of savings |
| --- | ---: | ---: |
| B vs A, group the inner pair | −3.92% | 2.53–4.91% |
| T vs B, add the parent to the group | −5.70% | 4.65–5.98% |
| T vs A, group all three with C++ | −9.03% | 8.07–10.35% |
| M vs B, specialize the public middle function | −1.69% | 1.12–3.01% |
| L vs T, specialize inside the parent | −2.85% | 2.69–3.12% |
| L vs M, change placement and translation | −6.35% | 5.78–7.38% |
| L vs A, complete experiment | **−11.62%** | 10.94–12.76% |

The larger measured effect came from placement with the original C++
bodies. Changing the group also changes the dispatch table, local
routing and the optimizer's view of the code. These comparisons cannot
assign that gain solely to avoided lookups. The direct path helped on
top of identical three-function placement in all four comparisons.
Reaching 3× in E from L still requires another 31.5% CPU reduction,
and 2× would take 54.4%. None of these comparisons updates the
five-scene performance result.

### Which calls stayed in the parent?

The two marked M runs each recorded about 63.78 million admissions
and 1.18 million refusals. The two marked L runs saw 63,752,688 and
63,752,844 admissions with 591,167 and 591,204 refusals. Their
denominators differ. Each admission reached the inner continuation,
which precedes the link restore and the last budget check.

A [separate diagnostic](../test/rust-regions/parent-exit-study.mjs)
added counters at the two taken conditional exits and the final
unconditional forward branch. It rechecked the original study and
matched the lowering and installation to its L probe. This replay
observed 590,533 refusals, then the following partition of the
63,694,706 accepted calls.

| Final decision | Count |
| --- | ---: |
| Exhausted budget | 23,863 |
| Wrong return address after restore | 0 |
| Jump directly into parent continuation | 63,670,843 |

That last branch accounts for 99.96% of admissions and 99.04% of all
attempts at the instrumented site. The synthetic redirect tests exercise
the mismatch branch even though this replay did not reach it. Keep
the check.

### Costs and presentation in E

| Arm | Median prep / install, ms | Median runtime compile, ms | Median field p99, ms | Worst field, ms | Slow fields | GPU drops | Gameplay audio uncovered, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 5,077 / 246 | 58.77 | 27.32 | 42.17 | 9 | 47 | 0 |
| B | 6,082 / 253 | 61.85 | 26.88 | 43.56 | 9 | 44 | 5.22 |
| T | 5,118 / 253 | 59.03 | 26.56 | 47.72 | 7 | 47 | 10.16 |
| M | 5,148 / 242 | 60.09 | 26.86 | 48.80 | 12 | 47 | 0 |
| L | 5,211 / 249 | 59.00 | 26.30 | 46.25 | 12 | 45 | 6.39 |

The last three columns again sum four launches. All produced 720
fresh pictures. In L the single 6.39 ms gap appeared in the fourth
order. B and T each had one gap above 1 ms as well. These events
merit separate audio tracking. The data do not resolve their cause.
The GPU wait accumulated in slow fields was 128.18 ms in L and
101.43 ms in A. This is a selected subset with different field counts.
Better p99 did not prevent a worse maximum. Warmup uncovered audio
was separate, with medians of roughly 757 ms in L and 766 ms in A.

Every arm installed 165,589 entries with 1,408 MiB startup backing.
A installed 148 modules and 140,995,653 bytes. B, T, M and L installed
149 modules, adding 363, 692, 1,320 and 1,650 bytes over A respectively.
L added 958 bytes over T. Installed code matched the module byte counts.
The runtime compile column measures the recorded gameplay compiler
work. It does not account for all Chromium background tiering.

## What native and Chromium did in E

[Replay the verified modules](../test/desktop/machine/parent-code.mjs)
from independent, unmarked CPU captures with the same recipes, source
inventories, placement and lowering as the timed arms. Retain all
three original owners even where no CPU sample names a public body.
Check the Chrome version, module and function identities and hash the
post-allocation listing. Recompile with default inlining and again
with Wasm inlining disabled. Neither diagnostic setting affects a
scored run.

The native reference contains an exact match for the four-operation
parent block ending in this indirect transfer. Only that block of
the parent's 14 had a unique separate match. Five additional blocks
overlapped parent operations. Both middle blocks matched, and one
native block joined the two leaf blocks. The figures below sum the
selected JIT64 near listings, including padding. There were no far
bytes in these matches.

| Exact coverage | Native blocks | Guest ops | Near bytes | x64 instructions | MOVBE | Calls | Sampled CPU ms / guest s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Parent call block only | 1 | 4 | 84 | 17 | 0 | 1 | 1.00 |
| Middle | 2 | 13 | 224 | 47 | 6 | 1 | 6.29 |
| Leaf | 1 | 6 | 144 | 35 | 2 | 0 | 1.54 |

Native can use byte-swapping memory instructions. The [inner call
comparison](call-region.md#what-native-and-chromium-emitted) describes
the explicit byte order conversion and access checks in Wasm. Native
near code can also delegate work to shared paths outside these blocks.
There is no exact native CPU denominator for the whole parent.

| Sample, CPU ms / guest s | Parent | Middle | Leaf | Region control | Chaining |
| --- | ---: | ---: | ---: | ---: | ---: |
| T | 8.68 | 11.60 | 7.86 | 39.49 | 36.00 |
| M | 13.93 | 17.68 | 0.17 | 47.91 | 52.40 |
| L | 20.01 | 0.09 | Unsampled | 36.64 | 38.42 |

These are estimates for whole named functions. In L the inner path
is charged to the parent. Unsampled code may still have executed.
The two control categories together cost about 100.31 ms in M and
75.06 ms in L, but T was already at 75.49 ms. These snapshots
support looking at group boundaries. They cannot explain every ms
of the separate matched measurements.

| Static parent listing | Wasm bytes | Optimized instruction bytes | Allocated instructions | Conditional branches | Indirect calls | GPR-like reads / writes | Downcount reads / writes | Stack spills / reloads |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| M, default | 2,951 | 4,616 | 569 | 55 | 14 | 29 / 17 | 9 / 10 | 10 / 58 |
| T, default | 2,951 | 18,000 | 1,994 | 198 | 54 | 63 / 37 | 21 / 24 | 22 / 178 |
| L, default | 3,905 | 20,928 | 2,489 | 279 | 48 | 74 / 52 | 24 / 30 | 37 / 245 |
| M and T, inlining off | 2,951 | 3,528 | 482 | 49 | 5 | 29 / 17 | 9 / 10 | 10 / 46 |
| L, inlining off | 3,905 | 4,600 | 662 | 79 | 5 | 32 / 23 | 9 / 11 | 15 / 79 |

Inlining had a large impact on both triple placements. The default
L parent was the largest. Its arm used the least thread CPU in the
four matched gameplay orders. The retained
middle and leaf in both T and L compiled to 9,888 and 3,784
instruction bytes respectively. Allocation moves are static counts,
and GPR classification uses offsets without establishing the base.
No per-path spill counts, actual stack frame sizes, instruction-cache
effects or gameplay tier residency follow from these listings.

With inlining disabled, the L parent has an additional sequence of
stores to PC, NPC, LR, CTR and downcount before deciding how to return.
Both the budget exit and return mismatch reach a frame flush. The
expected continuation uses a newly written GPR and does not require
those three frame fields in memory. There were two copies of this
publication sequence in the default L listing. That observation
motivated a narrower experiment with exactly three stores.

## Deferring the final frame stores

The [alternative Rust export](wasm-emitter/src/parent_region.rs)
`parent_frame_v1` leaves PC, NPC and downcount in the same three
Wasm locals the original forward edge would use. Keep the exact
guest stores, guards, exits, cycle charges, register publication and
return-address checks. Both public exits publish the three locals.
The normal state synchronization before a system helper also does so.

R uses this version. Its binder first emits L and checks that R differs
by only the two seven-byte PC stores and one eight-byte downcount store.
This extra translation is part of R's preparation cost. Both calls
use the same source and frame. The [comparison](../test/rust-regions/call-study.mjs)
requires both the diagnostic and timed installations to shrink by
22 bytes relative to their respective L arms, with identical grouping.
The full difference includes 22 fewer bytes in the queue. The original
emitter interfaces remained available.

The expanded differential test made 766 stepped comparisons, six
invalidation checks, 38 checks at the admission boundary and eight
publication checks with FPRF off. Both inlined variants also exercise
a privileged operation immediately after return. Check the projected
guest state twice, first at the budget branch and again immediately
before the original system helper. The three deferred values must be
absent from memory at the first stop and current by the second.
Check the actual trap and saved faulting PC too, including a budget
that stops just before the trap. All six browser arms reject all
three fixtures with FPRF on. The [Rust tests](wasm-emitter/src/parent_region_tests.rs)
also compare the byte sequences with different source lengths, branch
depths and leaf conditions.

### Matched frame comparison

Four new orders used T as the fixed three-owner C++ control. Q and U
ran the original and deferred probes separately before each campaign.
All three timing arms used 149 modules, the same 165,589 public
entries, and 1,408 MiB startup backing. The first attempt at the second
campaign stopped during the second native process. A profile line
parsed after 29,591 ms, but the process failed to exit and was killed
at 90,131 ms after 358 affinity samples. The cause is unknown. We
retained the attempt separately, excluded it in full and restarted
both orders with fresh probes. No timed cell was salvaged.

| Order | T | L | R | N | L vs T | R vs T | R vs L |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| TLNR | 559.28 | 537.06 | 538.58 | 119.94 | −3.97% | −3.70% | +0.28% |
| RNLT | 549.33 | 550.67 | 537.56 | 118.92 | +0.24% | −2.14% | −2.38% |
| LRTN | 560.32 | 542.10 | 543.29 | 122.85 | −3.25% | −3.04% | +0.22% |
| NTRL | 558.17 | 539.49 | 539.84 | 121.11 | −3.35% | −3.28% | +0.07% |

The median paired CPU change for R against L was **+0.14%**.
The only large win came in the one order where L also lost to T.
The paired medians against T were −3.30% for L and −3.16% for R.
Median ratios were 4.614× for T, 4.466× for L and 4.474× for R.
Native costs varied across campaigns. Use each order's own native
reference. The earlier four L vs T wins became seven wins in eight
orders across both studies. Keep L as the reference for future work.
The sign and size of the R difference do not support a speed claim.

The independent Chromium replays confirm the compiler did remove the
stores. With inlining off, L and R had the same 226 basic blocks, 15
spills and 79 reloads. R reduced allocated instructions from 662 to 659,
downcount stores from 11 to 10 and instruction bytes from 4,600 to
4,584. Default inlining gave R 20,688 instruction bytes versus 20,928
in L, 2,469 allocated instructions versus 2,489 and 28 downcount writes
versus 30. The extra differences included one fewer indirect call and
two fewer reloads. The result cautions against multiplying a saved
store count by an assumed per-store cost.

| Arm | Median prep / install, ms | Median runtime compile, ms | Median field p99, ms | Worst field, ms | Slow fields | GPU drops | Gameplay audio uncovered, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| T | 5,082 / 256 | 61.07 | 26.46 | 43.00 | 11 | 43 | 0 |
| L | 5,153 / 245 | 58.58 | 26.41 | 46.89 | 9 | 54 | 10.74 |
| R | 5,719 / 243 | 60.84 | 26.37 | 42.28 | 10 | 56 | 0 |

Each browser launch produced 720 fresh pictures. The last three
columns sum the four accepted launches per arm. L had one OpenAL
schedule gap in each reverse order, 5.30 and 5.44 ms. Together with
the 6.39 ms observation in the earlier study this gives three gaps
above 1 ms in eight L launches, all in reverse orders. The scored
summaries cannot locate a gap within a specific field.

### Separate OpenAL diagnostic

[Replay the browser arms](../test/rust-regions/parent-audio.mjs)
in both frame schedules, retaining the same installed code and inputs.
Reconcile the [field trace and buffer schedule](../test/rust-regions/gap-context.mjs)
after capture. Keep these 12 additional runs out of the CPU scores.
The original L had no uncovered gameplay time in four new runs.
The C++ T had a 0.58 ms hole in one run. R had a single 5.30 ms gap
at about 2.28 s, with zero lead when scheduling resumed.

In the neighborhood of that gap, the longest field lasted 49.75 ms
and consumed 14.45 ms of emulation-thread CPU. The bracketing clock
samples were 100.64 ms apart and the window also includes 50 ms
of prior fields. One cannot assign the gap to that particular field.
Another L run reached a 47.55 ms maximum with no gap. These are
observations of scheduled Web Audio buffers. They cannot identify
device-side glitches, prove a compiler regression or exclude one.
Correlate queue depth, GPU waits and host scheduling before promoting
any variant.

## What to pursue next

The highest priority is to find other predictable paths that cross
expensive dispatch boundaries and preserve register values through
the return. Require independent target counts, observed return behavior
and sampled CPU on each side. Joint ownership can benefit an existing
C++ translation. Test that control before extending the direct compiler.
In D a nested frame changes the correct way to return. In E a new
entry into the continuation must also handle its other predecessors.
The direct path can forward the one GPR read there only if the other
predecessors still load the original state.

### Memory helper attribution

An [opt-in breakdown](../test/guest-cpu.mjs) in the original browser
CPU capture associates a memory leaf with the first visible helper on
its contiguous core stack. [Reconcile](../test/desktop/machine/memory-costs.mjs)
per-period samples and CPU weight against the full original memory
category. All columns below are percentages of total thread CPU from
one profile per scene. The region column sums region control and
chaining. The memory total includes the other memory columns and the
remaining unclassified and read paths.

| Scene | Region | All memory helpers | FIFO update | WriteU8 | WriteU16 | WriteU32 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 10.07 | 4.89 | 1.31 | 0.95 | 0.28 | 1.88 |
| B | 8.82 | 8.93 | 3.38 | 1.92 | 0.07 | 2.82 |
| C | 7.61 | 12.61 | 4.78 | 3.40 | 0.29 | 3.41 |
| D | 15.15 | 6.80 | 2.21 | 1.80 | 0.15 | 2.15 |
| E | 19.60 | 4.28 | 1.09 | 1.15 | 0.29 | 1.46 |

Integer writes count samples in the matching import and its generic
write, hardware write or memory-check leaves. The separate FIFO column
counts only the gather update itself. WriteU8 and WriteU32 together
accounted for a median **3.95%** across scenes and 6.80% in C, before
rounding. This is time in a broad class of operations. Stack samples
cannot tell whether the address was RAM, FIFO, MMIO or an exception,
or how much work could safely be avoided.

The [integer FIFO study](gather-store.md) follows up with measured
pointer changes around the existing imports, grouped by width, page
crossing and burst behavior. It keeps the full path for every possible
flush or uncertain access.

## Reproduce locally

Use the [machine setup](machine-code.md#reproduce-locally) for the
native profile directory `$n`, the pinned player, the authorized private
fixtures `$INPUTS` and the Linux GPU. Use the [call setup](call-region.md#reproduce-locally)
for the inner two-owner `$recipe`. Unset `BENCH_CALL_RECIPE` before
starting. Keep the original player and all raw profiles and recipes
local. Use fresh, ignored output directories. Keep builds and all
other hardware work outside timing windows. These ranks describe the
reported profiles, and must be checked on new captures.

```sh
set -e
umask 077
DOLPHIN_CHAIN_STUB=1 npm run test:compiler-analysis
npm run test:compiler-oracle
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_LINUX_GPU=1
m=test/desktop/machine
b=test-results/transfer-first
s=test-results/transfer-repeat
for scene in A B C D E
do
  node "$m/record.mjs" browser transfer-first "$INPUTS" 8-11 "$scene"
  node "$m/record.mjs" transfer transfer-first "$INPUTS" 8-11 "$scene"
  node "$m/transfers.mjs" "$b" "$b" "$scene"
done
node "$m/memory-costs.mjs" "$b"
for scene in D E
do
  node "$m/record.mjs" transfer transfer-repeat "$INPUTS" 8-11 "$scene"
done
node "$m/record.mjs" transfer transfer-third "$INPUTS" 8-11 E
d=test-results/leaf-recipe.json
e=test-results/parent-recipe.json
node "$m/leaf-recipe.mjs" "$b" "$b" "$s" D 1 "$d"
node "$m/parent-recipe.mjs" "$b" "$s" test-results/transfer-third E 2 "$recipe" "$e"
study=test/rust-regions/call-study.mjs
for plan in leaf leafRepeat parent parentRepeat frame frameRepeat
do
  selection=$e
  case "$plan" in leaf*) selection=$d ;; esac
  out=test-results/study-$plan
  node "$study" run "$out" "$INPUTS" 8-11 "$selection" "$plan"
  node "$study" check "$out"
done
exits=test/rust-regions/parent-exit-study.mjs
node "$exits" run test-results/study-parent test-results/parent-exits.json "$INPUTS"
node "$exits" check test-results/study-parent test-results/parent-exits.json
export BENCH_CALL_RECIPE="$PWD/$e"
for plan in parent frame
do
  extra=parentLive
  if [ "$plan" = frame ]; then extra=parentFrame; fi
  for host in parentTriple parentInline "$extra"
  do
    node "$m/record.mjs" "$host" "$plan-profiles" "$INPUTS" 8-11 E
  done
  profiles=test-results/$plan-profiles
  out=test-results/study-$plan
  node "$m/parent-code.mjs" "$n" "$profiles" "$out" test-results/$plan-default
  node "$m/parent-code.mjs" "$n" "$profiles" "$out" test-results/$plan-no-inline --no-inline
done
unset BENCH_CALL_RECIPE
for plan in frame frameRepeat
do
  audio=test/rust-regions/parent-audio.mjs
  out=test-results/study-$plan
  node "$audio" run "$out" "$out-audio.json" "$INPUTS"
  node "$audio" check "$out" "$out-audio.json"
done
```

The [ledger checks](../test/rust-regions/call-study.mjs) require
matching settings, sources, placements and compiled receipts. They
compare installed growth after both members arrive, in either order.
The checks separate counter runs from scored replay and normalize
CPU by guest duration. Timings use ordinary browser settings.
Private measurement files are deliberately absent from this repository.
