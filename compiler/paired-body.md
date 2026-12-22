# Direct compilation of a paired-single function

The [machine-code comparison](machine-code.md) found an exact 51-operation
match on both hosts. Native JIT64 checked GQR0 once in near code. The
optimized browser listing retained 19 reads. Both selected packed fused
arithmetic. The complete function accounted for a median 2.85% of sampled
browser thread CPU. It gives us a test of the cost of repeated checks and
register writes with a limited effect on the overall target.

The `pairedBody` experiment compiles PowerPC words directly. Rust owns
the memory operations, arithmetic, register lifetimes, return and charge
of a single-entry function. Dolphin still owns analysis, dispatch, the
surrounding loop and installation. The C++ body remains available for
fallback. The Linux gameplay harness and a separate
[ROMD lab](../test/qualification/README.md#compare-direct-powerpc-compilation)
exercise this path. The lab restricts selection to verified
51-operation bodies and uses the original combined shell.

## Entry and memory

The [binding](../test/rust-regions/paired-body.js) verifies the complete
source range, translator identity, layout and ownership through the
[fragment adapter](../test/rust-regions/expressions.js). Only a contiguous
prefix ending at the analyzed return can run. Every operation needs a
unit charge. The [shell check](region-lowering/src/paired.rs) requires
one FP-gated entry, the expected local groups and the matching budget
and return sequence. Changing a local index or a branch depth can
invalidate otherwise valid Wasm.

The [planner](region-optimizer/src/paired.rs) accepts `addi`, `addis`,
`stwu`, `lfd`, `stfd`, two-lane GQR0 `psq_l` and `psq_st`, `ps_muls0/1`,
`ps_madds0/1` and a final plain `blr`. A paired store or arithmetic
operand needs a definition from a paired load or earlier paired
arithmetic. A double load kills that fact. The pass rejects unsupported
functions, arbitrary live-in doubles and FPRF-enabled configurations.

The [emitter](wasm-emitter/src/paired_body.rs) assumes the pinned fused
player with standard MEM1 mappings and accurate CPU caching disabled.
The outer shell retains Dolphin's mode gates. The body checks FP,
endianness, LSQE, rounding mode and pending faults. It reads GQR0 once
and requires zero on the direct path. It normalizes each symbolic address
range once. All bytes must fit in a single 24 MiB RAM view per range.
The two aliases can refer to the same bytes. Double accesses require
word alignment. The 51-operation shape has 26 accesses and five ranges.
The fixed frame has space for 30 ranges. Both the entry predicate and
the normalized offsets use the [same bounds check](wasm-emitter/src/paired_guard.rs).

[Memory operations](wasm-emitter/src/paired_memory.rs) stay in guest
order even when addresses can be computed up front. The body retains
the control's lane order, NaN rereads, signaling bits and payloads,
signed zero and flush-to-zero stores. Loading a double preserves the
upper lane. An updating word store reads the old source register.

## Arithmetic and exits

The [SIMD emitter](wasm-emitter/src/paired_math.rs) takes finite promoted
singles on the fast path. Their products fit exactly in a double. For an
addition that lands exactly halfway between two normal singles, it
computes the 2Sum residual. An exact tie can round to nearest even.
A nonzero residual on a tied lane can reverse rounding, even if it is too
small to affect the double. Only that lane's residual matters.

| Outcome | Behavior |
| --- | --- |
| Fast completion | Keep values in locals, write back dirty state and return through the masked LR. |
| Exceptional completion | A non-finite loaded pair or unsafe result selects Dolphin's FP helper for remaining arithmetic. A non-finite load with no subsequent arithmetic also counts here. |
| Original | On an ordinary entry refusal, execute the intact C++ body before any guest effects from Rust. |
| Interpreted | Route potentially narrow or misaligned cache-inhibited writes through Dolphin from the start. On success the body still performs the final return. |

A helper sees its inputs, old destination, downcount, guest PC and
cumulative charge. A halt publishes dirty state at that exit. Earlier
stores are never replayed. Both normal returns charge once and check
for exhaustion before setting the return flag. A fresh dispatch resets
the arithmetic mode. The four [diagnostic counters](../test/rust-regions/paired-counts.mjs)
cover the outcomes above. Fast and exceptional count completions. Original
and interpreted count entries, including cases that later halt. The
outer admission gate runs before these counters. A separate bin
identifies accepted functions of length 51.

## Interpreter checks

The [linked comparison](../test/rust-regions/paired-oracle.mjs) uses
22 synthetic programs and 96 scenarios per flag mode. It compares
architectural snapshots and all of MEM1. The FPRF-off runs include
the plain and marked versions of the Rust body. The marker saves state
and scratch RAM before the first fallback instruction. Tests cover
overlapping aliases, stack saves, both lane selections, destination
aliasing, exact and inexact midpoints, exceptional values, alignment
faults and budgets around the return. Two additional unsupported
programs are refused. With FPRF enabled every proposed replacement is
refused.

| Result with FPRF off | Cases |
| --- | ---: |
| Fast completion | 58 |
| Exceptional completion | 25 |
| Original | 6 |
| Interpreted | 3 |
| Outer gate refusal | 4 |

**Known C++ discrepancy.** Three synthetic cache-inhibited stores
differed from the interpreter in both flag modes. They were an unaligned
float pair, a narrow quantized pair and an unaligned updating word store.
The pinned `MMU::WriteToHardware` duplicates data in affected eight-byte
intervals and can signal a PI interrupt. The C++ direct path bypasses
that handling. The test requires a control difference and checks that
the observed memory changes are confined to those intervals. The Rust
path matched the interpreter on all three with FPRF off. Its guard
also conservatively interprets some legal accesses. The comparison
leaves the original player and FPRF-enabled behavior unchanged.

## Separate development probes

In scene A the initial version treated every midpoint as exceptional.
Its 51-operation function had 4,287,211 fast and 456,435 exceptional
completions. After adding the residual test and reusing checked memory
offsets, a second probe observed 4,743,659 fast completions and zero
exceptional completions for that size. Several changes landed between
the probes. The counters cover a wider interval than the CPU clock.
Neither launch is a timing comparison.

## Five-scene execution probes

The [gameplay runner](../test/rust-regions/gameplay.mjs) uses one
instrumented launch per scene, then fresh native, C++ and Rust launches
in two orders. Only the last six launches per scene enter the score.
The runner checks the original input plan, ordered fragment inventory
and the selected prefixes before comparing trials. Inserted counters
are absent from the timed Rust code.

| Scene | Replaced / total functions | Fast | Exceptional | Original | Fast in 51-op body |
| --- | ---: | ---: | ---: | ---: | ---: |
| D | 2 / 20,431 | 417,463 | 1,972 | 0 | 388,428 |
| A | 8 / 17,436 | 10,040,244 | 0 | 0 | 4,743,666 |
| B | 4 / 24,303 | 2,880,596 | 0 | 2,250,648 | 2,863,609 |
| E | 2 / 17,328 | 3,996,383 | 0 | 0 | 2,250,073 |
| C | 5 / 12,661 | 2,006,013 | 0 | 1,749,496 | 1,764,054 |

There was one accepted 51-operation body per scene. Its counters are a
subset of the totals. Of 12,011,802 completions in that size class,
1,972 (0.0164%) were exceptional, all in D. All 4,000,144 original-body
fallbacks came from other sizes. No interpreted entry was observed.
Across the 21 accepted functions, 19,342,671 completions used the
direct body. The probes include some warmup and shutdown. They cannot
assign CPU time to a path.

## Matched gameplay

All 35 launches passed the replay checks on four physical cores with
normal audio refill. The CPU columns give emulation-thread milliseconds
per guest second in first and reverse order. Each native multiple
averages the two within-order ratios for its scene. The last column is
the change in Rust CPU relative to the C++ control in each order.

| Scene | Native | C++ | Rust | C++ / native | Rust / native | CPU change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| D | 196.78 / 198.11 | 830.22 / 835.71 | 843.73 / 847.35 | 4.219× | 4.282× | +1.63% / +1.39% |
| A | 120.96 / 121.17 | 510.95 / 515.59 | 501.93 / 502.36 | 4.240× | 4.148× | −1.76% / −2.57% |
| B | 118.62 / 118.33 | 407.56 / 412.57 | 407.62 / 402.52 | 3.461× | 3.419× | +0.02% / −2.44% |
| E | 123.02 / 123.56 | 606.92 / 608.95 | 608.15 / 616.26 | 4.931× | 4.966× | +0.20% / +1.20% |
| C | 98.42 / 98.25 | 307.69 / 310.22 | 304.35 / 303.79 | 3.142× | 3.092× | −1.08% / −2.07% |
| **Median** | | | | **4.219×** | **4.148×** | |

D supplied the C++ median and A supplied the Rust median. The median
of the ten **paired** CPU changes was −0.535%. Repeating the C++ control
changed CPU by +0.33% to +1.23% across scenes. A and C improved in both
orders. D and E regressed in both. In D the two regressions exceeded
the 0.66% difference between controls. This candidate stays experimental.
Reaching 3× from 4.148× would take a further 27.7% reduction in thread
CPU. Reaching 2× would take 51.8%.

The median increases in preparation and installed code were 249.5 ms
and 21,264 bytes. Rust sustained at least 99.96% of paced speed. Fresh
picture counts matched in all ten pairs. Median field p99 fell 0.142 ms
and the median change in slow fields was zero. The median increase was
one dropped presentation. D had six and two more drops and C had three
and two more. Matching fresh picture counts does not prove identical
frames or presentation quality.

### Audio

In gameplay the first Rust launch in A had 0.80 ms uncovered audio and
the reverse C++ launch in E had 0.15 ms. The other 18 timed browser
windows had none. Median uncovered time during warmup fell 24.92 ms.
The [earlier 4.35 ms interval](live-regions.md#separate-audio-observation)
in E used a different direct compiler variant. That run's slowest field
took 43.35 ms. A later E run with the two-block compiler had a 42.51 ms
field with zero uncovered audio. The aggregate reports cannot establish
that a particular stall coincided with the earlier audio gap. A
timestamped audio and scheduling trace would be needed for attribution.

## What changed in the browser

Two independent CPU profiles per scene, one per compiler, followed
the timing comparison in A and D. The [capture](../test/rust-regions/machine-capture.js)
validates the original owner and records the actual assembled module
containing its replacement. The [comparison](../test/desktop/machine/direct-code.mjs)
checks both profile receipts against the same checkout. It checks the
gameplay ledger, compiler, plan and installed byte count in both timing
orders. For Rust it also checks the original fragment inventory and
normalized prefix digest. The latter excludes allocation-specific
addresses. The timing runs do not retain assembled modules.

Each function below matched one JIT64 block on every ordered PC and
instruction. The sampled CPU estimates are milliseconds per guest
second in the named function. They include any fallback in that function
and exclude time attributed to separate helpers. They come from one
sampled run per compiler, outside the score.

| Scene | C++ rank | Rust rank | C++ estimate | Rust estimate | C++ optimized bytes | Rust optimized bytes | Rust with inlining off |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 1 | 2 | 21.56 | 12.56 | 33,612 | 55,816 | 55,816 |
| D | 32 | 75 | 2.11 | 1.02 | 33,612 | 228,672 | 55,816 |

The [offline Chromium replay](machine-code.md#what-the-instruction-listings-show)
compiled complete saved modules in fresh processes with TurboFan.
Both originals stayed at 33,612 bytes when Wasm inlining was disabled.
A repeat with default inlining reproduced the D expansion. This
diagnostic exposes the allocated x64 instructions and reported size.
It cannot establish the tier, final machine bytes or inlining choices
at any point during gameplay.

The Wasm body grew from 23,971 to 36,224 bytes. With inlining disabled,
the allocated listing went from 19 to 20 GQR0 reads. The direct guard
adds one read and keeps all 19 original sites behind fallback. The
number of indirect call sites went from 53 to 124. The extra 71 sites
correspond to 50 interpreter relocations and 21 arithmetic helpers.
There are 45 packed fused multiply-add sites across the original,
the direct arithmetic and the gated residual calculation. These are
static counts over all branches. Native near code had one GQR0 test,
15 packed fused multiply-adds and zero calls in 1,220 bytes, plus
88 bytes of separate far code.

Both replaced functions in D had lower estimated leaf CPU. The other
replacement moved from 0.134 to 0.105 ms per guest second. Total
sampled thread CPU rose from 832.71 to 853.87 ms per guest second.
Across all named fragments it rose from 563.15 to 574.71, including
those two replacements. The region chaining category rose from 73.28
to 80.28. These categories help locate the difference. Sampling noise,
code layout and unrelated effects remain possible. The following
[split experiment](paired-split.md) moves the cold code and original
dispatcher to a private function and repeats the five-scene comparison.

## Reproduce locally

Use the [matched gameplay prerequisites](live-regions.md) and a new
private output directory. Keep replays, raw reports and generated
machine code local.

```sh
npm run test:compiler-analysis
npm run test:compiler-oracle
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_LINUX_GPU=1
out=test-results/paired-run
node test/rust-regions/gameplay.mjs run "$out" "$INPUTS" 8-11 pairedBody
node test/rust-regions/gameplay.mjs check "$out"
node test/rust-regions/gameplay.mjs score "$out"
```

For the separate diagnostics, first collect the [native profiles](machine-code.md#reproduce-locally)
in `$n`. The following commands use fresh browser folders and recheck
the timing ledger above. Keep the capture sources and builds unchanged
between recording and inspection.

```sh
profiles=paired-profiles
for pair in A-browser A-direct D-direct D-browser
do
  node test/desktop/machine/record.mjs "${pair#*-}" "$profiles" "$INPUTS" 8-11 "${pair%-*}"
done
p=test-results/$profiles
for scene in A D
do
  node test/desktop/machine/direct-code.mjs "$n" "$p" "$p" "$out" "$scene" "$p/$scene-default"
  node test/desktop/machine/direct-code.mjs "$n" "$p" "$p" "$out" "$scene" "$p/$scene-no-inline" --no-inline
done
node test/desktop/machine/direct-code.mjs "$n" "$p" "$p" "$out" D "$p/D-repeat"
```
