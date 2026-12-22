# Direct Rust compilation within profile-directed groups

Do the [guarded paths](transfer-sites.md) still help when the
[placement policy](placement.md) has already made the usual transfers
local? Can they run on the [five-pass output](composition.md) without
changing any other function?

The [last profiles](placement-profile.md) put the internal dispatcher
at 5.66% and 7.89% of sampled emulation-thread CPU in scenes D and E.
D's leading caller took 5.26%. In E the parent and middle caller took
1.59% and 2.27% respectively. These are whole-function estimates from
separate sampled launches. The local dispatcher can run even when no
external lookup occurs. The experiment tests the net effect of a
guarded direct path with fixed membership. It cannot isolate the value
of an individual load, guard, branch, spill or state write.

## Intervention

Leave the original profile, owner selection, continuation placement,
module and entry order fixed. The two D functions share a ten-function
module. The three E functions share a fourteen-function module.
The [group check](../test/rust-regions/call-groups.js) observes the
planner's actual output and refuses missing or split owners, stale
ranges, changed grouping order or a different post-claim entry list.
It leaves every neighboring function in place.

| Arm | Grouped C++ translation | Rust batch | Direct Rust insertion |
| --- | --- | --- | --- |
| B | Yes | Off | Off |
| L | Yes | Off | On |
| D | Yes | On | Off |
| R | Yes | On | On |
| N | Native Dolphin JIT | — | — |

* **Scene D** uses two [shortcuts](../test/rust-regions/leaf-region.js)
  in one caller for a verified one-instruction return. Require the
  expected target and compatible mode. Charge the return cycle, check
  exhaustion, preserve nested unwinding and take the original forward
  continuation for a flat return. This adds 132 body bytes.
* **Scene E** inserts a [direct Rust path](wasm-emitter/src/parent_region.rs)
  into a [verified parent](../test/rust-regions/parent-region.js).
  It compiles the middle call, comparison and continuation together.
  Validate the actual targets, depth, mode, budget, RAM and aliases
  before committing guest stores. Preserve the original branch on
  refusal. After commit honor the final cycle charge and actual return
  address before taking the parent's forward continuation. This adds
  954 body bytes including the new locals.

The existing emitters are unchanged. The new composition lets the
direct compiler run after the Rust planner and optional batch.
Verify the original C++ analyzer packet and guest words while
the translation is live. Recheck the source and both versions of the
selected owner at handoff. On a changed body, follow the unique budget
hint and prove the signed charge through the original forward branch
and delimiter byte for byte. A whole-body rescan may decline the new
shape. If it succeeds, its offset must agree with the relocated site.
Preserve the slot numbers of existing locals. Shift relocation
sites exactly once and record the new MEM1 constant in E. The original
public entries stay available for alternate entries, cold exits and
invalidation.

### Independent checks

