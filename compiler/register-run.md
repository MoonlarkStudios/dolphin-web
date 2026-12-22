# Carrying execution through adjacent register transfers

**Opt-in scene E experiment, December 21, 2026.** Interpreter comparisons,
reassembly of the original modules and isolated optimized compilation
passed. Both marked gameplay probes reached all four paths.
In [two matched orders](#matched-scene-e-results), joining the groups
saved 2.17% and the direct SIMD path saved another 1.49% against that
joined control. Relative to separate groups the net saving was 3.64%.
The comparison is limited to E. The mounted player remains untested
for this path.
The later [five-scene result](native-paths.md#repeated-five-scene-comparison)
of 3.757× native uses a different configuration without this path.

## Why these entries

The [dispatch screen](dispatch-exit.md) found two runs that save and
restore consecutive words around r11. Each covers r14 through r31
and ends in a return. In E each direction has 15 one-instruction
functions followed by one function containing three accesses and
`blr`. This is a test of removing intermediate dispatch and state
publication across independent functions. All 16 public entries in
each direction received direct invocations. A single entry at the
start of the run would miss calls into the middle.

The [selector](../test/desktop/machine/dispatch-costs.mjs) joins separate
diagnostics. It verifies the dispatch ledger and the placement audit,
and uses the cumulative transfer roster, retained browser modules and
samples. It admits both directions only if each of the four final
links had at least 100,000 visits in training, one million hits in
verification, a single exact target in both and more verified hits
than the colder prefixes. It also checks both complete groups against
retained Wasm. The underlying dispatch campaign had overlapping
activity. Its counters guide selection only. No timing from it enters
the pilot.

| Scene | Matching runs | Verified hits along selected links | Sampled CPU of whole runs |
| --- | ---: | ---: | ---: |
| A | 2 | 0 | No sampled owner |
| B | 0 | 0 | — |
| C | 0 | 0 | — |
| D | 2 | 1,218,050 | 0.052% |
| E | 2 | 78,106,839 | 2.962% |

The E sum excludes 164,174 hits with incomplete evidence and 327,469
update stores. The two links at the end of each run account for
62,824,270 hits combined. Of these, 26,472,302 went from r27 to r28
inside a module and 36,351,968 crossed from r28 to the r29 tail in
another module. A single invocation can traverse both links.
The separate direct-transfer census counted 45,321,209 invocations,
24,789,360 local. The CPU sample covered 28 of 32 functions. The two
tails alone accounted for 2.033% of thread CPU. Those shares include
useful work and omit separately named dispatchers. They cannot predict
either the amount saved or a five-scene median improvement.

## What the compiler does

1. [Join two complete groups](../test/rust-regions/register-join.js)
   of 24 and 14 functions within one image. Keep owner order within
   each, all 360 public entries and all original local links. Require
   the exact frozen roster, unambiguous ranges and the full normal
   scheduling and post-claim proofs. Recompute the queue key. Dolphin
   validates and invalidates the whole module.
2. The [analysis adapter](../test/rust-regions/register-run-live.js)
   captures the six owners immediately after each translation. It
   verifies the analyzer packet, live source words, masks, hash, layout,
   state offsets, claims and five-pass lowering. The [Rust scanner](region-lowering/src/return_inline.rs)
   requires each prefix to charge one cycle and fall through to PC+4.
   The terminal block must have the pinned integer return protocol.
   Check the entire sequence again at handoff.
3. The [optimizer](region-optimizer/src/register_run.rs) requires exact
   word transfers with consecutive registers, one direction, no address
   update, displacements relative to r11 and an unconditional return.
   The [emitter](wasm-emitter/src/register_run.rs) adds guarded prefixes
   at r27 and r28 in both directions. Direct r29 entry still runs the
   original body. An initial refusal falls through before any effect.
4. Check processor mode, pending faults, signed budget at every
   intermediate boundary, LR outside the suffix, and an aligned cached
   MEM1 interval in full. Reject self-overlapping stores. The final
   block may exhaust its budget. Charge once and preserve the original
   order of budget exit, nested return and dispatch. No helper may
   observe intermediate state on the successful path.
5. Both versions retain individual 32-bit guest accesses in guest order.
   Scalar uses two rotates, two masks and an OR per swap. SIMD uses one
   byte shuffle per group of four, then scalar code for any remainder.
   Only the four adjacent private GPR slots use a 128-bit memory access.
   The existing vector scratch local is dead on exit. The new prefixes
   run after the five ordinary passes.

Across scalar and SIMD with both floating-point flag modes, the linked
oracle ran 904 interpreter comparisons, 368 guard checks and 96
invalidation cases. These repeat the same cases for each implementation.
The checks cover the C++ path, marked and unmarked Rust, full MEM1,
registers, PC and NPC, budget edges, nested callers, pending faults,
misaligned resumption, return targets, alternate entries, stale code
including uncached aliases, and late installation. Unsafe MMIO and
out-of-range addresses stop at the refusal marker before dereference.

## What native avoids

The [offline replay](../test/rust-regions/register-replay.mjs)
reconstructed complete contiguous instruction ranges for all 38
functions from the private transfer capture. It retranslated them in
the linked core and reproduced both retained modules byte for byte
after rebasing only their heap relocations. Every arm preserved the
public entry list and validated as Wasm. The replay compiles the
modules in isolation without running the captured guest code.

| Arm | Placement | Transfer code | Wasm bytes in affected modules | Change from A |
| --- | --- | --- | ---: | ---: |
| A | Original two modules | Five-pass control | 257,334 | 0 |
| B | Joined | Same control | 256,454 | −880 |
| C | Joined | Scalar | 257,650 | +316 |
| D | Joined | SIMD | 257,352 | +18 |

Marker code adds 152 bytes separately to either instrumented arm.
A preliminary scalar edit at r28 alone produced 257,018 bytes. The
final comparison holds entry coverage fixed to isolate SIMD. The
joint control generates and discards the scalar candidates to verify
the same emission. That work contributes to region preparation time.
The separate `registerSetupMs` timer covers fetching and compiling
the experimental Wasm and binding the adapter. It excludes loading
the JavaScript dependencies. Neither timer measures end-to-end startup.

Native JIT64 emitted a single block for several sequences split by
the browser control. Only exact, unique matches of every PC and word
are counted. The six-instruction save through `blr` used 100 near
bytes, 21 instructions including padding, five `MOVBE` and no calls.
The five-instruction save and restore used 92 and 108 bytes, 22 and
26 instructions respectively, each with four `MOVBE` and no calls.
The full restore had no exact match. Missing matches say nothing
about whether a path executed.

| Public function | Control bytes, A and B | Scalar bytes | SIMD bytes | Scalar / SIMD allocated operations |
| --- | ---: | ---: | ---: | ---: |
| Save from r27 | 592 | 996 | 912 | 133 / 114 |
| Save from r28 | 592 | 964 | 876 | 126 / 107 |
| Restore from r27 | 580 | 952 | 864 | 130 / 111 |
| Restore from r28 | 580 | 916 | 836 | 123 / 104 |

Here bytes are TurboFan instruction bytes, including all slow paths.
The original save and restore tails remained 988 and 1,024 bytes.
GPU-disabled Chromium compiled all six functions in each arm with
eager optimizing flags. A second compilation reproduced all 24 sets
of counts. The two control placements produced identical sizes for
these functions. That leaves dispatcher layout and cross-module
chaining as separate possibilities. SIMD removed four left and four
right rotates and reduced the allocated operation count by 19 per
edited function. The same 11 spill moves and 14 reload moves remained
in each edited function. These are static allocation sites across all
arms of a function. They cannot establish the instructions executed,
the active tier or the CPU cost in gameplay.

## Admission during gameplay

Both marked launches passed the installation and coverage checks with
the same placement recipe. The original command initially stopped
before opening a browser when its selector imported the runner to check
the earlier dispatch ledger. Letting module evaluation finish before
awaiting that import resolved the cycle. A separate-process regression
test exercises this path without any private fixtures.

| Probe | Save r27 | Save r28 | Restore r27 | Restore r28 | All refusals |
| --- | ---: | ---: | ---: | ---: | ---: |
| Scalar | 13,235,082 | 4,940,573 | 13,235,207 | 4,940,542 | 6,537 |
| SIMD | 13,221,390 | 4,936,049 | 13,221,468 | 4,936,023 | 6,598 |

The four middle columns are successful starts. The raw `rustHits`
total also includes refusals. A refused r27 can subsequently reach
r28. A successful r27 bypasses that entry. These are attempts at the
two public labels and cannot count distinct outer invocations. The
two counter windows can have different boundaries.

The first timing order stopped for interactive gameplay before D
completed. Its four completed rows are retained privately and excluded
from scoring. After interactive play ended, the new study used a
fresh directory and repeated both marked launches before timing.

| Fresh probe | Save r27 | Save r28 | Restore r27 | Restore r28 | All refusals |
| --- | ---: | ---: | ---: | ---: | ---: |
| Scalar | 13,220,835 | 4,935,828 | 13,220,883 | 4,935,818 | 6,673 |
| SIMD | 13,231,791 | 4,939,157 | 13,231,845 | 4,939,130 | 6,669 |

Both admitted 99.982% of attempts. The probes verify eligibility
during the workload. Their clocks are excluded from the comparison.

## Matched scene E results

Use emulation-thread CPU milliseconds per guest second. Each launch
measured 24.024 guest seconds on the same four physical cores. Each
native multiple uses the native process in that order. Average the
two within-order percentages and multiples separately.

| Arm | A B N C D | D C N B A | Mean | Mean × native |
| --- | ---: | ---: | ---: | ---: |
| A · separate groups | 534.82 | 538.47 | 536.65 | 4.357 |
| B · joined groups | 525.57 | 524.38 | 524.97 | 4.262 |
| C · joined, scalar | 521.93 | 516.39 | 519.16 | 4.215 |
| D · joined, SIMD | 517.19 | 517.07 | 517.13 | 4.199 |
| N · native | 123.36 | 122.97 | 123.16 | 1.000 |

| CPU change | First | Reverse | Mean |
| --- | ---: | ---: | ---: |
| Join, B/A | −1.73% | −2.62% | −2.17% |
| Scalar fusion, C/B | −0.69% | −1.52% | −1.11% |
| SIMD fusion, D/B | −1.60% | −1.39% | −1.49% |
| SIMD vs scalar, D/C | −0.91% | +0.13% | −0.39% |
| Net scalar, C/A | −2.41% | −4.10% | −3.26% |
| Net SIMD, D/A | −3.30% | −3.97% | −3.64% |

Joining alone accounts for the largest step. Both direct versions
beat that control in both orders. Their comparison changed sign.
The emitted code, internal dispatch and layout change together.
The evidence supports another test of the fused path. It does not
establish that the shuffle itself saves CPU.

The initial reverse order stopped at N about 91 seconds after C.
The command suppressed the native process detail, so the reason is
unconfirmed. Discard both preceding browser rows of that order.
Recovery preserved the hashes of both probes and all five first-order
rows and reran D C N B A in full. A separate ledger check reproduced
the summary byte for byte. The discarded rows would have made SIMD
appear faster than scalar in both orders.

### Playback and cost

Every browser run submitted 720 fresh pictures and reached at least
99.92% of paced speed. Queue drops are separate from guest progress.
Neither measures what appeared on the display.

| Arm | Field P99 ms, both orders | Max field ms | Queue drops | Uncovered scheduled gameplay audio ms |
| --- | ---: | ---: | ---: | ---: |
| A | 26.02, 26.11 | 40.47, 39.59 | 18, 19 | 0, 0 |
| B | 25.76, 25.96 | 41.06, 44.59 | 14, 13 | 0, 0 |
| C | 25.47, 25.48 | 41.62, 48.27 | 15, 19 | 0, 7.33 |
| D | 25.44, 25.51 | 46.28, 39.66 | 13, 13 | 0.44, 0 |

The scalar reverse run contained one 7.33 ms gap. The first SIMD
run's worst gap was 0.44 ms. Neither repeated, and neither matches
the earlier 4.35 ms duration. Warmup separately had 720–932 ms
uncovered. Check the longer scalar tail and both audio events on
repetition. No speaker output was measured.

| Mean cost | A | B | C | D |
| --- | ---: | ---: | ---: | ---: |
| Region preparation ms | 11,749 | 11,795 | 12,219 | 12,077 |
| Adapter setup ms | 7.70 | 7.05 | 10.02 | 3.72 |
| Installation ms | 186.50 | 198.04 | 201.10 | 198.65 |
| Runtime compilation ms | 59.65 | 59.17 | 57.50 | 60.32 |
| Renderer RSS MiB | 3,255 | 3,255 | 3,247 | 3,257 |
| Renderer CPU seconds | 34.03 | 33.29 | 33.05 | 32.92 |

Joining reduced 156 modules to 155 at 165,589 entries. Relative to
136,668,099 code bytes and 137,626,991 installed bytes in A, the
respective changes in both measures were −880, +316 and +18 bytes.
The SIMD version added 328 ms of preparation on average. At the
measured CPU rate it saved about 19.5 CPU ms per guest second.
These different clocks cannot establish a startup break-even time.
Keep the path opt-in and check a second placement and workload
before generalizing. No other scene has comparable verified exposure.

## Reproduction and decision rule

Use the [dispatch prerequisites](dispatch-exit.md#reproduction)
including the frozen five-pass worker, matching analysis core, native
capture, cumulative placement capture, composition study with adjacent
audit and closed dispatch ledger. Keep all outputs private. Only the
optional machine inspection needs a new output directory and
sandboxed Chromium. It compiles offline with GPU and WebGL disabled.

```sh
umask 077
export DOLPHIN_REFERENCE_WORKER="$worker"
export DOLPHIN_PLACEMENT_WORKER="$worker"
npm run check:compiler
node test/compiler-oracle.mjs
oracle=test/rust-regions/analysis-oracle.mjs
DOLPHIN_REGISTER_RUN=1 DOLPHIN_DISPATCH_EXIT=1 node "$oracle"
DOLPHIN_MACHINE_CHROME=1 npm test
node "$oracle" --register-replay "$dispatch" "$reference" "$cumulativeCaptures"
node "$oracle" --register-replay "$dispatch" "$reference" "$cumulativeCaptures" "$native" "$newPrivateDir"
```

Reserve the shared GPU and four matched physical cores before the next
commands. The [study runner](../test/rust-regions/gather-study.mjs)
binds the private recipe, runtime and checkpoint to the ledger.
P and H establish actual scalar and SIMD admissions separately, at
both public starts in both directions. Counters bracket the window
and are unsuitable as exact guest rates. Timings exclude all markers
and compiler flags. The orders are A B N C D and D C N B A with
fresh native N. Neither earlier dispatcher guards nor FIFO changes
run in any arm.

```sh
export DOLPHIN_LINUX_GPU=1
study=test/rust-regions/gather-study.mjs
out=test-results/register-run
args=("$out" "$reference" "$dispatch" "$cumulativeCaptures")
node "$study" registerRun probe "${args[@]}" "$INPUTS" >"$out-probe.json"
node "$study" registerRun run "${args[@]}" "$INPUTS" >"$out-summary.json"
node "$study" registerRun check "${args[@]}" >"$out-check.json"
cmp "$out-summary.json" "$out-check.json"
```

Recover an interrupted timing order in a new directory using
`registerRun recover NEW_DIR REFERENCE DISPATCH_DIR CAPTURES_DIR INPUTS OLD_DIR`.
Start the interrupted order again and retain the original evidence.
Interpret B/A as placement, C/B as scalar fusion, D/C as the SIMD
implementation including its layout changes and D/A as the net
change. Require agreement across both launch orders
and repeat promising effects beyond control variation. Review guest
progress, field tails, drops, uncovered audio, code size, preparation,
installation, compilation and memory. Only pursue the mounted player
if a verified title actually executes the relevant sequence. The
one-scene pilot cannot change the five-scene milestone or establish
a release policy.
