# Two common destinations at a shared dispatch exit

**Research only, December 2026.** The [single-target study](dispatch-exit.md)
had relatively little reach in several scenes. A fragment may have one
dominant indirect callee and one common caller continuation. If those
transfers reach the same final dispatcher, neither PC alone may reach
the original 90% threshold. The first two distinct addresses observed
during startup and playback can reveal such a pattern.

## Scope

The intervention is downstream of PowerPC translation. The C++ region
has already committed the guest state, charged cycles, handled nested
returns and decided to try the module dispatcher. On an exact match,
the Rust-generated Wasm can skip the lookup. A hit cannot eliminate
the earlier state publication or the cost of entering the next function.

The [research export](wasm-emitter/examples/dispatch_exit.rs) reads the
published PC once. It compares the complete 32 bits against two
distinct values in order. Each match issues a tail call to the
module-local owner or the existing chain stub. Two different keys may
select the same function, even if one is a secondary entry. Both
misses fall through to the original suffix. A zero PC is a legal
prediction. A single-target guard uses the existing instruction sequence.

The [adapter](../test/rust-regions/dispatch-exit.js) matches the exact
published-state suffix and verifies ownership after final claims. The
only relocation moved is the remaining dispatch call. No handle or
table index crosses modules. The ordinary lab emitter keeps its original
exports. The two-target export is built under the research feature in a
separate target directory. The release loader and C++ fallback are unchanged.
Neither training inputs nor generated recipes belong in a package.

## Controlled comparison

Keep weighted placement, the five Rust rewrites, the directly compiled
[paired callee](native-paths.md) and [FIFO stores](gather-store.md)
fixed. The paired callee has a different local layout. Require exactly
that one owner to be excluded from dispatch rewriting. Scalar arithmetic
runs, SIMD reversal edits and other exploratory changes are off.

* P counts eligible exits including misses. Preserve the first two
  distinct PCs seen at each source. Slots can fill during warmup.
  Subtract the opening counters. A hot third key can be missed.
* Select sources with at least 100,000 visits. Assign a source to the
  single-target class if its strongest slot covers at least 90%.
  Otherwise assign it to the two-target class if the two slots together
  cover at least 90%. Try the more frequent key first and break ties
  by increasing unsigned PC. Freeze this one recipe for the scene.
* H counts execution on a new launch at the same checkpoint. Check
  first, second and miss totals by source. Require both guard positions
  to execute in the two-target class, a hit in the single-target class
  and at least one direct paired completion. P and H never enter timing.
* A, B, C and D all compile the full candidate during preparation. A
  installs no guards. B installs only the single-target class. C installs
  only the two-target class. D installs both. Timed code has no counters.
  The [verifier](../test/rust-regions/dual-evidence.mjs) checks a digest
  for each actual subset, the candidate, recipe, owner roster, helper
  bindings and all installed size deltas including length-field changes.
  H can shift a code-section length field by one byte in the module
  holding the marked paired body.
* For each scene use five launches including a fresh native run N,
  then reverse their order. Rotate the opening order across scenes.
  Use the emulation thread's CPU milliseconds per guest second. Divide
  by N in the same order. Average within each scene before taking the
  median across scenes. Negative paired changes favor the candidate.

C/A and D/B measure the effect of guarding **new sources** with two
common destinations. They cannot tell us what a single prediction at
those same sources would have achieved. B/A and D/C measure the
independent set with one dominant destination. D/A measures their union.
Repeat comparisons check whether retraining changed the actual installed
guards. The same checkpoint is evidence of repeatability only.

## Correctness

The [linked interpreter check](../test/rust-regions/dispatch-oracle.mjs)
passed 984 comparisons and 24 invalidations in each floating-point
flag mode. It exercises the original and five-pass fragments with
single, paired and mixed recipes, including each installed subset.
Checks cover primary and alternate entries, zero, misses, remote and
disabled chaining, budget stops, nested returns, a precise fault after
a store, stale installation and recompilation. Compare the full
architectural snapshot, RAM and chain outcomes. Verify the untouched
control bytes and the measured growth of each selected subset.

## Two five-scene campaigns

The first order used DEABC and the second ABCDE. There were 20
diagnostic launches, 80 scored browser launches and 20 native
denominators. The same four physical cores and GPU were reserved.
During the second campaign the native C run delivered a profile at
29.512 seconds but did not exit before the 90-second timeout. Its
cause remains unknown. Discard the profile and all three browser
launches in that incomplete order. Recovery retained the previous 30
verified rows and started that order again. The timeout stayed fixed.
Both final ledgers reproduced their reports byte for byte.

