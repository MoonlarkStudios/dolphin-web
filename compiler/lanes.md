# Combining identical floating-point register stores

This experiment changes how the Rust worker publishes a computed
floating-point result. It leaves PowerPC translation and the ROMD player
package unchanged. It tests whether one wider state write saves enough
emulation-thread CPU to justify the extra preparation work.

## Where this occurs

The [screen](../test/desktop/machine/lane-screen.mjs) decodes the
retained, installed Wasm from the weighted five-pass comparison. A pair
uses the state pointer, one f64 local and the two adjacent halves of
one floating-point register. Count the entire sampled function once
when it contains a match. The denominator includes all thread samples,
including those outside retained Wasm. The ten largest matching owners
are ranked by sampled CPU. Both arms of a conditional can contribute
static sites even if only one arm executes.

| Scene | Sampled functions with pairs | Static pairs | Thread CPU in matching functions | Top ten |
| --- | ---: | ---: | ---: | ---: |
| A | 390 | 19,842 | 39.84% | 11.53% |
| B | 223 | 10,943 | 28.54% | 12.22% |
| C | 277 | 10,902 | 24.80% | 8.17% |
| D | 404 | 16,430 | 21.71% | 3.82% |
| E | 330 | 14,878 | 25.43% | 7.30% |

In independent repeat captures D and E measured 22.31% and 25.75%.
This describes the possible reach of the transform. Only a fraction of
that work is register publication. The live pass also excludes the
entire owner of the directly compiled paired-single entry.

## Semantics

The [research pass](region-lowering/src/lanes.rs) recognizes the pinned
dispatch frame and walks complete instructions. It accepts two consecutive
`f64.store` operations from the same local at offsets `160 + 16*r` and
`168 + 16*r` for registers 0 through 31. It rejects reassigned state
pointers, overlapping relocations, alternate encodings and intervening
operations. It copies the f64 bits with `f64x2.splat` and emits
`v128.store` with the original eight-byte alignment hint. Each pair
saves five Wasm bytes. It introduces no rounding, arithmetic, guest RAM
access or new branch.

The CPU must own the full, writable register array throughout execution.
No caller may observe intermediate state. The new store provides no
atomicity guarantee. The host checks the layout, compares each replacement
and all untouched bytes, verifies relocated offsets and assembles the
result through the original module validator. This is an opt-in
research export. It has no dependency on private guest addresses.

The [linked comparison](../test/rust-regions/lane-oracle.mjs) exercises
31 cases and 316 comparisons in each floating-point flag mode. It
compares both lanes as integer words, neighboring registers, PC, NPC,
downcount, faults and memory against the interpreter. Cases cover signed
zero, NaN payloads, subnormals, aliasing, helper exits, disabled FP,
partial execution and alternate entry. Double-only results and distinct
paired values must bypass the transform. The tests also exercise the
live counter order and independent markers inserted after both passes.

## Comparison

All four browser arms start from weighted placement, the frozen five-pass
worker, one public direct paired-single body and the guarded FIFO helper.
Use a single matched native run in each order. Keep the earlier
[word reversal experiment](endian.md) available separately.

| Arm | Combined FPR stores | Both word reversal templates |
| --- | --- | --- |
| A | Off | Off |
| B | On | Off |
| C | Off | On |
| D | On | On |

B against A measures the cost of the new pass on the cumulative control.
D against C measures the same change after accounting for the earlier
SIMD optimization. The FPR pass runs first, before the reversal pass
extends the local declaration. The [evidence checks](../test/rust-regions/endian-evidence.mjs)
require both individual arms to match the corresponding edit counts
in the combined arm.

P counts direct execution and fallback in A. H also counts the first
fused store and first reversal of either kind in each eligible body in D.
These counters establish execution during the measured guest window.
They cannot determine total dynamic operations or isolate CPU. All
scored visits reject execution counters.

## Matched results, December 22

One clean campaign completed ten diagnostic visits, 40 uninstrumented
browser visits and ten native runs. Each scene ran in two reversed
orders, with 1,440 fields per visit. The independent ledger replay
reproduced the report byte for byte. A preliminary diagnostic stopped
when I added an oracle test during the run. Only its control was
accepted before the build fingerprint changed. A separate replay of
the combined probe passed. Neither preliminary visit contributed to
the new campaign.

Compute thread CPU per guest second, then ratios within each order.
Average both orders per scene before taking the five-scene median.
Positive changes mean more CPU. The first two numeric columns are
static fusion counts and visits to the first marked fusion per owner.

| Scene | Fused pairs | Visits (millions) | A / native | B / native | C / native | D / native | B vs A | D vs C |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 24,872 | 19.24 | 3.854× | 3.965× | 3.903× | 3.858× | +2.85% | −1.12% |
| B | 56,849 | 7.21 | 3.168× | 3.206× | 3.117× | 3.141× | +1.22% | +0.78% |
| C | 22,924 | 17.03 | 2.825× | 2.827× | 2.769× | 2.781× | +0.06% | +0.43% |
| D | 46,783 | 30.44 | 3.832× | 3.909× | 3.736× | 3.771× | +2.00% | +0.95% |
| E | 39,220 | 30.67 | 4.246× | 4.288× | 4.200× | 4.236× | +0.98% | +0.85% |
| Median | | | 3.832× | 3.909× | 3.736× | 3.771× | +1.22% | +0.78% |

