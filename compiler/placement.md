# Profile-directed placement of whole functions

The [three-function study in E](transfer-sites.md#matched-gameplay-in-e)
found that keeping a predictable indirect call, a comparison and the usual
return together saved more CPU than the additional direct translation.
The [first D experiment](call-region.md#does-placement-generalize-to-direct-calls-in-d)
also lost calls that were already local. Can a single policy retain the
benefit across five scenes without a hand-picked list?

## Intervention

Use the C++ translator in both arms. The control computes the Rust
proposal and keeps the original modules. The candidate applies it before
module keys, translation, entry claiming and assembly. Both use the
ordinary dispatcher, helper set, memory guards, arithmetic, budget checks
and region installation. No probe runs at a guest instruction or transfer
in the scored windows. Per-fragment hashing during preparation is common
to both arms. Absolute preparation times include this diagnostic.

The intervention includes changes to local routing, chaining, Wasm
compilation units, code layout and invalidation boundaries. Chromium can
make different inlining and register allocation decisions. These effects
are measured together. This comparison cannot assign the change to any
one of them. It does not test direct PowerPC lowering or carry registers
across functions. The [five-pass control](live-regions.md) is independent. The follow-up
[combined experiment](composition.md) measures the interaction of the
two interventions in the same launches.

## Training and cost model

1. Reconcile the untouched browser CPU sample and the separate instrumented
   [transfer trace](transfer-sites.md#evidence) against the same private
   inputs, post-claim entries, original queue, Chromium and CPU mask.
   [Extract](../test/desktop/machine/placement-profile.mjs) direct local
   invocations and successful external lookups. Include a measured indirect
   destination only at sites with at least 100,000 observations and at least
   99% on that exact target. Ignore the residual bin. Remove self-edges and
   destinations outside the roster. Preserve direction for review.
2. The [binder](../test/rust-regions/placement.js) restricts movement to a
   whole member from one image with a single, unambiguous cached MEM1 range
   of at most 1,024 bytes. Intersect physical ranges including aliases.
   Require source hashes and all its claimed entries in range. Other
   functions retain their relative order and still contribute local costs.
3. The [Rust planner](region-placement/src/planner.rs) receives dense indices,
   original groups, eligibility, CPU microseconds and transfer counts through
   a [scalar Wasm interface](region-placement/src/lib.rs). It combines both
   directions and processes the heaviest links first. Only links of at least
   100,000 transfers can merge groups. Every known edge contributes to the
   score, including traffic displaced to and from ineligible neighbors.
   A larger group must improve the best proposals below it by at least
   100,000 transfers and 1% of their prior net. Require positive sampled
   CPU, rank by powers of two of net volume, then prefer higher CPU exposure.
   Select up to eight disjoint groups of two to 24 members per image.
4. Move the chosen members into dedicated units. Recompute the projected
   gain and loss on the final partition, counting each recorded edge once.
   An indirect target becoming local does not guarantee a local transfer.
   Locking a module also affects returns, jumps and dispatches outside
   this graph. A continuation follows its parent into the new unit. Audit
   these additional moves separately to keep the original selection fixed.

The training set includes 22,222 directed direct edges and 84 predictable
indirect edges. Samples charge **whole functions**, including useful guest
work. A transfer count is a predictor of locality. Neither quantity measures
the CPU recoverable by grouping. The evaluation uses the same titles and
scenes as training with fresh processes and no transfer instrumentation.
It cannot establish generalization to unseen games or checkpoints.

## Correctness and measurement

The [proof](../test/rust-regions/placement-proof.js) compares source identities,
refusals, continuation parents, every original and claimed entry in order,
body bytes, relocation sites, helper and guest targets, hints and layout.
Normalize only validated live heap bases, retaining displacements. Require
unique public PCs, complete coverage and equal order-independent digests.
Verify the proposed groups and the installed queue independently. A group
change must change the queue fingerprint. An unmodified queue must match
training. Require the same fingerprint and code sizes on repeat launches
of the same arm. An altered queue cannot substitute for a translation proof.

The [interpreter comparison](../test/rust-regions/placement-oracle.mjs)
includes newly local and displaced calls, retargeted indirect calls, warm
dispatch, nested mismatched returns, budget exhaustion, alternate entries,
a store and memory effects, unavailable floating point and disabled chaining.
Mutate each moved member separately. Check eviction of the complete unit,
rejection of a late stale submission and successful replacement after restore.
These tests cover representative boundaries. They cannot certify every
guest exception, game or invalidation sequence.

Run the following from the Dolphin Web root with the pinned linked browser
and native artifacts, four quiet physical cores and the private five-scene
fixture directory in `INPUTS`. Follow [the transfer setup](transfer-sites.md)
for source, symbol and hardware requirements. Use a new directory for new
training. Keep all recipes, digests, identifiers, logs and raw rows private.

```sh
umask 077
npm run check:compiler
node test/compiler-oracle.mjs
node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_LINUX_GPU=1
m=test/desktop/machine
for scene in A B C D E
do
  node "$m/record.mjs" browser placement-training "$INPUTS" 8-11 "$scene"
  node "$m/record.mjs" transfer placement-training "$INPUTS" 8-11 "$scene"
  node "$m/placement-profile.mjs" test-results/placement-training "$scene"
done
study=test/rust-regions/placement-study.mjs
out=test-results/placement
node "$study" run "$out" "$INPUTS" 8-11 test-results/placement-training all
node "$study" check "$out"
node "$study" audit "$out" "$INPUTS" >"$out-audit.json"
```

A single scene letter or a sequence of unique letters selects a subset
for a new study. Repeat the same command to resume an intact prefix. The
[ledger](../test/rust-regions/placement-study.mjs) binds build, CPU topology,
inputs, training and order. Preserve failed campaigns. Never join measurements
across different builds. The audit repeats preparation separately and compares
the resulting queue, proposal, proof and byte totals to the scored campaign.
It contributes no timing measurements.

The order alternates by scene, starting with original, weighted, native in
A and native, weighted, original in E. Reverse the full order on the second
pass of each scene. Normalize emulation-thread milliseconds by guest seconds,
divide each browser arm by its adjacent native reference within that pass,
average the two ratios within each scene, then take the median across scenes.
For paired CPU change, first divide weighted CPU by original CPU in each
order, then average the two percentages by scene and take the median.
The median of the ratios and the median paired percentage can move by
different amounts. Two orders screen for effects and order sensitivity.
They do not give confidence bounds.

## Matched gameplay

On December 20, 2026, the Linux hardware run used a Ryzen 9 9900X,
RTX 5080, physical CPUs 8–11, Chromium 145 and the desktop JIT. There
were 30 accepted launches and no excluded orders. Each row averages
the two emulation-thread costs in ms per guest second. The two change
columns keep the observed launch orders separate. Negative means less
CPU with Rust placement. All ten comparisons favored the candidate.

| Scene | Moved | C++ | Weighted | Native | Original first | Weighted first | C++ / native | Weighted / native |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 114 | 517.62 | 506.84 | 122.51 | −1.27% | −2.89% | 4.225× | 4.137× |
| B | 95 | 407.86 | 404.23 | 113.65 | −0.89% | −0.89% | 3.596× | 3.564× |
| C | 100 | 307.87 | 298.64 | 98.49 | −3.58% | −2.41% | 3.126× | 3.032× |
| D | 112 | 848.08 | 792.06 | 197.42 | −7.01% | −6.20% | 4.296× | 4.012× |
| E | 107 | 611.85 | 555.54 | 120.91 | −9.35% | −9.05% | 5.062× | 4.596× |

**Median paired change was −3.00%.** Median cost moved from 4.225×
to 4.012× native. The middle scene changed from A to D, so dividing
the two medians overstates the typical paired saving. The largest
change in the original browser control between orders was 1.76% in B.
Native CPU in that scene varied by 8.61%. The small paired change there
merits repetition. The larger effects in D and E are the best leads.
Holding native cost fixed, reaching 3.5× requires a further 12.8% cut
from 4.012×. The reductions for 3×, 2.5× and 2× are 25.2%, 37.7%
and 50.1% respectively. Do not add these savings to earlier direct or
five-pass results measured with other controls.

### Costs and playback

* All browser arms sustained 99.96–100.07% guest speed. The count of
  fresh pictures matched in each pair (720 or 1,440 depending on scene).
  The median paired field p99 changed by −0.19 ms and the median paired
  maximum by −0.85 ms. E's p99 improved in both orders by 1.25–1.35 ms.
  A's longest field went from 33.22 to 37.03 ms and from 33.40 to
  36.34 ms. Keep this adverse signal for repeat testing. The median
  paired drop count changed by −1.5 and slow field count by +0.5.
* No scheduled gameplay audio holes were observed in either arm.
  Uncovered warmup time still ranged from 357 to 880 ms. The audio
  counters cannot measure actual speaker output, and field times cannot
  establish physical display pacing.
* Eight additional modules per scene changed median paired region code
  and queue size by −1,756 bytes each. Preparation changed by +36 ms,
  installation by +3.91 ms, runtime compilation time by +0.16 ms
  and runtime compile count by zero at the paired medians. Three
  weighted launches took roughly a second longer to prepare. Startup
  backing storage stayed at 1,408 MiB. That limited observation cannot
  establish retained native code, process or GPU memory. Browser
  renderer CPU changed by −0.93 s at the paired median. No attempt was
  made to attribute this to browser compilation alone.

### Independent audit

After scoring, review found two gaps. The original proof bound the
proposed clusters and the observed queue independently but lacked a
direct check of every proposed unit at assembly. Also, the graph used
a node per claimed fragment, while the optimizer moves a complete
member with all its continuations. We retained the original decisions.
A fresh preparation-only run of both arms compared every unit against
the ordered member list before scheduling and checked every claimed
fragment against the training roster. Both arms reproduced all five
pairs of original queue digests, translation proofs, proposals and
code sizes. The original scoring ledger reproduced its summary byte
for byte. The installed interpreter tests passed 31 comparisons per
floating-point flag mode, including invalidation of each of seven
moved members.

The following estimates count the recorded edges once, including all
claimed continuations of the chosen members. Both arms calculated the
same totals. The counts describe the training window.

| Scene | Extra fragments moved | Direct gained | Direct displaced | Predictable indirect gained | Net projected local |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 0 | 13,145,527 | 5,501,198 | 8,235,617 | 15,879,946 |
| B | 46 | 25,467,424 | 5,181,997 | 626,302 | 20,911,729 |
| C | 29 | 45,395,431 | 3,739,284 | 642,499 | 42,298,646 |
| D | 8 | 156,519,272 | 4,395,331 | 49,814,287 | 201,938,228 |
| E | 16 | 43,504,286 | 4,075,174 | 136,950,652 | 176,379,764 |

None of the measured predictable indirect edges became external.
Accounting for continuations raised D's estimated direct losses from
3.96 to 4.40 million, for example. All five net estimates stayed positive.
The planner did not rerank proposals using the audit. Doing that requires
a separate experiment. No transfer counter ran during scoring, so this
audit cannot measure the realized number of fast-path visits.

### Decision

Keep grouping as an opt-in Rust backend component and a distinct fixed
control for future direct region experiments. The strongest evidence
comes from D and E. Keep C++ original placement available. Repeat on
unseen checkpoints and evaluate [the same groups in ROMD](../test/qualification/README.md#compare-profile-directed-placement)
before recommending a default. In future direct comparisons, hold
placement fixed while changing register lifetime or guard behavior.
A three-way comparison can then separate the contribution of routing
from state retained across the hot edge.

## Matching the application link

The [ROMD lab](../test/qualification/README.md#compare-profile-directed-placement)
uses a regular development core. The engineering worker has a separate
instrumentable link. Three preliminary checkpoint attempts stopped before
timing because their translation digest differed from the engineering
reference. Separate diagnostics verified that all source identities,
refusals, post-claim entries, layouts, metadata, body lengths and relocation
counts matched. Only the instruction bytes differed.

In the pinned C++ compiler, `EmitApproximateReciprocalLane` and the
reciprocal-square-root fast path emit an `i32.const` pointing to the
`fres_expected` or `frsqrte_expected` table in core memory. Neither
address is a fragment heap relocation. Both archived Wasms matched
their linked files. The same two 32-entry arrays occurred exactly once
in each. The memory initializer placed them 1,152 bytes lower in the lab
link. No reusable translation should assume static data locations are
shared between these cores based only on the layout hash.

Keep the full digest for same-link comparisons. First replay the
engineering preparation against the original digest. The
[secondary check](../test/rust-regions/placement-tables.js) recognizes
only the two index computations and their matching pairs of loads,
requires one address per table and verifies all 256 live bytes per table
against the SHA-256 of the signed coefficient pairs in Dolphin's
`Common/FloatUtils.cpp`. Only in a diagnostic copy, normalize those
address immediates while preserving their widths. Compare all other
bytes, metadata and source records. The same title in ROMD matched
the engineering digest under this rule, including 15 reciprocal and
652 reciprocal-square-root sites. The mounted player keeps the absolute
addresses in executable code. This comparison gives no permission to
load modules compiled against another link.
