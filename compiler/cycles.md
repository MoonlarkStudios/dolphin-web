# Two-block cycles in the original Wasm

**Question.** How much CPU can we save by bypassing a region's dispatcher
on a short cycle while keeping all memory operations and guest state
publication intact? The [loop census](live-regions.md) identified many
possible backward transfers in scene C. Block starts and static successor
pairs do not tell us which backward branches actually executed.

This experiment rewrites original C++ fragments. The research worker
exports [cycle_v1](region-worker/src/exports.rs) only with the research
feature. No direct PowerPC translation, compiler policy, placement, RAM
guard or register allocation changes are part of this treatment. The
[combined backend](native-paths.md#repeated-five-scene-comparison)
already rewrites some forward transfers. Applying this recognizer after
those rewrites can miss the target in C. Running it before them would
also change which passes recognize the frame. Neither ordering is a
qualified composition.

## Selection and control flow

In historical probes of multi-entry functions containing memory
operations, sum the smaller of the two start counts for each pair with
reciprocal successors. For adjacent blocks that sum in C was about
0.31 million. With one intervening block it was about 107 million.
Earlier blocks in the same function can target either of the first two
labels directly. A new loop must preserve these alternate entry points.
These counts motivated the two supported shapes. They are neither
measurements of completed cycles nor a CPU fraction.

The [rewriter](region-lowering/src/cycle.rs) selects disjoint pairs
in body order. A must test a direct successor B and a constant arm of
B must return to A. A single intervening block M can have an opaque
body. The edit retains each original entry label. It uses one new i32
to distinguish entries by label, including paths where PC would be
stale. It resets the selector before executing any guest code.

1. For adjacent bodies, enter A with selector one and B with zero.
   With M between them, map A, M and B to one, two and zero. Recreate
   the interior labels inside the loop. Retarget only branches crossing
   the added loop, accounting for nested labels. Refuse a table inside
   the span or a label whose encoding cannot be adjusted in place.
2. Keep the original writes, helper checks, budget subtraction, forward
   transfers and reset of the return flag. Before redispatch from B,
   compare the actual PC with A and repeat A's FP admission condition.
   A match sets the selector to one and repeats the loop. A miss leaves
   zero and takes the original dispatch branch.
3. Validate relocation sites before publishing offsets. Preserve
   duplicate hints. Check the final instruction stream and the worker
   size limit. Adjacent pairs add 28–36 bytes. Spaced pairs add 43–51.
   The [host](../test/rust-regions/lower.js) checks gate and latch
   shapes, relocation shifts, branch locations and aggregate growth.
   Structural checks cannot establish guest semantics by themselves.

## Checks and measurement

The [interpreter comparison](../test/rust-regions/cycle-oracle.mjs)
compares original, unmarked and counted output with single stepping.
Each floating-point result flag setting passed 59 cases with 67 taken
backedges and nine helper calls. Two pairs in one function use separate
counters in the test. Cases include each entry, exact budget expiry,
a middle indirect exit, a privilege exception, a memory update, disabled
FP, a fault after a successful trip and rejected shapes. The ordinary
region worker rebuilt byte for byte against the prior control.

```sh
npm run check:compiler
node test/compiler-oracle.mjs
DOLPHIN_CYCLE=1 node test/rust-regions/analysis-oracle.mjs --cycle
DOLPHIN_MACHINE_CHROME=1 npm test
```

Use the [private Linux fixtures](live-regions.md#validation-and-replay)
and [workload observer](../test/qualification/hardware/README.md) on a
separate physical core. Keep the results private. The counted launch
increments a counter only at each taken B to A branch. It is excluded
from both timing orders. The comparison requires the compiler identity,
the browser adapter digest and matching plan and guest evidence.

```sh
set -eo pipefail
umask 077
game=test/rust-regions/gameplay.mjs
out=test-results/cycle-1
DOLPHIN_LINUX_GPU=1 node "$game" run "$out" "$INPUTS" 8-11 cycle >"$out-summary.json" &
runner=$!
taskset -c 0 node test/qualification/hardware/workload.mjs "$runner" 8-11 >"$out-load.json" &
observer=$!
status=0
wait "$runner" || status=$?
wait "$observer" || status=1
test "$status" -eq 0
node "$game" check "$out" | cmp - "$out-summary.json"
node "$game" score "$out" >"$out-score.json"
```

Require repeatable savings in both orders beyond movement of the C++
control before investing in integration. Assess preparation, installed
size, field tails, scheduled audio and fresh pictures alongside CPU.
An isolated change on the original backend cannot be subtracted from
the cumulative native ratio or establish playback quality in ROMD.

## Matched result, December 22, 2026

**Retire the dispatcher-only rewrite from consideration for release.**
It used more emulation-thread CPU per guest second in seven of ten
comparisons. No scene saved CPU in both orders. In the busiest scene,
C, the two changes were smaller than the movement in C++ itself.

The first attempt stopped at launch 29. Native Dolphin in B reported
a parseable profile after 29,592 ms but failed to exit. The runner
terminated it after 90,492 ms with 358 affinity samples. We retained
the interrupted run privately and excluded it in full. The cause of
the exit failure is unresolved.

A fresh 35-launch campaign completed using cores 8–11. The independent
check reproduced the summary byte for byte. All 25 browser launches
reported the same adapter digest. Each scene had one counted launch,
then two timing orders with fresh native and unmodified C++ controls.
The ratios average the two orders within a scene. The CPU changes are
relative to C++ in each order. The final column compares the second
C++ measurement with the first.

| Scene | Pairs | Taken backedges | C++ / native | Rewrite / native | First | Reverse | C++ change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 715 | 23,679,027 | 4.143× | 4.215× | +2.835% | +0.690% | +0.508% |
| B | 660 | 13,069,065 | 3.463× | 3.489× | +1.606% | −0.098% | +0.783% |
| C | 776 | 105,491,332 | 3.114× | 3.116× | +0.680% | −0.509% | +1.027% |
| D | 1,011 | 12,834,106 | 4.366× | 4.401× | +1.933% | −0.355% | −2.478% |
| E | 473 | 59,276,105 | 4.966× | 5.032× | +1.054% | +1.625% | +0.010% |

The five counted launches recorded 214,349,635 taken backedges.
The median paired CPU change was +0.872%. Averaging the two changes
per scene first gave +0.789% across scenes. The median native multiple
rose from 4.143× to 4.215×. This isolated experiment leaves the
[3.757× cumulative measurement](native-paths.md#repeated-five-scene-comparison)
unchanged.

Preparation took longer in every pair, with a median increase of 542 ms.
Installed size rose by a median 32,055 bytes. Median startup backing
size change was zero. This does not measure peak or retained browser
memory. Both arms reached at least 99.92% of real time. Fresh picture
counts matched. Median paired changes were −0.115 ms in field P99,
−0.5 slow fields and two more dropped presentations. Neither arm had
uncovered scheduled gameplay audio. Warmup uncovered time increased
by a median 5.625 ms. These samples do not measure speaker output.

The separate workload observer recorded 1,801 intervals, including
1,372 active and 429 transition intervals. During active intervals
residual CPU averaged 4.47%, sibling activity 0.04% and other cores
0.62%. Residual activity peaked at 57.43% with a three-interval
sustained value of 9.57%. There were 40 active accounting overruns
and 16 instances of process churn. Treat sub-percent effects cautiously.

This experiment retains the state traffic and adds an entry selector
and backedge comparison. The net result cannot separate the original
dispatcher cost from these new instructions or Chromium's code layout.
Do not broaden the pattern on visit counts alone. A follow-up should
first identify CPU-heavy paths with removable state publication and
reconstruction. Compare a local loop carrying those values against
the same loop with the original transfers, including helper and fault
exits. Keep the unmodified C++ and combined compiler controls.
