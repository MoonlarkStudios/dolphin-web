# Reusing a word range check across integer operations

**Both selected triples execute on the direct path.** The [earlier address
census](live-regions.md#reusing-a-base-register) allowed unrelated memory
operations and counted candidate addresses before Dolphin chose between
RAM and a helper. This narrower study asks which uninterrupted guest
instruction sequences a direct Rust backend could guard before any
side effect. Only a separate, opt-in study can install the two
selected groups. The production compiler and C++ control are unchanged.

## Selection and evidence

* The [planner](region-optimizer/src/word_span.rs) starts on a
  non-updating `lwz` or `stw` with a nonzero address register. It permits
  non-recording [integer assignments](powerpc-ir/src/integer_block.rs)
  between transfers. All displacements must agree modulo four. Stop
  before a base write, a change of address register or another unsupported
  operation. Trim trailing arithmetic and restart at the next instruction.
  Never combine two entry blocks or count overlapping spans.
* A general fast path must first check the mode, exception state and
  mapping. Add the lowest signed displacement with 32-bit wrap and
  preserve Dolphin's alignment behavior. The pinned word-load template
  permits unaligned reads. Check the full interval
  including the last byte against one allowed RAM view without wrapping
  the end. Rejecting the group must leave every original operation
  available. Preserve the order and width of guest accesses, even if
  multiple words refer to the same address.
* The [offline screen](../test/desktop/machine/word-spans.mjs) uses the
  [same joins](../test/desktop/machine/placement-blocks.mjs) as the stack
  study. Validate the original block census against the unmodified CPU
  capture. Match the cumulative placement CPU and transfer captures to
  each other. Require identical ordered entries, operation occurrences
  and block lengths before using older block counts. Omit mismatches
  and unreached blocks. Only sampled multi-entry memory owners contribute.
* For a span with `n` accesses, multiply the earlier block starts by
  `n − 1`. This gives the number of checks that could disappear **if**
  every visit reaches every access, every access still needs a check,
  and a single guard succeeds. The block counters can include warmup.
  An earlier block exit, unaligned address, MMIO or FIFO write can
  defeat the estimate. No CPU sample is divided according to hit counts.

## Five scenes

The first four numeric columns are hypothetical redundant checks in
millions. Each span goes into one length bucket. The fourth column
is a subset of the third where no four accesses are adjacent. The
last two columns are percentages of sampled emulation-thread CPU for
the entire functions containing a reached match, counted once per column.
They include other blocks and useful work.

| Scene | Two | Three | Four or more | Newly found without four adjacent | CPU with four or more | CPU with newly found spans |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 80.75 | 10.50 | 13.15 | 2.65 | 3.56% | 1.75% |
| B | 55.78 | 50.77 | 90.53 | 29.26 | 10.78% | 2.74% |
| C | 49.66 | 56.36 | 47.20 | 25.25 | 13.67% | 6.64% |
| D | 211.65 | 308.79 | 153.19 | 49.53 | 12.20% | 7.00% |
| E | 69.90 | 30.91 | 15.74 | 5.41 | 3.48% | 2.04% |

Pairs and triples account for 54–87% of these opportunities. For
scale, take 1% of the cumulative CPU clock and divide by the estimated
checks for spans with four or more transfers. At these counts each
such check would have to save 9.10, 1.07, 1.48, 1.20 and 8.27 ns in
A–E respectively to lower total CPU by 1%. These are break-even
requirements under the assumptions above. They give no estimate of
a guard's measured cost. The 24.024 guest seconds in each sample and
the separate block window need not have the same execution mix.

## A narrower test in D

Use the existing [load-group compiler](analysis.md#grouped-word-loads)
as a control. Restrict the screen to maximal eligible spans beginning
at a public block label, with exactly two to four uninterrupted loads.
Longer spans and interleaved arithmetic are excluded even if a shorter
prefix could be compiled. This screen checks the guest shape only.
The actual adapter must still recognize cached locals and relocations.

| Scene | Prior starts, M | Starts with three loads, M | Whole-owner CPU for triples |
| --- | ---: | ---: | ---: |
| A | 7.29 | 0.44 | 0.40% |
| B | 29.79 | 10.20 | 3.95% |
| C | 12.19 | 3.70 | 5.71% |
| D | 101.11 | 55.00 | 12.93% |
| E | 8.30 | 2.77 | 1.30% |

Two six-instruction blocks in D accounted for 24.03 and 24.00 million
prior starts. Their owners accounted for 5.14% and 5.26% of thread CPU
in one cumulative capture, 3.80% and 5.36% in the repeat. Both joins
reuse the same earlier hit counts. **Neither cumulative transfer
capture observed a direct route to either exact label.** This counts
instrumented local linked calls and external chains returning a handle.
Internal branches, indirect transfers and skipped sites can still reach
the labels. The report includes the skipped call count and absolute
counter drift from sequential reads. Both D captures skipped 52 call
sites. Their absolute drift totals were one and seven counts respectively.
The transfer counters cannot
confirm the old frequency. Instrument only these block starts, direct
RAM admissions and completed loads before investing in a wider emitter.
Investigate how much state can remain live on the following edge.
Keep all indirect and alternate entries available. A broad policy for
spans of four or more has little support in A and E.

## Replaying the two sites

Both blocks belong to one module with 10 functions owning 84 public
entries. Three words inside an owner's instruction range were missing
from the recorded operations. Filling those gaps with invented
instructions could change translation. The [source reader](../test/desktop/machine/checkpoint-source.mjs)
uses the pinned save-state validator in memory, locates one unique
MEM1 view and verifies all distinct sampled words against that view.
The two D captures matched 109,477 and 109,370 words respectively.
The [offline replay](../test/rust-regions/load-replay.mjs) also checks
every entry, length and ordered operation in the module, including
repeated suffixes. It never executes the recovered guest code.

| Module | Wasm bytes | Change from control |
| --- | ---: | ---: |
| Weighted placement and five passes | 86,688 | 0 |
| Two direct groups after those passes | 86,989 | +301 |
| Diagnostic with maximum-width counter offsets | 87,325 | +637 |

Both replays reproduced the retained control byte for byte after heap
relocation. The two unmarked edits add 150 and 143 body bytes plus
eight bytes of module metadata. The measured diagnostic size depends
on counter addresses. These are validated Wasm sizes. They do not
measure optimized host instruction bytes.

The [browser probe](../test/rust-regions/load-live.js) binds the same
two edits to the live translation and checks their unmarked output
against the offline replay. It counts starts, fast admissions, fast
completions, fallback entries, original helper calls and arrivals at
the unchanged suffix separately for each site. A partial miss can use
one to three helpers. Suffix entry does not prove block completion.
Counter snapshots bracket the measurement and may include extra
execution at its edges. Each snapshot checks the final count before
reading the group and the start count after it. A zero at one site
is reportable. Two untouched sites fail the executed-code check.

## Scene D admission and timing

On December 21, three fresh diagnostic launches reached both sites.
All starts took the fast path, completed all three loads, and reached
the original suffix. No launch needed a helper or the original slow path.

| Probe | First group | Second group | Completed loads |
| --- | ---: | ---: | ---: |
| Initial | 24,090,938 | 24,055,461 | 144,439,197 |
| Before rotation 0 | 24,026,359 | 23,990,721 | 144,051,240 |
| Before rotation 1 | 24,004,330 | 23,969,283 | 143,920,839 |

Each rotation used the same frozen harness as its own admission probe.
Each completed group can remove at most two checks. Placement, the
five-pass batch, entry ownership and selected source stay fixed. All
four browser arms construct both candidates during preparation. Only
the selected fragments enter assembly. The worker returns a separate
digest of the installed pair, including any unchanged sibling. Replay
checks both timing edits independently against each of the two saved
modules. Timing rejects marked code and counter results.

| Arm | First group | Second group | Module bytes |
| --- | --- | --- | ---: |
| A | Original | Original | 86,688 |
| B | Direct | Original | 86,842 |
| C | Original | Direct | 86,835 |
| D | Direct | Direct | 86,989 |

Rotation zero launches A B N C D and D C N B A. Each order has its own
native N. Compare CPU milliseconds per guest second within each order.
Compare D with A for the net change, B with A and D with C for the
first group, C with A and D with B for the second.

### Results on the five-pass control

CPU milliseconds per guest second on the emulation thread. N is the
fresh desktop control in that row. Negative changes favor the edit.

| Rotation | Order | A | B | C | D | N | B/A | C/A | D/A |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | ABNCD | 785.49 | 781.67 | 757.48 | 770.24 | 190.91 | −0.49% | −3.57% | −1.94% |
| 0 | DCNBA | 802.91 | 749.63 | 804.53 | 761.81 | 191.08 | −6.64% | +0.20% | −5.12% |
| 1 | BCADN | 782.32 | 791.96 | 765.65 | 761.09 | 193.84 | +1.23% | −2.13% | −2.71% |
| 1 | NDACB | 772.56 | 766.05 | 757.56 | 760.91 | 193.21 | −0.84% | −1.94% | −1.51% |

The mean within-order change for both groups was −3.53% in the first
rotation (4.158× to 4.011× native) and −2.11% in the second (4.017×
to 3.932×). The test harness gained a separate CR experiment between
rotations, changing the build identity. Both ledgers passed independent
replay. Their selection profiles matched byte for byte. All 16 browser
launches reported identical placement, batch and plan identities.
For each arm, both candidate and applied identities also matched across
rotations. Keep the estimates separate. The browser adapter identity was
not captured, although the harness required a hardware adapter.

All 16 browser launches sustained real time with 1,440 fresh pictures
and zero uncovered scheduled gameplay audio. Warmup gaps persisted.
Comparing D with A, the field P99 difference ranged from −0.79 to
+0.02 ms, the worst field grew by 0.01 to 2.99 ms and the reported drop
count changed by at most one. Renderer RSS differences were within
4.1 MiB. Preparation took 84–365 ms longer in D. This includes many
other tasks. All four arms built both candidates in 3.42–6.43 ms.
The measured installation difference ranged from −10.0 to +11.2 ms.

**Keep for a cumulative experiment.** Each single edit lost at least
one comparison against A. Even the incremental effect of adding the
first group to C changed sign twice. The joint result is promising,
but the harness also changes Wasm layout. It does not isolate memory
checks from code generation or establish a gain for a different scene.
Before expanding, compare the pair on top of the retained FIFO and
paired-single optimizations, including a same-size layout control.
Keep the two selected sites and the checkpoint reader private.

## Equal-size control on the cumulative compiler

**Keep both sites experimental.** On December 22 UTC we tested the
incremental benefit over the combined paired-single and FIFO path.
The earlier five-pass comparison lacked an equal-size control. Its
results cannot isolate the cost of the two RAM guards.

These arm names apply only to this second study. All four run the same
placement, five passes and preparation for the alternatives. A retains
the five-pass translation. B adds the direct paired-single kernel in a
separate module and the audited FIFO helpers. C adds padding to B while
keeping all six original loads. D replaces the padding with the direct
groups and their original fallback. N is the matched native run.
The two captures independently reproduce each installed fragment.
The padding uses a relocated RAM constant, drop and no-ops. Before FIFO
linking, C and D match byte for byte outside the two edited spans,
including all other bodies, heap records and branch hints.

Two separate marked launches observed 144,062,676 and 144,210,810
completed direct loads, with zero misses. Both also reached the
paired-single fast path over 388,000 times. The 16 browser timings
and four native runs exclude these markers. Negative values mean
less emulation-thread CPU per guest second in the first arm.

| Order | Direct vs B | Padded vs B | Direct vs padded |
| --- | ---: | ---: | ---: |
| A B N C D | −0.603% | −0.227% | −0.378% |
| D C N B A | +0.321% | −0.154% | +0.476% |
| B C A D N | −0.229% | −1.424% | +1.212% |
| N D A C B | −3.349% | −1.959% | −1.417% |
| Mean | −0.965% | −0.941% | −0.027% |

The mean of the four native ratios was 3.916× for B, 3.879× for C
and 3.878× for D. The final order accounts for most of D's advantage
over B. The padding won all four comparisons with B, but its effect
also varied by rotation. Residual activity averaged 4.1–4.2% in the
timing windows. There were only two independent launch rotations.
Neither padding nor guard sharing merits a release change.

All browser runs delivered 1,440 fresh pictures at 99.96–100.04%
speed and had zero uncovered scheduled gameplay audio. Relative to B,
D averaged 353 ms more preparation, 86 ms more warmup audio gaps,
0.074 ms higher P99 field time and 2.24 MiB higher renderer RSS.
The P99 and RSS differences reversed across rotations. This is an
engineering replay of D only. It does not qualify ROMD or speaker output.

### Optimized code

The [compile-only diagnostic](../test/rust-regions/load-code.mjs)
relocates the rebuilt module back to the captured heap bases. It
applies the audited browser FIFO emitter to 105 sites via three
private helpers (+811 Wasm bytes). It never installs or executes
the result. Two independent captures gave identical aggregate
results in isolated eager TurboFan compilation on Chrome 145.0.7632.6.

| Arm | Wasm module | First owner | Second owner | Ten owners and inner dispatcher | Spills / reloads across the two owners |
| --- | ---: | ---: | ---: | ---: | ---: |
| B | 87,499 | 54,424 | 65,976 | 338,360 | 471 / 1,823 |
| C | 87,800 | 54,568 | 68,336 | 340,864 | 474 / 1,827 |
| D | 87,800 | 54,696 | 68,488 | 341,144 | 478 / 1,831 |

Size columns after Wasm count optimized instruction bytes. The
eleven-function sum excludes wrappers and separately compiled FIFO
helpers. Spill and reload counts are static allocated moves. All
eleven functions retained the same recorded top-level inlining
decisions. Counts for the eight unchanged owners and dispatcher
also matched. Padding alone changed code generation inside both
edited functions, including the call mix. Direct guards added
another 280 instruction bytes and four spills and reloads apiece
in aggregate. This replay cannot establish actual runtime tiering,
instruction cache behavior or the cause of the small timing changes.
Keep equal-size controls for future experiments on these large owners.

## Reproduce

Use the [block counter captures](multi-entry.md#reproduce-locally) and
[cumulative profiles](placement-profile.md) for the same fixtures.
The optional scene argument precedes the two historical directories.
Keep the source captures private. The JSON lines contain aggregates.

```sh
npm run check:compiler
study=test/desktop/machine/word-spans.mjs
node "$study" "$cumulative" "$original" "$blockCounters"
node "$study" "$repeat" D "$original" "$blockCounters"
node "$study" "$repeat" E "$original" "$blockCounters"
```

For the two-site check, use the [frozen worker and linked analysis
core](register-run.md#reproduction-and-decision-rule), the closed
factorial study with its audit, and the matching private inputs.
Both cumulative directories must contain distinct D browser and
transfer captures. Keep the worker, build and all inputs fixed.
The first command below after setup only replays saved data.

```sh
umask 077
export DOLPHIN_REFERENCE_WORKER="$worker"
export DOLPHIN_PLACEMENT_WORKER="$worker"
runner=test/rust-regions/load-study.mjs
args=("$reference" "$cumulative" "$repeat" "$original" "$blockCounters" "$INPUTS")
node "$runner" prepare "${args[@]}"
```

Reserve the GPU and the original physical cores before recording.
Use a new private directory. Verification repeats the offline checks,
including capture identities, and prints aggregate counts only.

```sh
out=test-results/load-study
DOLPHIN_LINUX_GPU=1 node "$runner" record "$out" "${args[@]}" >"$out-summary.json"
node "$runner" check "$out" "${args[@]}" | cmp - "$out-summary.json"
timing=test-results/load-order-0
export DOLPHIN_LINUX_GPU=1
node "$runner" run "$out" "$timing" 0 "${args[@]}" >"$timing-summary.json"
node "$runner" score "$out" "$timing" 0 "${args[@]}" >"$timing-check.json"
cmp "$timing-summary.json" "$timing-check.json"
```

Keep probe and timing directories private. Use another rotation (1–4)
to shift launch positions. For interrupted orders follow the
[return study](private-return.md) recovery procedure without the
`returns` selector. Any build change requires a fresh probe for new
launches. A completed ledger can be scored offline against the original
build identity if both replays and the marked proof still match.

For the cumulative study use the same inputs, the pinned FIFO emitter
and the paired-single compiler. Use new directories for each rotation.
The final diagnostic needs only the captures, linked analysis build and
matching browser. Keep its Wasm and traces private.

```sh
node "$runner" cumulative prepare "${args[@]}"
for rotation in 0 1; do
  out="test-results/joint-$rotation"
  timing="$out-orders"
  node "$runner" cumulative record "$out" "${args[@]}" >"$out-probe.json"
  node "$runner" cumulative check "$out" "${args[@]}" | cmp - "$out-probe.json"
  node "$runner" cumulative run "$out" "$timing" "$rotation" "${args[@]}" >"$timing.json"
  node "$runner" cumulative score "$out" "$timing" "$rotation" "${args[@]}" | cmp - "$timing.json"
done
node test/rust-regions/analysis-oracle.mjs --load-code \
  "$reference" "$cumulative" "$original" "$blockCounters" "$INPUTS" test-results/joint-code
```
