# Does Rust grouping compose with the five-pass optimizer?

The [grouping study](placement.md) changed which whole functions share
a Wasm module. The [batch optimizer](live-regions.md) changes the code
inside a function. Each intervention can alter what Chromium inlines or
spills. A gain measured against unmodified C++ may disappear when the other
optimization is active. Measure them together before extending the backend.

## Matched design

| Arm | Module grouping | Translation and lowering |
| --- | --- | --- |
| A | Original | C++ |
| B | Profile-directed Rust | C++ |
| C | Original | C++ followed by the Rust batch |
| D | Profile-directed Rust | C++ followed by the Rust batch |
| N | Native Dolphin | Native JIT reference for this order |

All browser arms run the same planner against a fixed training profile.
A and C keep the original groups. B and D apply the proposal before
translation. Once Dolphin has claimed the public entries, C and D run
`BatchPipeline` on exactly the surviving fragments before assembly. Keep
the order of the five passes fixed (guards, registers, branches, repeat,
tables). Guest translation remains in C++ throughout this study. Direct
Rust PowerPC compilation is a separate experiment.

The [runner](../test/rust-regions/placement-study.mjs) assigns the five
scenes A, E, B, C, D the opening orders ABNCD, BCADN, CDBNA, DNCAB,
NADBC respectively. Reverse each order on its second pass. Across the
whole square each arm occupies every launch position twice and each
ordered neighbor pair occurs twice. This balances order across scenes.
It still gives only two observations per arm in any one scene.

The [scorer](../test/rust-regions/placement-factorial.mjs) uses host
emulation-thread milliseconds per guest second. Normalize to N within
each order, average the two ratios in each scene, then take the median
of five scene means. Compute paired changes the same way, before
aggregation. Negative CPU changes favor the first named arm.

* D/A estimates the cumulative effect.
* B/A and D/C measure grouping with each code generator setting.
* C/A and D/B measure the batch with each grouping.
* `100 × ((D/C)/(B/A) − 1)` estimates interaction relative to independent
  multiplicative effects. The additive interaction is `(D − C) − (B − A)`
  in CPU milliseconds per guest second. A negative value means the
  combination saved more than that model predicted. Neither measure
  identifies the browser machinery responsible for a difference.

## Reproduction and correctness

