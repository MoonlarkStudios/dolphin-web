# Direct Rust calls into paired-single code

**Keep the direct 51-operation callee as a candidate. Leave the
13-operation substitution, caller integration and GPR reuse disabled.**
On the grouped five-pass control, direct compilation saved 2.46% of
thread CPU in B and cost 1.68% in A. Each direction held across four
comparisons. The additional inline path with register reuse failed to
improve on the direct callee in B in any comparison.

## Experiment

Does keeping a call and its return inside one optimized Wasm function
pay for the extra code? Compare translation, integration and GPR reuse
one change at a time. The [profile](placement-profile.md#local-calls-with-stable-returns)
identified B's caller and target at 1.52% and 3.40% of emulation-thread
CPU. The caller has 64 public entries, the target has several callers
and the sampled percentages cover whole functions. A single transfer
can remove only part of that work. A supplies a shorter replication.

Select privately by replaying the verified transfer captures. Filter for
a four-instruction caller block ending in a relative linked branch, a
forward continuation, observed argument matches and a single-entry
target accepted by the Rust paired compiler. Order by invocation count
with PC as the tie breaker. Require a single common placement unit,
the same source ranges, complete claimed entries, original analysis
packet, stable layout and matching ROM and checkpoint fingerprints.
The selected owners have 18 and 64 entry points in A and B. The targets
have 13 and 51 operations respectively. Other entry points still work.

| Arm | Implementation |
| --- | --- |
| B | Fixed weighted placement and five-pass Rust lowering on C++ translations |
| L | B plus a directly compiled public callee with the original fallback |
| D | L plus one guarded copy at the selected caller's call site |
| R | D with proven live caller GPRs reused on entry to that copy |
| N | Fresh native replay of the same checkpoint |

Compare L/B for direct translation, D/L for integration, R/D for
register reuse and R/B for the combination. Code layout and browser
optimization decisions can change in each comparison. In particular
R retains the original caller stores, so this tests avoiding reloads.
All four browser arms include the same cumulative worker. Keep the
[independent C++ measurements](composition.md) separate from these
matched results.

## Boundary contract

* The scanner proves the linked branch, cycle charge, caller flush,
  depth cap, target relocations, return protocol and forward label.
  The two source owners share the same invalidation lifetime. Preserve
  the installed public callee for other callers, alternate entries and
  original calls that pass through the guard.
* The first B probe rejected the caller because reaching 64 entries
  left additional continuation fragments. The experiment now accepts
  these only when all 64 primary entries and every returned continuation
  survive claiming in order in the same module, with disjoint entry PCs
  inside the verified range. Reject reported translation failures, size
  or budget refusals, stale code and pending resumes. The translator
  can skip a continuation and leave a range uncovered. Shared instruction
  suffixes are permitted. Returned siblings receive no direct edits.
  The placement proof covers their code before and after the batch.
* In the checked pipeline the caller can lose dead reloads. Bind the
  terminal sequence to its unique budget hint and prove the bytes from
  the end of the NPC assignment through all dirty stores, charge and
  call exit, including relocations. Any successful second scan must
  agree on the call. A changed dispatcher may preclude the second scan.
  This depends on the pinned lowering passes preserving the surrounding
  labels and local numbering. It is unsafe for arbitrary Wasm rewrites.
* The insertion follows the existing cap and precedes depth increment.
  Refuse before committing on an unexpected PC or LR, statistics mode,
  pending exception, SO, unavailable FP, unsupported mode or failed
  memory guard. A has a conditional resume. The first live attempt
  stopped before timing because the scanner required an unconditional
  branch. Zero observed redispatches did not prove that absence.
  The scanner now also recognizes the exact conditional form. The
  inline path verifies the FP predicate on entry and leaves it intact.
  A disabled FP unit still reaches the original call and exception path.
* Only contiguous stores publishing the corresponding GPR locals prove
  equality. Intersect those facts with the callee's live inputs and
  address roots. Keep the caller's saved MSR and the callee's RAM base
  in separate locals. Preserve conservative arithmetic and precise
  helper exits. Success debits the callee once and resumes at the
  original label or leaves through the caller's exhausted-budget exit.
* H, P and U are separate marked probes for L, D and R. They count
  normal and conservative completion, interpreter entry and arrival at
  the public fallback, plus inline normal and conservative completion
  and refusal. A successful depth-zero return can reach the public
  fallback. An inline refusal can also enter the public callee. Adding
  all markers does not give a call count. Require the same normalized
  callee across arms, distinct edits and matching marked and unmarked
  body and emission digests before scoring.

### The mode difference in B

A pilot with a stricter FP mode check measured **zero** inline completions
and 1,125,043 refusals in B. The public Rust callee completed normally.
The execution check stopped the campaign before timing. An independent unscored
probe counted taken branches at each of the seven entry checks.
All 1,125,023 refusals came from the machine state register (MSR)
check. A second probe counted DR, IR, FE1, FE0 and FP set in all
1,125,049 observations before that branch. No observation had LE set.

Use the [linked core's region guard](../emulatorjs/patches/CachedInterpreter.cpp.patch)
as the contract. Its continuation build supports FE0 or FE1 when
the pending exception field is clear, no FPSCR exception enable is set
and FEX is clear. The original vendored source has a narrower condition.
The corrected inline path verifies address translation, rejects a pending
exception and rejects any bit in FPSCR mask `0x400000f8` when either FE
bit is set. The selected operations cannot change the enable bits.
Keep the other memory, rounding, FP and HID2 checks. The two extra
diagnostics were temporary and contributed no timings.

## Correctness

The [linked oracle](../test/rust-regions/paired-call-oracle.mjs) uses
synthetic instructions and Dolphin's interpreter. It compares the raw
and batch forms with and without probes. The cases cover short and
long callees, adjacent faults, stack updates, conservative arithmetic,
alternate entry, an FP-gated continuation, partial budget exits,
nested calls at the depth cap and invalidation of either owner.
The FPRF-off run made 1,784 comparisons. Separate checks covered 436
guard decisions, 48 invalidations and 16 changed inputs. Each FE
combination exercised normal arithmetic and the overflow helper at
the budget boundary. Injecting individual enables, FEX and pending
exceptions after the caller flush verified the inner guard independently
of the core's outer guard. The FPRF-on run made 248 C++ comparisons
and verified 32 expected refusals. The original C++ path reproduced
the [known unaligned store difference](paired-body.md) six times per
mode. The directly compiled paths matched the interpreter there.
The continuation tests separately check rejection of lost or changed
siblings. This is bounded differential coverage.

## Gameplay

### Separate execution probes

The first complete campaign used four physical cores on the Ryzen 9
9900X development host with the RTX 5080. Each probe used a fresh
process. The byte column is growth of fragment bodies over the same
batch output, including local declarations and excluding markers and
module metadata.

| Scene | Arm | Normal public | Normal inline | Inline refusals | GPRs reused | Added Wasm bytes |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| A | L | 5,299,186 | — | — | 0 | 3,272 |
| A | D | 4,265,559 | 1,027,215 | 15 | 0 | 6,059 |
| A | R | 4,263,876 | 1,026,806 | 15 | 2 | 6,035 |
| B | L | 2,867,334 | — | — | 0 | 12,253 |
| B | D | 1,743,844 | 1,125,031 | 0 | 0 | 22,273 |
| B | R | 1,742,114 | 1,123,804 | 0 | 3 | 22,246 |

All other bins were zero. The selected caller accounts for about 19.4%
and 39.2% of the observed normal completions in A and B. The two extra
inline bodies add 2,787 and 10,020 bytes over L. Carrying the arguments
saves 24 and 27 of those bytes. Browser machine code size can differ.
These counts do not estimate time saved. The 15 refusals per probe in
A remain unattributed.

### Matched results

Two fresh studies used the same frozen build, placement inputs,
CPU affinity, exact callee, primary entries, sibling ownership and
normalized edits. The 52 launches consisted of 12 separate probes,
32 unmarked browser runs and eight native runs. All 52 ledger records
were distinct. Both studies replayed to byte-identical summaries.
The trials reversed the full opening order in each study. The second
study repeated the starting positions, so position effects beyond
that reversal remain possible. Do not treat four observations per
arm as sufficient to estimate a population confidence interval.

CPU columns show emulation-thread milliseconds per guest second.
Each percent is 100 times the ratio of those clocks in the same order
minus 100. Negative numbers mean lower CPU. The last three comparisons
isolate the incremental changes. N is the fresh native denominator.

| Scene | Order | B | L | D | R | N | L/B % | D/L % | R/D % |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | BLNDR | 491.00 | 491.79 | 499.37 | 497.44 | 119.79 | +0.16 | +1.54 | −0.39 |
| A | RDNLB | 489.75 | 510.01 | 498.00 | 488.84 | 120.34 | +4.14 | −2.35 | −1.84 |
| A | BLNDR | 490.92 | 499.27 | 495.23 | 496.61 | 120.66 | +1.70 | −0.81 | +0.28 |
| A | RDNLB | 492.09 | 495.63 | 492.19 | 491.95 | 122.71 | +0.72 | −0.69 | −0.05 |
| B | LDBRN | 395.50 | 380.38 | 382.62 | 387.78 | 118.42 | −3.82 | +0.59 | +1.35 |
| B | NRBDL | 393.05 | 381.18 | 385.33 | 389.26 | 118.98 | −3.02 | +1.09 | +1.02 |
| B | LDBRN | 389.21 | 384.12 | 384.12 | 384.91 | 118.68 | −1.31 | +0.00 | +0.21 |
| B | NRBDL | 389.44 | 382.92 | 381.79 | 391.95 | 118.92 | −1.67 | −0.30 | +2.66 |

| Scene | Direct L/B | Inline D/L | Reuse R/D | Combined R/B | Combined R/L |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | +1.68% | −0.58% | −0.50% | +0.56% | −1.07% |
| B | −2.46% | +0.35% | +1.31% | −0.84% | +1.66% |

The direct saving in B fell from 3.42% in the first pair to 1.49%
in the second. D and L were within 0.001 ms/guest s in the third
order. The extra caller body has no reliable incremental benefit here.
R used more CPU than D in all four B orders despite being smaller.
In A the full path beat B only in the two reverse orders, both by
less than 0.2%. Even excluding the 510.01 observation, the other
three direct A comparisons were all slower. Invocation counts alone
would have favored that 13-operation target.

### Playback and costs

Mean of four timings per arm, except maximum field duration and
summed drops and slow fields. Native ratios use each order's own N.
Preparation includes verification. Compile time is Dolphin runtime
compilation during play. Chromium tiering, native code footprint
and physical display presentation were not measured here.

| Scene | Arm | Native | Prep s | Install ms | Compiles | Compile ms | Renderer RSS MiB | Field P99 ms | Worst ms | GPU drops | Slow fields |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | B | 4.062× | 12.19 | 193.47 | 310.00 | 27.44 | 3267.14 | 19.38 | 36.98 | 31 | 4 |
| A | L | 4.130× | 12.13 | 191.76 | 310.00 | 27.46 | 3250.97 | 19.25 | 38.44 | 36 | 5 |
| A | D | 4.106× | 12.14 | 196.59 | 310.00 | 27.52 | 3254.66 | 19.40 | 37.86 | 32 | 7 |
| A | R | 4.085× | 12.39 | 193.75 | 310.00 | 27.73 | 3269.31 | 19.63 | 38.88 | 35 | 3 |
| B | B | 3.299× | 13.89 | 242.55 | 37425.75 | 279.40 | 3505.78 | 23.85 | 43.70 | 35 | 9 |
| B | L | 3.218× | 13.85 | 240.45 | 37753.75 | 280.01 | 3504.56 | 23.87 | 43.58 | 36 | 5 |
| B | D | 3.229× | 13.57 | 224.87 | 37721.75 | 279.61 | 3506.00 | 23.33 | 50.48 | 46 | 8 |
| B | R | 3.271× | 13.56 | 249.73 | 38246.50 | 282.95 | 3500.05 | 24.66 | 43.45 | 42 | 9 |

* Every timed browser launch advanced 24.024 guest seconds, produced
  1,440 fresh pictures and sustained 99.96–100.04% speed. B's direct
  callee reduced mean renderer CPU by 0.75 seconds.
  Field P99 changed by only 0.02 ms. No smoother presentation is
  established. In B the reuse arm's mean P99 grew by 0.81 ms relative
  to the control and the inline arm had a 50.48 ms field.
* The controls installed 139,357,492 and 153,639,088 Wasm bytes,
  respectively. The installed increases including metadata for L, D
  and R were 3,292, 6,091 and 6,067 bytes in A and 12,327, 22,351 and
  22,324 bytes in B. Queue growth matched. Startup backing stayed at
  1,408 MiB. RSS estimates cover the renderer processes.
* One of 32 timed browser windows had uncovered gameplay audio.
  B's R arm in the first order of the repeat had one 2.47 ms gap
  and 4,140 non-silent buffers. The other three R windows in B had
  none. Warmup uncovered time ranged from 457 to 602 ms in A and 337
  to 401 ms in B. These are scheduling measurements. No recurrence
  of the earlier 4.35 ms gameplay gap or physical speaker measurement
  was established.

### How far the larger target reaches

A fresh read of the [five cumulative profiles](placement-profile.md)
found one single-entry 51-operation body in each scene whose words
the paired emitter accepts. These are prior, separately sampled
control profiles. Only B's large target was timed in this study.

| Scene | CPU rank of the 51-op owner | Share of emulation-thread CPU |
| --- | ---: | ---: |
| A | 1 | 4.129% |
| B | 1 | 3.395% |
| C | 1 | 3.152% |
| D | 29 | 0.251% |
| E | 2 | 1.834% |

The selected 13-operation target in A ranked seventh at 0.884%.
The 51-operation owner offers more total work to improve in A and C.
A compiler match is insufficient to establish installation or execution.
Even pricing the whole 51-operation function at zero in D, with all
other costs fixed, would move that checkpoint only from about 3.83×
to 3.82×. It is the middle scene in the cumulative study. This is a
scale check. Code placement and shared overhead can also change.

### Decision and player boundary

Retain the 51-operation substitution for further comparisons on held-out
scenes. Keep the 13-operation replacement and these guarded caller copies
off. The caller still publishes state before the inserted body. This
limits the removable work and leaves a large duplicate arithmetic body
in B. The evidence cannot apportion the cost among the guards, code
layout, spills and browser inlining. For the next boundary, favor a
region that can defer several stores through a verified continuation
with precise materialization on all exits. Price it against the direct
callee alone and the cumulative control.

These are engineering checkpoints. The [existing ROMD lab](../test/qualification/results.md#direct-rust-compilation-in-the-player)
authenticated a different 51-operation path in the title from A.
Its LAB1 trailer carries one complete block. It cannot authorize
a multi-entry caller replacement. The available ROMD fixture does
not cover B. Before attempting a new application comparison, prove
that the exact target runs from the restored slot, then require a
complete analyzer packet for every owner changed by Rust. Existing
release selection, media checks and save identity remain unchanged.
The five-scene median remains the [3.830× cumulative result](composition.md).
No credit toward 3× is assigned from these two scenes.

## Reproduction

Use the [linked setup](placed-calls.md#reproduce-locally), the
[composed reference and its audit](composition.md#reproduction-and-correctness)
and the corresponding [return profiles](placement-profile.md#reproduce-locally).
Set `reference` to that private study directory, `capture` to the
profile prefix and `INPUTS` to the same authorized fixtures. Set
`worker` to the archived five-pass worker matching the reference.
Keep all recipes, traces, binary inputs and ledgers private. From
the Dolphin Web worktree with a quiet GPU and the same isolated cores

```sh
set -e
umask 077
export DOLPHIN_REFERENCE_WORKER="$worker"
export DOLPHIN_PLACEMENT_WORKER="$worker"
npm run check:compiler
node test/compiler-oracle.mjs
node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
out=test-results/paired-call-first
node --input-type=module - "$reference" "$capture" "$out" <<'JS'
import {writeFileSync} from 'node:fs'
import {pairedSelection} from './test/desktop/machine/paired-selection.mjs'
const [study,name,out] = process.argv.slice(2)
for (const scene of ['A','B']) {
  const {recipe,...selection} = await pairedSelection(study,name,scene)
  writeFileSync(out+'-'+scene+'.json',JSON.stringify(selection),{mode:0o600,flag:'wx'})
}
JS
runner=test/rust-regions/placed-call-study.mjs
DOLPHIN_LINUX_GPU=1 node "$runner" pair-run "$out" "$reference" \
  "$out-A.json" "$out-B.json" "$INPUTS" 1 > "$out-summary.json"
node "$runner" pair-check "$out" "$reference" "$out-A.json" "$out-B.json" > "$out-replay.json"
cmp "$out-summary.json" "$out-replay.json"
```

For an independent repeat use the same two JSON inputs, the same
frozen build and another empty ledger directory. Preserve failures.
A separate one-pair run repeats the same positions. Choosing a count
greater than one in a new ledger rotates the opening order too.

Keep the recipe files to resume an unchanged run. Use a fresh output
name to repeat the study. The final argument selects one to five
mirrored pairs. One gives six probes and 20 timed launches across
both scenes. Five balances every position and ordered neighbor.

Reproduce the size and CPU screen with the same verified five-scene
capture. Run offline with the private files held fixed. Keep unsampled
matches separate. This only checks emitter eligibility of the words.

```sh
node --input-type=module - "$reference" "$capture" <<'JS'
import {readFileSync} from 'node:fs'
import {profilePlacement} from './test/rust-regions/placement-study.mjs'
import {load} from './test/desktop/machine/compare.mjs'
import {pairedPath} from './test/rust-regions/routes.mjs'
import {transfer} from './test/rust-regions/expressions.js'
const [study,name] = process.argv.slice(2)
const wasm = new WebAssembly.Module(readFileSync(pairedPath))
const emit = transfer(wasm,'guard','publish','paired_body_v1',2,() => true)
for (const scene of 'ABCDE') {
  await profilePlacement(study,name,scene,undefined,'returns')
  const dir = 'test-results/'+name+'-d'
  const {profile:{bodies},guest} = load(dir,'browser',scene)
  const all = load(dir,'transfer',scene).profile.bodies
  const rows = []
  for (const f of all) {
    if (f.entries.length !== 1 || ![13,51].includes(f.ops?.length)) continue
    const words = Uint32Array.from(f.ops,([,word]) => word)
    if (!emit(words,words.length,f.entries[0])) continue
    const i = bodies.findIndex(b => b.name === f.name)
    const share = i < 0 ? null : 100*bodies[i].ms/guest.thread.all.cpuMs
    rows.push({ops:words.length,rank:i < 0 ? null : i+1,percent:share?.toFixed(3)})
  }
  console.log(scene,rows)
}
JS
```
