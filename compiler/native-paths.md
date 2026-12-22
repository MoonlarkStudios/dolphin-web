# Where native Dolphin keeps execution together

**Native and browser comparison, December 21, 2026.** Native JIT64 frequently
combines work the browser splits across functions. Most of the
frequent direct calls identified this way are already local to a
Wasm module. The [paired-single gameplay comparison](#repeated-five-scene-comparison)
measures the net cost of replacing one public function in those
modules. The other machine-code screens are diagnostic. Production
and the ROMD release are unchanged.

## Coverage

The [reader](../test/desktop/machine/native-paths.mjs) uses the
[original JIT64 sampling method](machine-code.md) and [cumulative
browser captures](placement-profile.md). It checks guest inputs,
progress, thread affinity, compiler and placement receipts, retained
modules, browser versions and ordered source occurrences. Starting at
the JIT entry, require the entire recorded native analyzer sequence to
partition exactly into browser blocks. Each must start at a unique
public entry with the same address and word at every position. Consume
the complete block before considering a shared suffix. Omit any partial
match, even if it contains a hot subsequence.

The four middle columns count distinct sampled native JIT blocks.
Internal means multiple blocks of one browser function. Crossing
requires at least two functions. Tick shares divide the samples in
crossing blocks by **all** native timer intervals including overruns
and unattributed samples. Some of those ticks cover useful work,
conditional exits or code that precedes the boundary.

| Scene | Unmatched | Single | Internal | Crossing | Crossing ticks / total | Native CPU share |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 203 | 139 | 226 | 418 | 663 / 2,971 | 22.32% |
| B | 212 | 80 | 148 | 268 | 571 / 2,768 | 20.63% |
| C | 138 | 68 | 99 | 274 | 534 / 2,372 | 22.51% |
| D | 237 | 173 | 193 | 446 | 1,111 / 4,766 | 23.31% |
| E | 248 | 117 | 162 | 429 | 746 / 2,937 | 25.40% |

For the [two D triples](word-spans.md), one six-instruction sequence
appears in a 36-operation native block spanning five browser blocks.
The other appears at the end of 10-, 20- and 22-operation sequences
spanning three, six and four browser blocks respectively. Only the
22-operation example crosses a browser function boundary. A fifth
48-operation native sequence contains the first triple but fails the
whole-path requirement. No individual sample is attributed to a load.

## Browser call evidence

Identify a direct linked branch into the next function by decoding
its target and matching the entire next block. Count each originating
browser block once even when several JIT64 blocks contain that call.
Use the [separate transfer diagnostic](transfer-sites.md) for counts.
The table selects sites with at least 100,000 ordinary Wasm invocations.
Local means the callee is already in the same module. A resume can
involve redispatch. Caller and union percentages are for distinct
sampled browser functions, relative to total browser thread CPU.
The union includes both callers and callees.

| Scene | Sites | Calls, M | Local | Expected resume | Caller CPU | Union CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 104 | 29.83 | 78.63% | 91.06% | 10.82% | 22.38% |
| B | 103 | 52.52 | 86.05% | 95.05% | 13.83% | 23.42% |
| C | 92 | 54.43 | 96.16% | 99.13% | 13.52% | 27.03% |
| D | 133 | 270.41 | 97.37% | 69.96% | 14.06% | 31.32% |
| E | 153 | 66.76 | 80.22% | 92.28% | 13.85% | 23.51% |

D and E repeats matched 133 and 153 sites with 270.16 and 66.79
million calls respectively. They reuse the original native profiles.
The browser probes skipped 69, 20, 0, 52 and 13 call relocations
across A–E. Six matched direct sites in A had no counter. The sums of
absolute counter discrepancies were 0, 1, 0, 1 and 17 counts, then
7 and 3 on the repeats. These measurements cannot establish a
per-call cost. Avoid subtracting the two tables.

The narrower `roundTrip` screen requires one whole callee block ending
in unconditional `blr` followed by the caller's exact continuation in
native analyzer order. It finds 26, 24, 33, 31 and 40 frequent sites.
This is structural evidence only. The JSON keeps caps, nesting,
propagation, refusals, wrong return addresses, resumes and redispatch
separate. In particular, a nested invocation may also resume normally.

## Register copies at native-matched calls

The [copy screen](../test/desktop/machine/call-registers.mjs) starts
with those `roundTrip` sites. Require a local call, exact agreement
between invocation and outcome totals at that site and at least 99%
direct resumes. Subtract redispatches before applying that threshold.
The denominator is ordinary invocations. Caps and budget exits are
separate. The sample still has the cross-run and counter limitations
above.

Use the final five-pass Wasm. Verify retained module hashes, public
labels, names and body lengths against the transfer roster. Exclude
unsampled owners with multiple entries. Match the caller's ordinary
and capped calls to the same callee index. Match the top-level charge,
frame stores and forward continuation, including the FP-gated form.
Require a plain return with the flag set and a jump to the loop.
Reject a callee that explicitly overwrites LR.

The [Rust scanner](region-lowering/src/carry.rs) reports consecutive
register copies at decoded instruction boundaries. The host checks
every byte against the reported GPR mask. Intersect the caller's
last publication immediately before charging cycles with the
callee's entry reloads. Repeat from callee to continuation. Exclude
copies in conditional helper paths. The [source screen](../test/desktop/machine/return-flow.mjs)
then requires matching definitions and reads before overwrite.
Unknown instructions stop the known prefix or suffix. Separate
restored stack pointers from computed results. Only fully understood
source contributes potential reuse of unchanged caller values.

| Scene | Stable | Retained | Verified boundaries | Copy and source match | Complete source | Direct resumes at matches | CPU of matched owners |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 14 | 13 | 13 | 11 | 4 | 2,999,732 | 7.62% |
| B | 16 | 15 | 13 | 12 | 6 | 9,049,182 | 7.33% |
| C | 27 | 25 | 23 | 21 | 5 | 6,968,127 | 10.52% |
| D | 22 | 19 | 17 | 11 | 8 | 11,819,039 | 2.94% |
| E | 28 | 25 | 25 | 18 | 10 | 6,847,675 | 8.81% |
| D repeat | 22 | 22 | 20 | 14 | 10 | 12,407,587 | 3.31% |
| E repeat | 27 | 24 | 24 | 17 | 8 | 6,617,051 | 8.75% |

The first five captures have 73 matches across 91 verified boundaries.
The complete-source subset has 33 matches. CPU is the union of sampled
callers and callees at the matches. The median share of 7.62% includes
all their other work. The counters establish a return PC, without
identifying which guest instructions or machine loads executed. A
compiler can eliminate some copies. An exception, alias, helper or
alternate entry can require keeping others. Do not convert the
counts or percentages into a saving.

D's busiest match resumed directly 6,627,062 and 6,622,684 times.
Two arguments enter a 23-operation block and one result feeds the
continuation. The integer analysis is partial. Both functions together
account for only 0.91% and 0.94% of sampled thread CPU. The separate
three-operation literal load below has high volume but no matching
register traffic on this screen.

The [private return screen](private-return.md#five-scene-screen)
tests a different cost in these calls. It keeps the existing guest
register publications and shortens the loop and frame reload on a
matching return. It includes local calls outside the native-matched
subset above, so the two screens have different denominators.

### Which callees can an integer-only compiler cover?

Use the same `--copies` command. Separate the verified native round
trips from other frequent local calls with a browser continuation.
The latter may include a native call without a captured return.
Both sets require the same register-copy evidence, direct target,
plain return, matching continuation and stable counters. Classify
only the ordered target entry, excluding the final return. Use the
Rust `IntegerOp` decoder for assignments. An unknown operation
cannot establish a memory-free target.

Report `linkedLeaves` before filtering for source-level arguments
or results. The flow analysis does not recognize every assignment
accepted by the decoder. Report `leaves` after that filter. The
memory screen recognizes a subset of positive memory opcodes. Every
one of the 91 native-matched boundaries and 97 of 98 additional
boundaries contained a recognized memory operation. Neither group
had any nonempty assignment-only targets, including on D and E
repeats. Do not infer that the remaining target is memory-free.

For a second screen, allow non-updating integer D-form loads and
stores alongside assignments. The table uses only source matches.
In the CPU columns exclude the previously studied r29–r31 save and
restore tails. Sum each sampled target owner once per column, across
all of its entries and paths. Parentheses count target owners missing
from the CPU profile. A missing owner contributes no sample and has
unknown cost. The two columns can share targets.

| Scene | Native sites | Sampled target CPU (missing) | Additional sites | Sampled target CPU (missing) |
| --- | ---: | ---: | ---: | ---: |
| A | 3 | 0.069% (0) | 5 | 0.045% (1) |
| B | 8 | 0.265% (1) | 3 | 0.168% (1) |
| C | 4 | 0.364% (0) | 7 | 0.340% (3) |
| D | 3 | 0.053% (1) | 1 | No sample (1) |
| E | 8 | 0.066% (1) | 11 | 0.081% (3) |

Retire the assignment-only call experiment. The simple memory
extension has little measured target CPU in these historical
captures. It also requires precise faults and alias handling.
The stronger lead is four short paired-single target owners in C
with 2.84% of thread CPU. Both screens find them. Count that share
only once and measure removable work before expanding coverage.
None of these totals price caller exits, nor predict a speedup.

## One public paired-single callee across five scenes

Independently scan all sampled functions with one entry against the
[51-operation signature](../test/desktop/machine/weights.mjs) and
Rust emitter. One qualified in each scene. Against A, the other four
differed only in the immediate fields of two `addi` or `addis`
instructions. Compile the exact original words in every case.

| Scene | Function rank | Whole function CPU | Matched caller sites | Direct resumes at those sites |
| --- | ---: | ---: | ---: | ---: |
| A | 1 | 4.13% | 1 | 172,470 |
| B | 1 | 3.40% | 2 | 2,046,982 |
| C | 1 | 3.15% | 3 | 475,625 |
| D | 29 | 0.25% | 0 | 0 |
| E | 2 | 1.83% | 2 | 778,596 |

Each listed caller passes three or four matched registers. Other
entries and callers can still reach the function. In E's repeat only
one caller survived the filters, with 358,219 direct resumes. The
callee still ranked second at 1.92%. D's repeat ranked 33rd at 0.23%.

The [offline retranslation](../test/rust-regions/paired-replay.mjs)
replays the audited placement and transfer captures, regenerates a
single-entry analysis packet from the recorded instructions, and
applies the frozen five-pass worker. After rebasing the heap and
linking the recorded imports and inner dispatcher, all seven control
functions matched the retained body bytes and hints exactly.
The engineering and ROMD lab compiler modules produced identical
direct edits. Each body grew from 23,665 to 35,918 bytes including
its retained fallback and 71 additional call sites. Both versions
validated in a standalone module. Several surrounding functions have
incomplete source. This check covers the selected body only. No
private code was installed or executed.

**Decision.** Test the public callee on the cumulative control before
duplicating it at additional call sites. The [earlier B comparison](paired-call.md)
favored direct callee compilation, while the extra reload shortcut
lost. D provides a low-exposure check for code growth. Hold placement,
the five passes and FIFO handling fixed, separate guard counters from
timings and measure preparation and browser compilation alongside
CPU and playback quality. These profiles precede the FIFO comparison.
The prior FIFO comparison measured 3.808× in a separate campaign.

### Public callee with and without FIFO acceleration

**Scope.** Offline checks passed. Even eliminating all sampled callee time
in the median scene would only remove 3.15% of that older workload.
Moving from 3.808× to 3× would require about 21.2% less thread CPU.
The useful question is whether direct compilation pays for its extra
code consistently enough to extend it to more functions.

Use the existing [five-treatment runner](../test/rust-regions/gather-study.mjs).
Keep profile-directed grouping, entry ownership, all five lowering
passes, cycle accounting and guards fixed. The same private analysis
link and assembler serve the four browser arms. Each compiles the
candidate and hashes both versions of the target before timing. A
control installs the original lowered body. This holds compiler work
constant for the execution comparison. Setup time includes loading
the lab compiler. It cannot estimate the startup cost of adding that
compiler to a release without the shadow compilation.

| Arm | Installed public callee | Integer FIFO acceleration |
| --- | --- | --- |
| A | Lowered C++ | Off |
| B | Direct Rust with original fallback | Off |
| C | Lowered C++ | On |
| D | Direct Rust with original fallback | On |
| N | Matched native JIT | Native |

The [selector](../test/rust-regions/public-pair-selection.mjs) verifies the
matched placement and transfer captures and requires exactly one
single-entry function with the signature. The [live adapter](../test/rust-regions/public-pair.js)
rechecks the full source range, analysis packet and owner after entry
claiming. It requires identical direct prefixes from the original
and lowered bodies. The lowered body remains reachable on refusal.
The source digest covers the 51 analyzed words. Digests of both
unmarked bodies include relocation records and normalize heap addresses.
The recipe and all addresses stay in the private study directory.

P and H are separate marked versions of B and D. In order the four
counters record fast completion, cold arithmetic completion,
interpreter entry and entry into the original after guard refusal.
The combined implementation returns or continues on success, so the
last marker excludes successful private delegation from the earlier
split design. Require a fast completion in both probes. No marked
clock contributes to a timing comparison.

The seven offline replays matched the original and candidate digests,
including the unmarked form of the probe. Each probe added 76 bytes
in the analysis core. Each retained group already imported `fp` and
needed one additional `interpret` import. This can move helper
indexes. The [evidence checks](../test/rust-regions/public-pair-evidence.mjs)
compare helper rosters within A/C and within P/H/B/D. They reconcile
FIFO growth separately and require stable timing sizes. A synthetic
probe moved a branch hint across a variable-length integer boundary.
Count those bytes and the change in the function length field explicitly.
Allow at most one extra byte each for the code section length and,
only if offsets widened, the hint section length.

With FPRF disabled, the [synthetic installation test](../test/rust-regions/public-pair-oracle.mjs)
ran 574 comparisons and 16 invalidations. It covers budgets, nested
and capped calls, alternate entry, a partial stack save, a trap in the
resumed caller, aligned and unaligned memory, and late arrival of stale
code. The four observed bins were 108, 36, 4 and 16. Four control cases
reproduced the known C++ cache-inhibited store discrepancy in the
expected byte intervals. Every direct variant matched the interpreter.
With FPRF enabled the adapter refused all three fixtures before
installation. That mode has no direct execution result.

The first campaign schedules two probes per scene, followed by two
opposite orders of the five treatments in each scene. Rotate the
opening order across scenes. Compare B/A and D/C for the direct effect,
C/A and D/B for FIFO, and D/A for their combination. Review both orders
before averaging each scene and taking the median. Negative CPU
changes favor the first arm. Review D as a low-exposure scene and
repeat material gains or regressions with another balanced order.
Check picture counts, field tails, audio gaps, compilation, installation
and memory alongside CPU. A favorable engineering result would still
need a separate ROMD player comparison. The private FIFO helper is
specific to the audited link.

### Public callee admission

Two independent instrumented launches per scene verified execution
with the five passes and weighted placement held fixed. P disables
the FIFO acceleration and H enables it. Counts are observations of
the selected callee, including any slow arithmetic handled directly.
They exclude the uninstrumented timing orders.

| Scene | Fast, P | Fast, H | Cold arithmetic, P | Cold arithmetic, H |
| --- | ---: | ---: | ---: | ---: |
| A | 4,742,498 | 4,743,052 | 0 | 0 |
| B | 2,865,964 | 2,868,866 | 0 | 0 |
| C | 1,765,749 | 1,765,750 | 0 | 0 |
| D | 388,882 | 388,145 | 2,410 | 2,482 |
| E | 2,249,169 | 2,249,422 | 0 | 0 |

The two remaining counters, interpreter entries and guard refusals,
were zero in all ten launches. D used cold arithmetic on 0.62% and
0.64% of counted completions. Its smaller count makes it a useful
check on effects outside the callee. These bins do not measure CPU
or provide an independent denominator for all calls.

The repeat observed 24,024,045 fast and 4,183 cold arithmetic
completions, again with zero interpreted or refused entries. Only D
used the cold path. These marked launches never supplied clocks.

### Repeated five-scene comparison

**Keep direct compilation of this callee in the experimental cumulative
backend.** With FIFO acceleration it reduced emulation-thread CPU per
guest second in 18 of 20 matched comparisons. Without FIFO it improved
19 of 20. The combined configuration measured **3.757× native**.
The data support retaining this path for engineering comparisons.
The additional preparation cost and the gap between this setup and the
ordinary ROMD player still matter for a release decision.

The first campaign used A E B C D scene order. The repeat used
D B C E A. Each campaign ran ten marked probes and fifty unmarked
launches, including ten native launches. Each scene received two
opposite orders in each campaign. Every scene changed starting order
in the repeat. All controls use the same grouping and five passes.
The paired comparisons below never use timings from earlier studies.

For each order, divide the browser thread CPU per guest second by
the corresponding native value. Calculate CPU changes within that
order too. Average the four results for each scene and then take the
median of the five scene means. Each campaign and each scene receive
equal weight. The control range below is the highest minus lowest CPU
of the four launches divided by their mean.

| Scene | A · five passes | B · direct | C · FIFO | D · both | Direct B/A | Direct D/C | Both D/A | Control range A / C |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 3.994× | 3.937× | 3.958× | 3.855× | −1.43% | −2.59% | −3.48% | 0.78% / 0.88% |
| B | 3.354× | 3.240× | 3.269× | 3.180× | −3.38% | −2.72% | −5.16% | 4.06% / 2.11% |
| C | 2.963× | 2.911× | 2.861× | 2.822× | −1.76% | −1.35% | −4.75% | 1.39% / 1.24% |
| D | 3.978× | 3.895× | 3.800× | 3.757× | −2.05% | −1.12% | −5.52% | 4.42% / 2.80% |
| E | 4.409× | 4.367× | 4.329× | 4.285× | −0.93% | −1.02% | −2.80% | 1.07% / 0.59% |
| Median | **3.978×** | **3.895×** | **3.800×** | **3.757×** | **−1.76%** | **−1.35%** | **−4.75%** | |

The combined native multiples were 3.756× and 3.758× in the two
campaigns. Direct compilation with FIFO saved a median 1.50% in
the first and 1.83% in the second. The pooled 1.35% follows from
averaging by scene first. The ordering of scenes changes. Neither
the mean of the campaign medians nor a ratio of medians gives the
matched CPU change.

| Scene | Native | Five passes | Direct | FIFO | Both |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 123.1 | 491.5 | 484.4 | 487.0 | 474.3 |
| B | 118.5 | 397.2 | 383.7 | 387.2 | 376.6 |
| C | 98.5 | 291.7 | 286.6 | 281.6 | 277.8 |
| D | 197.4 | 785.0 | 768.7 | 750.0 | 741.5 |
| E | 122.7 | 541.0 | 535.9 | 531.3 | 525.9 |

The second table gives mean thread CPU milliseconds per guest second.
In matched orders the median savings were 7.04 ms from the direct
function alone and 8.54 ms with FIFO already enabled. FIFO saved
2.49% alone and 2.08% with direct compilation already enabled. The
combined change saved a median 17.11 ms and used less CPU in all
20 orders. The median multiplicative interaction was +0.42%. The
data support using them together without assuming an extra benefit
from their interaction.

**Scene D still needs a control for code layout.** The original
profile placed 0.25% of thread CPU in the public function and the
second capture placed 0.23% there. With FIFO off, the four direct
changes were −4.50%, −0.92%, +1.51% and −4.27%. With FIFO on, they
were −0.41%, −2.59%, −2.35% and +0.85%. Both estimates are smaller
than the respective control ranges. The intervention changes the
body, imports, indices and possibly tiering together. The controls
and earlier profiles cannot attribute those larger swings to code
layout, inlining, instruction caches or saved work inside the callee.
Use a matched layout control before attributing that effect to any
one mechanism. A, B and E improved in all eight direct comparisons
each. One C comparison changed by +0.006%, effectively a tie.

### Preparation, playback and decision

The median within-scene difference in region preparation was **+204 ms**
for B/A and **+341 ms** for D/C. The direct arms prepared more slowly
in 36 of 40 comparisons. Even the controls build and hash a candidate,
so these deltas exclude the shared cost of shadow compilation.
Direct installation added 12,327 generated and installed bytes in
A, B, C and E, and 12,458 in D. This includes changes outside the
12,253-byte function expansion. The respective B/A and D/C median
installation changes were −0.44 and −0.57 ms, runtime compilation
+0.19 and +0.28 ms, and renderer RSS +0.47 and +1.18 MiB.
These small differences do not establish a memory or compilation win.

| Across 20 launches per arm | A | B | C | D |
| --- | ---: | ---: | ---: | ---: |
| Worst field P99 ms | 27.29 | 27.51 | 27.15 | 26.88 |
| Longest field ms | 42.78 | 43.11 | 44.76 | 48.91 |
| Slow fields | 34 | 32 | 33 | 24 |
| Queue drops | 190 | 200 | 175 | 178 |
| Uncovered scheduled gameplay audio ms | 0 | 0 | 0 | 5.59 |

All 80 browser runs reached at least 99.92% of paced speed. Each
arm submitted 23,040 fresh pictures across those 20 launches. Queue
drops are separate. The combined arm reduced field P99 in only 10
of 20 comparisons with A. No general smoothness gain is established.
Warmup separately left 291–1,111 ms uncovered. Only the combined arm
in scene E had uncovered gameplay audio, 5.44 ms in the first campaign
and 0.15 ms in the second, both in the reverse order. The first run
also had the longest field. Aggregate observations do not establish
coincidence or a shared cause. Neither is a 4.35 ms observation.
Track that configuration in longer sessions. These measures establish
neither actual speaker output nor display presentation.

The current five-scene result needs another 6.8% reduction for 3.5×,
20.2% for 3× and 46.8% for 2× at fixed native cost. C alone is below
3×. Prioritize direct execution across larger regions and measure
the extra preparation before widening eligibility. The [mounted
player](../test/qualification/results.md#direct-rust-compilation-in-the-player)
already exercised this direct body on a different checkpoint without
this cumulative configuration. It did not establish the same CPU
benefit. The audited FIFO link is specific to engineering builds.
The register-transfer result in E also uses different controls.
Do not add those savings or infer a release improvement.

## Scalar register lifetimes

**Keep intermediate results local on successful paths.** The strongest
evidence for testing this comes from the C++ generator's repeated
publication of both floating-point lanes. Its two references to an FP
helper have very different meanings. In the retained regions one of
them is unreachable. The [earlier outlining experiment](fallback-study.md)
already measured little benefit from sharing the helper sequences.

The [Rust decoder](powerpc-ir/src/scalar.rs) accepts non-updating
`lfs` and `stfs` with a nonzero base and non-recording `fadds`,
`fsubs`, `fmuls`, `fmadds`, `fmsubs`, `fnmadds` and `fnmsubs`.
It checks reserved fields. The [planner](region-optimizer/src/scalar_span.rs)
restarts at each analyzer entry and after each unsupported word.
It reads operands before marking the destination, counts each distinct
local source once per instruction and tracks the last arithmetic
definition separately from the last FI/FR writer. A load can overwrite
the value without superseding the flags.

The [offline reader](../test/desktop/machine/scalar-spans.mjs) starts
from sampled multi-entry functions containing memory operations. It
requires the same source and block boundaries in the historical
counter run and at least one previous start of the block. Consider
only disjoint maximal spans. Shorter eligible subsequences can be missed.
The wide screen requires two arithmetic instructions. The narrower
screen also excludes loads after a store and permits at most two FPRs
read before their first definition and four distinct address bases.
These are experimental limits. The separate `local` screen allows any
number of bases and requires no incoming FPRs or loads after stores.

Each percentage charges a qualifying **whole browser function** once.
Entry requires the narrower sequence at the start of a block. Self-contained
entry also excludes stores and incoming FPRs. The final columns count
ticks in complete matched native blocks containing a qualifying label,
then the subset that crossed browser functions. Count each native block
once even if it contains multiple or repeated labels.

| Scene | Wide | Narrower | Entry | Self-contained entry | Native ticks | Crossing ticks |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 24.33% | 9.28% | 4.82% | 3.27% | 57 | 21 |
| B | 19.39% | 10.35% | 4.73% | 2.32% | 105 | 80 |
| C | 11.85% | 5.21% | 2.16% | 1.13% | 39 | 28 |
| D | 11.12% | 5.45% | 1.98% | 0.79% | 64 | 45 |
| E | 10.65% | 6.27% | 3.29% | 1.48% | 82 | 55 |

The D and E repeat profiles give 5.74% and 6.46% under the narrower
screen. They reuse the same native samples and earlier counter runs.
Neither whole-function percentages nor native ticks price the sequence.
The narrower median of 6.27% falls to 1.48% for self-contained entries.

### What survives in the retained Wasm

Match each arithmetic instruction to its FP references by module digest,
name, index, body length, block ordinal, guest PC and exact instruction
word. The first column below counts narrower spans in retained modules
over all narrower spans. The next two count static arithmetic instructions
in those modules and results replaced within the sequence. The final
column weights the latter by previous block starts. This projection
assumes every start completed the span, including sequences after an
earlier possible exit. A result can be read many times before replacement.

| Scene | Retained spans | Arithmetic | Replaced results | Projected replacements (millions) |
| --- | ---: | ---: | ---: | ---: |
| A | 98 / 119 | 349 | 102 | 4.17 |
| B | 107 / 146 | 392 | 111 | 8.82 |
| C | 36 / 60 | 120 | 50 | 5.78 |
| D | 91 / 149 | 395 | 96 | 6.09 |
| E | 120 / 197 | 353 | 118 | 8.57 |

Across these five captures, all 1,609 instructions had two static
references, one under a disfavored arm. Exactly 1,609 references were
in the `else` of an `if` immediately following `i32.const 1` at a
decoded boundary. The pinned `EmitFpFastPathMsrCondition` relies on
region entry guards. Removing another mode test here should get no CPU
credit. The other reference handles numerical failure. Its successful
alternative begins with two `f64.store` instructions from the same
scratch local to both lanes of the exact destination. Of those 1,609
definitions, 477 were replaced on successful completion. This counts
Wasm stores before Chromium optimization. It cannot establish which
stores survived machine-code generation or how often a helper ran.

### Locally defined factors

The December 22 extension to `--scalar` checks what the Wasm generator
still does when the PowerPC sequence establishes operand precision.
The [Rust planner](region-optimizer/src/scalar_span.rs) records the
last definition of the C factor before the current operation. It
distinguishes loads from arithmetic and counts the subset with both
A and C defined in the span. A multiply overwriting its own input
must first read the old definition. A store defines no FPR. Every
independent entry or unsupported operation resets the analysis.

For spans with a local C factor, require a witness for every product.
Match both FP helper references by block, guest position and word.
Check the paired result stores in the successful arm. Decode the
constant-true MSR branch's fast arm at instruction boundaries. Require
one exact `EmitForce25BitNonDenormal` sequence from local 40 followed
by the multiply, or from local 44 followed by the fused path's local
assignment. This tests the installed Wasm, before browser optimization.
The analysis found 990 such spans with 3,046 products in the five
original samples. All retained eligible spans passed. Modules for
422 more eligible spans were unavailable.

The first five numeric columns project millions of product executions
from historical block starts, assuming completion. The first includes
missing modules. The remaining columns require the full witness.
Load means the last local definition of C was an `lfs`. Both means
both factors were local. Triple requires a fused operation and a
local addend as well. CPU columns charge entire sampled owners once
per column. They include unrelated instructions and alternate paths.

| Scene | Local C | Verified C | Load | Both | Triple | CPU with local C | CPU with both |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 29.77 | 28.41 | 12.48 | 14.97 | 4.62 | 15.47% | 13.28% |
| B | 59.64 | 58.76 | 29.66 | 35.35 | 14.93 | 13.74% | 11.89% |
| C | 24.66 | 23.80 | 14.74 | 14.39 | 0.04 | 7.82% | 5.78% |
| D | 21.25 | 20.13 | 11.85 | 12.31 | 3.32 | 6.77% | 3.77% |
| E | 20.34 | 18.83 | 12.78 | 13.62 | 0.00 | 7.48% | 5.71% |
| D repeat | 21.33 | 20.65 | 12.39 | 12.78 | 3.65 | 6.94% | 4.44% |
| E repeat | 20.52 | 19.53 | 13.12 | 14.00 | 0.00 | 8.00% | 6.10% |

Use B to study keeping both inputs and intermediate results local.
Use E to check whether a proposed path depends on fused triples.
The [direct prefix](scalar-prefix.md) already avoids redundant
rounding for checked singles in its restricted domain. Extending
that domain needs proofs of finite values on successful edges,
including after slow paths. Two finite promoted binary32 factors
have an exact binary64 product. A later addition can still require
midpoint correction. Preserve signed zero, NaNs, exceptions,
FI/FR and the original failing instruction's state. Projected counts
alone give no estimate of the CPU that this would save.

### Chromium store comparison

For each scene, select the narrower span with the largest product of
earlier block starts and arithmetic instruction count. Compile the
unaltered retained module in [isolated Chromium](../test/desktop/machine/scalar-code.mjs).
Force eager TurboFan compilation and disable Wasm inlining to exclude
callee instructions. Check browser version, module digest, function
name, index, body length and the allocation trace digest. In D a
higher-ranked sibling supplied the module containing the selected
function. Each of two fresh compilation runs produced the same
aggregate report for all five scenes.

| Scene | Instruction bytes | Wasm lane stores | Allocated lane stores | Selected lane stores | Gap spills | Gap reloads |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 153,040 | 432 | 430 | 4 | 395 | 2,451 |
| B | 109,560 | 484 | 484 | 24 | 123 | 1,815 |
| C | 51,672 | 280 | 280 | 34 | 42 | 811 |
| D | 23,224 | 90 | 90 | 16 | 27 | 305 |
| E | 87,352 | 324 | 324 | 10 | 119 | 1,359 |

Compare the counts of Wasm `f64.store` and indexed x64 `Movsd` writes
separately at every aligned FPR displacement over each **whole function**.
The selected column counts the two Wasm lane writes per arithmetic
instruction in the leading sequence. Counts agreed at every destination
offset in that column. A had two fewer stores at other offsets.
No large reduction is visible in this compilation mode.

Equal counts at a displacement cannot identify individual instructions
or prove that the address register still points at CPU state. Gap moves
are scheduled register-to-stack and stack-to-register transfers before
final encoding. The counts cover all arms including cold code. These
compilations executed no guest instructions. Normal browser tiering,
inlining and dynamic traffic still require separate evidence.

### Experiment choice

In native Dolphin, `PPCAnalyst` tracks single precision, duplicated
lanes and store safety separately. JIT64 can skip `Force25Bit` for a
known single C operand. The Wasm generator's `EmitFpArithLane` loads
operands from state and `EmitExactFpArithmetic` publishes results per
instruction. Test the difference by keeping intermediate singles in
locals and publishing only the final results after all checks succeed.

* C's leading sequence starts at entry with ten loads and 17 arithmetic
  instructions, no incoming FPRs, no stores and twelve replaced arithmetic
  results. Its owner accounted for 0.79% of browser CPU. This is a small
  correctness fixture. It had 460,188 prior starts.
* B's leading sequence starts inside a block, with ten loads, twelve
  arithmetic instructions, five fused operations and one store. Six
  arithmetic results were replaced. Its owner accounted for 2.31% of
  browser CPU with 933,328 prior starts of this block. This requires
  handling potentially dirty base registers and committing the store
  exactly once. Its matching native block had just two ticks.

The [direct scalar prefix](scalar-prefix.md) now implements the
read-only case in C and E. It preserves the original comparison,
branch and helper paths. Measure successful admissions before widening
coverage. Any extension to B must also address fused rounding at
midpoints and precise memory effects. A known single alone cannot
justify a fast store. No new gameplay CPU ratio is available.

## Inlining at the depth cap

In each scene, select the highest-ranked sampled caller with a frequent
match, then inspect **all** its local direct call sites. A guest linked
call has two Wasm instructions targeting the same function. It uses
`return_call` when depth reaches 64 and `call` otherwise. The
[diagnostic](../test/desktop/machine/path-inlining.mjs) numbers every
direct Wasm call in the retained caller, including imports and tail
calls. Require each reported top-level inlining decision to agree with
the exact ordinal, call kind and target function. Exclude decisions for
nested copies. Require the compiler's node count, identity and complete
post-allocation trace.

| Scene | Caller rank | Local sites | With invocations | Optimized bytes | Ordinary calls at the site with an inlined cap |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 3 | 1 | 1 | 583,416 | 390,004 |
| B | 4 | 10 | 8 | 173,696 | 453,711 |
| C | 2 | 2 | 2 | 28,136 | 737,881 |
| D | 1 | 6 | 4 | 74,760 | 23,981,158 |
| E | 4 | 3 | 3 | 16,952 | 346,533 |

Each eager compilation showed one inlined cap among the local sites
and zero inlined ordinary calls there. The separate gameplay runs
recorded **zero cap hits** at all 22 local sites. D and E repeats
reproduced the caller sizes and decision counts. This is a five-caller
sample. The isolated compiler uses eager TurboFan without gameplay
feedback. A tiered browser can make different decisions. The trace
does not show which machine code executed in the sampled gameplay.

D's selected call has an aligned literal MEM1 load and unconditional
return. Only D passed this narrower filter. It resumed 23,975,845
times and propagated 5,313 times, with zero mismatches or redispatches.
The repeat recorded 23,958,568 calls and 23,953,119 resumes. The
callee accounted for only 0.006% of sampled thread CPU in the first
capture and had no separate sample in the repeat. The caller accounted
for 5.26% and 5.36%. These numbers are compatible with inlining in
live gameplay, weak sampling of a small function or work elsewhere.
They cannot establish that a new direct translation will save time.

## Does arm order affect eager compilation?

The [Rust diagnostic](region-worker/examples/region_census/call_order.rs)
rewrites only an exact 121-byte template after the Rust transfer
scanner has checked the full unlinked owner. The [adapter](../test/rust-regions/call-order.js)
checks the complete exit in the five-pass output, both original arm
bodies, both call targets and both branch hints. Refuse a changed
template. Move the hints with the arms and invert the depth hint when
inverting its comparison. Keep the original decrement and return
protocol after the ordinary call. Preserve the capped tail call.

The original unsigned depth check compares against 64. Comparing
against 63 instead saves one signed LEB byte, enough for an explicit
`else`. The new `if` returns an i32 from the ordinary arm. The other
arm tail-calls and never reaches the merge. Use the typed cap-first
control to separate this structural change from swapping the arms.
The intervention changes one call in the leading D function. It
excludes the load-group compiler and retains the same five passes.

| Variant | Condition | Inlined arm | Wasm module bytes | Caller instruction bytes | Compiler nodes |
| --- | --- | --- | ---: | ---: | ---: |
| Original | depth ≥ 64 | Cap | 86,688 | 74,760 | 16,650 |
| Typed cap first | depth > 63 | Cap | 86,688 | 74,760 | 16,650 |
| Typed ordinary first | depth ≤ 63 | Ordinary | 86,688 | 68,840 | 18,534 |

Both D captures produced these same results in fresh isolated
compilations. Reordering the arms and matching predicate changed
**which arm Chromium inlined** and reduced this function's instruction
size by 5,920 bytes (7.92%). The counts include all exits and nested
inlining. The predicate polarity and hint changed with the order.
We cannot isolate the site ordinal alone or attribute the entire size
change to inlining. Ordinary and tail direct call sites after register allocation
changed from 18 and 960 to 969 and 9. Indirect sites changed from 120
and 9 to 129 and 0. The totals stayed fixed within each kind.
These are static sites. Dynamic call counts, compile time, stack
pressure and whole-thread cost could move in either direction.

The [installed comparisons](../test/rust-regions/transfer-oracle.mjs)
passed 600 checks in each FPRF mode. They run the same 50 synthetic
dispatch cases across the three arms with statistics on and off,
both before and after lowering. They check local and external caps,
nested returns, mismatch and propagation, invalidation, precise
alignment exceptions, FP refusal, budget boundaries, memory stores,
chain outcomes and six call counters. This evidence covers the
synthetic boundary. No private reassembled module was executed.

## Does the order effect survive execution feedback?

**In the synthetic test, it disappears.** The 84-entry example
reproduces the eager result in D. In ordinary tiering Chromium picked
the executed arm in all three layouts. Reversing the input depth
reversed its choice on the very same module.

The [fixture](../test/rust-regions/call-tier-fixture.mjs) translates
a synthetic linked call, literal word load and return with the linked
analysis core and five Rust passes. The continuation adds one to the
loaded word. The ordinary path exhausts the six-step budget. The
capped path propagates the return after four steps. Validate against
the interpreter and check the complete isolated heap at depths 0, 1,
63, 64 and 65 through both dispatch and direct entry. The tier study
uses the first floating-point flag mode. The differential checks
above still exercise both modes.

Vary the number of unexecuted neighboring functions from one to 20.
For each caller layout require identical caller and leaf bytes and
hints across the pair. Separately extend the caller by 60 unexecuted
blocks behind a taken conditional exit. This changes the exit shape
as well as the caller size. The larger caller with one neighbor has
84 entries in the module, like D. Its dispatcher is 2,225 Wasm body
bytes versus 2,169 in D. The synthetic caller is smaller than D's
13,257 bytes and has one guest call site versus six.

| Module entries | Caller body bytes | Layout | Eager inline | Eager code bytes | Tiered ordinary input | Tiered capped input |
| ---: | ---: | --- | --- | ---: | --- | --- |
| 24 | 518 | Original | Cap | 2,696 | Neither | Neither |
| 423 | 518 | Original | Both | 1,380 | Neither | Neither |
| 84 | 6,017 | Original | Cap | 32,104 | Ordinary | Cap |
| 84 | 6,017 | Typed cap first | Cap | 32,104 | Ordinary | Cap |
| 84 | 6,017 | Typed ordinary first | Ordinary | 32,064 | Ordinary | Cap |
| 483 | 6,017 | Original | Both | 7,488 | Ordinary | Cap |
| 483 | 6,017 | Typed cap first | Both | 7,488 | Ordinary | Cap |
| 483 | 6,017 | Typed ordinary first | Both | 7,432 | Ordinary | Cap |

Here code bytes mean V8's reported TurboFan `codesize`. The earlier
D table reports instruction bytes. The [trace reader](../test/rust-regions/call-tier-log.mjs)
requires one caller Liftoff compilation followed by one TurboFan
compilation in the same module. It checks every top-level candidate,
the branch actually taken, the compiler's stated budget and positive
inline events against the decoded calls. Eligibility messages and
decisions inside an inlined copy cannot establish a top-level inline.

The compact caller and leaf needed 518 + 332 = 850 bytes against a
reported budget of 600. Chromium declined the exercised call for
budget and the unused one for frequency. The optimized caller had
600 code bytes. For the larger caller, 6,017 + 332 = 6,349 fit the
6,618 budget. With ordinary input all six larger cases produced 7,032
code bytes and 2,869 nodes. Capped input produced 6,960 bytes and
2,804 nodes. Equal sizes do not establish identical instructions.

Each row uses three fresh sandboxed offline Chromium processes with
GPU disabled. One compiles eagerly without executing. The other two
keep default tiering and add only compilation and inlining traces
to V8. JavaScript directly invokes the caller 131,072 times at depth
0 or 64, checking every result and exact cap count. Feedback weights
can differ slightly from one even with exclusive execution. The
browser reports which code it generated. The trace cannot establish
which machine instructions ran at a particular time.

Two runs on Chromium 145.0.7632.6 and V8 14.5.201.2 agreed on module
hashes, inlining decisions, compiler nodes and code sizes across all
eight rows. The two runs checked 4,194,304 calls in total. Reported
weights on the exercised arm ranged from 0.999822 to 1.000000.

**Decision.** Keep arm reordering offline. The eager result alone
does not justify a gameplay optimization. Prioritize eliminating
state transfers and redundant guards across calls. Reopen arm order
if an ordinary gameplay trace locates a costly missed inline. Use
separate uninstrumented comparisons for scoring. This experiment
does not evaluate [helper outlining](fallback-study.md).

The [private return comparison](private-return.md#execution-feedback)
also separates the capped and ordinary target indices. The tier
decision still followed the exercised arm when it fit the compiler
budget. A private copy alone gave the same synthetic code sizes.
Adding the budget transfer increased them.

## Reproduce

Use the private native and historical browser captures from the
[machine study](machine-code.md), historical block counters and
[cumulative D-arm captures](placement-profile.md) for the same
fixtures. D and E repeats need the scene argument. The optional
`--inline` and `--scalar-code` modes each require one scene and a fresh
output directory. Both launch sandboxed offline Chromium with GPU and
WebGL disabled. The `--scalar` mode uses only the saved profiles.

```sh
umask 077
npm run check:compiler
paths=test/desktop/machine/native-paths.mjs
node "$paths" "$native" "$cumulative" "$original" "$blockCounters"
node "$paths" --copies "$native" "$cumulative" "$original" "$blockCounters"
node "$paths" --scalar "$native" "$cumulative" "$original" "$blockCounters"
for scene in A B C D E; do
  node "$paths" --scalar-code "test-results/scalar-code-$scene" \
    "$native" "$cumulative" "$original" "$blockCounters" "$scene"
  node "$paths" --inline "test-results/inline-$scene" \
    "$native" "$cumulative" "$original" "$blockCounters" "$scene"
done
for scene in D E; do
  node "$paths" --scalar "$native" "$repeat" "$original" "$blockCounters" "$scene"
  node "$paths" --inline "test-results/inline-repeat-$scene" \
    "$native" "$repeat" "$original" "$blockCounters" "$scene"
done
```

For the intervention, use the [linked analysis core and frozen
worker](word-spans.md#reproduce), matching reference ledger with audit
and verified private scene inputs. Each output directory must be new.
Keep module bytes, source words, compiler traces and identifiers private.
The standalone `--call-tiers` command needs only the linked analysis
core, local compiler builds and sandboxed Chromium. It generates
synthetic input internally and accepts no file arguments. The two
`--load-replay` commands below use private data only for compilation.

```sh
export DOLPHIN_REFERENCE_WORKER="$worker"
export DOLPHIN_PLACEMENT_WORKER="$worker"
oracle=test/rust-regions/analysis-oracle.mjs
DOLPHIN_CALL_ORDER=1 node "$oracle"
DOLPHIN_MACHINE_CHROME=1 npm test
node "$oracle" --call-tiers > test-results/call-tiers.json
node "$oracle" --paired-replay "$reference" "$cumulative"
for scene in D E; do
  node "$paths" --copies "$native" "$repeat" "$original" "$blockCounters" "$scene"
  node "$paths" --scalar "$native" "$repeat" "$original" "$blockCounters" "$scene"
  node "$oracle" --paired-replay "$reference" "$repeat" "$scene"
done
node "$oracle" --load-replay "$reference" "$cumulative" "$original" \
  "$blockCounters" "$INPUTS" test-results/order-first
node "$oracle" --load-replay "$reference" "$repeat" "$original" \
  "$blockCounters" "$INPUTS" test-results/order-second
```

For the [public callee comparison](#public-callee-with-and-without-fifo-acceleration)
use the same `reference`, `cumulative`, `worker` and `INPUTS` with the
[audited FIFO link](gather-store.md#reproduction). Keep the five-pass
worker exports above. The first command uses only synthetic programs.
Reserve exclusive benchmark time before the probes. Keep the checkout,
worker, capture set, game inputs and scene order fixed through scoring.

```sh
umask 077
DOLPHIN_GATHER_STORE=1 node "$oracle"
export DOLPHIN_LINUX_GPU=1
runner=test/rust-regions/gather-study.mjs
out=test-results/public-pair-1
node "$runner" publicPair probe "$out" "$reference" "$cumulative" "$INPUTS" all >"$out-probe.json"
node "$runner" publicPair run "$out" "$reference" "$cumulative" "$INPUTS" all >"$out-summary.json"
node "$runner" publicPair check "$out" "$reference" "$cumulative" >"$out-check.json"
cmp "$out-summary.json" "$out-check.json"
```

Use a second private directory and rotate every scene's launch
position. Keep the same sources, five-pass worker, machine and build.
Use the same selection for the probe and timing commands.

```sh
second=test-results/public-pair-2
node "$runner" publicPair probe "$second" "$reference" "$cumulative" "$INPUTS" DBCEA >"$second-probe.json"
node "$runner" publicPair run "$second" "$reference" "$cumulative" "$INPUTS" DBCEA >"$second-summary.json"
node "$runner" publicPair check "$second" "$reference" "$cumulative" >"$second-check.json"
cmp "$second-summary.json" "$second-check.json"
node "$runner" publicPair repeat "$out" "$second" "$reference" "$cumulative" >"$second-repeat.json"
```

The offline repeat check revalidates both ledgers and the underlying
inputs for their own scene orders. It requires the same measured build,
profiles, topology and native adapter. All five scenes must have four
distinct orders each. It rejects reused raw results even if the envelope
or field order changes. The combined report gives within-order contrasts,
control ranges, win counts and native multiples. Keep the individual
reports to inspect resource use and playback.

To restart an interrupted order, preserve the original directory. The
recovery command rechecks the completed orders and starts the interrupted
one from its first arm. Use a new study after any build or input change.

```sh
next=test-results/public-pair-recovered
node "$runner" publicPair recover "$next" "$reference" "$cumulative" "$INPUTS" all "$out" >"$next-summary.json"
node "$runner" publicPair check "$next" "$reference" "$cumulative" >"$next-check.json"
cmp "$next-summary.json" "$next-check.json"
```
