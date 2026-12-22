# How much of a region is fallback code?

Across the five [original browser profiles](machine-code.md#matching-the-five-scenes),
3,820 of 3,902 sampled functions with retained Wasm contained an imported
helper call in an arm that Dolphin marked unlikely. Across all arms
marked unlikely, with and without helper calls, the total was
**24.09% of the retained function bytes**. The median share of
thread CPU attributed to the interpreter was **0.10%**. None of the
retained functions called the `interpret` import directly.

At the median, region control and chaining together accounted for more
thread CPU than the sampled memory routines. Inside the functions, repeated guards and
large potential tail targets are common. CPU sampling cannot tell how
often a particular arm ran, or how much of the hot path a different
layout would remove.

## What consumed CPU

The [stack sampler](../test/guest-cpu.mjs) apportions each field's
emulation-thread CPU among that field's samples. The selected columns
below all use the full thread clock. Each row comes from one original
C++ browser run. Percentages in this table describe observed stacks.

| Scene | Named fragments | Region control | Chain | Memory | FP helpers | Interpreter | Unknown |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 74.70% | 5.46% | 5.10% | 5.32% | 0.70% | 0.10% | 4.71% |
| B | 64.62% | 4.23% | 4.61% | 8.68% | 0.81% | 0.31% | 4.37% |
| C | 68.73% | 3.18% | 4.95% | 11.74% | 0.46% | 0.08% | 6.18% |
| D | 67.12% | 6.55% | 9.58% | 6.35% | 3.75% | 0.06% | 1.40% |
| E | 59.95% | 9.03% | 9.80% | 3.95% | 0.66% | 0.32% | 2.61% |

Region control includes the module dispatchers and exit stubs. Chain
covers the core's region lookup and handoff routines. The separate
`ExecuteOneBlock` dispatch category ranged from 0.27% to 3.14%.
Memory includes MMU, FIFO and fast RAM routines. FP includes descendants
of the sampled FP helper, even if they perform memory work.
Inlined instructions can remain charged to the surrounding function.
The interpreter category includes core execution outside these regions.

## How often the compiler emits each shape

The [offline census](../test/desktop/machine/fallback-census.mjs) reads
the retained modules for the top 100 named functions per scene. Each
module can contain other sampled functions. It verifies module digest,
Wasm validity, names, indices, body lengths and branch hint locations.
Including those other functions increases coverage from a median 37.24%
to 55.63% of thread CPU. Each function counts once per scene. The
selection favors the modules containing the hottest functions. There
is no extrapolation to missing modules.

A disfavored arm is the `then` of an unlikely `if` or the `else` of a
likely `if`, using the original branch hints. Count its instruction
bytes once even when nested. Exclude the outer delimiters, predicate,
and exits marked only by `br_if`. This includes some instrumentation
checks and some frequently taken code. It misses cold code after a
guarded branch and says nothing about optimized x64 size. The denominator
is the sum of function body lengths, including locals. The measured
union covers 15,826,439 of 65,695,112 bytes.

For a reproducible size screen, **substantial** requires at least 256
disfavored bytes and at least 25% of that function. The last two columns
are the CPU shares of whole functions passing each screen.

| Scene | Retained / sampled | Retained CPU | Disfavored bytes | Substantial count | Substantial CPU | At least 1 KiB CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 879 / 1,509 | 59.49% | 21.72% | 190 | 14.28% | 47.18% |
| B | 557 / 1,073 | 53.01% | 25.95% | 165 | 20.31% | 40.07% |
| C | 736 / 1,093 | 59.19% | 26.06% | 224 | 19.43% | 35.98% |
| D | 952 / 1,690 | 55.63% | 23.84% | 219 | 9.26% | 39.83% |
| E | 778 / 1,552 | 47.76% | 24.82% | 221 | 12.05% | 30.16% |

The next table totals static instruction sites and functions across the
five scenes. The CPU columns are medians of five percentages of total
thread CPU. **Any** credits each function once if it contains a match.
**Repeated** requires four or more sites in that function. **Started**
requires a matching block to have started in the separate
[block-counter replay](multi-entry.md#independent-block-counters).
Only multi-entry memory functions were instrumented there. The census
matches entry order, source and lengths and keeps the original CPU
weights. No weight is multiplied by the number of sites or visits.
Categories overlap.

| Shape | Sites | Functions | Any | Repeated | Started |
| --- | ---: | ---: | ---: | ---: | ---: |
| Imported helper call | 236,280 | 3,831 | 55.16% | 53.08% | 42.91% |
| Helper in disfavored arm | 168,218 | 3,820 | 54.38% | 52.28% | 42.91% |
| Interpreter import | 0 | 0 | 0% | 0% | 0% |
| System helper | 1,714 | 769 | 16.43% | 0.56% | 13.30% |
| Integer read or write helper | 84,047 | 3,528 | 50.19% | 43.59% | 42.09% |
| Scalar lfs, lfd or stfs helper | 53,252 | 1,922 | 29.68% | 24.70% | 20.58% |
| FIFO gather check | 19,567 | 1,483 | 26.67% | 18.59% | 15.73% |
| Memory operation via fp | 12,008 | 1,001 | 19.96% | 13.91% | 13.05% |
| Arithmetic family via fp | 45,684 | 1,320 | 26.68% | 23.89% | 15.74% |
| Arithmetic via fp in disfavored arm | 21,251 | 1,239 | 20.04% | 17.75% | 15.70% |
| Extra arithmetic site for same guest instruction | 21,527 | 1,266 | 21.23% | 17.75% | 15.74% |
| Pure fma import | 2,230 | 340 | 6.76% | 4.09% | 4.06% |
| Word alignment test | 131,417 | 2,231 | 36.29% | 28.62% | 26.39% |
| Unlikely stop with status 2 | 130,436 | 2,306 | 39.06% | 32.07% | 26.77% |
| Explicit exception word load | 30 | 9 | 0.04% | 0.04% | 0.04% |
| GQR load | 28,809 | 634 | 15.83% | 15.82% | 10.11% |
| MSR load | 13,553 | 2,306 | 39.06% | 19.15% | 24.27% |
| Local Wasm call including guest exit stubs | 20,735 | 2,644 | 35.51% | 20.96% | 29.18% |
| Masked target from CTR | 1,318 | 498 | 6.44% | 2.37% | 5.26% |
| Masked target from LR | 4,988 | 3,419 | 50.52% | 1.33% | 41.26% |

A start can precede a budget stop or skip an entire arm. A load in the
dispatch head has no matching block start. Counting helper calls or
exceptions requires additional probes. Several distinctions matter.

- In the pinned `CachedInterpreter.cpp`, `EmitCallImport` synchronizes
  downcount for stateful helpers. Memory helpers can handle ordinary
  accesses outside the inline RAM view, MMIO, unsupported layouts and
  timing effects. A gather check is a FIFO readiness test. Neither
  access type nor actual MMIO frequency follows from either site count.
  The alignment pattern is the low-two-bit test of the address in
  local 1 combined with another predicate. It covers only that spelling.
- `EmitFpCall` passes the guest operation to a general helper. The census
  decodes its arguments to separate primary opcodes 48–57 and 60–61
  from selected arithmetic families, including estimates and selects.
  It counts extra arithmetic sites for the same guest PC only within
  one block. The scalar emitter can call the same helper after a failed
  numerical check or a failed mode check. Of the 45,684 arithmetic
  sites, **47.12%** are such additional copies. This suggests sharing
  one slow arm where both paths expose identical state. Preserve earlier
  writes, dirty registers, precise cycles and halt semantics.
- GQR and MSR loads show where code depends on execution mode.
  They cannot identify the loaded values. The earlier
  [call census](live-regions.md#following-actual-calls-and-returns)
  observed no depth-cap events in 824,599,854 calls and no FP refusals
  on return-marked visits. That establishes rarity for those checks in
  those replays only. The [Rust split counters](paired-split.md#separate-execution-and-cpu-profiles)
  observed 2,405 exceptional completions in D and zero elsewhere. The
  C++ compiler has different guards and fallbacks.

## Dispatch and scene D

The C++ fragment head uses a comparison ladder when the word span
exceeds four times its entry count. The screen requires at least eight
blocks and no `br_table` in the body. A separate module dispatcher in
`aot-region-module.js` uses hashed buckets for large rosters. A tail
target counts as large here at 1,024 entries. That many entries do not
imply that many comparisons on any one path.

| Scene | Ladder CPU | Large target CPU | Larger than caller CPU | Misses in retained probes | Share from large-target callers |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 32.66% | 46.12% | 43.00% | 80,278,736 | 68.07% |
| B | 22.88% | 46.90% | 47.91% | 84,233,230 | 87.80% |
| C | 19.45% | 42.62% | 49.46% | 78,210,196 | 84.12% |
| D | 22.09% | 45.35% | 47.48% | 248,665,827 | 88.38% |
| E | 18.04% | 33.58% | 38.17% | 335,966,427 | 18.47% |

CPU columns again weight whole functions. The third compares dispatcher
Wasm length to caller Wasm length independently of roster size. Of the
3,902 functions, 1,223 passed the ladder screen, 3,040 had a large
dispatcher target and 3,587 had a dispatcher larger than the caller.
Misses count arrivals at the shared miss handler. A nested return can
report status 3 there without ever calling the module dispatcher.
Direct transfers can avoid both.

D is particularly exposed to large dispatchers on misses. Its
[combined Rust replay](paired-split.md#why-split-the-function) grew from
55,816 to 228,672 x64 instruction bytes with inlining enabled and included
comparisons for all 2,250 module entries. Separate compilation of the
split public function produced 16,420 instruction bytes. That isolates
a code-size mechanism. The original 51-operation function accounted
for just 0.18% of D's sampled thread CPU, versus 3.69% in A. E spent
even more CPU on control and chaining with far fewer misses from the
large-target group. The captures cannot establish the machine code
executing during a timing run.

D also spent 3.75% under `FpOp`. Its sampled leaves include 1.54% of
thread CPU in `FpOp` itself, 0.57% in the math library's FMA, 0.27%
in `fselx`, 0.23% in the multiply-add/subtract implementation and
0.16% in `psq_lu`. These are scene-wide costs. No source-level link
to the 51-operation function is available.

## What is worth testing

The [follow-up experiments](fallback-study.md) tested the dispatch hop
and shared FP slow calls across five scenes. Neither gave a dependable
general speedup. The [linked return probe](word-return.md#where-does-the-callee-return)
identifies a concrete caller and continuation for the next test.

1. Measure calls to the shared dispatcher after the nested-return check.
   Compare an unchanged public function with the same function routing
   only that tail through a small private function. Verify ownership,
   budget, call depth, status propagation and every return PC. Compare
   optimized sizes with and without inlining and time the default browser.
   Region control plus chain accounted for a median 10.56% of CPU, rising
   to 16.13% in D and 18.83% in E. Reducing that work by a quarter would
   save 2.64% of total CPU at the median. An extra hop could also cost CPU.
2. Count actual helper entries by family and outcomes including normal RAM,
   FIFO, other MMIO, faults and mode refusals before changing the memory
   fast paths. Memory's median 6.35% would yield 1.59% at the same reduction.
   Inline address, bounds and byte-order work remains in the fragments.
3. Share duplicated FP slow arms and compare spills and hot code before
   enabling broadly. For scale, a 10% reduction in the entire substantial
   group would save 1.43% of thread CPU at its median exposure. Just moving
   bytes does not imply that reduction. All FP helper time together had
   a median of 0.70%.

These are sensitivity calculations. Do not add them or infer an expected
speedup. In actual paired tests, [sparse tables](live-regions.md#sparse-dispatch-tables)
changed median CPU by −0.41%, the [indirect bypass](live-regions.md#indirect-exit-timing)
by −0.03%, and [direct paired arithmetic with split fallback](paired-split.md#matched-gameplay)
by −1.78%. The last combines several changes. No measured result here
supports closing the 27.8% gap from 4.157× to 3× native by outlining alone.

## Reproduce from private captures

Use Node 24 and the original [browser directory](machine-code.md#reproduce-locally)
as `$b`, with its matching [multi-entry directory](multi-entry.md#reproduce-locally)
as `$m`. The census reads the modules without instantiating them. It prints
only aggregate JSON, one line per scene. Keep all original modules,
profiles, source rosters and helper traces private.

```sh
node --test test/rust-fallback-census.test.mjs
node test/desktop/machine/fallback-census.mjs "$b" "$m"
```

The optional third argument selects one scene. For the FP breakdown,
divide each retained `thread.all.cpuProfile.fpLeafMs` or `fpEntryMs`
value by `thread.all.cpuMs` for the same original run. Each breakdown
partitions the same FP category.
