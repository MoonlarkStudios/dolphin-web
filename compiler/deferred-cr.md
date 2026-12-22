# Deferring a condition register store

The native JIT can keep intermediate comparison results out of guest
state. A fused compare and branch in the browser can still calculate a
64-bit condition register (CR) value, repair its SO bit, encode equality
and publish it before testing the same operands again. When the next
block immediately replaces that field, the in-budget direct edge can
skip all of that work.

This is an opt-in rewrite of the C++ output in the research worker.
It leaves the PowerPC translation, entry set, placement and memory
operations with the original compiler. It tests one source of state
synchronization cost in isolation. It does not test adding a sixth pass
to the cumulative backend.

## Proof and exits

1. [Match the store and predicate](region-lowering/src/expression/deferred.rs)
   in the pinned fragment. Require a top-level signed or unsigned
   comparison and a fused branch using the same operands. Preserve the
   original predicate, including its polarity. Reject ambiguous targets.
2. Prove that a later direct destination overwrites that exact field
   and the temporary i64. Before the overwrite, accept only a narrow
   prefix of GPR loads and local operations. Reject earlier observers,
   calls, FP gates, branches, other memory operations and relocations in
   the proof. Protect the overwrite from a later edit in the same pass.
   Other predecessors and public entries still use that destination.
3. [Emit the two constant destinations and select](region-lowering/src/edge/deferred.rs).
   Preserve dirty register publication and PC updates. Subtract cycles
   once with the original wrapping arithmetic. Only a positive signed
   remaining budget **and** the proven target permit the shortcut.
4. Every miss, including exact budget expiry at that target, executes
   the original full store before taking the budget exit, the other
   direct edge or normal dispatch. Earlier helper and exceptional exits
   are unchanged. The operands stay live until the store.

Each edit removes five Wasm bytes. Its budget hint moves forward by the
encoded target constant's length relative to the preceding edits.
The [host check](../test/rust-regions/relocations.js) validates the
hint, PC, branch label and each probe location. The worker stages
offset updates and rejects an inconsistent fragment as a unit.

## Validation and reproduction