Each fusion comparison lost nine of ten pairs. For D against C,
scene A changed by +0.36% and −2.59%. For B against A, scene C changed
by −0.42% and +0.53%. The two control measurements in each scene
differed by 0.39–0.72% of their mean. The combined arm saved 0.83%
against A, but C alone saved 1.60%. The median ratio-of-ratios
interaction was −0.43%. These results do not establish significance
or predict the effect on other browsers.

| Median paired cost change | B vs A | D vs C |
| --- | ---: | ---: |
| Installed Wasm bytes | −196,455 | −196,451 |
| Preparation | +561 ms | +776.5 ms |
| Installation | +1.09 ms | −0.97 ms |
| Runtime compilation | −0.25 ms | −0.08 ms |
| Sampled renderer RSS | −1.13 MiB | +5.58 MiB |
| Field P99 | −0.10 ms | −0.06 ms |

Preparation includes the extra worker transfer, traversal and host
validation. All browser arms sustained over 99.9% of guest real time.
Fresh pictures matched across arms. In A/B/C/D order, counts of
fields over 33.367 ms were 17/12/18/16 and presentation drop counters
totaled 92/80/89/88. In the first order of scene E, C had one 5.30 ms
gap in scheduled gameplay audio. The reverse order had none. In
scene B, D had 0.65 ms uncovered in the second order. All other scored
gameplay windows had full scheduled coverage. Warmup gaps remained in
every arm. These measures cannot establish speaker or display quality.

Across 3,336 active intervals the separate observer reported 3.62%
residual CPU, 0.04% SMT sibling use, 309 accounting overruns and 15
instances of process churn. Brief interference remains possible.

## Chromium instruction selection

In each retained five-pass capture, select the highest CPU-ranked
eligible function among the first 100, excluding the direct owner.
Make a separate diagnostic module with just that body and its branch
hints updated. Verify an unchanged round trip first. Compile both
copies in fresh Chromium processes with inlining disabled. The
reported byte sizes are for the complete optimized function. The
operation and spill counts come from TurboFan after register allocation.

| Scene | CPU rank | Pairs | Instruction bytes before | After | Operations in either | Spills / reloads in either |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2 | 32 | 23,816 | 23,624 | 3,179 | 117 / 517 |
| B | 4 | 8 | 41,920 | 41,872 | 5,760 | 142 / 627 |
| C | 4 | 5 | 9,620 | 9,592 | 1,174 | 21 / 147 |
| D | 8 | 23 | 9,080 | 8,944 | 1,237 | 14 / 117 |
| E | 3 | 4 | 92,984 | 92,960 | 11,164 | 135 / 2,275 |

For 72 pairs, Chromium removed 144 scalar `X64Movsd` operations and
added 72 `X64FSplat` and 72 `X64Movdqu` operations. A second eager
compilation reproduced the counts and sizes. The wider store needs
an extra broadcast. This explains why fewer stores need not reduce
instruction count. These isolated compilations do not identify the
cause of the gameplay slowdown or prove which tier ran during play.

**Decision.** Retire store fusion from the cumulative candidate.
Keep the opt-in control for reproducing the regression. Prefer
eliminating publications entirely across proven register lifetimes.
Require a reduction in actual allocated work before expanding this
approach. The fastest arm in this comparison, C, still needs 19.7%
less CPU to reach 3×. Its scene E audio gap and earlier pacing
findings remain open. The production pin and C++ control are unchanged.

## Reproduction

Use the [same private prerequisites](endian.md#reproduce) with the
original frozen placement worker. Keep diagnostic files and profiles
private. Complete all source changes before launching. The study
checks every test and script module in its build digest before and
after each visit, including the separate interpreter oracle.

The campaign used placement worker SHA-256
`5ded86e9d28b17bcd49999ac065eb1691a402315aa8b9039a0118acdb08551c6`
and research worker
`ebbb8722ce69cd7f6dc89e54712c27d5ae8c540df53a1814db646bd0ef39e261`.
The compile-only comparison was added after the timed study.

```sh
umask 077
npm run check:compiler
node test/compiler-oracle.mjs
export DOLPHIN_PLACEMENT_WORKER="$worker" DOLPHIN_LINUX_GPU=1
DOLPHIN_LANES=1 DOLPHIN_ENDIAN=1 DOLPHIN_CYCLE=1 DOLPHIN_GATHER_STORE=1 \
  DOLPHIN_DEFERRED_CR=1 node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
node test/desktop/machine/lane-screen.mjs "$cumulative"
runner=test/rust-regions/gather-study.mjs
node "$runner" lanes run "$out" "$reference" "$cumulative" "$INPUTS" DBCEA >"$out-summary.json"
node "$runner" lanes check "$out" "$reference" "$cumulative" >"$out-check.json"
cmp "$out-summary.json" "$out-check.json"
node test/desktop/machine/lane-screen.mjs --code "$reference" "$cumulative" "$diagnostics"
```
