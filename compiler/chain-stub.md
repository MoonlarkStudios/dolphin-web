# Measuring the cost of crossing a region boundary

## Question

[Grouping a caller and leaf in E](call-region.md#separating-placement-from-local-transfer)
saved CPU even with C++ translating both. Moving the leading direct calls
in D failed to reproduce that gain. These experiments change placement,
visibility to the optimizer and where the next lookup happens. Can we save
time at an existing boundary without moving any guest code?

Every chained module has a shared exit function. An external direct call,
an external jump or a miss in the module dispatcher can reach it. The
original exit calls the imported `RegionChainNext` resolver. It returns
zero to stop or a handle for a tail call through the shared Wasm table.
The C++ implementation already caches successful lookups. This experiment
keeps the cache and moves its hit path into that one exit function.

## Scope and invariants

The [test adapter](../test/rust-regions/chain-stub.mjs) authenticates two
independently audited local links. The worker uses the region-analysis
archive and the installed interpreter comparison uses the standalone
analysis probe. The function has the same structure in both links, but
absolute memory operands and table slots differ. The adapter checks the
whole library and selected helper body, checks the exact archive served to
the player and verifies the live helper slot and shared memory size. A
new link requires another audit. These are local experimental inputs.
The normal player, linked core, translator and on-disk assembler do not
consume this adapter.

The [Rust emitter](wasm-emitter/examples/chain_stub.rs) uses the linked
helper as its source to hold guard order and arithmetic constant. Byte
offsets below include the local declaration. Each source is 1,488 bytes.

* Keep the instructions through the cached handle load at byte 334
  exclusive. Route the expired-budget and successful-lookup returns to
  a common result block. This includes the actual atomic enable and mask
  reads, live mode checks, PC, epoch, fragment handle mode and original
  statistics updates.
* At a cache miss call the original import. The omitted section includes
  the original helper's stack-frame setup and calls into the slow path.
  Retain the refusal path at bytes 1,458–1,487. No stack-pointer global
  or helper-local call index may enter the copied code.
* Test the result for zero, then perform the same indirect tail call
  for every nonzero handle. The stub never saves a destination across
  invocations. The module still owns all its original entries. The
  assembler computes offsets for heap relocations and branch hints after
  choosing the stub. No guest instruction, state publication, call-depth
  rule, cache allocation or invalidation is removed.
* On a miss the resolver rereads the switches and rewrites the enabled
  field. The matched workload keeps these switches fixed. The oracle
  exercises changes **between** transfers. It makes no claim about a
  concurrent toggle within the miss path.

The linked helper's cold path is still present in the core. The trial
measures the net effect of avoiding a cross-module call on the common
path, increasing stub size and changing the code visible to Chromium.
It does not isolate a fixed per-call latency or establish a change to
PowerPC translation speed.

## Correctness checks

The [portable synthetic test](tests/chain-stub.mjs) uses a small memory,
a mock resolver and a real indirect Wasm callee, including a zero handle
and status propagation. It checks the control-flow splice independently
of the local link. The [installed oracle](../test/rust-regions/chain-stub-oracle.mjs)
runs in a fresh Node process. Dolphin's glue keeps recycled function-table
slots on the global object. Sharing that pool across emulator instances
with different tables failed at installation in the first combined test.

Both FPRF modes and each of the three stub variants run 45 installed
comparisons and 19 additional guard cases, 270 and 114 in total. The
installed cases compare CPU state, the next PC, budget, MEM1, nested
depth and resolver counts. Coverage includes collisions, mask switches,
cold allocation, nested calls and faults, partial budgets, invalidation,
dropping an obsolete mapping and installing a replacement. The extra
cases reach guard conditions that ordinary entry would refuse before
the exit, including translation, endianness, performance monitoring,
floating-point exception mode, LSQE and XER.SO.

## Measurement

The [runner](../test/rust-regions/chain-study.mjs) uses a fresh process
per observation. P is a separate diagnostic. A keeps the original 22-byte
exit, B uses the 391-byte Rust exit without markers and N runs native
JIT64. A and B use the same C++ guest translation and group layout.
Each scene runs P, A, B, N, N, B, A. The timing arms use ordinary
Chromium settings. Costs use emulation-thread milliseconds divided by
guest seconds for 1,440 fields after warmup. Each order has its own
native denominator.

The [probe](../test/rust-regions/chain-exit.js) increments one of three
64-bit counters per invocation. A hit supplies the handle locally, a
delegated success obtains one from the original helper and a refusal
is **any** zero result, including a spent budget. A nonzero handle does
not assert that the next function completed. Sample boundaries can
straddle an invocation. These counts cover the shared exit only. They
exclude local transfers and lookups from other sites in the core.

The runner checks the ordered installed plan and entries, compiler
identity, core and helper digests, original byte totals, queue overhead,
stub digests per mode, complete installation and playback. It subtracts
actual stub growth including changes to body and code-section length
fields. It discards neither timing order and never scores P.

## Matched results

The main study has 35 accepted launches. The second native process in E
ended without an accepted result about 90 seconds after the previous
report. The original log retained the execution stage only. We verified
all 25 completed reports and ran the full reverse order. The first
native process in C then ended with SIGKILL at 90,136 ms, with 358
affinity samples and one profile header. A header cannot establish
successful completion. We retained the interrupted attempts separately,
verified the first 29 reports and repeated both full C orders. Each
recovery rechecked the original schedule, logged summaries, reports,
build, topology and inputs. The unmodified verifier reproduced the
final scores. Neither failure establishes a cause in the browser.

| Scene | Inline hits | Delegated successes | Zero returns | Inline share of attempts |
| --- | ---: | ---: | ---: | ---: |
| A | 98,310,783 | 347,171 | 641,116 | 99.00% |
| B | 63,444,338 | 131,482 | 2,485,898 | 96.04% |
| C | 71,930,645 | 100,204 | 305,459 | 99.44% |
| D | 361,487,907 | 738,704 | 1,248,691 | 99.45% |
| E | 427,528,037 | 219,802 | 8,130,708 | 98.08% |

Here A and B in the column labels are the two browser variants. The
first two costs are means in ms of thread CPU per guest second. Ratios
average the two per-order ratios. A negative percentage favors the new
exit. The last column compares the second control with the first.

| Scene | A ms | B ms | A / native | B / native | First | Reverse | A repeat |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 518.08 | 527.38 | 4.334× | 4.412× | +0.10% | +3.50% | −0.59% |
| B | 410.26 | 407.26 | 3.494× | 3.468× | +0.34% | −1.78% | +2.14% |
| C | 309.27 | 306.62 | 3.159× | 3.132× | −0.77% | −0.94% | −0.46% |
| D | 848.09 | 843.15 | 4.342× | 4.317× | −0.75% | −0.41% | −1.94% |
| E | 617.60 | 589.41 | 5.143× | 4.909× | −4.27% | −4.86% | −0.71% |

The median scene ratio moved from **4.334× to 4.317×**. The median
of the ten within-order changes was **−0.76%**. The two statistics
answer different questions. Scene A set the control median and D set
the candidate median. The remaining reduction would be 30.5% for 3×
or 53.7% for 2×. This experiment does not include other optimizations.

### Playback and preparation

All ten pairs agreed on fresh presentation counts and measured zero
uncovered audio during gameplay. Warmup had uncovered audio in both
variants. The worst warmup reports were 838 ms and 941 ms. Median
paired changes were +0.01 ms for the 99th percentile field time, zero
slow fields, one additional GPU drop and +5.45 ms uncovered warmup
audio. The replay checks verify timing and counts, not pixel identity.

The median increase in installed Wasm was 54,760 bytes and the maximum
was 76,590 bytes. Startup backing storage was unchanged at the reported
1,408 MiB median. This measure does not capture peak resident memory or
machine code. Median paired preparation changed by −68.5 ms, installation
by +2.88 ms and runtime compilation by −1.43 ms. The latter measures
Dolphin's compile counter. Chromium's background compilation and tier
selection are not isolated here. The warmup worker calls functions with
scratch memory and catches traps. Its zeroed state differs from the live
core and an absolute load could exceed its scratch range. Success in
that worker is not evidence of a successful guest transfer.

### Independent repeat and decision

The isolated E repeat used a new P, B, A, N, N, A, B sequence. It
recorded 427,546,435 hits, 219,744 delegated successes and 8,134,807
zeros. CPU fell 3.41% and 2.13% in these two orders. All four E pairs
together gave a median reduction of **3.84%**, or 23.65 ms of CPU per
guest second. The median of the four candidate ratios was 4.818×.
Gameplay audio remained covered and fresh counts agreed. Across the
four pairs the median preparation penalty was 481 ms, the 99th
percentile field improved by 0.56 ms and the maximum field increased
by 1.47 ms. No repeat went into the five-scene median.

Keep this as a diagnostic. This placement of the resolver helped E
in four orders. A regressed twice and B changed direction. Even D,
with more than 361 million hits, gained less than its own repeat spread.
A high hit rate establishes reach. It is a poor profitability rule on
its own. The outcomes also cannot separate a shorter call sequence
from inlining, instruction layout, stack traffic or tiering changes.

The [combined experiment](call-region.md#combining-direct-compilation-and-the-shared-exit)
tests the exit with a live-register caller, its predictable callee
and the continuation. The exit alone still pays to construct state, validate
the next mode, read the target and enter the next function. A direct
region can avoid several of those steps together. Do not add this
result to the E grouping result. Both change the cost of some of the
same transfers.

## Reproduce locally

Use the [matched setup](../test/desktop/README.md#pair-native-and-emulatorjs-worker-playback)
and the two [analysis probes](analysis.md). These commands require the
exact audited links. Rebuilding can change static operands. Before
adding a different binary, verify the helper export and its active
table element against the symbol and signature, the full instruction
sequence, live guards and all branch targets. Check the worker library
against the packaged archive. Do not substitute the other link's bytes.

```sh
set -e
umask 077
DOLPHIN_CHAIN_STUB=1 npm run test:compiler-analysis
export DOLPHIN_LINUX_GPU=1
node test/rust-regions/chain-study.mjs run test-results/chain-all "$INPUTS" 8-11 all
node test/rust-regions/chain-study.mjs check test-results/chain-all
node test/rust-regions/chain-study.mjs run test-results/chain-repeat "$INPUTS" 8-11 E repeat
node test/rust-regions/chain-study.mjs check test-results/chain-repeat
```

The two private recovery runs used the original ordered prefix and
unchanged verification routines. New studies should use fresh private
output directories. An unsuccessful process is never a timing sample.