Use the [linked interpreter and private scene fixtures](live-regions.md#validation-and-replay).
The ordinary worker has no deferred export. The [comparison](../test/rust-regions/deferred-oracle.mjs)
exercised 417 cases in each floating-point result flag mode, with 25
changed fragments, three refusals and 61 observed shortcuts per mode.
Cases include register and immediate forms, signed limits, equality,
XER.SO, both branch directions, raw lazy CR bits, dirty GPRs, alternate
entry, an observer before the overwrite, a different CR field and
cycle budgets on both sides of expiry.

```sh
npm run check:compiler
node test/compiler-oracle.mjs
DOLPHIN_DEFERRED_CR=1 node test/rust-regions/analysis-oracle.mjs --deferred
```

Reserve four physical cores, their siblings and the GPU before running
the Linux comparison. Use a new private output directory. Each scene
starts with a separate counted launch and then uses both orderings of
native, unmodified C++ and the unmarked rewrite. Only the unmarked runs
enter the score. Counted launches instrument every accepted branch.

```sh
set -eo pipefail
umask 077
game=test/rust-regions/gameplay.mjs
out=test-results/deferred-cr
DOLPHIN_LINUX_GPU=1 node "$game" run "$out" "$INPUTS" 8-11 deferred >"$out-summary.json"
node "$game" check "$out" | cmp - "$out-summary.json"
node "$game" score "$out" >"$out-score.json"
```

Use the within-order change in emulation-thread CPU milliseconds per
guest second. Average each scene's two native ratios before taking
the median across scenes. Require replicated improvement across orders
and acceptable playback before proposing a cumulative comparison.
Bypass counts alone cannot establish saved CPU time.

## First campaign

All 35 launches passed the replay checks. In the following table the
first three columns describe the changed translation set. The last
column counts taken shortcuts on separate instrumented launches.

| Scene | Fragments | Changed | Static edits | Observed shortcuts |
| --- | ---: | ---: | ---: | ---: |
| A | 17,436 | 2,021 | 3,943 | 12,645,536 |
| B | 24,303 | 2,860 | 5,966 | 11,748,165 |
| C | 12,661 | 1,406 | 2,483 | 5,793,828 |
| D | 20,431 | 2,704 | 4,807 | 70,521,669 |
| E | 17,328 | 2,160 | 4,455 | 81,646,364 |

**Exclude the campaign from performance decisions.** On December 21
other host builds overlapped the first pass. During B the C++ and Rust
arms ran at 96.5% and 91.9% of real time. The candidate used 28.52%
more CPU per guest second in that order and 3.24% more in the reverse
order. Neither value can isolate the effect of the rewrite. Retain the
full comparison privately. Do not drop just the slower rows or combine
them with fresh controls.

Repeat with the [Linux workload observer](../test/qualification/hardware/README.md)
on a separate physical core. Check the complete order, residual CPU
activity, SMT siblings and other cores. A reservation only coordinates
cooperating tools. During the repeat, read the presenter's existing
adapter record after the timed window and compare its digest between
browser launches. The test server adds the same reader to each arm.
It never requests an additional device or runs a per-frame observer.

## Five-scene repeat, December 22 UTC

**Keep this rewrite out of the release.** A new 35-launch run
completed with both orders, separate counted visits and fresh native
and unmodified C++ controls. The independent replay check reproduced
the summary byte for byte. All 25 browser launches reported the same
adapter digest. The first campaign contributes no rows.

CPU changes compare the rewrite with C++ within each order. Negative
values mean less emulation-thread CPU per guest second. The final
column compares the second C++ run with the first.

| Scene | Counted shortcuts | C++ / native | Rewrite / native | First | Reverse | C++ change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 12,655,354 | 4.285× | 4.205× | −3.592% | −0.150% | −3.605% |
| B | 11,716,175 | 3.463× | 3.473× | +0.782% | −0.178% | +1.278% |
| C | 5,799,300 | 3.141× | 3.143× | −0.475% | +0.591% | +0.597% |
| D | 70,652,023 | 4.388× | 4.354× | −0.818% | −0.724% | −0.134% |
| E | 81,579,010 | 5.014× | 5.029× | +1.424% | −0.764% | +1.050% |

The ten within-order changes had a median of −0.327%. Averaging
the two changes per scene first gave a median of +0.058% across
the five scenes. The native-ratio median fell from 4.285× to 4.205×.
Both medians came from A, where the change in the control was as
large as the apparent first-order benefit. B, C and E changed sign.
D merits a future check if other work already touches these edges.
The number of shortcuts alone predicted neither magnitude nor sign.

Median preparation increased by 959 ms while installed size fell by
22,331 bytes. P99 field time rose by a median 0.09 ms. Fresh picture
counts matched. The largest uncovered gameplay audio interval total
per visit was 1.31 ms for the rewrite and zero for C++. Keep startup
and warmup intervals separate. These developer replays cannot establish
the quality of a deployed ROMD player.

The observer ran on core 0 while the measurements used cores 8–11.
It recorded 1,812 intervals including 1,379 active intervals and 433
transitions. Across active intervals, residual CPU averaged 4.40%,
SMT siblings 0.10% and other cores 0.85%. Active residual peaked
at 57.68% with a three-interval sustained value of 9.30%. There were
44 accounting overruns and 12 instances of process churn. No other
builds or tests were scheduled during the repeat. Attribution is
approximate and does not establish exclusive GPU or CPU access.
Avoid interpreting sub-percent differences as a confirmed gain.

This control omits the [combined compiler optimizations](native-paths.md#repeated-five-scene-comparison).
Do not combine its ratios with the repeated 3.757× result or infer
the effect of enabling this pass alongside direct compilation.
