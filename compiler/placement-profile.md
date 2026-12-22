# Where execution still leaves a region

The [combined experiment](composition.md) brought the five-scene median
to **3.830× native**. Which boundaries still cost enough CPU to justify
integrating more guest functions? Profile the exact original grouping
(A), Rust grouping with original translations (B) and grouping with the
five Rust lowering passes (D). Letters in the scene column name inputs.
The CPU percentages below come from diagnostic launches. Only the
[interleaved comparison](composition.md#five-scene-results) measures
performance.

## Evidence

For each scene and arm, collect two fresh launches at the original
checkpoint with the same replay, 1,440 scored fields, browser, physical
cores and GPU. One samples the emulation thread with the original
assembler. Another adds counters after the compiler has finished. Keep
the entire module for the top 100 sampled functions and verify each
name, function index, body length and module digest on replay. Check
each capture against both timed orders. Verify ownership and the
predicted relocation of training edges again from the recorded roster.
Weight samples by measured thread CPU within each field. A named
function can include inlined callees. A caller's percentage includes
all work attributed to that function, including other paths through it.

The [evidence reader](../test/desktop/machine/placement-replay.mjs)
requires a complete factorial ledger and its independent preparation
audit. The diagnostic link exposes analyzer data. Compare the input
and output using the same [coefficient-table checks](placement.md#matching-the-application-link)
as the player. Within one link also require exact raw receipts. Require
the measured plan, grouping, worker, layout, installation and queue
counts. Check the pre-instrumentation bytes separately from the increase
in assembled code and queue size caused by counters.

### Recovering sites after lowering

A loop or sparse table can make the original transfer scanner reject
a whole function even when a linked branch elsewhere in the function
is unchanged. Counting skipped direct call relocations alone misses
the indirect branches. The [diagnostic Rust example](region-worker/examples/region_census/transfer_ranges.rs)
records the interval from the verified signed cycle charge through the
branch and block end in the original body. During a checked batch the
[probe](../test/rust-regions/transfer-probe.js) follows the unique
budget hint to the new offset. It requires the same entries and frame,
identical bytes across that interval, and the same relocation targets
and relative offsets. When both scans succeed they must agree. Recheck
the relocated markers against the final call and jump targets. This
procedure applies only to the checked passes with matched output.

Match sites by owner, ordered entries, ordered guest instructions and
block label. Also require the target and link register value for direct
calls. Multiple labels may terminate in the same guest instruction.
Report owners lacking complete analyzer evidence separately. Keep
aggregate traffic from these functions, but exclude them from matching
individual sites. For a predictable indirect edge require the **same**
recorded destination to receive at least 99% of at least 100,000
observations in each arm. A recorded branch destination does not
establish the route taken or the eventual result of a lookup.

## Five-scene results

Thirty browser launches completed on December 21, 2026 UTC. The CPU
samples ranged from 6,623 to 19,114 per launch. Counts in the next
two tables are millions per diagnostic window. The snapshots bracket
measurement and can include setup or draining work. The largest summed
absolute discrepancy in the marked per-site accounting was 17.

| Scene | External direct A | B | D | Resolved in D | Predictable external A | B | D | Predictable local D |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 48.45 | 40.88 | 40.84 | 40.64 | 13.77 | 5.55 | 5.55 | 8.71 |
| B | 48.59 | 28.28 | 28.28 | 28.17 | 1.97 | 1.34 | 1.34 | 2.71 |
| C | 65.90 | 24.20 | 24.20 | 24.13 | 1.06 | 0.42 | 0.42 | 0.64 |
| D | 199.17 | 47.43 | 47.30 | 46.89 | 50.89 | 1.21 | 1.21 | 49.77 |
| E | 87.17 | 47.71 | 47.70 | 47.63 | 139.10 | 2.00 | 2.00 | 137.82 |

Direct totals cover all marked calls, including owners without verified
guest source. Resolved means the shared stub received a nonzero handle.
The last four columns count the dominant destination only at stable
indirect sites. The A to B change accounts for nearly all of the
observed shift. B and D keep the same groups.

| Scene | Matched direct sites | Matched indirect sites | Functions recovered in D | Recovered visits | CPU in recovered functions | CPU without complete source | Skipped call relocations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 39,001 | 4,635 | 3,342 | 65.07 | 30.66% | 5.62% | 69 |
| B | 67,564 | 789 | 4,168 | 35.96 | 20.98% | 3.03% | 20 |
| C | 31,031 | 2,063 | 2,530 | 47.34 | 20.13% | 4.43% | 0 |
| D | 56,218 | 5,140 | 4,933 | 108.48 | 22.28% | 5.09% | 52 |
| E | 55,276 | 3,548 | 3,662 | 71.75 | 20.22% | 4.46% | 13 |

There were zero lost or newly discovered sites between arms on the
common verified roster after recovery. The number of skipped direct
relocations held across arms within each scene. There is no equivalent
independent inventory of unmarked indirect branches. Recovered visits
count invocations and indirect redispatches. The recovered and incomplete
source columns can overlap.

### CPU remaining in the cumulative build

| Scene | Control + chain A | B | D | Named fragments D | Multiple entries with memory D | Ordered native match D | Memory helpers D | Gather update D | Byte + word writes D |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 10.60% | 9.38% | 9.68% | 75.47% | 57.25% | 7.21% | 5.00% | 1.43% | 2.83% |
| B | 8.98% | 7.97% | 7.99% | 60.11% | 48.32% | 5.02% | 11.64% | 4.43% | 6.38% |
| C | 8.20% | 6.52% | 6.13% | 67.85% | 50.10% | 6.58% | 12.94% | 5.25% | 6.83% |
| D | 15.49% | 12.65% | 12.50% | 68.85% | 53.66% | 1.70% | 7.40% | 2.13% | 4.65% |
| E | 18.99% | 14.09% | 14.39% | 61.20% | 45.77% | 3.70% | 5.48% | 1.28% | 3.49% |

The control and chaining median is 9.68% in D. Even eliminating all
of it in each scene at the sampled weights would leave a substantial
gap to 3×. The median 50.10% in multi-entry functions containing
displacement memory operations measures the size of the caller cohort.
It does not measure time spent loading and storing. The ordered column
requires one exact ordered native block from the earlier matching JIT
diagnostic. Its small coverage limits comparisons of whole functions.
The [memory helper breakdown](../test/desktop/machine/memory-costs.mjs)
is separate. Gather updates and byte or word write leaves are disjoint
subsets of that column. A write helper can include MMIO or other side
effects. Do not use its frequency or name as proof of a RAM access.

* Across A–E, the largest remaining verified external direct site saw
  1.04, 1.13, 0.21, 3.20 and 1.06 million invocations respectively.
  The leading site in B never used the normal successful resume path.
  In E the most frequent such call came from the 81st ranked caller.
  A high transfer count alone is a poor reason to specialize a return.
* In D the hottest caller took 5.26% of thread CPU. Its two linked
  register branches still reached the single-instruction return
  47.92 million times combined. Both destinations were local.
* In E the leading parent reached the selected caller 64.34 million
  times. The latter's linked count-register branch reached the expected
  comparison 64.15 million times in 64.32 million visits (99.74%).
  Both edges were local. The parent and caller represented 1.59% and
  2.27% of sampled CPU. A new direct path must improve on this routing
  and preserve the alternate target.

## Which exits still reach the chain helper?

Twelve more launches repeated the comparison in D and E with a finer
breakdown. The [diagnostic assembler](../test/rust-regions/chain-stub.mjs)
keeps the original exit slot for internal dispatcher misses. It appends
two private copies after the fragment bodies for external jumps and
external calls. Existing entry ownership, fragment indices, table slots,
budget checks and helper arguments are unchanged. All three paths call
the original helper exactly once and preserve its return value and
tail call. The [markers](../test/rust-regions/transfer-markers.js)
count zero and nonzero results separately in six shared counters. The
per-call probe continues to count individual marked sites. No split
or counter is present in the CPU-only launches or the product.

* **Call** covers a normal Wasm call to another module. This includes
  callers that the per-site scanner could not classify.
* **Jump** is an outward return-call relocation, including a direct
  call that reached its depth cap.
* **Miss** means the internal dispatcher failed to find a local PC.
  This can follow an indirect call, a return or other control flow.
  The exported entry dispatcher has a separate refusal path. A
  continuation resumed directly by the core also bypasses these stubs.

The table reports **nonzero / zero helper results**. Nonzero means
the helper provided a handle. The callee can still stop or decline.
Zero leaves execution to the core. These observations cannot distinguish
a budget cut, an uninstalled destination or another refusal reason.

| Scene | Arm | Call | Jump | Miss |
| --- | --- | ---: | ---: | ---: |
| D | A | 198,721,783 / 417,172 | 5,234 / 1,744 | 163,679,192 / 829,672 |
| D | B | 46,823,308 / 417,041 | 5,226 / 1,743 | 59,648,940 / 828,647 |
| D | D | 46,829,465 / 417,217 | 5,233 / 1,745 | 59,670,573 / 829,704 |
| E | A | 87,058,520 / 73,558 | 68,893 / 0 | 340,537,291 / 8,055,686 |
| E | B | 47,634,302 / 73,583 | 116,510 / 0 | 78,325,489 / 8,061,028 |
| E | D | 47,633,772 / 73,580 | 116,499 / 0 | 78,324,812 / 8,060,206 |

Internal misses accounted for **56.15%** of all helper attempts from
these stubs in D and **64.37%** in E with the cumulative candidate.
Outward jump relocations contributed under 0.1% in both. E still had
about eight million zero results on dispatcher misses in every arm.
Success and refusal counts changed differently. In particular, the
decline in successful lookups after grouping does not explain why
those refusals occurred.

The global call pair and the sum of the marked call sites differed
by up to 32,948 attempts (under 0.04%). Both omitted sites and the
time required for the sequential scan can affect that difference.
Keep the signed residual in the report. The snapshots can also include
up to 300 warmup fields and IPC activity. Do not divide counts by the
scored 24.024 guest seconds or assign CPU in proportion to counts.

### Separate thread CPU samples

| Scene | Arm | Internal dispatcher | Shared exit | RegionChainNext | Index lookup | Region runner | Total control and chain |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| D | A | 5.82% | 0.48% | 5.89% | 0.62% | 2.59% | 15.40% |
| D | B | 5.22% | 0.37% | 3.63% | 0.17% | 3.00% | 12.39% |
| D | D | 5.66% | 0.42% | 3.83% | 0.12% | 2.72% | 12.76% |
| E | A | 9.64% | 0.37% | 8.08% | 0.36% | 1.15% | 19.60% |
| E | B | 7.72% | 0.31% | 4.50% | 0.41% | 1.41% | 14.35% |
| E | D | 7.89% | 0.41% | 4.17% | 0.36% | 1.55% | 14.38% |

The [CPU profiler](../test/guest-cpu.mjs) distinguishes exclusive
leaves. The internal dispatcher handles local hits as well as misses.
The shared exit includes all three routes in these unmodified CPU
launches. The runner combines `TryRunRegion` and `RunVerifiedRegion`.
The exported dispatcher, helper accessor and separately named slow
path each rounded to 0.00%. Inlining can attribute work to a different
symbol. Totals use unrounded shares and reconcile to each of six
periods. Each cell represents one sampled launch per arm and scene.
Small differences between B and D do not establish a change in cost.

## Local calls with stable returns

The read-only [return analysis](../test/desktop/machine/placement-costs.mjs)
replays the same checked captures. No extra instrumentation enters the
player. First match the direct call by source owner, terminal operation,
label, target and link value in A, B and D. Require a different callee
in the same module in D, verified source for both functions across all
three builds, and a public continuation label in the caller at the exact
link value. Keep the site only when each arm saw at least 100,000
invocations and 99% expected-PC resumes. Use the larger of measured
invocations and the sum of outcomes for the denominator because
counter reads are sequential. A resume can include redispatch.

For the narrower screen require that the specific target block end
in unconditional `blr`, even when the owner has multiple entries.
The [static GPR check](../test/desktop/machine/return-flow.mjs)
compares the caller's last definitions to the target's reads before
overwrite and the target's last definitions to the continuation's
reads before overwrite. Unknown instructions end the known prefix
or suffix. A matching update-store and inverse add restoring r1 are
reported separately from computed results. Memory effects still
matter. The analysis covers selected integer, displacement memory
and paired forms. It does not track FPRs, CR, helpers or dynamic guards.

| Scene | Stable sites | Stable owner CPU | Plain return sites | Argument sites | Result sites | Restored r1 sites | Any GPR match | Resumes M | Redispatched M | Matched owner CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 96 | 19.03% | 45 | 33 | 3 | 2 | 34 | 10.67 | 0.99 | 11.11% |
| B | 105 | 24.89% | 31 | 20 | 5 | 2 | 23 | 16.40 | 1.29 | 10.32% |
| C | 136 | 27.68% | 57 | 48 | 2 | 5 | 50 | 18.41 | 1.41 | 12.29% |
| D | 127 | 23.45% | 50 | 28 | 11 | 0 | 34 | 44.73 | 3.12 | 12.64% |
| E | 173 | 22.57% | 65 | 41 | 14 | 3 | 51 | 15.69 | 1.76 | 11.28% |
| D repeat | 127 | 23.50% | 50 | 28 | 11 | 0 | 34 | 44.69 | 3.12 | 13.32% |
| E repeat | 172 | 22.68% | 65 | 41 | 14 | 3 | 51 | 15.69 | 1.76 | 11.43% |

The last three columns cover the union of argument and result sites
in D, the grouped and batch-lowered arm. Redispatch is a subset of
resumes. A site can have both arguments and results. Within each CPU
column count each sampled owner once across both roles. These shares
cover entire functions. **The median 11.28% is not a savings estimate.**
The markers establish which calls resumed at the expected PC. They
cannot show which exit the callee took, whether an exception intervened,
or which registers the optimized browser code actually reloaded.

### Paths selected for follow-up

* B's fourth-ranked caller and highest-ranked callee accounted for
  1.52% and 3.40% of thread CPU. The selected site resumed at the
  expected PC 1,121,271 times in 1,125,666 invocations. No such
  resume used redispatch. The four-instruction caller supplies three
  GPRs used by the 51-instruction target. Its three-instruction
  continuation uses the restored stack pointer. C has a similar
  four-instruction call into a 51-instruction target with three
  argument matches and restored r1. Its selected site resumed 159,937
  times, with no redispatch. The target words differ between B and C.
  Both sequences passed the existing Rust paired body emitter in an
  offline check. A live install still needs the complete analyzer,
  shell, modes, ownership and RAM checks.
* A's tenth and eleventh ranked callers both reach its seventh-ranked
  function. The two sites have two argument matches and 637,697 and
  1,026,868 expected resumes. That 13-operation target also passed
  the offline paired emitter. A is the title available in the lab.
  Check that the same path runs in the player before timing it.
* D's leading matched site passes no new GPR into the 32-operation
  [register save](word-context.md#matched-results-in-d). A possible
  result feeds its short continuation. The separate high-volume
  three-instruction callee has no GPR match here. The two sites
  warrant different experiments. C's 3.33 million-resume six-op
  target contains floating-point operations. An integer-only screen
  cannot price its value flow.

The [subsequent comparison](paired-call.md) verified the original call,
continuation and guarded execution in A and B. The inline body ran
over a million times in each probe. The direct 51-operation callee
won all four B comparisons, while the direct 13-operation callee lost
all four in A. Reusing the verified caller GPRs saved bytes and cost
1.31% more CPU in B relative to the same inserted path without reuse.
This experiment kept the caller stores. For paths with a separate
return, trace the actual continuation using a depth-scoped token
invalidated on intervening transfers, abnormal exits and mismatches.
Keep direct resumes separate from redispatch.

## Stack and link register saves

The [prefix screen](../test/desktop/machine/stack-costs.mjs) matches
the first three operations at any exact entry in a multi-entry
memory function. Both orders save LR at the old SP plus four and
save the previous SP at the new SP. A fault can expose different
partial updates depending on which store came first.

| Scene | Save LR first, M | Update SP first, M | Owners with a hot prefix | Whole-owner CPU |
| --- | ---: | ---: | ---: | ---: |
| A | 3.36 | 29.40 | 79 | 11.35% |
| B | 37.01 | 0 | 59 | 10.98% |
| C | 29.63 | 0 | 35 | 10.53% |
| D | 30.74 | 39.23 | 68 | 7.28% |
| E | 1.65 | 30.58 | 83 | 10.71% |

The first two columns count direct routes in the cumulative transfer
captures. An external lookup can still fail an entry guard. Exclude
indirect predictions. For the last two columns require at least
100,000 routes to the prefix and count each owner once in the
separate CPU capture. The samples include other entries and all
later computation. Reproduce with
`node test/desktop/machine/stack-costs.mjs "test-results/$name-d"`.

Defer sharing the address check alone. On an ordinary RAM hit both
stores are already inline. Sharing a check leaves both byte swaps,
both stores, the register updates and exit work in place. The
[address reuse experiment](call-region.md) also reused a restore
address in E. It removed two decisions and eight allocated x64
instructions in each browser inlining mode. CPU changed by +0.50%
and −0.11% in the two orders. A stronger experiment would keep
values across the caller boundary or remove conversions. Preserve
both fault orders and cover the full interval from the new SP
through the old SP plus seven before performing any direct writes.

## Decision

Keep B and D as separate opt-in controls. Prioritize **keeping the
predictable caller, callee and continuation on the same execution
path after grouping**. Local placement already removes most external
transfers at those sites. It still allows repeated internal dispatch,
state publication and reconstruction. Explicit outward jumps were rare
in both scenes. Changing their routing alone has little support here.

1. The [fixed-group comparison](placed-calls.md) now covers the
   [guarded parent in E](transfer-sites.md#three-functions-in-e)
   and the [return shortcut in D](transfer-sites.md#guarding-a-one-cycle-return-in-d).
   Only E consistently improved on both grouped controls. Recheck
   with held-out checkpoints. Preserve all public entries and the
   actual target, mode, depth, code validity and cycle checks. Measure
   fallback, normal continuation and status-3 unwinding separately.
2. Before training on more misses, collect bounded source and destination
   pairs on the internal dispatcher, including local hits. Identify
   return-marked paths, track refusal reasons separately and charge moved
   continuations to their parent. Bracket sequential per-site reads with
   global counts at both ends to bound timing skew. Avoid extending the
   full counter build per edge. The largest follow-up already queued
   200,726,002 bytes of the 192 MiB limit.
3. In B and C, separate gather-pipe and MMIO work from provably ordinary
   RAM accesses before attempting shared guards. Prioritize regions
   where the native JIT avoids redundant guest state writes or multiple
   checks in one straight-line path. Validate fault ordering and partial
   execution against the interpreter.

For scale only, multiply each timed D/native ratio by one minus the
corresponding first-profile control and chaining share. Even making that
entire measured category free while holding all other costs fixed gives
a median near **3.35×**. Extending that unrealistic calculation to all
memory helpers as well gives **3.07×**. Neither calculation predicts
a speedup. A path that improves several categories can also change work
inside the fragments. Getting to 3× still requires substantial progress
there.

No new implementation was scored in this investigation. The
[previous player comparison](../test/qualification/results.md#cumulative-grouping-and-lowering-in-romd)
showed inconsistent gameplay CPU and worse startup audio in the
cumulative build. Evaluate moving lowering and proof generation to
the existing assembly worker while keeping the same output checks
before recommending a new runtime. The production player is unchanged.

## Reproduce locally

Use the pinned environment, builds and private inputs from
[the combined comparison](composition.md). Keep media, paths, checkpoints,
addresses, analyzer words, generated code, hashes and profiles private.
Use the same physical cores, GPU and browser without competing work.
Choose an unused lowercase capture name under the ignored results
directory. Preserve the checked study and adjacent audit file.

```sh
umask 077
npm run check:compiler
node test/compiler-oracle.mjs
node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test

study=test-results/composed-1
runner=test/rust-regions/placement-study.mjs
name=boundary-study
for scene in A B C D E
do
  DOLPHIN_LINUX_GPU=1 node "$runner" profile "$study" "$name" "$scene" "$INPUTS" \
    > "test-results/$name-$scene.json" || exit 1
  node "$runner" costs "$study" "$name" "$scene" \
    > "test-results/$name-$scene-check.json" || exit 1
  cmp "test-results/$name-$scene.json" "test-results/$name-$scene-check.json" || exit 1
  node "$runner" returns "$study" "$name" "$scene" \
    > "test-results/$name-$scene-returns.json" || exit 1
done
node test/desktop/machine/memory-costs.mjs "test-results/$name-d"
node test/desktop/machine/compare.mjs "$NATIVE_CAPTURE" "test-results/$name-d"
```

The current recorder includes the exit breakdown. The first five-scene
capture predates it. Read-only replay accepts historical pairs without
the breakdown and rejects mixed evidence. Recording more launches under
one name requires an unchanged diagnostic build within the scene.
The interpreter oracle checks both floating-point flag modes, including
local and external transfers, alternate entries, changed indirect targets,
budget stops, depth caps, nested unwinding, invalidation, disabled
chaining and precise state after a store. It checks raw helper totals
against Dolphin in those synthetic programs.

For the offline paired check, keep the same `study` and five-scene
`name` above. The following revalidates the three original profiles
before looking up each reported rank within that capture. It asks the
existing worker only whether the target words produce a draft. It
does not install anything or assert a successful memory guard.

```sh
node --input-type=module - "$study" "$name" <<'JS'
import {readFileSync} from 'node:fs'
import {profilePlacement} from './test/rust-regions/placement-study.mjs'
import {load} from './test/desktop/machine/compare.mjs'
import {pairedPath} from './test/rust-regions/routes.mjs'
import {transfer} from './test/rust-regions/expressions.js'
const [study,name] = process.argv.slice(2)
const wasm = new WebAssembly.Module(readFileSync(pairedPath))
const emit = transfer(wasm,'guard','publish','paired_body_v1',2,() => true)
const dir = 'test-results/'+name+'-d'
let previous
for (const scene of 'ABC') {
  const {returns:{gpr}} = await profilePlacement(study,name,scene,undefined,'returns')
  const sample = load(dir,'browser',scene).profile.bodies
  const all = load(dir,'transfer',scene).profile.bodies
  for (const row of gpr.leaders) {
    if (!row.callee || row.targetBlocks !== 1) continue
    const src = all[sample[row.caller.rank-1].id]
    const dst = all[sample[row.callee.rank-1].id]
    const [entry] = dst.entries
    const sites = src.sites.filter(s => s.kind === 'direct' && s.local &&
      s.target === entry && s.resumed === row.D.resumed && s.invoked === row.D.invoked)
    if (sites.length !== 1) throw Error('Recheck the site')
    const words = Uint32Array.from(dst.ops,([,word]) => word)
    if (words.length !== row.targetBlock.words) throw Error('Recheck the target')
    if (!emit(words,words.length,entry)) continue
    console.log(scene,row.caller.rank,row.callee.rank,words.length,row.gpr)
    if (words.length === 51) {
      if (previous) console.log('Identical words',words.every((w,i) => w === previous[i]))
      previous = words
    }
  }
}
JS
```
