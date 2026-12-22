# Direct compilation through a conditional return

## Matching multiple browser entries to JIT64

The [block counters](multi-entry.md) distinguish a block that actually
ran from an unused entry in the same function. For this experiment
the [matcher](../test/desktop/machine/exact-regions.mjs) requires
every entry to have run in the separate probe. It then looks for two
kinds of match in the sampled native block inventory.

- A **joined** match requires a single touching native block with the
  same start, length and every ordered PC and word, contiguous across
  all browser block boundaries.
- A **separate** match requires one unique native block per entry with
  exactly that block's ordered source. A match with other touching
  native blocks is excluded from the ranking.

The comparison uses whole-function CPU on the browser side. Native
totals count each matching block once. An unobserved JIT64 translation
could contain some of the same instructions. Separate counters cannot
prove identical path frequencies between launches. These estimates rank
candidates for direct compilation. They cannot predict the resulting
CPU saving.

The five sampled scenes yielded five qualifying functions. A sixth
structural match in D had an unvisited entry. The lack of exclusive
matches in A, B and C limits how far we can generalize this study.

| Scene | Browser rank | Match | Guest operations | Thread share | Browser CPU | Native CPU |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| E | 3 | Joined | 6 | 2.245% | 13.749 | 1.541 |
| E | 1 | Separate | 13 | 2.986% | 18.285 | 6.287 |
| D | 102 | Separate | 14 | 0.092% | 0.779 | 0.167 |
| D | 531 | Separate | 14 | 0.021% | 0.180 | 0.167 |
| D | 1540 | Joined | 6 | 0.005% | 0.043 | 0.042 |

CPU here and below is emulation-thread milliseconds per guest second.
The largest estimated difference, 12.21 ms, occurred at E rank 3.
Two browser entries cover a single native JIT block. The second
block ran almost as often as the first. At E rank 1 each block
accounted for roughly half the activations. The first issues an
indirect linked call. The second handles its continuation. A naive
fallthrough optimization there would skip the callee.

### What the machine code shows

