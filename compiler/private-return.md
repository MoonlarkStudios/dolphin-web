# Passing budget across a local call

**Scene D experiment, December 21, 2026.** Keep this version off.
The Rust prototype bypasses the usual return through
the callee dispatch loop while keeping a single public callee for
other callers. [Verified relocation](#rechecking-rewritten-callers)
expanded the initial 96 independently assembled sites to 193 across
five captures. The [browser tests](#execution-feedback) found larger
optimized callers. In two [matched orders](#result) the budget
protocol changed the sign of its effect and the net CPU change
averaged +0.22% against the five-pass control.
This experiment does not change the player, the default workers or
the [separate FIFO comparison](gather-store.md).

## Question and controls

The [native comparison](native-paths.md#register-copies-at-native-matched-calls)
found many calls that already stay inside a Wasm module. The ordinary
callee still returns through a loop, publishes its frame, inspects depth
and returns a status. The caller checks that status and the return PC,
then reconstructs its frame from memory. How much of this round trip
survives browser optimization?

Keep the same public functions, PowerPC translation, outgoing charge,
depth cap, memory operations, register stores and continuation gate in
three arms.

| Arm | Ordinary call | Successful return |
| --- | --- | --- |
| Original | Existing public function | Existing loop and frame protocol |
| Copy | Private copy of the public body | Existing loop and frame protocol |
| Budget | Same private destination | Guarded direct transfer of remaining cycles |

Compare copy with original for duplication, call target and layout
effects. Compare budget with copy for the changed return protocol
including its extra code and any inlining changes. Compare budget
with original for the net result. None of these alone attributes
a change to register allocation. No GPR or FPR lifetime extends
through the call yet. The earlier [fallback experiment](fallback-study.md)
uses a different boundary. This private body executes on the common path.

## Contract

The [builder](../test/rust-regions/private-return.js) accepts trusted
post-claim fragments with matching layouts and heap bases. Require a
local direct call to another single-entry owner and a public forward
continuation inside the caller. Match the ordinary and capped call
relocations, status handling, charge, resume label and optional FP gate.
The [assembler](../test/rust-regions/private-assembler.mjs) redirects
one ordinary call per selected caller. All public entries, capped
tail calls and other sites keep their original target. The private
body has no table slot, independently claimable label or separate
invalidation lifetime. Its diagnostic name identifies its module
and caller. Group CPU samples by compiled module and function index,
including the private body, before drawing conclusions about owners.

The [Rust verifier](region-lowering/src/private_return.rs) checks
the frame, sole dispatch label, masked unconditional LR return,
dirty stores, signed cycle check and miss protocol. Refuse saved-MSR
frames, conditional returns, unfamiliar early returns or branches
that escape their local control blocks. A helper halt must use the
canonical status 2 sequence. Status values from the pinned public
producer, including diagnostics, are nonnegative.

After the signed budget check, the [emitter](wasm-emitter/src/private_return.rs)
requires the actual PC to equal the continuation and the nesting depth
to be nonzero. That PC cannot hit the callee's sole entry. Return the
negated positive budget inside this private pair only. The caller
decrements depth exactly once, recovers the budget, restores status 3
and sets both local PCs. It publishes both PCs and downcount before
any continuation, FP gate or observer. Any nonnegative result enters
the original status handling. Mismatches, self returns, exhausted
budgets and faults retain the original behavior. The new instructions
cost up to 29 callee bytes, 51 caller bytes and one closing byte.

The Cargo `research` feature keeps the new code out of ordinary builds.
Simply adding unused Rust exports changed both workers' Wasm bytes.
After isolation, both default artifacts reproduced their previous
hashes. Continue to pin the archived five-pass worker independently
for the historical profiles.

## Verification

The [linked oracle](../test/rust-regions/private-return-oracle.mjs)
ran 576 comparisons across both FP flag modes with call statistics
on and off, before and after batch lowering. It compared original,
copy, budget and separately marked budget arms with Dolphin's
interpreter, checked chain and call counters, and exercised nested
calls, wrong and masked LRs, self returns, alternate entries, budget
limits, FP refusal, memory effects and precise faults in the callee
and continuation. There were 32 invalidation checks across those
arms. The marked arms counted 72 accepted and 48 ordinary decoder
entries. These are synthetic path counts.

The [depth fixture](../test/rust-regions/call-tier-fixture.mjs)
added 160 full-heap checks across two caller sizes at depths 0, 1,
63, 64 and 65 through both the dispatcher and fragment table.
Forty of those checks include the four live diagnostic counters.
At and above 64 the public tail
returns status 3 without executing the continuation. A private negative
result on this edge would fail the status and state assertions.

## Five-scene screen

The [replay](../test/rust-regions/private-return-replay.mjs) uses
the archived cumulative placements, sampled CPU from the unmarked
capture and independent transfer counters. These predate the FIFO
comparison. A site needs at least 100,000 direct resumes and at least
99% direct resumes per ordinary invocation. Subtract redispatches.
Exclude individual sites with unbalanced counters even when the
overall transfer snapshot passes the existing drift limit. This
excluded one local edge in B and five in E in the first set.

Require available source, a single-entry callee ending in plain
`blr`, a local continuation, a retained module and at most 256
analyzed operations within a 256-word window per function. A sampled
sibling can identify a retained module. Recover gaps only from the
matching verified checkpoint. Choose the sampled anchor with most
distinct source words and eight contiguous starting words before
reading the save. Require one exact anchor and check every sampled
word. B, C, D and E needed 7, 1, 3 and 22 gap words respectively.

Recompile each owner, compare every analyzer occurrence, run the
archived batch, resolve original module indices and verify linked
bytes and hints. The existing cross-link estimate-table comparison
checks both tables if their addresses move. Of 193 retained sites in
the first five captures, 97 failed the initial final-body scan. All
238 distinct participating bodies were verified. Each accepted site
was assembled separately with its peer in all three arms. The replay
neither installs nor executes the captured programs.

| Scene | Frequent | Retained | Assembled | Direct resumes at assembled sites | One per caller | Selected resumes | Selected owner CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 86 | 36 | 16 | 4,447,026 | 13 | 3,943,446 | 6.66% |
| B | 96 | 24 | 17 | 11,696,913 | 13 | 8,986,492 | 7.80% |
| C | 125 | 47 | 15 | 10,365,596 | 9 | 9,467,146 | 5.19% |
| D | 115 | 34 | 19 | 62,522,449 | 13 | 37,839,179 | 7.76% |
| E | 154 | 52 | 29 | 8,526,045 | 17 | 5,954,597 | 5.53% |
| D repeat | 114 | 38 | 22 | 63,106,194 | 14 | 38,041,772 | 7.70% |
| E repeat | 155 | 41 | 18 | 6,125,939 | 13 | 5,013,856 | 5.36% |

Choose the highest direct-resume count among accepted sites per
caller, breaking ties by ascending PC. Sum sampled CPU once per
distinct caller or callee, including all unrelated work in each
function. Unsampled owners contribute no samples. The median 6.655%
includes entire functions, and the counters come from another run.
Neither metric prices the removable instructions.

### Duplication cost

For each selection, sum the differences in independently assembled
two-owner Wasm modules, including metadata. Actual installed size,
retained machine code and browser compilation cost require full
modules. The compact subset drops selections whose copy alone adds
over 4,096 bytes, without substituting a different site for that caller.

| Scene | Copy bytes | Further budget bytes | Compact sites | Compact resumes | Compact total added bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 59,759 | 1,053 | 9 | 3,121,752 | 11,137 |
| B | 54,358 | 1,053 | 9 | 4,687,956 | 5,915 |
| C | 35,990 | 729 | 6 | 7,391,688 | 11,883 |
| D | 26,405 | 1,053 | 9 | 30,838,232 | 5,158 |
| E | 67,739 | 1,377 | 12 | 4,564,045 | 19,347 |
| D repeat | 23,221 | 1,134 | 11 | 31,164,940 | 6,327 |
| E repeat | 55,561 | 1,053 | 9 | 4,044,438 | 17,956 |

Across A through E the compact subset retained a median 78.1% of
selected resumes and removed a median 81.2% of added bytes. B kept
only 52.2% of resumes. Treat the cutoff as a screening choice.
D offers the clearest initial test. Its repeat also retains over
30 million resumes with under 7 KiB of additional isolated Wasm.

## Rechecking rewritten callers

The extended synthetic fixture exposed a false refusal. Rewriting
the dispatch head during the batch prevented recognition of the
final caller, even with an intact call and continuation. The new
path checks both the fused and individual passes against the original
claim and requires the exact result to agree with the retained final
body. It uses the [existing relocation proof](../test/rust-regions/transfer-probe.js)
to follow the original signed charge through one unambiguous hint.
Verify the entire exit, its relocations and delimiter, then recheck the
actual call, ordinary status path and forward resume in the final body.
The callee still requires a complete final-body proof.

The [independent link check](../test/rust-regions/private-return-link.mjs)
decodes direct call targets by label and ordinal. In copy mode only
one padded immediate may differ. In budget mode remove the insertions
at the verified positions and compare all remaining bytes and hint
locations with the copy. Preserve the public table, imports, exports,
function signatures, names, dispatcher, stubs, cap target and neighbors.
The check passed individually for all retained pairs. The original
screen and costs above remain reproducible with the final-body rule.

| Scene | Added sites | Verified total | Selected callers | Selected owner CPU | Compact sites | Compact resumes | Compact added bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 20 | 36 | 25 | 10.95% | 14 | 4,281,679 | 19,417 |
| B | 7 | 24 | 18 | 11.73% | 14 | 8,115,781 | 11,880 |
| C | 32 | 47 | 24 | 13.87% | 17 | 10,675,331 | 37,227 |
| D | 15 | 34 | 21 | 8.86% | 14 | 31,873,586 | 7,775 |
| E | 23 | 52 | 29 | 9.77% | 20 | 7,491,920 | 32,557 |
| D repeat | 16 | 38 | 23 | 8.95% | 16 | 32,199,514 | 8,944 |
| E repeat | 23 | 41 | 25 | 9.46% | 17 | 6,972,276 | 31,166 |

With this wider set, the 4 KiB rule kept a median 70.3% of direct
resumes while removing 80.6% of added bytes across A through E.
The CPU column covers all selected callers and callees before that
cutoff. Removing the leading caller from the compact selection leaves
7.90M and 8.25M direct resumes in D. The other four scenes retain
their full compact counts. All selections are offline and per site.

## Full scene D module

The [complete replay](../test/rust-regions/private-return-module.mjs)
reproduced both retained 86,688-byte modules exactly after rebasing.
It checked all 84 entry-to-owner mappings in the ten-function group
and verified each change twice with different heap bases. The leading
35-entry caller has two candidates above ten million direct resumes.
Test them independently, keeping the older
[indirect leaf shortcut](placed-calls.md#intervention) off throughout.
These are ordinary direct calls. Neither targets the one-word leaf.

| Target operations | Direct resumes | Repeat resumes | Copy module bytes | Budget module bytes | Public target CPU in two samples |
| ---: | ---: | ---: | ---: | ---: | --- |
| 3 | 23,975,845 | 23,953,119 | 87,067 | 87,148 | 0.006%, unsampled |
| 32 | 23,905,568 | 23,882,779 | 91,083 | 91,164 | 2.55%, 2.74% |

The short literal load accounts for about three quarters of the
compact resumes in D. The larger function misses the size cutoff.
Inlined work may be charged to a caller. Neither the sample nor
the invocation count alone decides which boundary costs more.

The same Chromium version compiled all five variants per capture
in isolated processes with eager optimization. Inspect each target
as a separate root. Both captures agreed on the following static
counts. The public target remains present in each private arm.

| Root | Original instruction bytes | Copy instruction bytes | Budget instruction bytes | Scheduled spills, copy → budget | Scheduled reloads, copy → budget |
| --- | ---: | ---: | ---: | --- | --- |
| Caller at either site | 74,760 | 74,760 | 75,720 | 210 → 210 | 1,430 → 1,440 |
| 3-operation callee | 320 | 320 | 376 | 6 → 6 | 7 → 7 |
| 32-operation callee | 27,280 | 27,280 | 27,888 | 93 → 93 | 605 → 611 |

In all five callers Chromium chose the capped tail to the short
public callee. It inlined neither ordinary call. When compiled as
a root the larger callee inlined the internal dispatcher in all
three arms. The caller grew by 29 allocated blocks and six conditional
branches with the budget edit. The move counts include cold blocks
and can change at final encoding. No runtime traffic was measured.

## Execution feedback

The [tier diagnostic](../test/rust-regions/call-tiers.mjs) repeats
the [call-order fixture](native-paths.md#does-the-order-effect-survive-execution-feedback)
with distinct ordinary and capped targets. Each shape has its own
original, copy and budget variant. Exercise each input depth 131,072
times in a fresh CPU-only browser, checking state, counters and the
actual tier trace. Only synthetic programs execute. The table uses
V8's reported TurboFan code size for the caller. This includes more
than the instruction bytes reported for the eager experiment above.

| Module entries | Call taken | Inlining after feedback | Original bytes | Copy bytes | Budget bytes |
| --- | --- | --- | ---: | ---: | ---: |
| 24 or 423 | Ordinary | Insufficient budget | 600 | 600 | 640 |
| 24 or 423 | Cap | Insufficient budget | 600 | 600 | 640 |
| 84 or 483 | Ordinary | Ordinary target | 7,032 | 7,032 | 7,608 |
| 84 or 483 | Cap | Public cap target | 6,960 | 6,960 | 7,008 |

For the larger synthetic caller, Chromium inlined the exercised
target in all three variants. Eager compilation without feedback
chose the cap alone with one neighbor and both arms with twenty.
The original and copy decisions and sizes agreed. The budget arm
grew in every shape. This provides no basis for claiming a speedup,
a slowdown or that gameplay executed the eager layout.

## Admission probe

The [scene D runner](../test/rust-regions/load-study.mjs) shares
capture, placement and playback checks with the grouped load experiment.
Use its separate `returns` mode on the frozen five-pass worker with FIFO
acceleration off. Both independent D captures passed offline preparation.
They selected the same direct call to the three-operation leaf in the
leading caller, with at least ten million direct resumes in each capture.
This is a test of one boundary. The two profiles need only agree on the
selection and generated modules. Their execution counts can differ.

The [adapter](../test/rust-regions/return-live.js) requires identical
SHA-256 digests of all five complete modules after heap rebasing.
The grouped C++ module has 88,915 bytes before the five passes.
The original, copy, budget and marked modules have 86,688, 87,067,
87,148 and 87,232 bytes. The copy costs 379 bytes, the new protocol
81 more and the markers another 84. The offline marked version uses
a fixed address for comparison only. The optimizer links the marked
version with its own allocated counters and checks all bytes against
a second local assembly at that address before handing it back.

The [source check](../test/rust-regions/return-source.js) copies each
selected packet before translation can reuse it. The optimizer also
checks the final result after continuation growth. Both owners must
retain their full source, entry claims and lowered bodies through
asynchronous assembly. The offline replay rejects a refused translation,
an added continuation, a reordered group, a changed lowered body,
a changed digest, a late translation change and the wrong linked output.
The runner checks installation against the fixed placement allowing
only 544 extra bytes. A new build or input requires a fresh recording.

An attempt starts after the caller's budget check, immediately before
the depth check. It ends at the capped public tail, the accepted private
budget decoder or the ordinary status decoder. The latter can still
lead to a continuation. Count each outcome once. A decoded budget alone
does not prove execution of the next guest instruction. Require stable,
balanced totals before and after the guest measurement and monotone
differences. Zero attempts invalidate a recording. Zero accepted returns
with positive attempts are valid evidence against expanding this pilot.

The marked run has no speed score. It cannot share a run with the
load, FIFO, register or sampling diagnostics. The first live D probe
counted 24,053,395 attempts. Of these, 24,048,069 reached the private
decoder (99.978%), 5,326 took the ordinary status path and none hit
the depth cap. These counts bracket the guest measurement, including
host bookkeeping on both sides.

## Matched gameplay design

The [timing runner](../test/rust-regions/return-orders.mjs) requires a
successful, separately recorded probe. It reuses the placement ledger,
native adapter and nested contrasts from the register-transfer study.
Freeze the input and roster, discard the probe clock, launch a new
process for each measurement and use the same linked analysis core in
all browser arms. The 1,440-field window has no markers, sampling or
browser compiler flags. The original five passes and FIFO helper are
different experiments. Keep FIFO off throughout.

| Arm | Region translation and placement | Extra bytes relative to its own reference |
| --- | --- | ---: |
| A | Grouped C++ | 0 |
| B | A plus the five Rust passes | 0 |
| C | B plus an ordinary private copy | 379 |
| D | C plus the guarded budget protocol | 460 |
| N | Native Dolphin | — |

The browser checks every selected module against its own committed
digest. A links the original claims and reproduces B on the selected
group separately for validation. Matching the placement receipts
requires the same source, module plan, queue and (in B–D) lowering
across the probe and both orders. Compare installation sizes to the
corresponding original groupings while reporting actual bytes and
preparation costs. Those costs include the analysis link and local
checks. Compiler setup before preparation has a separate timer.

Compute CPU milliseconds per guest second and divide by the fresh N
in the same order. Use B/A for the five passes, C/B for copying,
D/C for the protocol, D/B for net impact and D/A for the cumulative
change. Compute each percentage before averaging orders. These are
nested interventions and cannot estimate a factorial interaction.

## Result

The first hardware study completed after the interactive play window.
Both orders passed the identity, work, installation and playback
checks. Revalidating the saved rows reproduced the report byte for
byte. CPU values are thread milliseconds per guest second.

| Arm | A B N C D | D C N B A | Mean × native | Installed Wasm bytes | Preparation ms | Installation ms |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| A grouped C++ | 799.16 | 789.99 | 4.079 | 189,630,006 | 9,084 / 9,996 | 299 / 287 |
| B five passes | 762.15 | 767.96 | 3.928 | 184,704,011 | 15,846 / 15,896 | 251 / 234 |
| C private copy | 783.69 | 752.63 | 3.943 | 184,704,390 | 15,909 / 16,988 | 256 / 248 |
| D budget | 771.57 | 761.81 | 3.936 | 184,704,471 | 15,826 / 15,847 | 252 / 247 |
| N native | 196.27 | 193.35 | 1 | — | — | — |

| Thread CPU change | First | Reverse | Mean |
| --- | ---: | ---: | ---: |
| Five passes B/A | −4.63% | −2.79% | −3.71% |
| Copy C/B | +2.83% | −2.00% | +0.42% |
| Return protocol D/C | −1.55% | +1.22% | −0.16% |
| Net return path D/B | +1.24% | −0.80% | +0.22% |
| Cumulative D/A | −3.45% | −3.57% | −3.51% |

Each browser launch produced 1,440 fresh guest pictures and zero
uncovered scheduled audio during gameplay. Warmup still had 632–863 ms
uncovered. B and D had 12 / 9 and 11 / 4 GPU drops, respectively.
Field P99 was 19.46 / 19.47 ms in B and 19.66 / 19.24 ms in D.
Their runtime compilation totals were 35.51 / 34.32 ms and
33.41 / 34.51 ms. Renderer RSS ranged from 3,447 to 3,463 MiB across
all arms. These measurements cannot establish physical scanout or
speaker continuity.

## Decision

Retire this version from contention. The extra 460 bytes and the
decoder are active, but neither copying nor transferring the budget
gave a consistent benefit. The two trials cannot resolve smaller
effects or identify the cause of order variation. Do not expand
to the larger target, all 193 sites or the mounted player on this
evidence. The protocol leaves existing register stores intact.
Prioritize eliminating intermediate state writes and dispatch together.
This protocol contributes no established saving toward 3×. See the
[later five-scene result](native-paths.md#repeated-five-scene-comparison)
for the current engineering reference.

## Reproduce

Use the [native-path inputs](native-paths.md#reproduce), private
fixtures, frozen five-pass worker, linked analysis core and
[audited analysis player](gather-store.md#reproduction). The dash
in place of `"$INPUTS"` disables checkpoint recovery and reports
sites with incomplete source separately. Keep captures and saves local.

```sh
umask 077
npm run check:compiler
export DOLPHIN_REFERENCE_WORKER="$worker"
export DOLPHIN_PLACEMENT_WORKER="$worker"
oracle=test/rust-regions/analysis-oracle.mjs
node "$oracle" --private-return
node "$oracle" --call-tiers
node "$oracle" --call-tiers private-return
node "$oracle" --private-return-replay "$reference" "$cumulative" "$original" "$blockCounters" "$INPUTS"
for scene in D E; do
  node "$oracle" --private-return-replay "$reference" "$repeat" "$original" "$blockCounters" "$INPUTS" "$scene"
done
node "$oracle" --private-return-module "$reference" "$cumulative" "$original" \
  "$blockCounters" "$INPUTS" test-results/return-first
node "$oracle" --private-return-module "$reference" "$repeat" "$original" \
  "$blockCounters" "$INPUTS" test-results/return-repeat
```

The final module argument requests eager traces in a fresh private
directory. Omit it for verification without Chromium. The tier
commands use isolated Chromium with GPU and WebGL disabled.

Run the offline admission check with two distinct captures. Keep
the output directory for the recording private and use a fresh path.

```sh
runner=test/rust-regions/load-study.mjs
set -- "$reference" "$cumulative" "$repeat" "$original" "$blockCounters" "$INPUTS"
node "$runner" returns prepare "$@"
```

Only during a quiet GPU window, use the locked recording command.
The final check repeats preparation and validates the saved result
without starting a browser.

```sh
out=test-results/d-return-study-1
export DOLPHIN_LINUX_GPU=1
node "$runner" returns record "$out" "$@"
node "$runner" returns check "$out" "$@"
timing=test-results/d-return-timing-1
node "$runner" returns run "$out" "$timing" 0 "$@" >"$timing-summary.json"
node "$runner" returns score "$out" "$timing" 0 "$@" >"$timing-check.json"
cmp "$timing-summary.json" "$timing-check.json"
```

Rotation 0 uses A B N C D and D C N B A. Independent repeats in new
directories can use rotations 1 through 4. All five rotations together
balance positions and ordered neighbors. If an order stops midstream,
keep that ledger and restart the affected order from its first launch
with `returns recover PROBE NEW_DIRECTORY ROTATION INTERRUPTED_DIRECTORY`
and the same six input arguments. A different build needs a new probe.

For a completed study, `returns score` uses the measured build digest
from the fully validated ledger. It reruns both offline replays,
verifies the saved probe recipe byte for byte and recomputes the
original probe commitment and training digest. This permits an
independent score after harness edits. It never authorizes a new
launch or recovery against the old build. The D score reproduced
the original summary byte for byte after an unrelated runner change.
