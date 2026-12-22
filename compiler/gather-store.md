# Guarded integer writes to the graphics FIFO

**Keep the fast append as an opt-in engineering candidate.** The
five-scene median was 3.808× native with the helper versus 3.887×
without it on the same cumulative backend. Two independent sets
of comparisons found the strongest repeatable improvement in C.
Warmup audio and link-specific offsets preclude enabling it broadly.

## Hypothesis

A common GameCube store appends one, two or four bytes to the CPU's
write-gather buffer. Dolphin's general integer write path also handles
exceptions, memory checks, arbitrary addresses and writes that send
a complete 32-byte burst to the graphics processor. Can a private
Wasm function perform just the ordinary appends more cheaply?

The [original profiles](transfer-sites.md#memory-helper-attribution)
identified the integer write imports. Reapply the same
[CPU attribution](../test/desktop/machine/memory-costs.mjs) to the
[combined profiles](placement-profile.md#cpu-remaining-in-the-cumulative-build).
Sum WriteU8, WriteU16 and WriteU32, including their generic write,
hardware write and memory-check leaves. Keep the gather update separate.

| Scene | Integer write share | Approx. ms per guest second | Gather update share |
| --- | ---: | ---: | ---: |
| A | 3.16% | 15.7 | 1.43% |
| B | 6.45% | 26.0 | 4.43% |
| C | 6.97% | 20.3 | 5.25% |
| D | 4.76% | 36.5 | 2.13% |
| E | 3.79% | 20.5 | 1.28% |

The host CPU weight includes refused accesses and work that the new
path has to repeat. Even deleting the whole integer write category
at those weights from the earlier combined timings would leave about
3.65× native in the median scene. The experiment must still pay for
guards, byte order, calls, stores, pointer advancement and bursts.
A high fraction of eligible accesses alone cannot predict the saving.

## Execution contract

The [assembler adapter](../test/rust-regions/gather-store.mjs) verifies
the exact analysis link and assembler. The browser additionally checks
the linked archive. For each used integer write import it appends one
private function of the same type after the fragment bodies. It redirects
only the corresponding fixed-width call operands. Public entry ownership,
table indices, dispatcher, exception checks in the caller and cycle
debits stay intact. The code and function sections can each grow across
a length encoding boundary. Account for both before requiring exact
agreement on installed and queued bytes.

This deliberately uses internal offsets. Re-audit both links after
any relink. In the pinned Dolphin source inspect the integer imports
in `CachedInterpreter.cpp`, the memory checks and translated writes
in `PowerPC/MMU.cpp`, and the writes and burst handling in
`HW/GPFifo.cpp`. Check the linked System constructor, memory check,
hardware write and integer imports against those sources. The player
and standalone test links have different singleton and statistics
addresses. Neither authorizes a different product core.

The [Rust emitter](wasm-emitter/examples/gather_store.rs) requires all
of the following at the point of each write.

* The effective address is exactly the FIFO port alias `0xcc008000`.
  Store statistics are disabled.
* The initialized singleton has an aligned, bounded implementation.
  Both subsystem back-pointers, the state argument and both MMU
  references match the audited objects.
* Data translation is on, the live memory-check vector is empty and
  the current data BAT maps the port to the expected physical address.
  This check runs again after a mapping change.
* The gather base is the expected buffer. The unsigned pointer distance
  from that base is strictly less than `32 - width`.

Success writes exactly the requested bytes in big-endian order with
byte alignment, advances the pointer and returns. Refusal delegates
once to the original import without a partial append. Even a write
that fills the last byte must take Dolphin's full path, including the
FIFO exception check. A floating-point fast flush has a different
contract. There is no general MMIO or RAM bypass here.

## Correctness and measurement

The [synthetic fixture](tests/gather-store.mjs) checks both layouts,
all widths, bad pointers, memory checks, byte order, burst boundaries
and counters. The [linked interpreter comparison](../test/rust-regions/gather-oracle.mjs)
runs original, forwarding, two marked and unmarked fast forms over the
original and lowered fragments. Each floating-point flag mode passed
880 comparisons, including 167 selected cases, 47 delegated bursts and
10 invalidation cycles. Cases include spill into a new burst, a following
read, live remapping, statistics and exhausted budgets. The linked runs
did not enable debugger watchpoints. The synthetic fixture exercises the
nonempty memory-check guard.

All browser launches use the same profile-directed grouping and the
same analysis core. The new arm letters differ from the
[composition study](composition.md#matched-design).

| Arm | Translation | Integer import handling |
| --- | --- | --- |
| P | C++ plus five passes | Count eligibility and always call Dolphin |
| H | C++ plus five passes | Count eligibility and execute the fast path |
| A | C++ | Original import |
| B | C++ | Fast path with delegation |
| C | C++ plus five passes | Original import |
| D | C++ plus five passes | Fast path with delegation |
| N | Native JIT | Native comparison for this order |

The [study](../test/rust-regions/gather-study.mjs) runs P and H in every
scene before timing. Both observe pointer changes around the whole
write. A completed invocation must have exactly one outcome. A selected
store must advance the pointer by the width with no burst. Read every
counter twice and require stable, reconciled snapshots. The initial
pilot in C rechecked only the call total. An in-flight write could
finish during a read and leave a stale subcount. Discard that pilot.
The stricter reader then rejected a busy D launch after 64 immediate
attempts. Discard that partial series too. The live reader now yields
between bounded groups of attempts and still rejects an unfinished
call. These windows
include surrounding browser work after restore. Do not convert the
counts to frequencies per scored field or require identical totals
between launches.

The [evidence checks](../test/rust-regions/gather-evidence.mjs) require
the same ordered helper roster, site counts and unmarked candidate
bodies for all browser arms in a scene. Verify the original grouping
and compiler receipts, validate the two relocated coefficient tables
and require the five-pass receipts to match wherever enabled. Recheck
the frozen builds and inputs before and after launch. Historical
controls supply identities and guest work only.

Use the balanced five-arm order and its reversal in each scene.
B/A measures the helper effect with grouped C++ and D/C the incremental
effect on the cumulative backend. Only unmarked A–D and N contribute
clocks. Normalize by guest seconds in each launch, divide by the native
cost in that order and average both orders per scene before taking
the median across scenes.

## Gameplay coverage

Both diagnostics reached all three widths in each scene. P counts
what could take the new path while executing the original import.
H counts actual appends there. The last two columns classify H by
the observed pointer change.

| Scene | P calls | P eligible | H calls | H selected | H share | H bursts | H other |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 69,109,361 | 62,735,162 | 69,118,996 | 62,744,018 | 90.78% | 5,996,663 | 378,315 |
| B | 67,641,889 | 61,762,660 | 67,583,928 | 61,709,754 | 91.31% | 5,765,148 | 109,026 |
| C | 79,553,510 | 73,289,018 | 79,553,369 | 73,288,885 | 92.13% | 6,188,887 | 75,597 |
| D | 114,764,355 | 104,471,991 | 114,866,262 | 104,564,651 | 91.03% | 9,116,658 | 1,184,953 |
| E | 65,233,836 | 59,386,553 | 65,233,838 | 59,386,553 | 91.04% | 5,521,341 | 325,944 |

All 361,693,861 selected H writes advanced the pointer by exactly
their width. Dolphin retained 32,588,697 burst writes and 2,073,835
other writes. Byte eligibility was 96.87–96.88%, halfword 82.95–90.79%
and word 85.99–87.48%. Neither probe saw a selected mismatch. Pointer
deltas do not verify stored values. The interpreter checks cover data.

## Matched gameplay

The first study used 10 probes and 50 accepted launches on four
physical cores and the same GPU. Each order measured 1,440 fields
over 24.024 guest seconds per arm. Two native processes printed
one parseable profile each, then failed to exit before the 90-second
deadline. They reached the profile line after 29.528 s in C and
29.583 s in E, with 358 affinity checks each by termination. This
narrows the failure to after measurement. It cannot distinguish an
idle CPU thread from one waiting for a GPU or audio worker. The
[earlier study](chain-stub.md#matched-results) saw similar failures.

Neither failed process contributed a score. C failed at the start
of its reversed order. Verify the prefix of 25 launches and repeat
that order. E failed at the end of its reversed order. Archive the
four associated browser runs, copy the first 55 validated reports to
a fresh ledger with identical digests, then repeat all five launches
in that order. The unmodified checker reproduced the completed
study byte for byte.

The following rows show mean CPU milliseconds per guest second.
Negative percentage changes favor the new path. Average the two
percentage changes per scene before taking the median. The median
of the native multiples answers a different question.

| Scene | Native | Grouped C++ | With helper | Five passes | With both | Helper vs grouped, two orders | Helper vs five passes, two orders | Five passes → both, × native |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 122.4 | 507.4 | 500.8 | 493.6 | 493.3 | −0.75%, −1.86% | −1.23%, +1.11% | 4.032 → 4.029 |
| B | 116.4 | 401.9 | 395.7 | 389.3 | 384.7 | −0.30%, −2.76% | −0.91%, −1.45% | 3.344 → 3.305 |
| C | 97.3 | 293.4 | 288.6 | 289.3 | 279.0 | −1.91%, −1.35% | −3.65%, −3.45% | 2.973 → 2.867 |
| D | 196.1 | 774.3 | 772.3 | 762.0 | 746.6 | −0.73%, +0.23% | −1.29%, −2.74% | 3.887 → 3.808 |
| E | 121.5 | 552.4 | 543.9 | 536.9 | 530.3 | −1.19%, −1.88% | −2.13%, −0.32% | 4.420 → 4.366 |

The helper used less CPU in **9 of 10** pairs at each batch setting.
The median change was **−1.53%** on grouped C++ and **−1.23%** after
the five passes. The respective median changes in absolute units were
−6.16 and −6.60 ms per guest second. The median multiplicative
interaction was +0.31%. No common positive interaction is established.
Both settings use Rust placement. The helper preserves the PowerPC
translation and does not establish an effect with original placement.

The cumulative median changed from **3.887× to 3.808×** in this study.
Scene D sets both medians. Its two cumulative controls differed by
2.96% of their mean, larger than the helper's mean improvement there.
Scene C's controls differed by 0.42%, well below its 3.55% mean
improvement. Repeat those two scenes with different launch positions.
The historical 3.830× result uses a separate comparison.

### Playback and resource costs

All browser arms produced 1,440 new pictures in A, B and D and 720
in C and E. The slowest run reached 99.95% of paced speed. No extra
fresh pictures were expected at the lower internal frame rates.
Worker counts do not establish physical display or content changes.

| Measure | A | B | C | D |
| --- | ---: | ---: | ---: | ---: |
| Worst field P99, ms | 27.42 | 27.32 | 27.32 | 26.83 |
| Longest field, ms | 46.60 | 43.56 | 35.48 | 41.52 |
| Slow fields, total | 15 | 16 | 13 | 15 |
| Queue drops, total | 93 | 86 | 81 | 91 |
| Uncovered gameplay audio, total ms | 4.35 | 0 | 0 | 0 |
| Uncovered warmup audio, median ms | 426 | 499 | 485 | 602 |
| Preparation, median ms | 7,308 | 6,829 | 12,750 | 11,925 |
| Installation, median ms | 228.09 | 223.19 | 203.69 | 203.81 |
| Runtime compile time, total ms | 820.22 | 816.48 | 829.66 | 828.06 |
| Renderer RSS, median MiB | 3,273 | 3,254 | 3,332 | 3,246 |

Each column summarizes ten launches. Run-by-run pairing gives a
median +7.5 / −22 ms of preparation and +2.51 / +3.04 ms of
installation for B−A / D−C. The corresponding field P99 changes
were +0.01 / +0.03 ms and median RSS differences −2.93 / −4.52 MiB.
Renderer RSS covers more than the emulator. Compilation counters
cannot separate the browser's background optimization work. Adding
339–529 private functions to 121–215 modules across 83,801–128,725
write sites cost 91,715–143,091 bytes of installed Wasm per scene
on top of the batch. These sizes exclude optimized host instructions.

One 4.35 ms gap appeared in E's second **A** launch, among 4,138
non-silent scheduled buffers. This control used the original stores.
The observation is consistent with the [existing audio concern](../test/qualification/results.md#quality-without-canvas-reads).
It does not isolate the reason or establish an audible gap.

Warmup deserves separate scrutiny. D−C had a median +14.30 ms
uncovered, but A and E worsened in both orders by 42–275 ms. In E
the same two comparisons also had three and seven more queue drops.
In B and D warmup improved in both orders. No general improvement
in playback quality follows from these CPU savings.

The [refill breakdown](../test/refill.mjs) separates scheduling after
the OpenAL reset from earlier warmup. In scene A, post-reset uncovered
time went from 339 to 599 ms and from 451 to 495 ms. In E it went from
429 to 681 ms and from 460 to 898 ms. In E the reset itself happened
171 ms earlier in each candidate launch, so the two warmup measures
have different boundaries. In all eight of these runs the first new
buffer started at the reset. The gaps accumulated during subsequent
refills. This measurement cannot assign them to compilation, rendering
or a particular store.

### Independent repeat and decision

Repeat C and D in a fresh directory with selection `CD`. The new
orders start ABNCD and BCADN respectively, with positions reversed
on the second launch of each arm. Check all four probes and 20
timings independently. Both complete score files reproduced byte
for byte. Keep the two-scene repeat separate from the original
five-scene score.

| Scene | Repeat helper vs grouped | Repeat helper vs five passes | Repeat five passes → both, × native | Four-order mean change on five passes |
| --- | ---: | ---: | ---: | ---: |
| C | −2.97%, −2.76% | −2.65%, −3.34% | 2.952 → 2.864 | −3.27% |
| D | −2.42%, −1.98% | −0.97%, −1.39% | 3.796 → 3.751 | −1.60% |

The helper saved CPU over the five passes in all four orders in
both scenes. Without the batch it saved a mean 2.25% in C and
1.22% in D across four orders. The repeat matched fresh-picture
counts and had zero uncovered gameplay audio. With the batch, drops
increased from 29 to 32 across the four repeat comparisons. C's P99
field duration improved in all four comparisons across both studies.
D's P99 results were mixed. Four observations per scene cannot
establish small changes in tail behavior or a population confidence
interval.

The evidence supports specializing one common operation in the
generated Wasm even when the original C++ translations remain.
It does not distinguish the cost of the avoided MMU path from
changes in inlining, layout or register allocation. The high hit
rate spans all five scenes while the CPU benefit varies. Use the
CPU weight of the original helper, not a count of calls, to select
further work. Do not extend this implementation to arbitrary
addresses or elide the full-buffer exception path.

This saves a small part of the distance to 3×. The 3.808× result
still requires about 21% less emulation-thread CPU to reach 3×
and 47% less to reach 2× if the native denominator stays fixed.
Prioritize [longer paths that cross memory and control boundaries](placement-profile.md).
Before testing the helper in the ordinary ROMD player, replace the
link-specific offsets with an explicit core contract or separately
audit its exact link. Check both warmup and post-restore refill on
a fixed slot. There is no ROMD speedup claim for this candidate.

## Reproduction

Follow the [linked setup](placed-calls.md#reproduce-locally) and keep
the [composition ledger and audit](composition.md#reproduction-and-correctness)
together. Set `reference` to that ledger directory, `worker` to its
archived five-pass worker and `INPUTS` to the same private fixtures.
Use a fresh output directory on the same isolated four physical cores
and GPU. Keep all raw files private.

```sh
umask 077
export DOLPHIN_REFERENCE_WORKER="$worker"
export DOLPHIN_PLACEMENT_WORKER="$worker"
npm run check:compiler
node test/compiler-oracle.mjs
DOLPHIN_GATHER_STORE=1 node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_LINUX_GPU=1
study=test/rust-regions/gather-study.mjs
out=test-results/gather-study
node "$study" probe "$out" "$reference" "$INPUTS" DCBAE >"$out-probe.json"
node "$study" run "$out" "$reference" "$INPUTS" DCBAE >"$out-summary.json"
node "$study" check "$out" "$reference" >"$out-check.json"
cmp "$out-summary.json" "$out-check.json"
```

Resume with `run` at a complete order boundary. If a launch in the
middle of an order fails, keep its directory and use `recover` with
a fresh destination. This rechecks the source and copies only the
probes and complete orders. A changed build or input requires a new
study. The initial campaign used the equivalent ledger operations
before this recovery command was added.

```sh
next=test-results/gather-recovered
node "$study" recover "$next" "$reference" "$INPUTS" DCBAE "$out" >"$next-summary.json"
node "$study" check "$next" "$reference" >"$next-check.json"
cmp "$next-summary.json" "$next-check.json"
```