The [runner](../test/rust-regions/placed-call-study.mjs) uses the
region-analysis link for all four browser arms. B and D still validate
the selected source and group. Only L and R install direct code.
Before timing each scene, H instruments L and P instruments R.
Check the probes against the original factorial ledger and independent
audit, allowing only the [verified table locations](placement.md#matching-the-application-link)
to differ between links. P independently checks all five lowering
stages against the single-pass implementations. The [validator](../test/rust-regions/placed-call-evidence.mjs)
requires the full input receipt, pre-insertion batch output, layout,
module membership, installation, recipe and caller inventory to match.
Check the emitted instructions separately from their position. Match
the heap-normalized final caller and all relocations between marked and
timed versions before adding counters. Require the expected growth
in installed code and a constant difference between queue and code size.

The installed interpreter comparisons cover both ordinary and pre-grouped
paths, including reordered neighbors and the batched versions. They
exercise precise budgets, stale installations, invalidation, nested returns,
unexpected targets, aliases, partial execution and alternate entries.
The complete return suite ran 288 comparisons and eight invalidations
in each floating-point flag mode. The parent suite ran 1,344 comparisons
with 14 invalidations, 76 decision checks and 16 publication checks
in the supported FPRF-off mode. FPRF-on verifies refusal. The live
browser hook runs with FPRF off.

## Matched gameplay

Two independent campaigns used the same frozen build and mirrored
orders. Each used four marked launches followed by D in BLNDR, E in
LDBRN, E in NRBDL and D in RDNLB order. Every cell starts a fresh
process. Use the Ryzen 9 9900X, RTX 5080, cores 8–11 and Chromium 145
with ordinary gameplay settings. Each timing covers 1,440 fields in
24.024 guest seconds after 300 warmup fields. The native denominator
belongs to the same order. Timings exclude the marked launches.
Reusing these two training checkpoints and the same mirrored schedule
limits what can be inferred about unseen inputs and launch position.

Both ledgers replayed exactly. All 48 underlying reports were distinct.
Both studies had the same identity. For a given scene and browser arm
the preparation receipts, batch and insertion digests, sizes and plans
agreed across all four timings. The raw input proof includes any
translations that were dropped during entry selection. The block byte
total is checked against the audited post-claim batch input in every
arm. No fragment was fully dropped here.

### Emulation-thread cost

B, L, D, R and N below are CPU milliseconds per guest second. Rows 1–2
are the first campaign for each scene and 3–4 the repeat. Compute each
change as `100 × (first / second − 1)` within that row. Negative changes
favor the first arm. Averages use equal weight per order within a scene.
No historical measurement enters these estimates.

| Scene | Trial | Order | B | L | D | R | N | L/B | R/D | R/B | R/N |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D | 1 | BLNDR | 791.11 | 778.53 | 761.73 | 759.58 | 198.30 | -1.59% | -0.28% | -3.99% | 3.830× |
| D | 2 | RDNLB | 777.58 | 781.56 | 771.12 | 764.64 | 197.37 | 0.51% | -0.84% | -1.66% | 3.874× |
| D | 3 | BLNDR | 779.86 | 780.45 | 794.22 | 762.70 | 199.21 | 0.07% | -3.97% | -2.20% | 3.829× |
| D | 4 | RDNLB | 781.02 | 781.16 | 769.26 | 746.12 | 197.46 | 0.02% | -3.01% | -4.47% | 3.779× |
| E | 1 | LDBRN | 549.94 | 537.00 | 548.36 | 519.27 | 116.58 | -2.35% | -5.31% | -5.58% | 4.454× |
| E | 2 | NRBDL | 551.06 | 529.87 | 540.02 | 523.80 | 122.17 | -3.84% | -3.00% | -4.95% | 4.287× |
| E | 3 | LDBRN | 549.57 | 537.38 | 537.02 | 520.08 | 118.88 | -2.22% | -3.15% | -5.36% | 4.375× |
| E | 4 | NRBDL | 547.47 | 535.86 | 533.74 | 524.08 | 123.14 | -2.12% | -1.81% | -4.27% | 4.256× |

**Scene E.** Direct compilation saved a mean **2.63%** against
grouped C++ and **3.32%** on top of the batch. All four comparisons
favored the direct version in both contrasts. The incremental benefit
over the batch ranged from 1.81% to 5.31% with a median of 3.08%.
It fell from 4.15% in the first campaign to 2.48% in the repeat.
The batch alone saved 1.77% against B. R saved 5.04% against B.
The native denominator varied from 116.58 to 123.14 ms per guest
second, so the paired browser changes give a clearer estimate than
the absolute ratios.

**Scene D.** Against grouped C++, the shortcut won once in four and
saved a mean **0.25%**. The median was a 0.05% increase. Against the
batch, it won four times and saved a mean **2.02%** with a median of
1.92%. That mean hides a 0.56% saving in the first campaign and 3.49%
in the repeat. In the third trial the batch itself used more CPU than
grouped C++. The batch alone saved 1.05% on average. R saved 3.08%
against B. Preserve this case as an interaction test.

The mean of `100 × ((R/D)/(L/B) − 1)` was −1.77% in D and −0.70%
in E. The combination outperformed independent multiplicative effects
on average. Four pairs with repeated slot positions cannot establish
a dependable interaction or attribute it to specific machine code.
The [earlier machine-code comparisons](transfer-sites.md#what-native-and-chromium-did-in-e)
used different placement. Inspect the executing caller in this build
before attributing a saving to dispatch, register allocation or memory.

### What actually executed

The four marked launches per scene counted the following ranges.
The counters can include warmup and readback activity. They check that
the guarded paths ran and classify exits. Their windows differ from the
timings. Avoid deriving CPU shares or per-second rates from them.

| Scene | Event | Minimum | Maximum |
| --- | --- | ---: | ---: |
| D | Accepted returns | 47,806,917 | 48,060,752 |
| D | Nested unwind | 23,725,312 | 23,851,458 |
| D | Exhausted | 3,518 | 3,660 |
| D | Flat continuation | 24,078,087 | 24,205,670 |
| E | Admissions reaching inner continuation | 63,750,254 | 63,767,072 |
| E | Refused before commit | 590,936 | 591,237 |
| E | Exhausted after commit | 23,849 | 24,048 |
| E | Restored return mismatch | 0 | 0 |
| E | Direct parent continuation | 63,726,271 | 63,743,223 |

The [99.74% target prediction](placement-profile.md#cpu-remaining-in-the-cumulative-build)
was measured on the inner indirect call. In this experiment, the parent
reached its direct continuation in about 99.04% of all attempts, or
99.96% of admissions. These have different denominators. Retain the
redirect guard even though only interpreter tests exercised it here.

### Costs and playback

Mean of four launches per row, except worst field (maximum) and
GPU drops and slow fields (sums). Native multiples use the matching
native launch. Compile counts and milliseconds refer to Dolphin runtime
compilation during gameplay. Preparation includes verification and
hashing. Browser tiering and the private machine-code footprint remain
unmeasured in this run.

| Scene | Arm | Native | Prep s | Install ms | Compiles | Compile ms | Renderer RSS MiB | Field P99 ms | Worst ms | GPU drops | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D | B | 3.950× | 9.60 | 294.01 | 472.75 | 32.00 | 3473.62 | 19.05 | 43.45 | 20 | 5 |
| D | L | 3.940× | 9.14 | 288.94 | 477.00 | 33.29 | 3461.41 | 19.28 | 37.96 | 36 | 8 |
| D | D | 3.908× | 15.95 | 248.54 | 475.25 | 32.59 | 3457.45 | 19.26 | 37.40 | 34 | 9 |
| D | R | 3.828× | 16.02 | 248.03 | 481.75 | 34.23 | 3458.85 | 19.31 | 39.17 | 32 | 5 |
| E | B | 4.574× | 6.97 | 223.75 | 1447.75 | 58.83 | 3277.29 | 26.34 | 42.13 | 57 | 8 |
| E | L | 4.454× | 7.57 | 220.57 | 1446.75 | 63.84 | 3296.68 | 26.13 | 45.23 | 42 | 8 |
| E | D | 4.494× | 11.88 | 198.15 | 1446.00 | 59.73 | 3266.13 | 26.13 | 41.52 | 50 | 9 |
| E | R | 4.343× | 12.74 | 198.30 | 1445.25 | 60.94 | 3312.62 | 25.90 | 41.19 | 43 | 5 |

* In D, R installed 184,704,143 Wasm bytes in 181 modules. In E it
  installed 136,669,057 bytes in 156 modules. The growth against the
  batch was 132 and 958 bytes respectively, including four additional
  bytes outside the edited body in E. Queue growth was identical.
  Mean renderer CPU changed from 56.26 to 55.77 seconds in D and
  from 33.91 to 31.72 seconds in E. Startup backing stayed at 1,408 MiB.
  The extra mean preparation cost in E was 861 ms and mean renderer RSS
  increased by 46 MiB. Those costs include run variation.
* Browser speed ranged from 99.96% to 100.06% with 1,440 fresh pictures
  in D and 720 in E in every timed browser launch. Against the batch,
  R increased D's P99 by 0.05 ms on average and reduced E's by 0.23 ms.
  The longest field in D rose from 37.40 to 39.17 ms. In E the drop
  count rose in both orders in the first campaign and fell in both
  orders in the repeat. These observations cannot establish a change
  in physical display pacing.
* Two of 32 timed browser launches showed uncovered gameplay audio.
  Both occurred in scene D, 0.29 ms on B and 0.58 ms on R. No single
  scheduled gameplay gap exceeded 1 ms. Warmup still showed 275–896 ms
  uncovered. The earlier 4.35 ms gaps remain unresolved. These are
  scheduling observations only.

## Decision

Keep the three-function E region in the experimental cumulative
comparison. Its incremental benefit survived pre-grouping and both
launch orders with and without the batch. Keep the D return shortcut
available as a separate control. Its high call count alone would be a
poor selection rule. Use a held-out checkpoint and rotate the schedule
before generalizing either result.

This two-scene study leaves the [five-scene result](composition.md#five-scene-results)
at **3.830× native**. A 21.7% reduction from there would be needed
for 3×. For the next region in D, rank repeated internal dispatches
by sampled CPU in the caller and continuation. Look for an actual
load or store sequence with reusable address guards and redundant
state publication. Functions with multiple entries and displacement
memory operations account for 53.66% of sampled thread CPU in D.
Only a fraction can be removed. Match guest instructions to the
native JIT and retain precise side exits, including partial stores.

### Application boundary

The ordinary ROMD core has no live analyzer packet export. The
[qualification fixture](../test/qualification/results.md#cumulative-grouping-and-lowering-in-romd)
currently covers the title from scene A. D and E are different titles.
These are browser engineering results. The [previous ROMD comparison](../test/qualification/results.md#decision-for-the-player)
still governs the cumulative candidate in the player.

For a player trial, keep the regular frontend and isolate the lab
core from the release. Return bounded, versioned analysis data with
the successful translation after the second source check. Copy it
before the translator reuses its buffer. Pin the same core, compiler
and adapter in both lab arms. Keep diagnostic test exports out of the
archive. Verify execution separately on an authorized fixture and
restore the same isolated slot before measuring. Until then the
production runtime and existing C++ selection remain unchanged.

## Reproduce locally

Use the [linked build and private machine setup](transfer-sites.md#reproduce-locally).
Keep the leaf and parent recipes from the verified transfer replays
as `$d` and `$e`. Unset `BENCH_CALL_RECIPE` after that work. Set
`$reference` to the completed [factorial study](composition.md#reproduction-and-correctness)
with its adjacent audit. Retain its original training files and
the same authorized fixtures in `$INPUTS`. Keep all ledgers,
captures, recipes and source data private. Reserve the same cores and
GPU without concurrent builds. From the Dolphin Web root run

```sh
set -e
umask 077
npm run check:compiler
node test/compiler-oracle.mjs
node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_LINUX_GPU=1
runner=test/rust-regions/placed-call-study.mjs
for trial in 1 2
do
  out=test-results/guarded-$trial
  node "$runner" run "$out" "$reference" "$d" "$e" "$INPUTS" 1 > "$out-summary.json"
  node "$runner" check "$out" "$reference" "$d" "$e" > "$out-replay.json"
  cmp "$out-summary.json" "$out-replay.json"
done
```

Use unused output names for fresh measurements. Repeating a run on the
same directory checks the ledger and resumes any outstanding launches.
Use `check` for read-only replay. The optional final count on `run`
accepts one to five mirrored pairs per scene. Five in a single study
rotates every arm through every slot twice and balances ordered
neighbors. Two separate one-pair studies repeat the opening positions.