The [isolated browser comparison](../test/desktop/machine/region-code.mjs)
uses the [same Chromium diagnostic](machine-code.md#what-the-instruction-listings-show)
as the paired-single study. These figures describe selected instructions
after register allocation in an offline optimized compile. A native
listing uses the actual captured near bytes and includes padding. Neither
native match had far code.

| E rank | Native bytes | Native instructions | MOVBE | Native calls | Wasm bytes | Browser instruction bytes | Browser indirect calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 3 | 144 | 35 | 2 | 0 | 609 | 1,000 | 2 |
| 1 | 224 | 47 | 6 | 1 | 1,103 | 1,804 | 6 |

The 144-byte native block combines both word loads, comparison and
conditional return with the optional add and final return. Each
`MOVBE` combines a memory access with a byte swap. The C++ browser
listing retained two left and three right 32-bit rotates and three
reads and four writes at the downcount displacement. These are static
sites across all arms. They cannot establish which helpers executed.

## One public function, two entries

The [decoder](powerpc-ir/src/word_return.rs) accepts two `lwz` operations
whose addresses are available at entry, unsigned `cmplw` and a conditional
non-linking `bclr` testing the compared field for equality or inequality.
The second entry is an `addi` and an unconditional `blr`. A first load
that supplies the base for the second load prevents admission. A second
load overwriting the same destination supplies its final value.

The [adapter](../test/rust-regions/word-return.js) uses the complete
verified source and both ANA1 records. The [shell check](region-lowering/src/word_return.rs)
verifies the original head, writebacks, branch exits, charges and return
protocol. The [Rust emitter](wasm-emitter/src/word_return.rs) produces
the whole public function. The private function retains the original
C++ code and relocations. A direct entry to the second block skips
both RAM checks and loads.

Rust checks both effective addresses against the pinned MEM1 aliases
before any guest effects. It preserves guest order, swaps the two
words and uses live local values for the comparison. Its lazy condition
field requires XER.SO clear. Processor mode and pending fault checks
delegate to the original code on refusal. The fast path assumes the
same layout, mapping and execution mode as the pinned test player.

The common fallthrough checks the budget after four cycles and enters
the second block directly. It keeps PC, NPC and the remaining budget
in locals across the edge. The add and return cost another two cycles.
A return to either internal entry stays local while the budget permits.
A later refusal publishes completed work. Initial refusal preserves
even an incoming NPC different from the PC. Exhaustion precedes a
nested return to the caller. For an external depth-zero return, the
original dispatcher sees the published address and misses both entries.

The [linked differential](../test/rust-regions/word-return-oracle.mjs)
compares architectural state and MEM1 across 115 scenarios per
floating-point flag mode. It includes register aliases, both RAM
views, unaligned and boundary reads, wrapping, overlapping addresses,
both branch polarities, nested callers, alternate entries, budget
stops, internal returns and a later guard failure. With FPRF off,
both plain and marked Rust code run alongside the original, and
one unsupported dependency is refused. Three additional pending-fault
cases check exact C++ delegation only. With FPRF on, all 15 programs
are refused by the adapter and the C++ control remains in use.

## Scene E pilot

The [gameplay runner](../test/rust-regions/gameplay.mjs) completed
seven launches. An unscored counter replay recorded 64,198,096 first
block visits, 64,184,875 second block visits and zero entry refusals.
Both counts include internal re-entry. The refusal marker excludes
normal depth-zero continuations through the private function.

The six timed launches ran without CPU sampling or branch counters.
Each row compares the three hosts on the same replay. The Rust pass
replaced one function and increased installed code by 473 bytes.

| Launch order | Native CPU | C++ CPU | Rust CPU | C++ / native | Rust / native | Rust vs C++ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Rust, C++, native | 123.241 | 608.023 | 623.249 | 4.934× | 5.057× | +2.504% |
| Native, C++, Rust | 119.922 | 607.994 | 616.164 | 5.070× | 5.138× | +1.344% |

**Keep this candidate disabled.** The mean of the two changes is
+1.924%. Within E the ratios average 5.002× for C++ and 5.098× for Rust.
These are two pairs on one scene. The runner rejects a five-scene score
for this pilot. The [prior direct result](paired-split.md#matched-gameplay)
remains the full comparison.

Every browser replay in the table delivered 720 fresh pictures.
Rust ran at 1.00068× and 0.99997× speed. Its p99 field times were
27.565 and 27.545 ms against 27.435 and 27.430 ms for C++. Rust had
three and two slow fields and nine and eleven dropped presentations.
C++ had two and four slow fields and 22 and 13 drops. Preparation
changed by −941 and +1,039 ms. Two orders cannot establish a trend.

### Audio continuity

Only the second C++ replay recorded uncovered gameplay audio, 4.35 ms.
The same duration occurred previously on Rust. Neither Rust replay
here had a gap. Keep this as a separate continuity issue across both
arms. Track the gameplay window separately from warmup, and correlate
future gaps with callback timing, buffer availability and host stalls
before assigning a cause.

### Why a smaller function was insufficient

The [profile comparison](../test/desktop/machine/word-code.mjs)
reconciled both sampled plans with both orders of the timing ledger
and matched the same native block. Two additional launches measured
13.273 ms for the original function and 11.693 ms for the new public
function. The latter excludes samples attributed to the private
sibling. Total sampled thread cost went from 611.662 to 624.779 ms.
The public function's sampled cost alone cannot establish a saving.

| Isolated optimized compile | Public Wasm bytes | Instruction bytes | Allocated instructions | Downcount reads / writes | Indirect calls |
| --- | ---: | ---: | ---: | ---: | ---: |
| C++, either setting | 609 | 1,000 | 118 | 3 / 4 | 2 |
| Rust, default | 450 | 1,580 | 209 | 4 / 6 | 2 |
| Rust, inlining disabled | 450 | 632 | 98 | 1 / 2 | 0 |

The public Rust Wasm contains a direct tail call to the private original
and no indirect calls. The default listing includes indirect calls and
extra downcount accesses. Their disappearance with inlining disabled
is consistent with TurboFan inlining the private implementation.
Normal depth-zero returns can reach it even with zero guard refusals.
The listing does not establish which tier ran during gameplay or prove
that inlining caused the regression. No timed run changed browser flags.

## Does the hot caller target this function?

The two E owners in the original sample reside in different Wasm modules.
A [separate replay](../test/rust-regions/multi-probe.js) selected the
unique two-load comparison and conditional return in the instrumented
roster. For a linked CTR branch followed by a return block, the probe
checks the pinned dispatch suffix and compares the next PC after the
budget test and direct continuation check. It increments exactly one
of two counters. The [offline check](../test/desktop/machine/return-edge.mjs)
requires the same analyzer source and both exclusive native matches
at the requested ranks.

Of 64,368,106 first-block starts at rank 1, 64,319,829 reached that
dispatch. **64,150,104 targeted rank 3 (99.736%)** and 169,725 targeted
other addresses. Rank 3 independently recorded 64,198,265 starts.
An earlier probe with separate total and match counters measured
64,150,023 of 64,319,747. The disjoint bins above remove the need to
subtract counters read at different instants. The overall census still
uses sequential snapshots and can include warmup.

A match establishes the intended destination before dispatch. It
does not show which translation ran next, whether a return reached
the continuation or what a combined path would cost. The two original
functions together accounted for 5.23% of E thread CPU. Even their
entire combined weight is much smaller than the remaining gap.

### Where does the callee return?

Two more independent E launches extend the
[multi-entry probe](../test/rust-regions/multi-probe.js). The probe
recognizes the unique two-load target and checks the original miss
sequence including the depth load. At its miss, before any flush, the
[marker](../test/gpr-traffic/emit.js) reads Dolphin's returning flag and
compares the full destination PC with a registered continuation. It
counts depth zero and nonzero separately. Registration uses the low
12 word-address bits as a slot and omits ambiguous slots. Unregistered
addresses, low-bit aliases and unmarked transfers cannot take credit.
There were 99 linked candidates and 99 distinct slots in the first run.
The offline join checks the selected owners against the original
analyzer records and exact sampled JIT64 blocks.

| Scene E observation | First | Repeat |
| --- | ---: | ---: |
| Caller dispatches after budget check | 64,255,840 | 64,319,904 |
| To selected callee | 64,086,304 | 64,150,183 |
| Other targets | 169,536 | 169,721 |
| Selected callee first-block starts | 64,134,590 | 64,198,265 |
| Callee dispatch misses | 64,124,997 | 64,188,729 |
| Returning to caller continuation at depth zero | 63,780,725 | 63,844,375 |
| Returning there at positive depth | 344,003 | 344,354 |
| Caller continuation starts from any source | 64,303,977 | 64,368,106 |

**99.736%** of the sampled outbound dispatches selected the same
callee in both replays. **99.46%** of the callee's misses were marked
returns to the continuation at depth zero. About **0.54%** were
nested returns to the same address, where the original status-3
protocol must be preserved. Depth counts active Wasm guest calls.
The linked CTR transfer itself does not increase this depth.
The marker observes the intended
destination before dispatch. It cannot confirm subsequent execution.

Incoming, outgoing and continuation counters cover independent events.
In particular, the caller marker excludes budget stops. A later
resumption may still reach the callee. The return bins together exceed
the observed outbound matches by 38,424 and 38,546. Re-entry, other
callers, and snapshots taken at different instants are all possible.
These counts include warmup. Do not infer that all three events
belong to one invocation or multiply the two percentages to estimate
an end-to-end fast-path rate.

### Next direct region

The [guarded call experiment](call-region.md) now tests this proposal,
including a C++ placement control and separate state publication modes.

A guarded caller, callee and continuation offer a way to test the
cost of reconstructing state at two real module boundaries. The
[separate fallback study](fallback-study.md) found no dependable
general saving from changing function layout alone.

1. Use the sampled source only to select a candidate. Require exact
   analyzer identity, current ownership, generation and dependency
   checks for both translations at installation and on invalidation.
   Keep each public entry independently callable. A stale callee
   must invalidate or disable every specialized caller.
2. Start with a guarded transfer that materializes the existing
   architectural state. Compare this control against the unchanged
   C++ dispatcher. Check the actual masked CTR target and the linked
   return PC, guest mode and depth. Honor the cycle limit before
   every transfer. Other targets and nested returns use normal
   dispatch at the correct PC with all prior effects visible.
3. With that control fixed, carry only proven live values across the
   two edges. Reuse a RAM guard only while the effective address,
   bounds, alignment, mapping and exception behavior remain valid.
   Publish the required register and cycle state before a helper,
   fault, budget exit, mode change or invalidation. Never repeat a
   committed load with side effects or a completed store.
4. Count successful complete paths and side exits separately. Compare
   the generated operations with the exact native blocks, including
   loads with byte swaps, guards, spills, state writes and transfers.
   Check gameplay compiler receipts before attributing an isolated
   listing to executed code. Time the guarded transfer and the
   register-carrying variant against fresh controls.

The two named public functions cost 32.034 ms per guest second in
the original sample, compared with 7.828 ms in their matching native
blocks. The difference is 24.206 ms, about 3.95% of E's browser CPU.
This is a scale estimate for one path. It excludes shared dispatch and
helper time, and the sample cannot tell how much a specialized region
will eliminate. Broader gains require finding more such paths.

## Decision

Separate ordinary completion from fallback so a successful return can dispatch
directly without entering the original function. Compare against this
pilot before testing a larger region. A guarded caller and callee must
validate the runtime target and ownership of both translations, honor
invalidation across modules, handle the other destinations and keep the
continuation callable independently. Preserve every budget exit and
resume precisely after any committed store. Do not assume the most
frequent target is constant.

Rank future regions by measured whole-thread cost across the five scenes.
The small exclusive sample leaves much of the memory-heavy work in A,
B and C unresolved. Measure those paths directly before generalizing
from E. Retain C++ and the experimental Wasm rewrites as separate controls.

## Reproduce locally

Follow the [machine setup](machine-code.md#reproduce-locally) for the
native and original browser directories `$n` and `$b`, then the
[block study](multi-entry.md#reproduce-locally) for the counter directory.
Use the same build throughout and fresh private output directories.
Keep modules, rosters, machine listings and receipts in ignored local
storage. Ranks can vary between samples. Choose the exclusive E caller
and joined target from the first report. The commands below use their
original ranks.

```sh
umask 077
npm run test:compiler-analysis
npm run test:compiler-oracle
DOLPHIN_MACHINE_CHROME=1 npm test
m=test-results/block-study
node test/desktop/machine/exact-regions.mjs "$n" "$b" "$m"
node test/desktop/machine/region-code.mjs "$n" "$b" "$m" E 1 test-results/original-rank1
node test/desktop/machine/region-code.mjs "$n" "$b" "$m" E 3 test-results/original-rank3
node test/desktop/machine/return-edge.mjs "$n" "$b" "$m" E 1 3
export DOLPHIN_LINUX_GPU=1
for batch in return-first return-repeat
do
  node test/desktop/machine/record.mjs multi "$batch" "$INPUTS" 8-11 E || exit 1
  node test/desktop/machine/return-edge.mjs "$n" "$b" "test-results/$batch" E 1 3
done

out=test-results/word-run
node test/rust-regions/gameplay.mjs run "$out" "$INPUTS" 8-11 wordReturn
node test/rust-regions/gameplay.mjs check "$out"
for host in words browser
do
  node test/desktop/machine/record.mjs "$host" word-profiles "$INPUTS" 8-11 E || exit 1
done
p=test-results/word-profiles
node test/desktop/machine/word-code.mjs "$n" "$p" "$m" "$out" "$p/default"
node test/desktop/machine/word-code.mjs "$n" "$p" "$m" "$out" "$p/no-inline" --no-inline
```