The workload observer reported 3.39–3.54% residual activity on the
selected CPUs and 0.05–0.054% sibling activity across the first run,
interrupted run and recovery. These are approximate measurements.
The observer recorded 626 overruns in 6,755 active intervals and
can miss short-lived tasks. The later part of the recovery overlapped
repository checks and documentation work. No concurrent compiler build
or second gameplay study was launched. Treat small differences with
caution.

### Reach

Training reach is the share of all eligible P visits projected to
match. The other counts are from the independent H launches summed
across campaigns. Accuracy covers only two-target sources.
The single and double columns count selected sources per campaign.

| Scene | Single | Double | Training reach | Single hits | First hits | Second hits | Two-target accuracy |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 26 | 26 | 28.54% | 12,254,849 | 17,323,635 | 7,039,182 | 98.97% |
| B | 10 | 11 | 34.89% | 10,781,664 | 6,638,541 | 5,723,550 | 97.85% |
| C | 12 | 5 | 23.80% | 7,492,208 | 1,291,493 | 758,258 | 98.20% |
| D | 28 | 22 then 23 | 69.18% | 124,064,846 | 112,545,644 | 55,924,172 | 99.75% |
| E | 57 | 22 | 88.95% | 427,148,031 | 149,577,239 | 137,719,208 | 99.76% |

Every single-target subset had the same digest in both campaigns.
The two-target subsets matched in A, B and C. In D, one source had
a rare key in a slot on the first launch. On retraining, the two
common keys occupied both slots and the source became eligible.
In E the order of a nearly tied pair reversed. D and E therefore
replicate the **policy**. Within each campaign all comparisons used
the identical trained recipe. A single source supplied 83–88% of
two-target hits in D and 89% in E. High accuracy here says little
about unobserved paths, other titles or external stub resolution.

### CPU per guest second

Each row averages four matched orders. Spread is the range of A's CPU
cost divided by its mean. Ratios and changes have separate medians.
A is the unchanged cumulative control, B single, C double, D both.

| Scene | A / N | B / N | C / N | D / N | B vs A | C vs A | D vs A | D vs B | D vs C | A spread |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 3.931× | 3.911× | 3.866× | 3.896× | −0.50% | −1.66% | −0.86% | −0.36% | +0.82% | 1.49% |
| B | 3.244× | 3.229× | 3.225× | 3.209× | −0.47% | −0.58% | −1.06% | −0.58% | −0.49% | 1.73% |
| C | 2.840× | 2.818× | 2.830× | 2.831× | −0.75% | −0.33% | −0.30% | +0.46% | +0.04% | 0.83% |
| D | 3.836× | 3.853× | 3.820× | 3.799× | +0.49% | −0.36% | −0.91% | −1.40% | −0.52% | 5.19% |
| E | 4.315× | 4.233× | 4.315× | 4.221× | −1.89% | +0.01% | −2.16% | −0.27% | −2.18% | 1.98% |
| Median | 3.836× | 3.853× | 3.820× | 3.799× | −0.50% | −0.36% | −0.91% | −0.36% | −0.49% | |

B and C each lowered CPU in 16 of 20 comparisons with A. D lowered
it in 14 of 20, including four of ten in the first campaign and ten
of ten in the second. D beat B and C in 13 orders each. The median
interaction was −0.005%. The result in scene D changed from a 1.93%
loss to a 3.74% gain across campaigns. That scene determines the
native median and has the largest control spread. We cannot attribute
that swing to the additional trained source.

In E, B beat A and D beat C in every order. C alone had essentially
no average benefit despite 99.76% accuracy. The smaller opportunity
in A showed the most consistent C/A improvement, with all four
orders lower. The distribution of matching visits does not predict
the CPU benefit. These experiments do not isolate machine-code layout
or inlining effects.

### Playback and costs

Medians of 20 scored launches per arm, except for the worst field
and total GPU drops. Compilation is Dolphin's runtime statistic.
RSS covers renderers. The startup column measures uncovered scheduled
audio during warmup. All arms also paid for shadow compilation.

| Arm | Prep ms | Install ms | Compile ms | RSS MiB | Field p99 ms | Worst ms | Drops | Startup ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 13,220 | 208.12 | 34.39 | 3,319 | 23.54 | 44.39 | 176 | 574.33 |
| B | 13,164 | 208.19 | 32.49 | 3,303 | 22.91 | 47.51 | 187 | 542.25 |
| C | 12,775 | 203.52 | 33.59 | 3,282 | 23.52 | 45.64 | 166 | 485.15 |
| D | 12,316 | 204.86 | 33.25 | 3,273 | 22.82 | 42.83 | 174 | 511.64 |