Use [the placement prerequisites and training steps](placement.md#intervention)
with the linked browser and native artifacts. Use the same profiles
for every arm. Keep the browser uninstrumented during the measured
guest window, with no other experiments or builds on the machine.
Use fresh private directories for new builds. The final command replays
preparation separately and contributes no timings.

```sh
umask 077
npm run check:compiler
node test/compiler-oracle.mjs
node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_LINUX_GPU=1
study=test/rust-regions/placement-study.mjs
out=test-results/composed
node "$study" factorial "$out" "$INPUTS" 8-11 test-results/placement-training all >"$out-summary.json"
node "$study" check "$out" >"$out-check.json"
cmp "$out-summary.json" "$out-check.json"
node "$study" audit "$out" "$INPUTS" >"$out-audit.json"
```

Require matching training inputs and guest work, the same proposal and
source proofs across A–D, the same queue in A/C and B/D, and identical
batch receipts in C/D. Hash final output with its member, fragment,
claimed entries and relocations before assembly. Normalize the two
validated live heap bases and retain all displacements. A missing,
duplicated or foreign claim fails the run. Record the renderer RSS
snapshot after playback. RSS can include shared pages and is neither
peak memory nor a browser-wide private memory measurement.

The [interpreter checks](../test/rust-regions/placement-oracle.mjs)
exercise both groupings with and without lowering in both floating-point
flag modes. They compare state, writes, nested returns, changed indirect
targets, entry selection, budget exits and eviction. Execution markers
ensure each optimization runs in the synthetic cases. These are focused
checks, with separate coverage for stale submissions and restoration.
During the preparation audit, compare every batched output with the
independent sequence of five lowerers, including relocation coordinates.
Recheck all original timed receipts before deriving any [cross-link
evidence](placement.md#matching-the-application-link) for the player.

## Five-scene results

The December 20, 2026 local run finished all 50 launches on Linux,
Ryzen 9 9900X, RTX 5080, physical cores 8–11 and Chromium 145. The
private ledger reproduced the summary byte for byte. Each browser
window covered 1,440 fields in 24.024 guest seconds. These are fresh
runs at the training checkpoints. They test the intervention on those
workloads, without establishing performance on new inputs.

| Scene | A ms/s | B ms/s | C ms/s | D ms/s | N ms/s | A/N | B/N | C/N | D/N |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 517.27 | 508.98 | 503.94 | 491.32 | 120.93 | 4.278× | 4.209× | 4.167× | 4.063× |
| B | 411.75 | 406.24 | 402.11 | 390.14 | 116.50 | 3.535× | 3.487× | 3.452× | 3.350× |
| C | 306.44 | 297.46 | 300.36 | 298.91 | 98.45 | 3.113× | 3.021× | 3.051× | 3.036× |
| D | 844.29 | 772.97 | 822.56 | 764.93 | 199.74 | 4.227× | 3.870× | 4.118× | 3.830× |
| E | 613.31 | 551.63 | 597.90 | 538.01 | 121.03 | 5.068× | 4.558× | 4.940× | 4.446× |

| Scene | D/A first pass | D/A reverse | B/A | C/A | D/B | D/C | Interaction |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | −3.60% | −6.42% | −1.60% | −2.58% | −3.47% | −2.50% | −0.92% |
| B | −4.58% | −5.91% | −1.34% | −2.34% | −3.95% | −2.97% | −1.65% |
| C | −0.04% | −4.86% | −2.93% | −1.98% | +0.49% | −0.47% | +2.53% |
| D | −8.81% | −9.99% | −8.45% | −2.57% | −1.02% | −7.01% | +1.59% |
| E | −11.22% | −13.32% | −10.06% | −2.51% | −2.46% | −10.02% | +0.05% |

**D used 5.24% less paired CPU than A at the median.** All ten
differences favored D, including one near tie. The scene medians moved
from 4.227× to 3.830× native. The ratio of those medians describes
a different quantity from the typical paired reduction. The median
interaction was +0.05%, with different signs across scenes. There is
no clear general extra gain from combining the passes beyond their
individual effects.

Grouping alone saved 2.93% at the paired median and the batch alone
saved 2.51%. Adding the batch to grouped code saved 2.46% and helped
in eight of ten comparisons. Adding grouping to the batch saved 2.97%
and helped in nine of ten. In D and E, most of the cumulative change
came from grouping. In C, the grouped C++ control beat the combination
on average. In one order C crossed 3× with D, but its mean remained
above 3×. Two orders cannot establish a stable benefit for that case.

## Costs and playback

| Scene | Changed / claimed | Code bytes saved | Extra prep ms | P99 field change ms | Renderer RSS change MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 16,132 / 17,436 | 3,983,192 | 4,947 | −0.27 | +4.55 |
| B | 22,240 / 24,303 | 4,902,211 | 6,392 | −0.77 | +13.85 |
| C | 11,801 / 12,661 | 2,655,407 | 2,419 | −0.16 | −9.33 |
| D | 19,269 / 20,431 | 4,917,451 | 7,471 | −0.55 | +1.78 |
| E | 15,940 / 17,328 | 4,327,554 | 4,927 | −1.25 | +5.64 |

All differences above compare D to A, averaging two orders.

* The median preparation penalty was **4.95 s**. Both arms ran the
  planner and hashed input. Only the lowered arms also hashed output.
  This includes verification overhead. Use the regular development
  pair to measure user-facing startup without proof generation.
  Median paired installation time fell 23.15 ms. The queue shrank by
  the same byte count as the generated region code despite eight more
  modules. That is Wasm size before Chromium optimization.
* Median paired runtime compilation changed by one compilation and
  +0.54 ms. Renderer CPU changed by −1.07 s and renderer RSS by
  +4.55 MiB. Startup backing storage stayed at 1,408 MiB. Browser
  tiering, private compiled code, GPU memory and peak resident size
  require independent measurements.
* Browser speeds ranged from 99.93% to 100.07%. Fresh counts agreed
  across browser arms (720 in C and E, 1,440 elsewhere). The median
  paired P99 field duration fell 0.55 ms. In B the maximum rose in
  both orders, from 34.70 to 35.81 ms and 39.67 to 45.36 ms. The GPU
  drop counter rose in both orders in A and C. Field timing and
  submission counts do not prove display pacing.
* No scheduled gameplay audio gaps were recorded across the 40 browser
  trials. Warmup still showed 316–835 ms uncovered. These counters
  cannot measure speaker output or exclude rare gaps.

## Independent replay and application

All twenty browser preparations reproduced the corresponding queues,
translation receipts and sizes. C and D also reproduced the batched
output and matched the independent sequence of lowerers on every
claimed fragment. In each scene their secondary fingerprints agreed
after independent coefficient verification. The focused interpreter
comparison passed 100 cases in each of the two floating-point flag modes.

The [application comparison](../test/qualification/results.md#cumulative-grouping-and-lowering-in-romd)
matched this candidate on the title used in A. The mean paired CPU
change was +0.26% at its own checkpoint, with different signs by order.
The extra startup work disrupted scheduled audio in both profiles.
Treat the benefit on training scenes separately from product readiness.

## Decision

Retain D as a cumulative experimental control. Keep A, B and C available.
Test new direct paths under the same grouping against B first. Check
for incremental gains against D before retaining an extra pass.
The [follow-up profiles](placement-profile.md) recover branch sites
after lowering and distinguish external calls, jumps and internal
dispatcher misses. The largest remaining control cost in D and E was
the internal dispatcher, including local hits.

Holding native time fixed, reducing 3.830× to 3.5× requires another
8.6% cut. The corresponding reductions for 3×, 2.5× and 2× are 21.7%,
34.7% and 47.8%. Continue to assess [ROMD playback](../test/qualification/results.md)
separately. Keep all development experiments out of the production player.
