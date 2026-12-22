# Predicting exits to the internal dispatcher

**Experimental only.** A five-scene run suggests a useful target in E.
Another ROMD session overlapped part of the study. Keep the evidence
for diagnosis and repeat in isolation before using the times to choose
a compiler policy or revise the validated baseline.

## What the experiment isolates

The [cumulative profiles](placement-profile.md#cpu-remaining-in-the-cumulative-build)
attributed 5.66% of emulation-thread CPU in D and 7.89% in E to the
internal Wasm dispatcher. It handles local and nonlocal transfers,
including the final decision to chain to another module. A fragment
can have many guest entry addresses and paths to the same dispatcher.
A hot exit with one dominant destination might replace a hash, table
lookup and confirmation with one comparison and a tail call.

This experiment keeps the existing fragment boundaries. The guest
state has already been written and the nested-return test has run.
The potential saving is only the lookup on the correctly predicted
subset of exits. The dispatcher samples include other work, and
inlining can charge part of its cost to other functions. Neither
the whole control and chaining share nor the observed number of
transfers is an estimate of recoverable CPU.

## Contract

* Work on final, claimed fragments after weighted placement and all
  five Rust passes. Match the exact C++ locals and publication suffix
  with a single final dispatch relocation. Reject overlapping
  relocations, different layouts, cold bodies and duplicate owners.
* The [Rust emitter](wasm-emitter/examples/dispatch_exit.rs) reads the
  full published 32-bit PC. On equality, tail-call the final owner of
  the primary or alternate entry in the same module. An absent key
  tail-calls the existing stub, including its usual lookup, refusal
  and chain-disabled behavior. A mismatch executes the original
  dispatcher. The guard never caches a handle in a different module.
* The [adapter](../test/rust-regions/dispatch-exit.js) independently
  computes the first function index and owner map. Compare every
  entry with the assembler's own indices. Insert only before the
  final state argument and move only that call's relocation.
  Charge body length and section length encoding changes, then any
  private FIFO wrappers. Keep the existing entry guards, exception
  behavior, cycle budget, pending returns and invalidation.
* Use the [pinned analysis link](gather-store.md#execution-contract)
  in all browser arms. The dispatch guard itself uses no FIFO or
  MMU offsets. The optional store path depends on that exact link.
  No production loader, release core, save format or public URL
  parameter changes.

The linked [interpreter oracle](../test/rust-regions/dispatch-oracle.mjs)
exercises both original and batch-lowered bodies. It verifies ownership
after claims, alternate entries, correct and wrong predictions, zero
as a PC, cache reuse, chaining disabled, budgets, floating-point
refusal, a trap after a committed write, nested returns and stale
submissions. Both FPRF modes passed 280 comparisons and eight
invalidation checks each. The control must reproduce the original
assembled bytes. The portable [emitter checks](tests/dispatch-exit.mjs)
also exercise emitted code without private fixtures.

## Comparison design

The two measured factors are the guarded dispatch exit and the
[integer FIFO append](gather-store.md). Use the existing placement
ledger, interpreter settings, checks on guest work and playback
accounting. All browser arms use the same fixed cumulative worker.

| Arm | Dispatch exit | FIFO append | Purpose |
| --- | --- | --- | --- |
| P | Observe destinations | Original | Train once per scene |
| H | Guard and count | Original | Verify on a new launch |
| A | Original | Original | Cumulative control |
| B | Guard | Original | Dispatch alone |
| C | Original | Fast | FIFO alone |
| D | Guard | Fast | Composition |
| N | Native Dolphin | Native Dolphin | Fresh denominator |

P observes the first two distinct target PCs and counts all other
destinations together at each eligible fragment. Slots can already
be occupied during warmup. A frequent third target can be missed.
Pick a single target only for sources with at least 100,000 observed
visits and a share of at least 90%. Freeze the sorted source and
prediction pairs. H checks hit and miss counts on another replay of
the **same checkpoint**. This tests repeatability on that scene.
It leaves prediction quality on other levels, titles and user inputs
open. The 48-byte records use one writer and atomic 64-bit fields.
Each row must balance and have a stable visit counter while read.
Sequential snapshots across different sites are approximate.

The [verifier](../test/rust-regions/dispatch-evidence.mjs) binds the
eligible roster, source PCs, chosen recipe, target indices and guard
bytes to the preparation receipts. It verifies the placement and
translations against both original orders of a separately audited
study. Those timings do not enter any comparison. Raw PCs, profile
inputs, counters and per-launch records remain private. Diagnostic
launches have no score. Timed modules contain no counter addresses
or updates.

Use the five opening orders ABNCD, BCADN, CDBNA, DNCAB and NADBC
across scenes, followed by the reverse of each order in its scene.
Every arm occupies every position once per direction. For each
order compute CPU ms per guest second and divide by its own native
measurement. Negative changes favor the candidate. B/A and D/C
measure the dispatch effect without and with the FIFO optimization.
C/A and D/B measure the store effect. D/A measures the combination.
Average the two orders within a scene before taking scene medians.

## Coverage

| Scene | Eligible sites | Training visits, M | Chosen | Visits covered | Local sites | External sites | Verification hits, M | Hit rate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 17,436 | 64.05 | 26 | 9.63% | 14 | 12 | 6.13 | 99.200% |
| B | 24,303 | 33.22 | 10 | 16.67% | 9 | 1 | 5.39 | 97.281% |
| C | 12,661 | 20.01 | 12 | 18.95% | 9 | 3 | 3.74 | 98.611% |
| D | 20,431 | 210.60 | 28 | 29.46% | 13 | 15 | 61.93 | 99.580% |
| E | 17,328 | 400.80 | 58 | 53.34% | 24 | 34 | 213.80 | 99.805% |

Coverage divides all visits to chosen sources by observed visits at
eligible suffixes in P. Hit rate uses only the attempts in H. Both
local and external columns count sites. A correct external prediction
still pays for the chain helper. The count for E includes many sources
and cannot be attributed to one predictable indirect call.

### Matching the earlier CPU profiles

The [route analysis](../test/desktop/machine/dispatch-costs.mjs)
uses the cumulative transfer roster to resolve each predicted PC.
It independently reconstructs the timing candidate and checks its
digest against the verified emission. This separates successful
local decisions from transfers that still visit the shared stub.

| Scene | Local hits, M | External hits, M | Top five share of hits | Sampled sources | Hits at unsampled sources, M | Whole-source CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 3.73 | 2.40 | 33.70% | 19 | 1.45 | 0.74% |
| B | 5.11 | 0.28 | 68.52% | 9 | 0.64 | 2.68% |
| C | 3.22 | 0.53 | 70.99% | 6 | 1.07 | 1.59% |
| D | 56.89 | 5.04 | 87.84% | 20 | 25.28 | 2.19% |
| E | 158.76 | 55.04 | 83.15% | 51 | 1.41 | 5.84% |

The last column is the share attributed to the **entire sampled
source functions** in a separate launch. It misses unsampled sources
and the separately named dispatcher. Do not add it to dispatcher CPU
or treat it as the time a fast exit could save. One selected external
target in E accounted for 263,309 guard hits but had no public entry
in the retained roster. A match to the predicted PC cannot establish
that the subsequent lookup succeeded.

## Exploratory timing and playback

The first training attempt rejected an input change after a test file
was added. It contributed no rows. The next ledger replayed all ten
diagnostics and 50 timed launches byte for byte. Another development
session started before capture. Its game setup and testing overlapped
the study. Its automated checks used a different CPU mask and integrated
graphics. Shared resources and other activity remain uncontrolled.
Keep every order, including D's wide variation. Do not use this run
to attribute a regression, accept an optimization or meet a milestone.

| Scene | Control × | Guard × | FIFO × | Both × | Guard vs control | Both vs FIFO | Both vs control |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 3.990 | 3.975 | 3.898 | 3.880 | −0.37% | −0.47% | −2.75% |
| B | 3.292 | 3.322 | 3.194 | 3.207 | +0.95% | +0.41% | −2.58% |
| C | 2.971 | 2.989 | 2.958 | 2.864 | +0.59% | −3.17% | −3.59% |
| D | 4.280 | 4.273 | 4.096 | 4.138 | +0.16% | +1.02% | −2.81% |
| E | 4.332 | 4.258 | 4.305 | 4.186 | −1.72% | −2.74% | −3.36% |
| Median | 3.990 | 3.975 | 3.898 | 3.880 | +0.16% | −0.47% | −2.81% |

Ratios and paired changes have separate medians. For example, A
determines the median native ratios, while D determines the median
guard-only paired change. E was the only scene improving in all
four guard contrasts. The two orders gave −1.33% and −2.10% without
FIFO, −1.34% and −4.15% with FIFO. In D, guard-only changed from
−2.75% to +3.07%. D's control varied from 831 to 743 CPU ms per
guest second, while native moved from 174 to 196. C's improvement
only with FIFO deserves a repeat before attributing it to interactions.

The following columns use the median of ten browser launches per
arm except for the maximum field time and the sum of GPU drops.
These are engineering replays. Field timing is distinct from display
presentation. RSS covers renderers and includes more than generated
code. Runtime compile time is Dolphin's counter, separate from
Chromium's own generation and tiering work.

| Arm | Prep ms | Install ms | Runtime compile ms | RSS MiB | Field p99 ms | Worst field ms | Drops | Warmup uncovered ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Control | 11,971 | 205 | 34.34 | 3,262 | 23.98 | 42.38 | 94 | 500 |
| Guard | 11,977 | 195 | 37.30 | 3,274 | 23.68 | 46.26 | 112 | 540 |
| FIFO | 12,395 | 200 | 36.57 | 3,289 | 23.67 | 41.58 | 92 | 530 |
| Both | 12,000 | 203 | 34.49 | 3,259 | 22.76 | 42.66 | 96 | 524 |

Guard-only growth was 190–1,105 bytes of installed Wasm, median
497 bytes. Every launch advanced at least 99.9% of real time. Three
of the 40 browser launches had uncovered gameplay audio. All were
second-order, guard-only launches. B had 0.22 ms and C 0.36 ms.
E had **one 6.39 ms gap** among 4,140 scheduled buffers. All were
non-silent. Its 46.26 ms maximum field time and 18 drops also merit
a repeat. The aggregate windows cannot align that gap with a specific
field or compilation. It differs in duration from the earlier 4.35 ms
observations. These are schedule measurements, with no speaker capture.

Repeat E first and compare concentrated local sources with unchanged
controls. Require both orders and check audio and drops before widening
coverage. A successful prediction still publishes state. It cannot
answer how much a joint caller and continuation could save by carrying
values over the boundary.

The [register transfer follow-up](register-run.md) isolates a different
question. In E, the last two links of two adjacent save and restore
runs accounted for 62.82 million verified hits. The follow-up tests one
module join separately from executing through those links with a shared
guard, a single charge and no intermediate dispatch.

## Reproduction

Use the [FIFO prerequisites](gather-store.md#reproduction) including
the frozen worker and composition audit. Keep the four physical cores
and GPU free from other experiments. Freeze all scripts and tests
before the first launch. Even adding a test changes the build identity.

```sh
umask 077
export DOLPHIN_REFERENCE_WORKER="$worker"
export DOLPHIN_PLACEMENT_WORKER="$worker"
npm run check:compiler
node test/compiler-oracle.mjs
DOLPHIN_GATHER_STORE=1 DOLPHIN_DISPATCH_EXIT=1 node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_LINUX_GPU=1
study=test/rust-regions/gather-study.mjs
out=test-results/dispatch-study
node "$study" dispatch probe "$out" "$reference" "$INPUTS" DCBAE >"$out-probe.json"
node "$study" dispatch run "$out" "$reference" "$INPUTS" DCBAE >"$out-summary.json"
node "$study" dispatch check "$out" "$reference" >"$out-check.json"
cmp "$out-summary.json" "$out-check.json"
node test/desktop/machine/dispatch-costs.mjs "$out" "$reference" "$cumulativeCaptures"
```

The final, optional command uses the retained cumulative browser and
transfer captures from the [placement profiles](placement-profile.md).
For the development player follow the [ROMD workflow](../test/qualification/README.md#compare-guarded-dispatch).

Resume at a complete order boundary only. For an interrupted order
use `dispatch recover NEW_DIR REFERENCE INPUTS DCBAE OLD_DIR`.
The source ledger stays intact. The new ledger repeats the interrupted
order from its first launch.
