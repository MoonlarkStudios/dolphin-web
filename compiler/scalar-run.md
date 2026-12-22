# Retaining scalar values within a PowerPC block

**Research only, December 22, 2026.** Directly compiling arithmetic
with single-precision loads used less CPU in 15 of 20 matched orders.
The median paired saving was 0.95% and preparation took 388 ms longer.
Keep this variant for research. Combining it with separate arithmetic
runs slowed scene D in every order and warrants further audio checks.

The shipping worker and ROMD player are unchanged.
It keeps the [paired callee](native-paths.md#repeated-five-scene-comparison),
integer FIFO stores, weighted placement and five rewriting passes fixed.
The [SIMD and word guard experiments](bias.md) are absent.

## Hypothesis

The [prefix experiment](scalar-prefix.md) accepted six placements.
Requiring the first load to start a block, all operands to come from
that prefix and the block to end immediately in a compare and branch
excluded most examples. Native code can reuse a floating-point value
even if another instruction precedes the first load. Can Rust avoid
intermediate stores, reloads, conversions and fused arithmetic helpers
by keeping a longer sequence in local variables?

The [planner](region-optimizer/src/scalar_run.rs) accepts a contiguous
sequence of 2–64 operations with at least two single-precision
arithmetic instructions. The [selector](wasm-emitter/examples/scalar_prefix.rs)
considers maximal sequences within each eligible entry and requires
at least one read of an earlier result or an overwritten definition.
A store or any unsupported instruction ends the sequence. Each
sequence starts with fresh input checks, even if another direct sequence
precedes it in the same function.

## Correctness boundary

* Bind the analyzer packet to the live source, build, heap layout and
  original fragment. Require a single bounded source range. Skip resumed
  and incomplete translations and the owner of the direct paired callee.
  Require the verified FPRF-off mode. Decline a different layout or mask.
* [Recognize](region-lowering/src/scalar/run.rs) an unambiguous interval
  at the dispatch entry's top level. Verify operand loads, cached GPRs,
  original helper shapes, prior cycle costs and all relocations. Reject
  a subsequent read of changed scratch state without a fresh definition.
  [Reproduce](../test/rust-regions/scalar-prefix.js) the five passes once
  per selected fragment, match the final image and recheck each reduced
  interval before inserting any bytes. The original handles dispatch,
  budgeting, exception exits and the continuation.
* [Check](wasm-emitter/src/scalar_prefix.rs) floating-point availability,
  translation mode, endianness, HID2, FPSCR, round-to-nearest and pending
  exceptions. Validate all addresses before reading any of them. Only
  aligned cached MEM1 words are eligible. Up to four independent bases
  share bounds and alignment checks across their displacements. Keep
  MMIO, faults, stores and other side effects in the original path.
* The [emitter](wasm-emitter/src/scalar_run.rs) accepts signed zero and
  normal binary32 inputs. A live binary64 register must represent one
  exactly. Products of two such factors need at most 48 significant bits
  and are exact in binary64. Dolphin's factor precision adjustment is
  then an identity. For fused operations compute the product and sum in
  binary64 and defer single-precision midpoints to Dolphin. Reject
  nonzero results below the normal single range and magnitudes at or
  above the overflow midpoint before demotion. Apply negation after
  rounding where required, including for signed zero.
* A numerical failure remains set until the final branch. Further
  computations and plain RAM reads may still cost time. Nothing has
  been published, so the original sequence can restart at its first
  instruction. On success, publish both lanes of each final destination
  once. Track the last FI/FR writer separately, even if its destination
  was later overwritten. The two relevant instructions clear FR.
  `fmuls` clears FI and `fmadds` sets it according to the comparison
  between the binary64 and rounded values.

The [single-run oracle](../test/rust-regions/scalar-run-oracle.mjs)
compared 109 cases with the interpreter in six configurations, with
53 direct completions, 48 fallbacks and 8 gated
cases. Five programs were refused before execution. The [batch
oracle](../test/rust-regions/scalar-batch-oracle.mjs) added 98
comparisons across two entries with four runs. It exercises a store
between runs, partial faults, aliasing, budget exhaustion and alternate
entry. With FPRF enabled the compiler declines the edits. These tests
cover selected cases. They cannot prove correctness for all inputs.

## Offline coverage

The [screen](../test/desktop/machine/scalar-coverage.mjs) separates
the arithmetic-only sensitivity analysis from maximal runs including
loads. Those screens overlap. The following table uses the latter
alone, before the live reuse filter. Each [replay](../test/rust-regions/scalar-replay.mjs)
changes just one interval in a matched five-pass function. The limit
column excludes owners with more than 256 analyzed operations. Missing
means the module was not retained. Gaps exclude noncontiguous source.
The last two columns are earlier browser CPU samples in the **entire
containing functions**, with each function counted once. They include
unrelated work and do not predict removable CPU time.

| Scene | Candidates | Limit | Missing | Gaps | Original refused | Assembled | CPU share | With fused operations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 513 | 248 | 80 | 1 | 0 | 184 | 10.99% | 9.27% |
| B | 440 | 179 | 95 | 6 | 0 | 160 | 10.37% | 7.68% |
| C | 383 | 145 | 77 | 0 | 0 | 161 | 5.60% | 0.93% |
| D | 438 | 160 | 101 | 0 | 0 | 177 | 4.36% | 1.37% |
| E | 533 | 201 | 148 | 2 | 6 | 176 | 4.62% | 0.01% |

All 858 accepted intervals also passed the batch check. Independent
captures for D and E admitted 189 each, covering functions with
4.84% and 5.35% respectively. The six original refusals in E failed
at the Rust interval matcher before relocation checks. Leave these
on Dolphin. Individual module growth ranged from 297 to 2,408 bytes
across the five primary scenes. Adding the size ranges to the report
left all existing offline metrics unchanged.

### Isolated Chromium example

Rank by the number of superseded arithmetic results times prior block
starts. The leading B sequence has ten loads, twelve arithmetic
instructions including five fused operations, 29 forwarded reads
and 13 final destinations. On success that requires 26 lane writes
instead of 44. Its block had 933,328 earlier starts. Its owner
accounted for 2.31% of sampled thread CPU.

| Whole owner | Original | One direct run |
| --- | ---: | ---: |
| Wasm body bytes | 78,495 | 80,265 |
| TurboFan instruction bytes | 109,560 | 111,720 |
| Basic blocks | 2,519 | 2,534 |
| Scheduled spills | 123 | 124 |
| Scheduled reloads | 1,815 | 1,822 |
| FPR-like reads | 236 | 236 |
| FPR-like writes | 484 | 510 |

The module grew by 1,784 bytes. The original slow path remains present,
so the static counts include both paths. Inlining was disabled for
this isolated compilation only. The diagnostic cannot establish
which machine instructions run in the ordinary gameplay browser.

## Gameplay protocol

| Arm | Scalar treatment |
| --- | --- |
| A | Unchanged cumulative control |
| B | Runs containing only arithmetic |
| C | Runs containing loads and arithmetic |
| D | Union of B and C |
| N | Native Dolphin JIT64 |

Select sampled primary owners using frozen placement data. The two
classes partition the same maximal runs. Neither splits a larger run
to gain coverage. Reserve space for the worst-case diagnostic markers
before filtering classes. All browser arms keep identical input plans,
original translation, layout policy, paired code and FIFO helper roster.
P instruments the paired callee in A. H additionally counts actual
direct completions and fallback entries for every scalar run in D.
These diagnostics precede the timed orders and never contribute to
the score. Timings have no execution counters. Check both class
digests against H and compare D's generated image with H before
marker insertion.

The initial unscored H probe in scene A exposed an 852-byte
discrepancy. The pinned assembler adds one four-byte relocation to
`region-heap` for each mixed run, 213 here. We preserved the rejected
attempt and restarted with exact accounting, including the section
length field per module. A [regression test](../test/rust-scalar-evidence.test.mjs)
checks both size boundaries against the linked assembler.

The first complete H sweep gave the following counts for actual
gameplay. Each attempt ends in a direct completion or a transfer to
the original sequence. An attempt can encompass several guest
operations. Use these counts to establish execution only. The offline
sample and this live installation have different eligibility criteria.
Live installation does not require an archived module.

| Scene | Changed functions | Arithmetic runs | Direct / fallback | With loads | Direct / fallback | Added body bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 134 | 99 | 2,930,495 / 1,135,906 | 213 | 6,894,310 / 614,542 | 210,782 |
| B | 103 | 81 | 1,904,057 / 169,804 | 240 | 16,767,793 / 851,559 | 209,875 |
| C | 98 | 108 | 1,583,011 / 508,964 | 179 | 8,060,802 / 499,954 | 183,111 |
| D | 183 | 89 | 8,011,876 / 1,568,973 | 301 | 9,968,740 / 169,099 | 287,357 |
| E | 155 | 152 | 6,509,174 / 963,862 | 297 | 8,071,792 / 783,379 | 257,680 |

Body growth excludes markers, section framing and relocation records.
Direct completion rates were 72.07–91.81% for arithmetic alone and
91.15–98.33% for runs containing loads. No diagnostic identifies the
specific numerical, address or mode check responsible for a fallback.

## Two campaigns

After both probes in every scene, interleave all four ordinary browser
arms and native Dolphin in one order and its reverse. Rotate positions
for the second campaign. Use the existing [five-scene design](bias.md#gameplay-experiment)
on cores 8–11. There were 20 accepted probes, 80 browser timings without
execution markers and 20 native launches, each covering 1,440 fields, about
24 guest seconds. All scenes had four distinct launch orders. Replaying
the two ledgers independently reproduced the individual and combined
reports byte for byte. The per-arm generated image digests, selected
run counts and growth agreed across launches.

For each order, divide emulation-thread CPU time by guest seconds.
Compute browser/native and paired browser changes **within the order**.
Average the four observations per scene. Take medians across scenes.
Negative percentages favor the first arm. A spread is the range of
control CPU divided by its mean across orders.

| Scene | A / N | B / N | C / N | D / N | B vs A | C vs A | D vs A | D vs C | A spread |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 3.960× | 3.896× | 3.874× | 3.864× | −1.61% | −2.15% | −2.41% | −0.26% | 1.84% |
| B | 3.202× | 3.214× | 3.190× | 3.173× | +0.39% | −0.35% | −0.88% | −0.53% | 1.54% |
| C | 2.838× | 2.847× | 2.823× | 2.828× | +0.29% | −0.53% | −0.37% | +0.16% | 0.45% |
| D | 3.780× | 3.740× | 3.732× | 3.823× | −1.05% | −1.25% | +1.15% | +2.48% | 2.81% |
| E | 4.310× | 4.316× | 4.269× | 4.269× | +0.14% | −0.95% | −0.94% | +0.02% | 2.27% |
| Median | 3.780× | 3.740× | 3.732× | 3.823× | +0.14% | −0.95% | −0.88% | +0.02% | |

C used less CPU than A in 15 of 20 orders. The paired median fell
0.83% in the first campaign and 0.75% in the second. The native
multiple moved in opposite directions, from 3.753× to 3.780× and
from 3.807× to 3.684×. Scene D sets both medians. This is why the
difference of native multiples and the median paired effect answer
different questions. The aggregate signal is modest. These observations
come from five checkpoints on one machine.

B beat A in 13 of 20 orders, D beat A in 14 and D beat C in only 8.
The median interaction, (D/C)/(B/A) − 1, was −0.10%. The combined
change saved 1.24% in the first campaign and 0.15% in the second
using the paired median. Expanding the selection to arithmetic-only
runs has no convincing incremental benefit.

One native run in scene C printed a complete profile after 29.562 s
and failed to exit before the 90 s timeout. The cause is unknown.
Reject that profile and all three browser rows from the partial order.
The recovery verified and copied 45 records and reran the entire
order in a new ledger. Both the failed and accepted windows are kept
privately. Across the three observer logs, residual CPU on the benchmark
cores was 3.36–3.81% and sibling activity 0.04–0.06%. There were 647
active accounting overruns and 20 process changes. Sampling does not
rule out brief interference or thermal variation.

### What changed in scene D

The union used more CPU than A in all four launch orders. B used less
in all four. C alone went from slower to faster between the two
campaigns. Adding the arithmetic runs to C cost about 4.7% and 4.5%
in the second campaign despite the identical arithmetic edits being
helpful in isolation. Treat this as evidence that the combination is
unreliable. It does not isolate a particular instruction sequence.

Check the existing six periods of 240 fields in each timed replay.
For each period, divide `guest.thread.periods[i].all.cpuMs` by
`guest.periods[i].ticks` converted to guest seconds using
`guest.ticks / guest.guestSeconds`. Average each arm over the last
five periods, then compute the paired percentage. This follow-up is
diagnostic and does not replace the full-window score.

| Campaign and order | B vs A | C vs A | D vs A | D vs C |
| --- | ---: | ---: | ---: | ---: |
| First forward | −0.22% | +1.35% | +1.22% | −0.12% |
| First reverse | −0.52% | +0.19% | +0.65% | +0.46% |
| Second forward | −1.40% | −2.61% | +2.11% | +4.85% |
| Second reverse | −2.13% | −4.04% | +0.46% | +4.69% |

The union still cost 0.29–1.86% more than A in the last three
periods. All sixteen browser runs had 181 live regions and zero
refusals. Recorded runtime compilation for D differed from A by
−4.79 to +4.33 ms across the full window. The measured compilation
time alone cannot explain the difference. The experiment changes
both code layout and computation. A layout control or a profile of
the executing optimized code would be necessary to distinguish
their effects. The [earlier RAM experiment](word-spans.md#equal-size-control-on-the-cumulative-compiler)
also found large variation in this scene with equal-size padding.

## Startup and playback

Paired differences use the same order and scene aggregation as CPU
cost. Times are milliseconds. Code measures installed Wasm bytes.
RSS is a sample of renderer memory. Runtime compilation excludes
unobserved browser optimization work.

| Pair | Preparation | Slower starts / 20 | Install | Code bytes | Runtime compile | RSS MiB | P99 field | Longest field | Uncovered warmup audio |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| B − A | +363 | 18 | −3.99 | +50,515 | +1.08 | +9.91 | +0.009 | −0.027 | −8.76 |
| C − A | +388 | 18 | −5.92 | +172,427 | +0.66 | +4.08 | −0.114 | +0.525 | −11.63 |
| D − A | +549 | 18 | +0.84 | +212,098 | +0.00 | +4.33 | −0.004 | +0.901 | −12.08 |
| D − C | +22 | 13 | +3.03 | +50,484 | −0.04 | −2.79 | +0.104 | +0.285 | +12.62 |

The scalar lowering step alone took median times of 2, 414, 447
and 456 ms in A through D. It includes verification of the original
and reduced intervals. All treatment arms scan both classes before
filtering. A narrower implementation could avoid some of that cost.

Every timed browser visit reached at least 99.96% of paced speed.
Fresh picture counts matched within every order, 23,040 per arm.
Slow fields exceed 33.367 ms. Reported drops and fresh guest
pictures measure different stages. Neither measures physical display
output.

| Arm | Slow fields | Reported drops | Longest field (ms) | Uncovered scheduled gameplay audio (ms) |
| --- | ---: | ---: | ---: | ---: |
| A | 35 | 170 | 42.39 | 0.58 |
| B | 27 | 173 | 46.55 | 0.58 |
| C | 31 | 166 | 42.69 | 0 |
| D | 33 | 194 | 47.51 | 5.23 |

A had a 0.58 ms gap in scene B. B had 0.58 ms in E. D had 0.73
and 4.50 ms in E in different campaigns. Only one gap exceeded a
millisecond. That visit also had the longest field of the study and
31.41 ms of GPU waits across its three slow fields. All 4,137 scheduled
gameplay buffers were non-silent. The aggregate cannot align an
individual gap with a field or establish a cause. Do not infer speaker
output or long-session reliability from scheduled coverage.

### Separate audio replay

After closing and rechecking both campaigns, add the existing
[field and OpenAL analysis](../test/rust-regions/gap-context.mjs)
to the scalar study. Join clocks **after capture**. Check all ten
browser records in a separate E run, two diagnostic and eight without
execution markers. The per-arm scalar image digests matched the
second campaign. All new CPU results are excluded from the comparison.

A 5.30 ms hole appeared in the second D visit without execution
markers, 2.267 seconds into gameplay. The other nine visits showed
no uncovered gameplay audio. The first buffer after the gap had
zero lead. The observation spans 102.57 ms between clock samples
and includes the preceding 50 ms when looking for a nearby long
field. That field lasted 43.55 ms and consumed 14.31 ms of emulation
thread CPU. The two slow fields in the first period spent 47.21 ms
off CPU in total. These observations support investigating scheduling
and GPU waits together. They cannot identify which field caused the
gap. Keep this as a playback concern for D. The small sample does
not establish a systematic audio regression or equivalence to any
previous 4.35 ms event.

## Decision

Keep C as a research control. The combined path regressed in every
order in the scene that determines the native median. Retire that
combination from further expansion. Preserve B for attribution.
No change to the C++ fallback, packaged compiler, release pin or
production policy follows from this experiment.

From arm C's measured median, reaching 3.5× requires 6.2% less
emulation-thread CPU. The remaining reductions are 19.6% for 3×,
33.0% for 2.5× and 46.4% for 2×. Only scene C reached 3× and its
control already did so.

The new evidence supports testing longer regions that can share
guards and retain values across control-flow boundaries. First
locate actual host time in adjacent work and separate the cost of
speculation from the cost of a changed function layout. In particular,
avoid charging the full CPU share of a containing function to one
candidate. Prioritize a measured opportunity large enough to justify
the startup cost. Verify paired results and playback through ROMD
before considering any release change.

## Reproduce

Use the [pinned core and reference worker](word-spans.md#reproduce)
and the matching [historical and cumulative inputs](native-paths.md#reproduce).
Keep source captures, media, states, generated binaries and raw
ledgers in private directories. Verify the SHA-256 values of the
workers. Use a fresh directory for each command that records a study
or an isolated Chromium trace.

| Worker | SHA-256 |
| --- | --- |
| Placement and reference | `5ded86e9d28b17bcd49999ac065eb1691a402315aa8b9039a0118acdb08551c6` |
| Research scalar example | `5f49a7c665d5645d568c7cd622ad51ab48e53297ee3ba3dadab1ca1fc92d9c00` |

```sh
umask 077
unset DOLPHIN_PLACEMENT_WORKER DOLPHIN_REFERENCE_WORKER
npm run check:compiler
node test/compiler-oracle.mjs
oracle=test/rust-regions/analysis-oracle.mjs
DOLPHIN_SCALAR_RUN=1 DOLPHIN_BIAS=1 DOLPHIN_ENDIAN=1 DOLPHIN_LANES=1 \
  DOLPHIN_GATHER_STORE=1 DOLPHIN_CYCLE=1 DOLPHIN_DEFERRED_CR=1 node "$oracle"
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_PLACEMENT_WORKER="$worker" DOLPHIN_REFERENCE_WORKER="$worker"
node "$oracle" --scalar-run
node "$oracle" --scalar-runs "$reference" "$cumulative" "$original" "$blockCounters"
for scene in D E; do
  node "$oracle" --scalar-runs "$reference" "$repeat" "$original" "$blockCounters" "$scene"
done
node "$oracle" --scalar-runs "$reference" "$cumulative" "$original" "$blockCounters" B "$trace"
```

For the CPU comparison use the measured source revision `5549984`.
Reserve the GPU and original physical cores throughout each study.
Run `taskset -c 0 node test/qualification/hardware/workload.mjs "$pid" 8-11`
against each live study process in a separate terminal on the original
host. Preserve the original order when [recovering an interruption](bias.md#reproduce)
and substitute `scalar` for the design name.

```sh
export DOLPHIN_LINUX_GPU=1
runner=test/rust-regions/gather-study.mjs
node "$runner" scalar run "$out1" "$reference" "$cumulative" "$INPUTS" all >"$out1-report.json"
node "$runner" scalar run "$out2" "$reference" "$cumulative" "$INPUTS" DBCEA >"$out2-report.json"
for out in "$out1" "$out2"; do
  node "$runner" scalar check "$out" "$reference" "$cumulative" >"$out-check.json"
  cmp "$out-report.json" "$out-check.json"
done
node "$runner" scalar repeat "$out1" "$out2" "$reference" "$cumulative"
```

For the separate scene E audio check, use the subsequent revision
with post-capture audio analysis, `77a832a`. Keep that output separate from
the CPU comparison. Inspect only aggregate gap and field durations
in the private reports.

```sh
node "$runner" scalar run "$audio" "$reference" "$cumulative" "$INPUTS" E >"$audio-report.json"
node "$runner" scalar check "$audio" "$reference" "$cumulative" >"$audio-check.json"
cmp "$audio-report.json" "$audio-check.json"
```
