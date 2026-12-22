# Direct word stores for a register save

**Development experiment.** Test the single-entry save in scene D
with [placement](placement.md) fixed. The save and restore labels describe
the observed instructions. The captures do not establish their software
purpose, the runtime addresses or whether the two functions share a buffer.

## Why this function

These December 2026 profiles use arm D (weighted placement and the five
Rust passes) in each scene. Percentages cover the entire sampled function,
including its dispatch shell, relative to total emulation-thread CPU.
The [transfer counters](transfer-sites.md#evidence) ran separately and
include instrumentation and window skew. Calls sum the observed direct
invocations into any public entry of the owner.

| Scene and capture | Function | CPU rank | Thread share | CPU ms/guest s | Active direct sites | Calls |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| D first | Save | 3 | 2.55% | 19.52 | 1 | 23,981,256 |
| D repeat | Save | 3 | 2.74% | 20.92 | 1 | 23,958,455 |
| D first | Restore | 2 | 5.14% | 39.41 | 4 | 24,014,276 |
| D repeat | Restore | 2 | 3.80% | 29.01 | 3 | 23,991,881 |
| A first | Same 32 save words | — | — | — | 1 | 10,427 |

The repeat save call from D's leading CPU owner was already local.
23,853,954 calls were nested, 23,882,779 resumed at the expected PC,
75,676 propagated another status and none returned to the wrong PC.
Nesting overlaps the outcomes. A had no sample for this save. An earlier
[JIT64 sample](machine-code.md) included the entire save inside a 61-op
block with 29 caller operations. Its cost cannot isolate the save.

Functions with multiple entries and memory operations account for 52.63%
of D's repeat and 57.25% of A. D's restore has 11 entries and 81 analyzer
operations. An older
[block diagnostic](multi-entry.md) matched the ordered entries and all
operation occurrences. Its 22-op block ran about 24 million times.
All observed direct restore calls propagated status. Do not assume a
normal return or apportion the owner's CPU by visits.

## Implementation and correctness

The opt-in [direct compiler](wasm-emitter/src/register_save.rs)
decodes the original PowerPC instructions and [plans one address
interval](region-optimizer/src/register_save.rs). It admits a single
returning block of up to 64 operations and 128 word stores. At least
one store must be `stmw`. A register may be overwritten after its
last use as the address base. Stores retain their order even at
overlapping offsets. The candidate uses cached MEM1 only and requires
supervisor mode, the original mapping assumptions, proper alignment
and no pending storage, alignment or program exception. It reads the
input registers once and commits the changed ones on normal return.
Uncached addresses keep the original behavior. The optimization makes
no changes to Dolphin's MMU, cache policy or public entry set.

The [host](../test/rust-regions/register-save.js) verifies the complete
source, including any tail past `blr`. The FPRF-off compiler checks
the analyzed instruction sequence, flags and cycle sum against the
[original shell](region-lowering/src/return_inline.rs) and verifies
the lowered shell again if the five-pass worker changes it. The
ordinary C++ expression follows the guarded prefix. Both exits share
Dolphin's outer dispatch loop. A successful return charges the budget
once and checks exhaustion before nested return. The shell handles
self-entry. Two additional i32 locals hold the checked offset and
temporary for byte swapping. The Rust compiler runs in a separate
development Wasm instance without access to Dolphin's memory.

### Earlier exception on GQR reads

The [linked oracle](../test/rust-regions/register-save-oracle.mjs)
found a discrepancy in the pinned C++ compiler. A synthetic user-mode
sequence saves 19 words, reads GQR1, stores that result and then reads
the MSR. The interpreter takes the program exception at the second
instruction after 12 cycles. The C++ body copies GQR1 to a GPR and RAM
and faults two instructions later after 14 cycles. Removing the MSR
read lets that body return normally. The test compares all MEM1 bytes
and register snapshots. This is a synthetic guest CPU discrepancy.
The study does not establish a gameplay occurrence.

This observation concerns the revision 37 research probe. The separate
Dolphin Web release worktree adds the privilege check in the shared
emitter at `a3d069d` and invalidates revision 37 code.

The experimental compiler keeps the initial supervisor check. On a
user-mode refusal where a GQR read precedes any MSR read, it uses
Dolphin's interpreter through the first GQR read, with cumulative
cycle charges and precise PCs. A misaligned earlier store still faults
first. The compiled C++ control and shipped runtime remain unchanged.
The C++ issue needs an independent fix and qualification before relying
on that translation for user-mode GQR reads.

If any of the three pending exception bits in mask `0xa8` are set,
the original expression handles the entry, including the user-mode
case. The mask covers DSI, alignment and program exceptions. The
refusal counter includes both the interpreter correction and
delegation to the old expression.

The linked test ran 67 interpreter comparisons with FPRF off, eight
forced entries checked for C++ delegation and three invalidation
checks. The marked expressions received 49 fast and 20 refused
visits. Tests include partial faults, alias and boundary addresses,
register visibility, budget exhaustion, self-entry and nested return.
With FPRF on, the compiler declined the optimization. The C++ suite
ran 56 comparisons in that mode. A forced entry can be outside the
interpreter's ordinary entry conditions. Its delegation check does
not establish interpreter equivalence.

### Controlled gameplay

The [same factorial runner](../test/rust-regions/placed-call-study.mjs)
used for the [guarded call tests](placed-calls.md) holds weighted
placement fixed. It checks a separate capture of the identified
sampled function against a digest of its entry and all analyzed
instructions. Only one owner may change. The first two replays mark
the fast and refusal paths separately with and without batch lowering.
These count arrivals at the expression after the outer dispatch gates,
including self-returns. They exclude attempts rejected earlier by the
shell. No marker, CPU sampler or diagnostic Chromium flag is present
in the scored launches.

| Arm | Translation with identical placement |
| --- | --- |
| B | C++ |
| L | C++ with one Rust save |
| D | C++ plus five-pass batch |
| R | Five-pass batch plus one Rust save |
| N | Native JIT64, matched replay |

Keep the [factorial ledger and audit](composition.md) in `$STUDY`,
the independently verified D profile name in `$REPEAT` and the same
private fixture set in `$INPUTS`. Pin the exact region worker used for
that ledger. Adding a scanner can change a freshly linked worker's
binary identity even with equivalent batch output. An unaudited binary
is refused. Keep all raw records private. Use an unused output name,
a quiet GPU and the same physical cores.

```sh
set -e
umask 077
export DOLPHIN_LINUX_GPU=1
export DOLPHIN_PLACEMENT_WORKER="$AUDITED_WORKER"
export DOLPHIN_REFERENCE_WORKER="$AUDITED_WORKER"
npm run check:compiler
node test/compiler-oracle.mjs
node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
runner=test/rust-regions/placed-call-study.mjs
out=test-results/save-repeat
node "$runner" save-run "$out" "$STUDY" "$REPEAT" "$INPUTS" 2 > "$out-summary.json"
node "$runner" save-check "$out" "$STUDY" "$REPEAT" > "$out-check.json"
cmp "$out-summary.json" "$out-check.json"
```

The final argument selects one to five complete mirrored pairs.
Replay verifies the original ledger, receipt hashes, placement,
ownership, emitted code and marker counts. Reusing a directory with
an identical build resumes an interrupted sequence. A changed build
requires a fresh directory.

## Matched results in D

**Keep the save experimental.** The corrected compiler and the
[ROMD trial](../test/qualification/results.md#register-save-compiler-in-the-player)
used identical standalone Wasm bytes (SHA-256 prefix `56fa8cf97692`).
The two marked D launches recorded 24,006,608 fast visits on grouped
C++ and 24,022,396 on the batch. Neither recorded a refusal. These
counter windows include snapshot skew. Only the unmarked launches
below enter the CPU comparison.

Each row used a new native replay and the same 1,440-field scene
with about 24.024 guest seconds. CPU is emulation-thread ms per guest
second. Negative changes favor adding the save. The first pair and
the rotated pair each reverse all five launches. Each column has
equal mean launch position. The experiment covers two of the five
rotations and does not balance every possible neighbor.

| Order | B | L | D | R | Native | L vs B | R vs D |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| BLNDR | 788.37 | 789.65 | 760.06 | 755.67 | 194.13 | +0.16% | −0.58% |
| RDNLB | 782.79 | 769.87 | 791.47 | 749.35 | 198.10 | −1.65% | −5.32% |
| DRLNB | 790.56 | 775.42 | 767.00 | 755.10 | 202.87 | −1.92% | −1.55% |
| BNLRD | 767.72 | 786.43 | 756.66 | 763.55 | 198.32 | +2.44% | +0.91% |
| Mean | 782.36 | 780.34 | 768.80 | 755.92 | 198.35 | −0.24% | −1.64% |

* Without the batch, the two mirrored pairs averaged −0.74% and
  +0.26%. With the batch, they averaged −2.95% and −0.32%. The
  largest apparent saving includes the slowest D control and the
  fastest R. The −5.32% observation is larger than the whole function's
  earlier sampled share. The four-order median change with the batch
  was −1.06%. Variation and code layout are plausible contributors.
* R beat B in all four orders by 3.36% on average. That comparison
  includes the five other passes. D alone beat B by 1.73% on average.
  The interaction in CPU units averaged −10.86 ms/guest s. These data
  leave the size and reproducibility of the interaction uncertain.
* Mean per-order native ratios were **3.945× B, 3.935× L, 3.877× D
  and 3.812× R**. This comparison did not install the previous
  [return shortcut](placed-calls.md). Do not add these gains or
  update the [five-scene median](composition.md#five-scene-results)
  from a D-only study.

### Playback and costs

Means over four browser launches except the worst field and summed
drops and slow fields. Compile time covers observed runtime compilation.
It does not capture browser background optimization. Renderer RSS is
the harness's total across renderer processes.

| Arm | Prep s | Install ms | Compiles | Compile ms | RSS MiB | Field P99 ms | Worst ms | Drops | Slow fields |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| B | 9.01 | 292.41 | 490.25 | 35.09 | 3454.05 | 19.38 | 38.53 | 29 | 6 |
| L | 9.58 | 287.34 | 491.00 | 36.08 | 3459.09 | 19.33 | 38.99 | 33 | 7 |
| D | 16.18 | 256.44 | 481.75 | 33.68 | 3453.47 | 19.56 | 40.08 | 44 | 8 |
| R | 16.32 | 258.56 | 481.75 | 34.73 | 3455.40 | 19.48 | 37.78 | 36 | 7 |

The save added 1,897 bytes to installed Wasm and the queue with
both controls. B installed 189,630,006 bytes and D 184,704,011.
Preparation increased by 564 ms over B and 142 ms over D. All 16
browser runs reported 1,440 fresh pictures, approximately real-time
progress and zero uncovered gameplay audio. Warmup missed 668–837 ms
of scheduling per launch. Adding the save to D increased average
warmup uncovered time by 74 ms. The player trial on a different title
also found longer preparation and worse boot audio in both orders.

### Earlier build and decision

Before the pending-exception correction, a separate pilot recorded
24,054,743 and 23,959,223 fast visits without refusals. The two
orders changed CPU by +2.22% and +0.57% over B, +0.18% and −3.94%
over D. Its eight browser windows each produced 1,440 fresh pictures
and had no uncovered gameplay audio. The correction changed generated
bytes. The pilot is excluded from the table and the decision estimates.
Both ledgers replayed independently. The earlier two guarded-call
studies also reproduced their original summaries byte for byte.

Near-universal admission in these marked runs did not translate into
a reliable standalone win. Do not expand this store-only shape on the
strength of visit counts. Test [longer call paths](placement-profile.md#local-calls-with-stable-returns)
with verifiable continuation reuse, and separate the cost of a merged
dispatch boundary from forwarding values through it. Keep the
privilege regression test even if the experiment is retired.

## Remaining restore opportunity

The restore is a distinct multi-entry experiment. A 19-word `lmw` and
11 interleaved scalar loads span 400 bytes. Those displacements are a
subset of the save's. The final 21 operations of the 22-op expression
also form a separate public entry. In the earlier matched D counter
run the long entry received 23,995,507 visits and the overlapping short
entry 35,089. Neither number measures the CPU spent in that block.

The whole owner accounted for 5.14% and 3.80% of sampled thread CPU in
two D captures. Its share was below 0.05% in the other four scenes.
These are opportunity estimates for the entire function. They include
time at ten other entries and exclude separately sampled helpers.

### Synthetic restore boundary

After `npm run check:compiler` and a matching revision 37
`npm run build:browser-dispatch -- region-continue`, run
`node test/rust-regions/restore-oracle.mjs`. The research example
[plans each entry](region-optimizer/src/register_restore.rs) separately
and [emits the prefix](wasm-emitter/src/register_restore.rs) for a
synthetic host. It uses a shared RAM interval check, preserves holes
between reads and transfers control to the interpreter for guest faults.

Both floating-point flag modes and both scalar and SIMD emission
contributed to 48 successful completions, 16 privilege exceptions,
eight alignment exceptions and 192 clean refusals. The test checks
guest state, budget and all MEM1 bytes. A distinct status witnesses
the fallback boundary. The test does not execute the C++ fallback
or exercise the original dispatcher. Keep the example out of the
production worker until the integration and CPU questions above are
resolved.

### Integrated restore experiment

The [Rust scanner](region-lowering/src/register_restore.rs) accepts
one form of the long entry. It compares all 22 source words with the
actual C++ instructions, including the displacements and register
destinations. It checks that every altered scratch or cached register
is defined before use at every dispatch label. The batch can replace
the sparse dispatch with a table, move the insertion offset by 184
bytes and change the alignment guard. Re-scan both versions. The
ordinary C++ parser remains unchanged.

The [experimental host](../test/rust-regions/register-restore.js)
requires the complete owner, a matching analyzer snapshot, live source,
layout, relocation targets and cycle charges. It wraps the original
expression through the last dirty register store. One shared test
admits aligned cached MEM1 in supervisor mode. Rust reads the 19
consecutive words individually, groups 16 of the private GPR stores
into four vectors, and keeps the temporary across the eleven scalar
loads and their consumers. Both paths join at the original NPC
assignment, 41-cycle charge, budget check and dispatch. The saved
MSR local, short entry and later XER, mode and return handling are
unchanged. A refusal can run C++ or the interpreter. The user-mode
interpreter path stops at the first fault, including an earlier
alignment exception. It cannot re-run a partially completed restore.

The [joined oracle](../test/rust-regions/restore-joined-oracle.mjs)
uses two C++-generated controls and eight direct variants across raw
and lowered bodies, scalar and SIMD, plain and marked. Each flag
setting covers 46 cases on all ten variants. It checks status, CPU
state, raw condition fields, all MEM1 bytes and exact marker counts.
An internal branch followed by a user-mode GQR fault charges 15
cycles including the branch. Mutated overlapping records, changed
source, lost entries and duplicate relocations refuse compilation.

Keep two revision 37 discrepancies separate per flag setting.

* 26 control or unchanged short-entry executions skip the privilege
  trap. Every direct long-entry privilege test matches the interpreter.
  The separate revision 38 player corrects the original privileged
  accesses. This research worker accepts only revision 37.
* 80 forced entries with existing pending exceptions continue through
  the XER helper instead of immediately taking the interpreter trap.
  All 64 direct variants in those cases delegate to their respective
  controls. These tests demonstrate delegation outside ordinary entry
  conditions. They do not establish that the dispatcher can reach
  this state in gameplay.

Two [private replays](../test/rust-regions/restore-replay.mjs) rebuilt
the full ten-function module, matching the retained lowered module
byte for byte after heap rebasing. Each preserved all 84 public labels
and changed one expression. The body grew by 1,372 bytes. Assembled
sizes changed from 88,915 to 90,307 bytes without lowering and from
86,688 to 88,080 bytes after lowering. Two markers add another 42
bytes in the separate probes. The source receipt binds the root,
each block address and length, and all 81 instruction occurrences,
including the 21 repeated words. The live job independently rechecks
the single underlying source range.

Use the same prerequisites as the save comparison, with absolute
worker paths. Run both replays with their respective D captures.
The fixture names below refer to verified private inputs.

```sh
oracle=test/rust-regions/analysis-oracle.mjs
node test/rust-regions/restore-oracle.mjs
node "$oracle" --register-restore
node "$oracle" --restore-replay "$STUDY" "$CAPTURE_DIR" "$ORIGINAL" "$BLOCK_COUNTERS" "$INPUTS"
runner=test/rust-regions/placed-call-study.mjs
out=test-results/restore-repeat
node "$runner" restore-run "$out" "$STUDY" "$REPEAT" "$INPUTS" 2 > "$out-summary.json"
node "$runner" restore-check "$out" "$STUDY" "$REPEAT" > "$out-check.json"
cmp "$out-summary.json" "$out-check.json"
```

### Matched restore results in D

Two fresh marked launches counted 23,970,819 and 23,970,644
admissions with zero refusals, respectively before and after the batch.
The four scored orders had no execution counters. The arms are the
same as in the save study above except that L and R add the restore
alone. Times are emulation-thread CPU milliseconds per guest second.
Negative percentages favor the added direct path. Replaying the
complete ledger produced an identical report.

| Order | C++ B | Restore L | Batch D | Both R | Native N | L vs B | R vs D |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| BLNDR | 767.38 | 764.51 | 781.79 | 774.59 | 189.16 | −0.37% | −0.92% |
| RDNLB | 798.72 | 789.03 | 767.18 | 760.47 | 197.24 | −1.21% | −0.87% |
| DRLNB | 773.16 | 781.06 | 780.59 | 757.26 | 197.46 | +1.02% | −2.99% |
| BNLRD | 782.04 | 782.57 | 767.42 | 746.51 | 196.11 | +0.07% | −2.72% |

Mean per-order ratios to native were 4.002× B, 3.997× L, 3.972× D
and 3.898× R. L saved 0.12% on average with two reversals. R saved
1.88% against D in four of four orders and 2.61% on average against B.
The interaction averaged −13.51 ms per guest second. The consistent
direction with the batch merits further study. The change in effect
between pairs and the 31 ms spread in B leave layout and ordinary
variation unresolved. The experiment cannot isolate SIMD, reduced
guard work or fewer register publications.

| Arm | Mean preparation (s) | Install (ms) | Runtime compilation (ms) | Renderer RSS (MiB) | Mean field P99 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| B | 9.155 | 299.2 | 32.5 | 3454 | 19.28 |
| L | 10.662 | 291.2 | 33.7 | 3465 | 19.28 |
| D | 16.328 | 257.1 | 34.7 | 3455 | 19.55 |
| R | 17.135 | 255.8 | 34.3 | 3453 | 19.46 |

The installed code increase was 1,392 bytes in either comparison.
The direct change added 1,507 ms of preparation over B and 806 ms
over D on average, despite altering just one body. The study binds
many candidate fragments before it can reject them. Measure those
costs separately before changing the admission filter. These elapsed
times cannot be directly subtracted from thread CPU savings.

Each replay advanced 24.024 guest seconds with 1,440 fresh pictures.
Browser gameplay had zero uncovered scheduled audio, while warmup
had 659–879 ms uncovered. The browser GPU drop counter ranged from
five to eleven. The longest field was 37.69 ms. The counts do not
establish sound at the speakers or actual display presentation.

Keep the path experimental. The study holds placement fixed and
omits the paired, FIFO and double-load passes used for the strongest
five-scene result. It neither measures their composition with restore
nor updates the five-scene median. Repeat through the corrected
compiler before considering a product trial. For a larger opportunity
measure mixed memory and floating-point spans in multiple hot owners,
including CPU in their helpers.

## Read-only reproduction

From the project root with Node 24, set `STUDY` to the completed factorial
ledger directory with its adjacent audit. Set `FIRST` and `REPEAT` to the
two capture names under `test-results` without arm suffixes. The first
must include A and D, the repeat D. Omitting the inputs argument makes
[profilePlacement](../test/rust-regions/placement-study.mjs) verify the
saved links, CPU and counter runs without launching a replay. The shape
filters locate the recorded examples only. Output is rank, [percent,
ms/guest s] or null, word count, distinct count, span, site count and
[invoked, nested, resumed, mismatched, propagated]. For the separate
[block counts](multi-entry.md#reproduce-locally), match all ordered
entries, lengths and operation pairs before reading `hits` at the index
of the unique 22-op block. Do not match across captures by rank.

```sh
node --input-type=module - "$STUDY" "$FIRST" "$REPEAT" <<'JS'
import {profilePlacement} from './test/rust-regions/placement-study.mjs'
import {load} from './test/desktop/machine/compare.mjs'
import {multiEntryScreen} from './test/desktop/machine/multi-entry.mjs'
const [study,first,repeat] = process.argv.slice(2)
let signature
for (const [scene,name] of [['D',first],['D',repeat],['A',first]]) {
  await profilePlacement(study,name,scene)
  const dir = 'test-results/'+name+'-d'
  const {profile,guest} = load(dir,'browser',scene)
  const all = load(dir,'transfer',scene).profile.bodies
  const total = guest.thread.all.cpuMs
  console.log(scene,'multi-entry memory %',multiEntryScreen(profile.bodies,total).all.percent)
  for (const role of scene === 'D' ? ['save','restore'] : ['save']) {
    const save = role === 'save'
    const matches = all.filter(b => save ?
      b.ops?.length === 32 && b.entries.length === 1 && b.ops.some(([,w]) => w>>>26 === 47) &&
      b.ops.some(([,w]) => w>>>26 === 31 && (w>>>1 & 1023) === 83) :
      b.ops?.length === 81 && b.entries.length === 11 && b.lengths.includes(22) &&
      b.ops.some(([,w]) => w>>>26 === 19 && (w>>>1 & 1023) === 50))
    if (matches.length !== 1) throw Error('Recheck shape')
    const [owner] = matches
    const words = owner.ops.map(([,w]) => w)
    if (save) {
      signature ??= words
      if (words.some((w,i) => w !== signature[i])) throw Error('Different save')
    }
    const start = save ? 0 : owner.lengths.slice(0,owner.lengths.indexOf(22)).reduce((a,b)=>a+b,0)
    const offsets = words.slice(start,start+(save ? 32 : 22)).flatMap(w => {
      const op = w>>>26
      const length = op === (save ? 47 : 46) ? 32-(w>>>21 & 31) : +(op === (save ? 36 : 32))
      return Array.from({length},(_,i) => (w<<16>>16)+4*i)
    })
    const i = profile.bodies.findIndex(b => b.name === owner.name)
    const calls = all.flatMap(b => b.sites.filter(s => s.kind === 'direct' &&
      owner.entries.includes(s.target) && s.invoked))
    const sum = k => calls.reduce((n,s) => n+s[k],0)
    const ms = profile.bodies[i]?.ms
    console.log(role,i+1 || null,ms === undefined ? null : [100*ms/total,ms/guest.guestSeconds],
      offsets.length,new Set(offsets).size,Math.max(...offsets)-Math.min(...offsets)+4,
      calls.length,['invoked','nested','resumed','mismatched','propagated'].map(sum))
  }
}
JS
```
