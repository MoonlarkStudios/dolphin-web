# Holding scalar singles across a block prefix

**Experimental, December 21, 2026.** Keep both layouts as offline
controls. The [five-scene screen](#five-scene-coverage) found six
independently verifiable edits across four functions. The median
sampled CPU share for those entire functions was 0.19%. The initial
[offline selection](native-paths.md#scalar-register-lifetimes)
chose a sequence starting at the first of three entries in C and
another at the eighth of 33 in E. C and E retain their original
comparison, conditional branch and cycle accounting. Both experiments
increase installed code size. No gameplay speedup is established.

## Contract

The [planner](region-optimizer/src/scalar_prefix.rs) accepts up to
64 instructions, starting with a load, with no incoming FPR dependencies,
stores, recording arithmetic or fused operations. Limit the plan to four
stable GPR bases. Loads sharing a base must have displacements congruent
modulo four. Check alignment of the actual address and include the last
byte of the highest word in the range check. Preserve guest order even
when the addresses alias. Accept only the cached alias of MEM1 under
the existing region mapping and cache contract.

The [binding](../test/rust-regions/scalar-prefix.js) verifies the live
source, analyzer packet, build, ownership and heap bases. It accepts
only complete prefixes ending in arithmetic before a compare and
conditional branch. The [Rust scanner](region-lowering/src/scalar.rs)
requires the original FP gate, GPR prologue, sealed instruction shapes,
helper arguments and charges. Verify the exact offset and type of
every RAM, L1 and helper relocation. Recheck current source at handoff.

The original bytes differ after the five-pass compiler shortens the
aligned RAM guards. E also changes the dispatch head. For one selected
owner, independently repeat the five stages, recognize the reduced
guard form immediately after the first stage and require the independent
result to equal the batch result. Rebase on a typed helper. Every byte
and relocation in that interval must survive intact. Include this extra
verification in preparation cost when evaluating the candidate.

The [emitter](wasm-emitter/src/scalar_prefix.rs) appends private
locals and stages every result until the last check. The successful
path publishes both lanes of each final FPR once. A refusal reaches
the original first load with no committed effects. The surrounding
block still owns budget exits, the comparison and any exception.

* Require FPRF off, nearest rounding, FP, IR, DR, LSQE, big-endian
  memory and no pending exceptions. The [linked FE contract](paired-call.md#the-mode-difference-in-b)
  allows either or both FE bits when all exception enables and FEX
  are clear. The earlier stricter prototype refused those modes.
* Each operand is a checked zero or normal single. The C factor already
  has at most 24 significant bits. Use individual Wasm `f32` operations
  for `fmuls`, `fadds` and `fsubs`. Preserve signed zeros. Reject
  infinities, NaNs and subnormals, including intermediate results.
  For products, require a zero factor to admit zero and refuse the
  minimum normal magnitude. A smaller exact product can round up to
  that value when Dolphin would flush it under NI before rounding.
* Clear FI and FR once after any successful multiply, even when a later
  operation overwrites the product. The other accepted instructions
  preserve those flags. Leave all other FPSCR bits to Dolphin.
* Early checks branch on the first numerical refusal. Combined checks
  accumulate a failure bit and branch once before publication. Both
  validate all addresses first. Later speculative operations can only
  read ordinary RAM and perform nontrapping arithmetic.

## Evidence

The [linked oracle](../test/rust-regions/scalar-prefix-oracle.mjs)
ran four synthetic programs with FPRF off. For each of 59 scenarios
it compared ten executions with Dolphin's interpreter. These were
the original and batch controls plus both Rust layouts on each,
with and without markers. The scenarios comprised 28 completions,
26 fallbacks and five entry or budget exclusions. Checks include
the full oracle snapshot, NPC, downcount and MEM1. A separate state
copy at the first fallback instruction checks for premature writes.

Coverage includes both compare outcomes, secondary entry, a forward
transfer with and without remaining budget, both alignment fault
positions, signed zero, overflow, underflow, NaNs, all three masked FE
modes, earlier flag writers and destination aliases. Altered source,
relocations, analysis and batch bytes failed binding. With FPRF on,
all four fixtures refused direct compilation. That mode has no direct
execution result.

The [offline replay](../test/rust-regions/scalar-replay.mjs) reconstructs
the selected owners from complete source occurrences. Every repeated
suffix must agree. It verifies the frozen worker, analyzer, roster,
original linked body and hints against the retained module after
relocating the heap. Reassemble each arm as a single owner with the
same entries and validate it. Compile in isolated CPU-only Chromium
with eager TurboFan and inlining disabled. No captured program executes.

| Scene | Layout | Sequence Wasm bytes | Successful lane writes | Module growth | Owner instruction bytes | Basic blocks | Gap spills / reloads |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| C | Five passes | 7,569 | 54 | 0 | 51,672 | 1,223 | 42 / 811 |
| C | Early | 1,698 | 26 | +1,719 | 53,948 | 1,372 | 44 / 817 |
| C | Combined | 1,651 | 26 | +1,671 | 54,152 | 1,239 | 46 / 818 |
| E | Five passes | 3,324 | 22 | 0 | 87,352 | 2,442 | 119 / 1,359 |
| E | Early | 808 | 10 | +815 | 88,352 | 2,511 | 119 / 1,359 |
| E | Combined | 795 | 10 | +802 | 88,560 | 2,458 | 119 / 1,362 |

Successful lane writes follow from two writes per original definition
and two per distinct final destination. Whole-function indexed FPR-like
writes increased by 26 and 10 respectively because the original path
remains. The E repeat returned the same counts. Scheduled gap moves
can change at final encoding. The isolated owner loses its original
module neighbors, which can affect call targets and inlining.

Combined checks added just 16 basic blocks in each owner. They also
added 204 and 208 instruction bytes over early checks. These two
owners were selected by estimated arithmetic volume. That ranking
can miss cheaper but more widely applicable compiler opportunities.

## Five-scene coverage

Use the cumulative five-pass CPU samples and transfer roster from the
placement study, before FIFO acceleration. Include sampled multi-entry
functions containing a displacement-based memory operation. Require
a positive start count in the earlier block probe and identical entry
order, source operations and block cuts. The first captures excluded
128 unmatched labels in A and 57 in E. Matched labels with zero starts
are counted separately. An earlier start does not prove that the
prefix completed or that a guard would have succeeded.

The [coverage screen](../test/desktop/machine/scalar-coverage.mjs)
asks the Rust emitter for the longest accepted prefix ending in
arithmetic. **Flexible** allows any following instructions, including
no suffix. It estimates what changing the continuation rule alone
could reach. **Strict** requires exactly the comparison and branch
used by the current binder. **Assembled** additionally requires the
source, retained code, independent lowering and assembly checks for
both layouts. Each percentage includes the whole sampled function
once per column, even when several labels qualified. The columns
overlap. None measures removable CPU.

| Scene | Flexible labels | Flexible CPU | Strict labels | Strict CPU | Assembled labels | Assembled CPU | Prior starts at assembled labels |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 20 | 3.425% | 3 | 0.283% | 0 | 0.000% | 0 |
| B | 35 | 1.932% | 7 | 0.652% | 1 | 0.098% | 19,782 |
| C | 14 | 1.339% | 4 | 1.014% | 1 | 0.785% | 460,188 |
| D | 21 | 1.158% | 3 | 0.259% | 1 | 0.190% | 1,218,385 |
| E | 36 | 2.043% | 4 | 0.416% | 3 | 0.400% | 1,130,500 |
| D repeat | 21 | 1.417% | 3 | 0.404% | 1 | 0.319% | 1,218,385 |
| E repeat | 34 | 2.041% | 3 | 0.447% | 3 | 0.447% | 1,130,500 |

Of the 21 strict labels in the first five captures, nine belonged to
owners exceeding the binder's 256 analyzed-operation limit, including
repeated suffixes. Six more lacked retained Wasm even after checking
other functions in the same module. All six remaining labels passed
original and batch binding. Together they cover 2,828,855 of 2,932,525
prior starts (96.5%). E's three edits were assembled independently
against one verified control. Their combined installation remains
untested. Isolated module growth ranged from 537 to 1,719 bytes with
early checks and 532 to 1,671 bytes with combined checks.

B's retained module came from a sampled sibling. Its reconstructed
function differed at two reciprocal-square-root table addresses.
The [linked table check](../test/rust-regions/linked-tables.mjs)
initializes the pinned analysis player's static data on demand. It
verifies all 32 coefficient pairs at each link's own address using
the existing placement proof. Only the recognized address operands
can differ. The remaining bytes, operand widths, call targets and
branch hints must match. No guest code runs in this check.

**Decision.** The five primary scenes give median whole-function
shares of 1.93% flexible, 0.42% strict and 0.19% assembled. Expanding
the source limit alone would recover little observed volume. D's
repeated sample also shows why a high start count gives a poor
estimate of CPU savings. Defer a dedicated scalar timing campaign.
Prioritize the [cross-function register experiment](register-run.md)
and the [public paired-single callee](native-paths.md#public-callee-with-and-without-fifo-acceleration).
Revisit scalar code when a larger region can retain more results
across its outgoing edges. The [later paired-single comparison](native-paths.md#repeated-five-scene-comparison)
measured 3.757×. Reaching 3× requires about 20.2% less thread CPU.

## Arithmetic before a store

**December 22.** The largest [previous B sequence](native-paths.md#experiment-choice)
has its only store at the end. A prospective replacement could stop
before it. Dolphin would retain the store, fault path and continuation.
This would still require proving that the original instruction sees
the correct register values at the boundary.

The [Rust screen](region-optimizer/src/scalar_prefix.rs) removes only
a contiguous suffix of non-updating stores from a maximal scalar run.
The remaining body must end in arithmetic. Apply the same 64-word limit,
nonzero bases, four-base guard budget, compatible displacements, local
operands and minimum of two arithmetic operations as the prefix planner.
The screen can count fused forms but cannot construct an executable plan
for them. The direct emitter still rejects all four. No store participates
in input or base counts for the read-only portion.

Run the [existing scalar analysis](native-paths.md#reproduce) with
`--scalar` after rebuilding the classifier. Read `scalar.windows` from
each row. The two passes over the archived weighted five-pass captures
produced identical reports. Require at least one overwritten arithmetic
result and observed paired lane stores in each arithmetic instruction's
retained success arm. Record missing bodies separately. No retained
body in this screen had incomplete publication evidence.

| Scene | Eligible spans | Unavailable | Confirmed | Owners | All | Interior | Before stores | With fused arithmetic |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 17 | 1 | 16 | 15 | 4.451% | 1.831% | 0 | 3.870% |
| B | 32 | 8 | 24 | 19 | 3.999% | 3.513% | 2.474% | 3.030% |
| C | 18 | 10 | 8 | 8 | 1.016% | 0.217% | 0.043% | 0 |
| D | 10 | 5 | 5 | 5 | 0.532% | 0.367% | 0 | 0.381% |
| E | 21 | 0 | 21 | 8 | 0.894% | 0.563% | 0.059% | 0 |

Percentages charge each confirmed enclosing function once per column
against all sampled browser thread CPU. Categories can overlap, even
for separate spans in a single owner. Earlier matched block starts
cannot prove execution reached an interior operation or its successful
arm. The ordinary candidate rankings still refer to the earlier, wider
screen. These captures predate the cumulative FIFO and paired-callee
experiments. They cannot measure a change in current gameplay cost.

The median whole-owner share is 1.016%. The part just before a store
reaches 2.474% in B across two owners but at most 0.059% elsewhere.
Keep B as a correctness case for future interior lowering. Defer
specialized fused emission until an execution profile can attribute
enough removable loads, stores and rounding work to these intervals.

## Reproduce

Use the [private native-path inputs](native-paths.md#reproduce), frozen
five-pass worker and linked analysis core. Coverage also needs the
[audited analysis player](gather-store.md#reproduction) for cross-link
table verification. The final output directory for `--scalar-replay`
is optional. Supplying a new directory enables Chromium diagnostics.
Protect it as private compiler evidence.

```sh
umask 077
npm run check:compiler
export DOLPHIN_REFERENCE_WORKER="$worker"
export DOLPHIN_PLACEMENT_WORKER="$worker"
oracle=test/rust-regions/analysis-oracle.mjs
node "$oracle" --scalar-prefix
node "$oracle" --scalar-coverage "$reference" "$cumulative" "$original" "$blockCounters"
for scene in D E; do
  node "$oracle" --scalar-coverage "$reference" "$repeat" "$original" "$blockCounters" "$scene"
done
for scene in C E; do
  node "$oracle" --scalar-replay "$reference" "$cumulative" "$original" \
    "$blockCounters" "$scene" "test-results/scalar-$scene"
done
node "$oracle" --scalar-replay "$reference" "$repeat" "$original" \
  "$blockCounters" E test-results/scalar-repeat-E
```
