# What does a private fallback buy?

**Keep it as a selective tool.** In [matched gameplay](#matched-gameplay)
the same direct Rust translation used a median 0.25% more CPU with
the split. The full split compiler saved 1.32% against C++. The
[gameplay compilation traces](#compilation-during-gameplay) did not
reproduce the extreme dispatcher expansion seen in isolation. The
[broader test](#testing-the-c-generator-at-scale) saved 0.23% of
installed Wasm bytes at a cost of nearly a second of preparation.
See the [decision](#decision) for the next experiment.

## The experiment

The [previous comparison](paired-split.md#matched-gameplay) measured a
direct compiler with a different dispatch shell against C++. Comparing
it to an earlier combined campaign would conflate source translation,
entry and return logic, function boundaries and variation between runs.

The [new study](../test/rust-regions/fallback-study.mjs) keeps C++ in
charge of analysis, entry claims, module boundaries, and linking.
Every browser arm selects the same original functions. The C++ controls
also perform the selection and discard the proposed Rust code before
assembly. This keeps the preparation environment comparable and makes A
a control for runtime performance. Its preparation time includes the
extra diagnostic work.

| Arm | Code executed | Exit structure |
| --- | --- | --- |
| A | Original C++ | Original dispatcher tail |
| B | Original C++ | Same tail through a private ten-byte function |
| C | Direct paired Rust | Split emitter with its private body joined back into the owner |
| D | Direct paired Rust | Public hot function and private original with interpreter prefix |
| H | Direct paired Rust | Earlier combined implementation inside the original dispatch loop |
| N | Native JIT64 | Separate native replay |
| P | Instrumented D | Unscored execution evidence |

The C++ compiler already has imported helpers throughout its translated
code. It does not have an equivalent whole-body slow implementation to
move behind a private call. B tests **dispatch isolation only**. The
[structural control](../test/rust-regions/fallback-layout.js) checks
the terminal flush, nested-return protocol, dispatch relocation, budget
exit and frame. It changes only the target of the dispatch tail and
adds a forwarding function. No new entry or public table slot is created.

C and D give the closest causal comparison. The same Rust invocation
produces the same normalized payload, guards, operation sequence,
arithmetic helpers, dirty-register stores, budget checks and return
logic. C replaces the single terminal handoff with the private body's
instructions, preserving its branch depths. A shared local declaration
and 110 bytes of explicit initialization on handoff model the fresh
callee frame, including after a self-return. This changes register
allocation opportunities and layout along with the function boundary.
We cannot isolate the cost of one call instruction. H uses the previous
combined emitter with its own entry and return logic. Comparing D and H
alone would not isolate the effect of separation.

- D versus C measures the net effect of that boundary and its required
  frame changes with the same direct translation.
- B versus A measures the cost or benefit of the private dispatch hop
  in the original C++ translator.
- C versus A includes direct translation, the new entry checks, cache
  safety, the common return logic and the combined handoff. The known
  [C++ uncached-store discrepancy](paired-body.md#interpreter-checks)
  precludes claiming complete semantic equivalence on unsupported
  accesses. H versus A tests the older direct package.
- D versus A is the full effect. There is no symmetric two-factor
  interaction estimate because B and D separate different code.

Every timed comparison uses fresh processes on the same four physical
cores, one native reference per scene and order, 1,440 fields after
300 warmup fields and ordinary browser settings. First orders use
rotations of `ABCDHN` in scenes D, A, B, E and C. The second orders are
their exact reversals. One marker launch precedes each first order.
The runner checks input and build digests, CPU affinity and topology,
browser version, controller and clock evidence, arithmetic mode, plan,
pre-edit inventory, selected owner digest and normalized emitter payload.
Only H is allowed a different emitter payload. Each arm must reproduce
its installed size and edit record. The [score](../test/rust-regions/fallback-score.mjs)
requires all cells. D as a scene always denotes the stress replay.

## Matched gameplay

The 65 launches include 50 browser timings, 10 native timings and
five unscored probes. CPU is emulation-thread milliseconds per guest
second. Each cell below averages the two orders. For native ratios,
divide within each order first, average within scene, then take the
median across scenes. Negative changes mean less CPU.

| Scene | Native | A C++ | B bridge | C merged | D split | H earlier | D / native | Change D vs C by order |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 122.23 | 514.42 | 516.30 | 505.80 | 504.72 | 504.00 | 4.130× | +0.34%, −0.77% |
| B | 117.19 | 406.06 | 409.77 | 397.67 | 399.73 | 401.83 | 3.411× | +0.88%, +0.16% |
| C | 96.05 | 308.22 | 306.91 | 301.37 | 303.61 | 302.65 | 3.162× | +0.66%, +0.82% |
| D | 197.55 | 842.02 | 842.83 | 860.12 | 835.29 | 833.42 | 4.228× | −1.19%, −4.52% |
| E | 120.51 | 609.01 | 613.14 | 603.82 | 602.40 | 604.82 | 4.999× | −0.85%, +0.39% |

| Contrast | Median of ten paired changes | Range | Lower CPU |
| --- | ---: | ---: | ---: |
| B vs A, dispatcher bridge | +0.028% | −0.69% to +1.78% | 4/10 |
| C vs A, merged direct | −1.676% | −2.24% to +3.44% | 8/10 |
| D vs C, separation | +0.246% | −4.52% to +0.88% | 4/10 |
| D vs A, full change | −1.315% | −2.55% to −0.36% | 10/10 |
| H vs A, earlier direct | −1.681% | −2.23% to +0.20% | 9/10 |
| D vs H, both direct | −0.028% | −1.36% to +1.02% | 5/10 |

Median costs relative to native were A **4.209×**, B **4.224×**,
C **4.138×**, D **4.130×**, H **4.124×**. The ordering of medians
can differ from the median of matched changes. With only two orders
per scene these small differences give little basis to rank the Rust
implementations. The two orders use the same five workloads.

To make changes additive, take the mean of each difference as a
percentage of the same A in that order. C saved 0.935 points and
separation saved another 0.430, giving 1.365 points in total. The
second number is highly sensitive to one merged launch. Excluding
scene D, separation costs 0.197 points of A on average and the median
relative change becomes **+0.361%**. The second merged launch in D
alone contributed 0.468 points of saving to the ten-pair mean.
Assigning a fixed fraction of the Rust gain to splitting would mislead.
The direct implementations with both layouts can win on their own.

### What crossed the private boundary

The marker distinguishes a successful direct completion followed by
a private dispatch from the other handoffs. A third counter tracks
actual starts of the retained C++ block. The windows include restore
warmup. Each row refers to the selected 51-operation function except
the last column, which covers the other replacements in that scene.

| Scene | Private handoffs | After completion | Remaining | Starts of retained body | Starts in smaller owners |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 4,923 | 4,848 | 75 | 0 | 0 |
| B | 58,808 | 58,808 | 0 | 0 | 2,253,265 |
| C | 835 | 796 | 39 | 0 | 1,749,496 |
| D | 173 | 168 | 5 | 0 | 0 |
| E | 7,320 | 7,251 | 69 | 0 | 0 |

The remaining handoffs can include a mismatched entry, an early refusal
or a failed guard after a self-return. The 51-operation owner in D completed 388,201 times on the fast path
and 1,972 times with exceptional arithmetic handled in place. Its
interpreter entry counter was zero.
Treating private calls as failed translations would substantially
overcount failures. The same splitting policy can encounter quite
different workloads even within one scene.

### Preparation and output quality

Medians of within-order differences versus A follow. Preparation includes
the test transform and selection work, installation runs on the guest
CPU. Code is the cumulative number of installed Wasm module bytes.
The [worker timers](../test/rust-regions/fallback-metrics.mjs) sum
synchronous module construction and warm calls only for completed
successful replies before preparation closed. They exclude outstanding
work and asynchronous optimizing compilation. The renderer memory
snapshot sums Linux RSS after measurement and can double-count shared
pages. It measures neither peak memory nor live JIT code.

| Arm | Prep ms | Install ms | Code bytes | Constructor ms | Warm ms | Runtime compile ms | Renderer MiB | Field p99 ms | Drops |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| B | +208.5 | −8.79 | +115 | +7.15 | +17.38 | −0.80 | +3.01 | −0.07 | −1 |
| C | +281.5 | −6.27 | +22,915 | +5.82 | +5.77 | +0.002 | +5.62 | +0.02 | +1 |
| D | +209.5 | −6.43 | +22,572 | +5.75 | +4.32 | −0.15 | +2.90 | −0.24 | −1.5 |
| H | +280.0 | −9.09 | +21,264 | +7.50 | −4.58 | −0.43 | +3.78 | +0.03 | +0.5 |

The C++ control medians were 5,126.5 ms preparation, 255.49 ms
installation, 143,340,684 installed bytes and 3,241.74 MiB renderer RSS.
The slow-field count had zero median change for B, C and D. All arms
matched fresh picture counts and ran at least 99.93% of paced speed.
These checks cover pacing and presentation counts. They cannot establish
pixel identity. A, B and D had zero uncovered gameplay audio. H had
one 0.58 ms interval in B. Both C timings in E showed a 4.35 ms hole
in the OpenAL schedule. Their longest fields took 45.45 and 40.37 ms.
The E control had a 44.06 ms field with no gap. Maximum field duration
alone is insufficient to explain the gaps.

## What the browser compiled in scene D

The [offline comparison](../test/desktop/machine/fallback-code.mjs)
recompiles exact installed modules from fresh CPU profiles. It checks matching
inputs across the five browser arms, including exact JIT64
source match, dispatcher roster and owner ordinal. Function indices can
shift with helper imports. The native profile is used to identify the
source. Timing ratios use only fresh uninstrumented native launches.

| Arm or function | Wasm bytes | Default instruction bytes | Inlining off | Distinct dispatcher constants | Conditional branches | Scheduled spills / reloads | Referenced stack slots |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 23,971 | 33,612 | 33,612 | 0 | 225 | 46 / 720 | 32 |
| B public | 23,971 | 33,612 | 33,612 | 0 | 225 | 46 / 720 | 32 |
| C | 36,684 | 265,000 | 56,300 | 2,250 | 2,778 | 165 / 5,762 | 44 |
| D public | 9,997 | 16,420 | 16,420 | 1 | 131 | 101 / 325 | 34 |
| H | 36,224 | 228,672 | 55,816 | 2,250 | 2,731 | 163 / 1,426 | 44 |

Counts after the size columns are for the default diagnostic. B adds a
24-byte compiled private function. D adds 40,072 instruction bytes
for 26,594 private Wasm bytes. Its two independent listings total
56,492 bytes under either setting. Without inlining that exceeds C by
192 bytes. Static totals count each independent compilation, including
any duplicated instructions. They do not measure resident code.

The [allocation parser](../test/desktop/machine/fallback-counts.mjs)
counts register-to-stack and stack-to-register moves scheduled at gaps.
Dynamic spill counts remain unknown. The release compiler does not expose
final frame bytes in this listing. The distinct slot counts do not
include unreferenced space. Immediate comparisons are matched against
the actual dispatcher entries. One match can be the function's own
entry guard. With inlining disabled C keeps one match and H keeps zero.
Inlining therefore causes a large expansion in these isolated compiles.
It does not follow that all comparisons execute or that gameplay used
the same tier, machine code, frame or instruction-cache footprint.

The original public function and B have 53 indirect call sites each.
D has 21 public sites and 103 private sites, including 50 interpreter
calls in its private Wasm. C has 187 indirect sites by default and
124 without inlining. H has 152 and 124. C's scheduled reloads fall to
1,241 with inlining disabled. The counts include cold and exceptional
logic. Reductions in the public listing can coexist with larger totals.
The allocated listing contains indexed transfers with guest-state-like
displacements. A and B each have 87 FPR-like reads and 86 writes, D
public has 38 and 97, and C has 125 and 183. Address register provenance
is absent, so these are structural clues only.

### Changing the scene

The same five-way [audit](../test/desktop/machine/fallback-audit.mjs)
in C matched all five replacements across the profiles. The sampled
public owners accounted for 3.50% of thread CPU for A and 1.86% for D
(four of five sampled for D). In isolated compilation the C++ bridge
left the dispatcher expansion almost unchanged. Its extra hop is
eligible for inlining too. With D, the expansion moves to the private
function, which includes all 1,782 dispatcher constants and 2,125
conditional branches. Its public listing remains the same size as in
scene D. In both timed C orders D cost more CPU than C.

| Arm | Isolated public instruction bytes | Including private | Total with inlining off | Public branches | Public spills / reloads |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 170,752 | 170,752 | 33,612 | 2,053 | 46 / 4,062 |
| B | 170,568 | 170,592 | 33,636 | 2,052 | 46 / 4,060 |
| C | 225,160 | 225,160 | 56,300 | 2,542 | 202 / 5,074 |
| D | 16,420 | 173,604 | 56,492 | 131 | 101 / 325 |
| H | 202,632 | 202,632 | 55,816 | 2,530 | 198 / 1,856 |

### Compilation during gameplay

The [separate compiler trace](../test/desktop/machine/tiers/live.mjs)
added only `--trace-wasm-compilation-times` to a sandboxed CPU
profiling replay. It rechecked the installed module digest, the exact
public and private bodies and the full vector of indices and lengths
against all modules. The [event parser](../test/desktop/machine/tiers/events.mjs)
rejects conflicting groups and requires three local headers and a
unique complete match. It cannot infer the active tier at an instruction
pointer. These **code bytes** include padding and metadata beyond the
instruction count above. A matching size alone cannot establish exact
instruction identity.

| Scene | Arm | Public Liftoff | Public TurboFan | Private Liftoff | Private TurboFan | Isolated public TurboFan, default / no inlining |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| D | A | 62,396 | 33,632 | — | — | 33,632 / 33,632 |
| D | C | 97,972 | 56,348 | — | — | 265,048 / 56,348 |
| D | D | 26,176 | 16,444 | 71,620 | No event | 16,444 / 16,444 |
| D | H | 96,304 | 55,848 | — | — | 228,704 / 55,848 |
| C | A | 62,240 | 33,632 | — | — | 170,772 / 33,632 |
| C | C | 97,652 | 56,348 | — | — | 225,204 / 56,348 |
| C | D | 26,160 | 16,444 | 71,620 | 40,100 | 16,444 / 16,444 |
| C | H | 95,988 | 55,848 | — | — | 202,664 / 55,848 |

For every matched public function the optimizing compiler event arrived
before the first measured field. Each also had public CPU samples during
the timed part of that separate diagnostic. The merged and earlier
combined code sizes exactly match the **smaller** offline compilations
in both scenes. The private function in C received an optimizing event
in the first 240 fields. Its 40,100 code bytes also match the size
with inlining off. In D only its baseline event was observed. The
dispatcher itself reached TurboFan before the first measured field,
with 148,560 code bytes in D, 97,024 in C's original and 96,504 in C's
Rust arms.

B produced an incomplete vector in both scenes (174/175 and 131/133).
The missing counts are consistent with unused forwarding functions.
They do not establish which functions were skipped. B is omitted from
the gameplay size table. The benchmark and offline listing do not
depend on this match.

The isolated replays force optimization without gameplay feedback.
The large isolated dispatcher expansions demonstrate a possible layout
problem and a mechanism for shielding the hot function. They offer
**no evidence of that expansion in the matched gameplay traces**.
No timing arm disabled inlining. There is no controlled measure of the
individual CPU cost of inlining, spill traffic, branches or layout.

The repeat of the D trace reproduced the same matched public sizes and
the same incomplete B vector. This time the split private TurboFan
event arrived during the last 240 fields, with 40,100 code bytes.
The table gives total code bytes from compiler events for the entire
module containing the 51-operation function. Each tier is counted
separately. The timing of tier changes can vary, and the browser
can discard code. These totals measure generated code, not retention.

| Arm | Scene C Liftoff | C TurboFan by start / total | Scene D Liftoff | D TurboFan by start / total |
| --- | ---: | ---: | ---: | ---: |
| A | 7,856,588 | 1,292,508 / 1,336,648 | 7,435,000 | 893,204 / 923,424 |
| C | 7,900,632 | 1,320,084 / 1,364,224 | 7,470,580 | 917,032 / 947,264 |
| D | 7,900,652 | 1,265,276 / 1,349,516 | 7,470,404 | 877,324 / 947,656 |
| H | 7,897,536 | 1,318,792 / 1,362,932 | 7,468,912 | 916,916 / 947,148 |

In D, the split removed 39,708 bytes of optimizing compiler output
before the measurement boundary compared with merged. By the end
it had generated 392 bytes more. In scene C the split saved 14,708
bytes of total optimizing output. Other functions can change too.
For example, in the first D traces the largest sampled neighbor had
30,641 Wasm bytes in both C and H but produced 42,144 and 41,948
TurboFan bytes respectively. This finding alone gives no timing
effect or evidence of instruction-cache misses.

## Checking the scene D anomaly

A separate 13-launch replication used `CANDBH` then its reverse with
a fresh probe. It was chosen because of the first two D comparisons.
It is excluded from the five-scene score. All four D orders use
identical sources and settings. CPU values are milliseconds per guest
second. No run was dropped.

| Order | A | B | C | D | H | Native | D vs A | D vs C |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| First | 836.02 | 839.42 | 843.02 | 833.02 | 837.73 | 197.53 | −0.36% | −1.19% |
| Reverse | 848.02 | 846.24 | 877.22 | 837.57 | 829.11 | 197.57 | −1.23% | −4.52% |
| Repeat | 844.80 | 841.16 | 840.40 | 843.16 | 854.80 | 199.76 | −0.19% | +0.33% |
| Repeat reversed | 839.54 | 849.00 | 835.71 | 861.29 | 838.93 | 199.16 | +2.59% | +3.06% |

In the first reverse order C stayed above D for all six periods of
240 fields. In the repeat reverse order D stayed above C for all six.
The slower arms recorded 36 and 37 ms of runtime compilation in the
whole measurement window and one and two slow fields respectively.
The differences in thread CPU were about 952 and 614 ms per replay.
A single stall or the reported compile time cannot account for them.
The four-order median change D vs A was −0.28% and the mean +0.20%.
D vs C changed sign in both new orders. The repeated controls varied
by +1.43% in the first campaign and −0.62% in the second.

The [profile audit](../test/desktop/machine/fallback-audit.mjs) matched
the private inputs, plans and installed versions to **both** sets of
timings. It identified the two affected owners across independent
profiles. One of the two did not get a public sample in D's split run.
The following columns include all sampled public owners, other named
fragments in the same modules, and selected thread categories in ms
per guest second. Helper and private-function costs are outside the
named public samples.

| Arm | Public | Thread share | Other owners in modules | Control | Chain | Memory | FP |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 2.03 | 0.238% | 40.80 | 54.34 | 77.34 | 53.60 | 32.90 |
| B | 2.40 | 0.275% | 40.93 | 55.60 | 78.16 | 55.34 | 33.36 |
| C | 1.43 | 0.170% | 43.84 | 54.51 | 77.54 | 51.93 | 33.93 |
| D | 1.27 | 0.149% | 42.91 | 53.35 | 80.25 | 58.72 | 33.43 |
| H | 0.99 | 0.117% | 43.97 | 55.86 | 78.11 | 54.00 | 31.60 |

Even removing the sampled public cost completely would leave most of
the earlier gains unexplained. The adjacent owners and control routines
show no consistent reduction of the required magnitude. These samples
are from separate launches. They cannot locate a cause inside an
outlying timing run. Code placement, competition for the instruction
cache, differences elsewhere in the browser, and ordinary run variation
remain possible. No hardware cache counters or per-PC tier data support
a narrower attribution.

## Testing the C++ generator at scale

The [five-scene census](fallback-census.md) found 3,820 of 3,902
sampled functions with retained bodies had helper calls in branches
that Dolphin marked unlikely. All disfavored arms together occupied
24.09% of retained Wasm bytes. These are static labels. Region control
and chaining took 10.56% of median thread CPU combined, memory routines
6.35%, FP helpers 0.70%, and interpreter execution 0.10%. A site in
a large function is weak evidence about how much time it consumes.

The [second experiment](../test/rust-regions/private-fp.js) targets
a pattern the C++ translator emits repeatedly, even without any
direct Rust translation. A mode check and a numerical check can each
lead to an identical slow call. A candidate must have the pinned
frame and layout, at least 4,096 bytes and four distinct guest sites
with adjacent duplicate arms. The decoder checks instructions, immediates,
branch structure, relocations, dirty register stores, operation family,
arguments, synchronization and halt sequence. It skips private siblings
and unrecognized layouts. It excludes memory operations.

Only the budget store and outgoing helper call move into a shared
private function. Each caller passes its remaining budget as the fifth
argument in place of a constant zero. The private function stores that
budget and restores the zero in the call to the original import.
The dirty register flush, guarded control flow, budget reload and halt
remain in the caller. Each site saves eight bytes before module metadata.
Each affected module pays for one 26-byte body plus its declaration,
name and encoding. This is a small, testable subset of cold-path
separation. It leaves both original guard sequences in place.

The [test adapter](../test/rust-regions/fp-routes.mjs) operates on
complete fragments after ownership, grouping and source-bound edits
but before assembly and branch hint relocation. It appends the helper
after all public and private bodies and reuses the existing FP signature.
The original compiler, production assembler and player defaults remain
unchanged. This approach permits byte-level C++ controls. In a permanent
backend the generator should form cold blocks and specify the visible
state at each exit, leaving sizing, signatures and indices to assembly.
Decoding arbitrary final Wasm would lose useful information about state,
fault ordering and entry ownership.

The [counter pass](../test/rust-regions/fp-pass.js) marks the public
entry once per invocation and the outgoing call at each selected site.
The [validator](../test/rust-regions/fp-checks.mjs) checks the original
plan, roster, selection digest, installed size changes and counter totals.
The unscored Q windows include warmup. A public entry can reach many
sites, loop, stop early or bypass them all. Calls divided by entries
are not branch probabilities. F applies the transformation to C++.
Each scene starts with Q, then rotates `AFN` and reverses that order
for the second pass with new browser and native processes.

### Results across the five scenes

The [coverage join](../test/rust-regions/fp-score.mjs) uses the original
CPU profiles only to weight affected functions. It checks private input
identity, replay clocks, preparation plan, browser version, original
function name and length. The last two columns are the share of all
thread CPU sampled in eligible functions and in the subset that reached
at least one selected helper in Q. Neither measures time in the slow
arm. Counts sum scene-specific functions, which can overlap across
scenes.

| Scene | Changed | Reached | Owners calling helper | Sites | Public entries | Helper calls | Eligible CPU | Caller CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 1,144 | 383 | 0 | 35,388 | 18,532,259 | 0 | 31.46% | 0% |
| B | 1,524 | 333 | 7 | 47,026 | 21,963,227 | 10,022 | 25.66% | 1.63% |
| C | 903 | 267 | 1 | 34,360 | 14,363,972 | 234 | 19.54% | 0.014% |
| D | 1,729 | 398 | 28 | 55,362 | 39,793,679 | 42,229 | 15.12% | 1.79% |
| E | 1,554 | 370 | 1 | 63,136 | 21,794,168 | 878 | 17.21% | 0.008% |

Across 593 affected modules, 1,751 of 6,854 changed functions ran.
Only 37 reached a selected helper. The selected slow arms are genuinely
rare in these replays. The timing evidence tests whether moving them
helps the work done much more frequently in the caller.

| Scene | Native | A | F | F vs A by order | A drift | Installed bytes saved | Extra prep ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 121.66 | 513.68 | 510.30 | −0.62%, −0.69% | <0.01% | 279,329 | 1,149.5 |
| B | 117.13 | 406.90 | 407.13 | −1.07%, +1.19% | −0.97% | 371,066 | 821.5 |
| C | 98.39 | 306.36 | 305.70 | −0.15%, −0.28% | −0.76% | 271,979 | 428.0 |
| D | 196.46 | 841.09 | 841.37 | +0.03%, +0.04% | +0.54% | 438,335 | 1,311.5 |
| E | 121.03 | 609.07 | 611.14 | +0.01%, +0.67% | +0.49% | 501,243 | 984.0 |

F used **0.068% less CPU at the median**, with five wins in ten
comparisons. The mean change was −0.087%. Native ratios were 4.223×
for A and 4.195× for F. The scene supplying the median improved more
than a typical pair. Scene A had the highest sampled exposure and no
helper calls. Both timings favored outlining there. Scene E saved the
most bytes but used more CPU twice. B reversed direction by over two
points. A size threshold and a low call count did not predict a
consistent CPU improvement.

The median saving of 371,066 installed bytes (0.234%) cost 984 ms in
preparation including the experimental JS decoder. Installation fell
10.91 ms. Module constructors added 18.60 ms, background warm calls
fell 17.46 ms and runtime compilation added 0.30 ms. Median summed
renderer RSS fell 2.19 MiB. Fresh pictures matched. F sustained at least
99.96% of paced speed, field p99 changed by −0.135 ms, the longest
field by +0.467 ms and the slow-field count by zero. Dropped presentations
changed by +0.5 at the median and +6.5 on average in E. Neither arm
had uncovered gameplay audio. This offers no general playback advantage.

### Combination with direct compilation

A fresh 26-launch factorial follow-up crossed direct translation with
the FP outlining pass on the high-FP scene D and the most exposed
scene A. T applies both changes, leaving direct owners and their private
siblings untouched. Each scene had separate P, Q and combined R probes
before its timings. First orders were `ATNFD` and `FDATN` respectively,
then their reversals. The FP selection digests matched between Q and R.
R recorded 42,324 selected calls in D against Q's 42,091. Both recorded
zero in A.

| Scene | A C++ | F C++ + FP | D split | T split + FP | F vs A | T vs D | Interaction in points of A |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D | 838.60 | 836.82 | 838.52 | 838.78 | −0.21% | +0.03% | +0.24 |
| D reverse | 840.60 | 840.02 | 843.87 | 832.98 | −0.07% | −1.29% | −1.23 |
| A | 514.12 | 510.20 | 517.11 | 497.25 | −0.76% | −3.84% | −3.10 |
| A reverse | 509.78 | 509.38 | 503.22 | 498.17 | −0.08% | −1.00% | −0.91 |

The interaction is `100 × ((T − D) − (F − A)) / A` within each
order. It measures a different pair of changes than the original
A–D comparison. In scene A the FP change now won four C++ pairs,
one by only 0.08%. A layout benefit is plausible even when the
helper never runs. D alone in scene A moved by 2.69% between orders.
The T effect varied substantially and D as a scene did not reproduce
it consistently. Preserve the A signal as a test case without projecting
it onto other code.

Relative to split alone, T added a median 1,000.5 ms to preparation,
saved 358,832 installed bytes, lowered installation by 6.29 ms, added
13.14 ms of constructor time and 0.73 ms of runtime compilation, and
reduced summed renderer RSS by 1.08 MiB. It matched fresh picture counts,
with zero uncovered gameplay audio. The field p99 fell 0.225 ms, while
slow fields rose by 1.5 and drops by 2.5 at the median. Its native
ratios were 4.112× in A and 4.210× in D. The selected subset cannot
support a five-scene score.

### Audio follow-up

A separate E run used a fresh P probe, `ACDN` then `NDCA`. The
[gap check](../test/rust-regions/gap-context.mjs) aligns the existing
OpenAL queue intervals to field timing after capture. For each hole
it records the bracketing clock interval and nearby long fields,
including 50 ms of preceding time, and reconciles total uncovered
time with the original continuity report. It measures scheduling,
not sound at the output device.

All six timed browser windows produced 720 fresh pictures and zero
uncovered gameplay audio. The longest fields ranged from 35.40 to
40.86 ms. The two original 4.35 ms holes had no such clock record.
The [prior C++ occurrence](word-return.md#audio-continuity) also
warrants tracking. The follow-up cannot establish a cause or exclude
an intermittent regression.

## Decision

**Keep fallback separation opt-in.** Design the Rust backend around
explicit exits with clear state contracts. Place an exit in a different
Wasm function only when the specific code and measured workload justify
it. Leave the original C++ control, the earlier direct compiler and
existing Wasm passes available independently. No production behavior
changes.

- **Translation.** Direct code with a combined fallback saved a median
  1.68% over C++. The full split compiler saved 1.32%. No stable
  percentage of the latter saving can be credited to separation.
  The older implementation and the repeat in D reinforce the
  uncertainty about layout. Isolating pure PowerPC instruction
  selection from the direct compiler's guards and exit rules would
  require a different experiment.
- **Compilation.** A private boundary can bound public code size and
  defer optimization. The extreme inlining cases seen offline did not
  appear in the matched gameplay events. Generated instruction counts
  and cold bytes alone are poor performance selectors.
- **Generalization.** The dispatch-only C++ change did not help
  consistently. Sharing repeated FP helper sequences reduced installed
  bytes and produced a small repeatable CPU signal in A. The benefit
  did not extend across all five scenes. The experiments do not
  establish a gain across other games, engines or machines.
- **Profitability.** Start with measured CPU in the candidate region,
  actual exit frequencies, residual work across the boundary and
  gameplay compilation events. Include private calls after successful
  returns. Reject a candidate that only shrinks an offline listing,
  makes frequent calls more expensive or moves overhead into startup.
- **Budget.** At 4.130× the remaining CPU reductions are 27.4% for
  3× and 51.6% for 2×. Credit no dependable saving from broad
  separation in either budget. Even removing the entire median
  control and chaining category would fall short. Those category
  measurements use the original profiles, so this is a scale comparison.

The next experiment should follow the [measured call and return](word-return.md#where-does-the-callee-return)
in E across the module boundary. Compare a guarded transfer that
still writes architectural state with a version retaining live values.
Then test redundant memory checks and synchronization separately.
Track CPU in the caller, callee, dispatchers and helpers together.
That experiment can test the cost of reconstructing execution state
directly.

## Correctness and reproduction

The five saved ledgers cover 148 launches including 18 unscored
counter probes. Rechecking the ledgers and recomputing the scores
reproduced the original summaries. Compiler traces and CPU profiles
are additional launches. The final local checks passed 533 Node tests
including offline Chromium, 248 Rust tests, both linked interpreter
comparison suites and 46 development-player checks. Thirty prior
gameplay ledgers also reproduced their original checked summaries.
This revalidation uses saved data and does not count as fresh timing.

The [paired oracle](../test/rust-regions/paired-oracle.mjs) covers
96 scenarios per floating-point result flag (FPRF) mode with the
original C++ control, the earlier direct body, split, rejoined and
dispatcher-only variants. Fifteen additional return cases with FPRF off
include returns to self, nested callers, alternate continuation entries
and budget limits. With FPRF on the direct variants refuse replacement.
The three known cache-inhibited store differences in C++ were observed
again in each mode. The dispatch control preserves them. The direct
variants retain the interpreter route for unsafe writes.

The [FP oracle](../test/rust-regions/fp-oracle.mjs) checks 34 scenarios
in each mode, including six that force the outer guard. It compares
the full exposed register state, exception details, budget, exit status,
call depth, all MEM1 bytes and selected helper calls. Cases include
nonfinite arithmetic, earlier stores, a misaligned load, a synchronous
fault on the first helper, nested returns and entry at a continuation.
Each mode also had six installed executions and two invalidation cycles.
FPRF on refused the edits and preserved the original module bytes.

With FPRF off, 23 of the 34 cases also run after the experimental Wasm
pipeline. The independent and batched implementations must agree and
make a real guard edit before outlining. Six additional mixed cases
put a direct paired Rust function, an outlined C++ scalar function
and both private functions in one module. They cover a successful
return into the scalar function, budget exhaustion at the boundary,
both exceptional scalar arms, a paired numerical exit and a GQR
refusal. This establishes compatibility for those paths. The full
rewrite pipeline was not part of scored gameplay.

Use the [local prerequisites](paired-body.md#reproduce-locally), the
[native and original browser profiles](machine-code.md#reproduce-locally)
in `$n` and `$b`, and [multi-entry profiles](multi-entry.md#reproduce-locally)
in `$m`. Use the same checkout throughout, Node 24, private inputs and
fresh output directories. A source change can invalidate the machine
profile fingerprint. Never publish raw evidence. Reserve the GPU and
four physical cores during timing. Use ordinary browser settings and
run diagnostics separately.

```sh
umask 077
npm run test:compiler-analysis
npm run test:compiler-oracle
DOLPHIN_MACHINE_CHROME=1 npm test
npm run test:emulatorjs-build
export DOLPHIN_LINUX_GPU=1
study=test/rust-regions/fallback-study.mjs
for plan in all repeatD fp compose audioE
do
  out=test-results/fallback-$plan
  node "$study" run "$out" "$INPUTS" 8-11 "$plan" || exit 1
  node "$study" check "$out" || exit 1
done
out=test-results/fallback-all
node test/rust-regions/fallback-score.mjs "$out"
node test/rust-regions/fallback-score.mjs test-results/fallback-repeatD --repeat-d
node test/rust-regions/fp-score.mjs test-results/fallback-fp "$b"
node test/rust-regions/fp-score.mjs test-results/fallback-compose
node test/desktop/machine/fallback-census.mjs "$b" "$m"

profiles=fallback-profiles
p=test-results/$profiles
for scene in D C
do
  for host in browser bridge merged split direct
  do
    node test/desktop/machine/record.mjs "$host" "$profiles" "$INPUTS" 8-11 "$scene" || exit 1
  done
  node test/desktop/machine/fallback-audit.mjs "$p" "$out" "$scene" || exit 1
  node test/desktop/machine/fallback-code.mjs "$n" "$p" "$scene" "$p/$scene-default" || exit 1
  node test/desktop/machine/fallback-code.mjs "$n" "$p" "$scene" "$p/$scene-off" --no-inline || exit 1
  for host in browser bridge merged split direct
  do
    node test/desktop/machine/tiers/live.mjs "$INPUTS" "$n" "$p" "$scene" "$host" "$p/$scene-default" ||
      test "$?" = 2 || exit 1
  done
done
node test/desktop/machine/fallback-audit.mjs "$p" test-results/fallback-repeatD D
```

Exit 2 from the tier diagnostic reports an incomplete or ambiguous
match. It supplies no validated machine size. Run the D diagnostic
loop twice for the repeat. The raw timing rows include
`result.profile.continuity` for scheduling details. The study validates
each report against the saved ledger before scoring. Profiles and
timings use separate processes, so normalized inputs and output sizes
cannot prove byte-for-byte equality of live optimized code.