The union added 418–1,900 installed Wasm bytes. Its median paired
changes were −289 ms preparation, +3.28 ms installation, +0.95 MiB
RSS and −0.20 ms field p99. These setup differences do not establish
a startup benefit over a player that never prepares guards.

All scored launches sustained at least 99.92% real-time progress.
Every matched browser run had the same fresh-picture count as its
control, totaling 23,040 per arm. No scored browser run had uncovered
scheduled gameplay audio. This does not rule out intermittent gaps,
startup starvation or physical output problems. Field and picture
counts cannot establish scanout or smooth motion. These are engineering
replays on one machine. No packaged ROMD acceptance follows from them.

## Decision and next test

Keep the guards as experimental controls. The selection depends on
private training, and a wider search for the second address has little
demonstrated upside. Reducing 3.799× to 3.5× requires another 7.9% CPU
reduction, to 3× about 21.0%, and to 2× about 47.3%. Avoid adding the
gains to the [scalar study](scalar-run.md), which used different runs.

Prioritize retaining live registers and condition results through a
verified multi-block path. Start by counting actual budget-admitted
transfers across the reciprocal load, compare and branch loop found in
scene C. Its containing function represented about 2.73% of sampled
thread CPU in one placement capture. That is an upper bound on exposure
in that sample. Block starts alone cannot establish completed transfers.
Check for similar paths in the scenes above 3× before expanding coverage.

For a higher-impact test in E, profile the dominant indirect call and
continuation together. Compare the guard after publication with a
guard before state publication and a matched code-size control.
Preserve exact memory exceptions, committed side effects, budget
exhaustion, invalidation, alternate entries and the original slow path.
Require interpreter parity and repeatable whole-thread savings in both
orders, then verify first Resume, transitions and saves in the packaged
application. Keep release work focused on correcting guest exception
timing and constrained playback while this research remains separate.

## Reproduce

Use the [weighted placement setup](placement-profile.md) and
[reference worker](word-spans.md#reproduce) with the private cumulative
captures and fixtures used for the [scalar study](scalar-run.md#reproduce).
Use revision `c1b6a81` for the measured sources. Keep raw inputs, ledgers,
probe pointers and trained recipes private. Freeze the source and builds
before recording any launches. Reserve the GPU and four physical cores
for each locked comparison. Use the workload observer in a separate
process pinned outside those cores as in the scalar study.

| Artifact | SHA-256 |
| --- | --- |
| Reference and placement worker | `5ded86e9d28b17bcd49999ac065eb1691a402315aa8b9039a0118acdb08551c6` |
| Ordinary exit emitter | `c10ae84d0f0130feb68df65feb50261df53789ce84059f83d479e19c331d9053` |
| Research exit emitter | `0c48f4839b4bfcd88c731a375ee54ce3a6f6c633bb6da6fd4a14c884c5fbaca4` |

```sh
umask 077
unset DOLPHIN_PLACEMENT_WORKER DOLPHIN_REFERENCE_WORKER
npm run check:compiler
node test/compiler-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
DOLPHIN_DISPATCH_EXIT=1 DOLPHIN_GATHER_STORE=1 DOLPHIN_SCALAR_RUN=1 \
  node test/rust-regions/analysis-oracle.mjs

export DOLPHIN_PLACEMENT_WORKER="$worker" DOLPHIN_REFERENCE_WORKER="$worker"
export DOLPHIN_LINUX_GPU=1
runner=test/rust-regions/gather-study.mjs
node "$runner" dualDispatch run "$out1" "$reference" "$cumulative" "$INPUTS" DEABC >"$out1-report.json"
node "$runner" dualDispatch run "$out2" "$reference" "$cumulative" "$INPUTS" ABCDE >"$out2-report.json"
for out in "$out1" "$out2"; do
  node "$runner" dualDispatch check "$out" "$reference" "$cumulative" >"$out-check.json"
  cmp "$out-report.json" "$out-check.json"
done
node "$runner" dualDispatch repeat "$out1" "$out2" "$reference" "$cumulative"
```

For interrupted orders follow the [recovery procedure](bias.md#reproduce)
with the design name `dualDispatch`. Retain the original ledger. Never
combine partial orders.
