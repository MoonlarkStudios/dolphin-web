# What native Dolphin avoids on a paired-single path

A 51-instruction function accounted for the largest estimated difference
among exact instruction matches in four of the five scenes. JIT64 checks
the quantization register GQR0 once at entry. An optimized Chromium replay
retained 19 reads of that register. Both selected 15 packed fused
multiply-adds. This makes repeated checks, memory access and state writes
the first things to investigate.

The path accounted for a median **2.85% of browser emulation-thread CPU**.
Even eliminating that entire cost would leave most of the gap to 3×.
[Two-block direct compilation](live-regions.md#two-block-direct-paths)
last measured 4.224× native. Reaching 3× from there takes about 29% less
CPU. None of the launches below enter that score. A subsequent
[direct compilation experiment](paired-body.md) uses the same shape to
test arithmetic, memory ordering and end-to-end CPU in gameplay. The
[split variant](paired-split.md) isolates the original fallback and
reduces the public function to one GQR0 read. A separate
[multi-entry study](multi-entry.md) checks which memory blocks were
reached in the larger functions.

## Matching the five scenes

Separate paced runs used the same private disc and checkpoint per scene,
controller stream, fused arithmetic, cadence and four physical cores
(logical CPUs 8–11 here). The [runner](../test/desktop/machine/record.mjs)
checks the inputs and build before and after each run. The
[comparison](../test/desktop/machine/compare.mjs) checks affinity, guest
clocks, controller hash and poll counts across hosts. Each CPU sample
window covers 1,440 fields after 300 warmup fields.

| Scene | Browser samples | Native samples | In native near code | Unmatched native | Missed timer intervals |
| --- | ---: | ---: | ---: | ---: | ---: |
| D | 18,891 | 4,292 | 2,740 | 1,552 | 474 |
| A | 11,998 | 2,496 | 1,690 | 806 | 475 |
| B | 10,167 | 2,370 | 1,456 | 914 | 398 |
| E | 13,837 | 2,566 | 1,960 | 606 | 371 |
| C | 7,523 | 2,154 | 1,356 | 798 | 218 |

- **Native.** A [separate JIT64 build](../test/desktop/machine/build_native.py)
  retains the original guest operations without enabling the debugger.
  The [CPU timer](../test/desktop/machine/NativeProfile.h) samples at
  1 ms of thread CPU. A sample belongs to a live block only if collected
  after publication and inside its half-open near or far code range.
  The final snapshot can include later branch patches. Samples from
  retired blocks, helpers and other code remain unmatched. No samples
  landed in matched far code. There were no buffer drops. Missed timer
  intervals stay in the denominator and may be biased. The sample and
  overrun total must agree with the thread clock to within 3 ms.
- **Browser.** The [capture](../test/rust-regions/machine-capture.js)
  observes the original C++ output and saves exact assembled modules
  for the first 100 ranks. It checks the [analyzer packet](analysis.md#snapshot-contract),
  source hash, live instructions, final entry ownership, layout, heap
  and unchanged body. Missing source leaves CPU in the total.
  The [sampler](../test/rust-regions/machine-sample.mjs) requires a
  unique script for each named body. [Per-field weighting](../test/guest-cpu.mjs)
  divides that field's observed thread CPU among its wall-clock samples.
  Separate helper and unknown buckets stay outside the function weights.
  Samples do not identify a browser instruction or active compilation tier.

The following percentages use total browser thread CPU as the denominator.
Columns overlap. A function qualifies for the memory columns when its
verified operations contain at least one matching instruction. Other
entries can skip that instruction entirely.

| Scene | Verified source | Touching native | Exact order | Exact functions | Paired memory | Multiple entries with memory |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| D | 62.30% | 51.18% | 1.84% | 25 | 15.64% | 52.04% |
| A | 68.94% | 54.66% | 6.73% | 27 | 34.36% | 56.66% |
| B | 61.30% | 50.07% | 4.73% | 6 | 5.17% | 52.36% |
| E | 55.87% | 43.72% | 3.53% | 21 | 17.19% | 46.35% |
| C | 64.39% | 48.39% | 6.25% | 14 | 8.44% | 51.63% |

[Exact order](../test/desktop/machine/weights.mjs) requires one browser
entry, contiguous instructions, and one sampled native block with the
same start, length and every ordered guest PC and word. A touching block
shares at least one such instruction. Count a touching native block once
per selection even when it includes many matching instructions. Paired
memory covers primary opcodes 56, 57, 60 and 61. The wider memory column
includes displacement forms 32 through 57, 60 and 61 in functions with
multiple installed entries. It excludes indexed-only accesses.

## One repeated function shape

The function has 13 paired loads, six paired stores, 21 paired arithmetic
operations, three double loads, three double stores, one updating word
store, three integer additions and a return. The matching programs are
exact within each scene. Different scenes can use different operands.

Costs are estimates of emulation-thread milliseconds per guest second.
Rank orders all sampled named browser functions by CPU. Native inline
copies can contribute to different blocks. Subtracting the cost of all
touching blocks from the browser estimate helps prioritize inspection.
It includes unrelated native work and omits unmatched CPU on both hosts.
It cannot predict savings or establish a bound on them.

| Scene | Browser rank | Browser cost | Browser share | Exact native cost | All touching native cost |
| --- | ---: | ---: | ---: | ---: | ---: |
| D | 46 | 1.51 | 0.18% | 0.08 | 0.08 |
| A | 1 | 19.37 | 3.69% | 1.12 | 3.08 |
| B | 1 | 15.29 | 3.32% | 0.08 | 2.33 |
| E | 4 | 9.95 | 1.62% | 0.71 | 1.67 |
| C | 1 | 9.42 | 2.85% | 0.12 | 1.79 |

### What the instruction listings show

The [native disassembly](../test/rust-regions/machine-instructions.mjs)
uses the captured x86-64 code. In each scene the matching block had
1,220 near bytes and 88 far bytes. Its near code contained 251 instructions
including padding, one comparison of GQR0 against zero, 20 byte-swapping
`MOVBE` instructions, 15 packed fused multiply-adds and no calls.
The pinned Dolphin JIT64 implementation uses `ComputeStaticGQRs` to
check an assumed value at block entry and sends a mismatch to far code.

The [browser replay](../test/rust-regions/machine-chrome.mjs) compiled
the complete saved module in an offline, sandboxed Chromium 145.0.7632.6
with V8 14.5.201.2. It verified the digest, name, index, Wasm body size,
compilation event and code header. The release browser exposed the
**x64 instruction sequence after register allocation and the reported
instruction size**. It did not expose the final encoded instructions.
This isolated compile forced TurboFan and never ran the module.
Identifying the exact machine bytes and tier that ran at a gameplay
sample remains open.

Each matching Wasm body was 23,971 bytes. The optimized instruction
size was 33,612 bytes in D, A, B and E, and 170,752 in C. Turning off
Wasm inlining in a separate compile reduced C to 33,612 and left A
unchanged. On another path, B rank 7, the same control reduced 153,600
to 34,872. These controls say nothing about gameplay speed.

All five allocated listings contain 19 loads at the GQR0 displacement,
15 packed fused multiply-adds, 63 left and 65 right 32-bit rotates,
54 reads and 56 writes at the downcount displacement. There are 53
indirect call sites, or 99 in C. These counts include cold paths,
inline expansions and helper exits. The number of sites cannot tell us
which calls ran or how many rotates implemented byte swaps. The
[C++ generator](../emulatorjs/patches/CachedInterpreter.cpp.patch)
checks machine state, GQR type and RAM eligibility in
`EmitPsqFloatFastPathCondition` and preserves NaN payloads on a separate
path in `EmitLoadPsqFloatPair`.

## The Rust entry predicate

The [PowerPC decoder](powerpc-ir/src/paired_region.rs) follows wrapping
integer address updates through a single-entry block ending in an
unconditional return. It keeps the operations in guest order. For this
path the [Wasm emitter](wasm-emitter/src/paired_guard.rs) groups 26
memory accesses into five ranges. Its 145-byte predicate checks GQR0
for zero, both 24 MiB MEM1 aliases and word alignment for double accesses.
It reads the pinned state without reading guest RAM or writing state.
The layout check includes real RAM size. One range per root can reject
a valid pair of accesses in different aliases. Requiring all of GQR0 to
be zero also excludes some legal float configurations.

The [synthetic comparison](tests/paired-guard.mjs) checks 5,760 cases
against individual effective addresses, including wraparound, updating
bases, alignment, both aliases and end boundaries. A separate test
executes both counter branches, verifies the return value and checks
that only the reserved counters change.

The [counter launch](../test/rust-regions/paired-probe.js) inserts the
predicate after successful dispatch and FP admission, before guest effects
and the budget charge. Both branches rejoin the unchanged C++ body.
[Reconciliation](../test/desktop/machine/paired-hits.mjs) requires the
same queue plan, compiler, guest replay and exact sampled source words.
The counters include warmup and browser coordination around the measured
window. Do not divide them by the timed field count or use visits to
assign CPU time.

| Scene | Marked sites | All passes | All refusals | Passes on the 51-op path | CPU in functions with only passes |
| --- | ---: | ---: | ---: | ---: | ---: |
| D | 2 | 419,613 | 0 | 390,569 | 0.18% |
| A | 9 | 10,074,429 | 0 | 4,747,074 | 4.56% |
| B | 4 | 2,880,614 | 2,250,646 | 2,863,625 | 3.33% |
| E | 2 | 3,996,088 | 0 | 2,249,882 | 1.93% |
| C | 5 | 2,007,691 | 1,751,276 | 1,765,560 | 2.91% |

The selected path passed all 12,016,710 observed visits. Across all
22 sites there were 19,378,435 passes and 4,001,922 refusals. Six sites
with 31,009 passes had no matching CPU sample. All 16 sampled eligible
functions were marked. No site had both outcomes during its replay.
The median CPU share across all eligible functions was 3.63%. Restricting
that to functions with only passes gave 2.91%. The functions with only
refusals accounted for 0.77% in B and 0.72% in C.

A pass establishes a candidate memory configuration. A real replacement
must still preserve MSR and HID2 checks, memory mode, FP exception and
flag behavior, rounding, NaNs, denormals, aliased memory order, register
writeback, cycle budget and all exits. Compare every observable exit
against the interpreter before timing. Use this small path to test Rust
ownership of a complete body. Then examine larger regions with multiple
entries, ranking their paths by CPU before expanding the decoder.

### Audio

The earlier [4.35 ms gap in E](live-regions.md#separate-audio-observation)
did not recur here. The five browser sampling windows recorded zero
uncovered gameplay audio. The separate counter launches recorded 0.15 ms
each in A and C, zero elsewhere and no gaps over 1 ms. Keep these
diagnostics separate from matched uninstrumented playback.

## Reproduce locally

Use the [Linux desktop setup](../test/desktop/README.md#build), the
[analysis archive](analysis.md#reproduction), the same five private
inputs, hardware graphics, GNU objdump and four distinct physical cores.
Run from the project root. Choose fresh directory names. Never publish
the raw reports, modules, source words, traces or disassembly.

```sh
umask 077
PATH=/usr/bin:/bin CC=/usr/bin/clang CXX=/usr/bin/clang++ JOBS=10 python3 -B test/desktop/machine/build_native.py
python3 -B test/desktop/machine/build_native.py --verify
python3 -B test/desktop/build.py --verify
npm run test:compiler-analysis
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_LINUX_GPU=1
for host in native browser paired; do
  for scene in D A B E C; do
    node test/desktop/machine/record.mjs "$host" "study-$host" "$INPUTS" 8-11 "$scene" || exit 1
  done
done
n=test-results/study-native
b=test-results/study-browser
p=test-results/study-paired
node test/desktop/machine/compare.mjs "$n" "$b"
node test/desktop/machine/paired-coverage.mjs "$n" "$b"
node test/desktop/machine/paired-hits.mjs "$n" "$b" "$p"
```

Choose a retained rank with one exact native match from the new report.
For example, if A rank 1 qualifies, compare the default replay and the
separate inlining control.

```sh
node test/desktop/machine/replay-code.mjs "$n" "$b" A 1 test-results/selected-a
node test/desktop/machine/replay-code.mjs "$n" "$b" A 1 test-results/selected-a-noinline --no-inline
node test/desktop/machine/compare.mjs "$n" "$b" A 1 test-results/selected-a
```
