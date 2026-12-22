# Word reversals after direct compilation

PowerPC stores words in big-endian order. Wasm loads them in
little-endian order. The [earlier load study](live-regions.md)
showed a small CPU improvement with a scene regression and substantial
preparation cost. The question here is whether a mask shared by several
reversals helps after the other compiler work. Rewriting a scalar
expression is independent of adding PowerPC operations to the direct
compiler. Keep the release package and the original C++ control intact.

## Treatments

Every browser arm uses the same frozen placement plan, five-pass
worker, public paired-single body and guarded FIFO helper. The terminal
pass skips the entire fragment owning the paired entry, including any
alternate entries and the original fallback.

The frozen placement worker and the experimental region worker have
the following SHA-256 digests in both campaigns.

| Input | Digest |
| --- | --- |
| `DOLPHIN_PLACEMENT_WORKER` | `5ded86e9d28b17bcd49999ac065eb1691a402315aa8b9039a0118acdb08551c6` |
| Research `region_worker.wasm` | `c76ee0f042ba181999435141a2eda5ffba10874e075559348dd891fa47823253` |

Rebuilding the ordinary worker from the research checkout changed
its binary by 152 additional bytes despite unchanged exports. The
shared code changed, so a rebuild cannot substitute for the frozen
placement input. ROMD ships a separate worker from Dolphin Web
`4.2.3-20`. None of these experimental binaries enter that package.

| Arm | Complete word load and reversal | Other reversals from local 2 |
| --- | --- | --- |
| A | Scalar | Scalar |
| B | SIMD | Scalar |
| C | Scalar | SIMD |
| D | SIMD | SIMD |

A complete load consumes exactly four bytes with the same alignment
and offset. It still writes the raw word to local 2. The second class
only replaces the scalar rotate, mask and combine expression. It can
occur on a store or after a load with a different offset. The decoder
excludes the suffix of any complete load, even in C. Bytes in an
immediate cannot claim the next instruction. Both replacements use
a relaxed swizzle whose indices are always in 0 through 3.

One mask per activation costs ten bytes including new locals. The
replacements save seven and eleven bytes respectively. Require at
least two selected sites per body. D can therefore include mixed
bodies absent from B and C. A difference of differences includes this
selection effect. It cannot distinguish register allocation, code
layout or the cost of a single CPU instruction.

P and H run before scoring and count the direct hot, cold, interpreted
and fallback paths. H also counts the first changed site of each class
in each selected body. Those visits establish execution, with no
extrapolation to total operations or CPU cost. The four timed treatments
reject all counters. Checks bind the original translation and batch,
direct compiler input and output, helper roster, entry ownership,
body and hint offsets, final byte counts and adapter identity.
The score includes full preparation time. The per-row `endian.setupMs`
only covers the last lowering and audit inside the group loop.

## Correctness

With each floating-point flag setting, 34 synthetic cases exercised
336 comparisons, including 120 marked helper calls. Each treatment
ran on original and batch-optimized bodies. Cases include partial
overlap, memory aliases, width and range boundaries, fallback,
budget exits, alternate entries, double loads and stores and precise
alignment exceptions. One deliberate misaligned cache-inhibited write
reproduced the [C++ discrepancy](paired-body.md#interpreter-checks)
in each setting. The test asserts the different byte patterns explicitly
and compares all of MEM1. The new variants inherit that behavior. They
cannot establish interpreter equivalence for this case.

## Matched results, December 22

Two campaigns passed independent replay with the same build, recipes,
adapter and inputs. Each used ten counted diagnostics and 50 scored
launches. All 20 orders included native Dolphin and four uninstrumented
browser launches. Each scored run covered 1,440 fields, about 24 guest
seconds. Both kinds of vector site and the direct callee executed in
each scene's H probe in both campaigns.

Average the four within-order comparisons for each scene before taking
the median across scenes. Lower CPU is better. Native multiples divide
emulation-thread CPU per guest second by the same order's native value.
Each percentage compares the named treatment against A.

| Scene | A / native | D / native | B loads | C other | D both | D faster | D preparation change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 3.925× | 3.866× | −1.10% | +0.16% | −1.49% | 4/4 | +753 ms |
| B | 3.208× | 3.159× | −1.70% | −0.88% | −1.50% | 3/4 | +1,025 ms |
| C | 2.804× | 2.761× | −1.08% | −0.41% | −1.54% | 4/4 | +477 ms |
| D | 3.772× | 3.714× | −0.22% | −0.17% | −1.54% | 3/4 | +981 ms |
| E | 4.321× | 4.277× | −0.44% | +0.06% | −1.01% | 4/4 | +502 ms |
| Median | 3.772× | 3.714× | −1.08% | −0.17% | −1.50% | 18/20 total | +753 ms |

The separate campaign medians for D against A were −2.15% and −0.93%.
B won 16 of 20 comparisons against A. C won 10. D beat B in 14
comparisons with a median saving of 0.46% and beat C in 18 with a
median saving of 1.13%. The median interaction was −0.54%. The two
regressions for D against A were +0.89% in scene D and +2.73% in B.
The spread of control CPU within each scene ranged from 1.29% to
4.04% of its mean. Four orders on one machine cannot establish the
benefit for a new game or browser.

Compared with A, D reduced installed Wasm by a median 1,496,467 bytes,
renderer RSS by 24.46 MiB and installation time by 3.92 ms. The median
change in measured runtime compilation was −0.57 ms. Preparation was
slower in 18 of 20 pairs. The median additional time measured inside
the final pass was 799 ms. Differences in the other stages mean this
can exceed the net increase. The second traversal, worker transfer and
host audit are part of that cost. An integrated pass has not been
timed. RSS is a sample and installed Wasm size excludes host machine
code.

Fresh guest picture counts matched. Every browser arm exceeded 99.96%
of real time. D reduced field P99 by a median 0.16 ms, but the count
of intervals over 33.367 ms rose from 25 to 35. Two cases deserve
separate follow-up.

* Scene C had one slow field in A, three in B, five in C and six in D.
  D's slow intervals totaled 244.4 ms with only 1.7 ms of recorded GPU
  wait and no sleep. The maximum reached 45.7 ms. The mean paired
  increase in the longest field per run was 7.13 ms. In the second order
  of the first campaign C and D had 0.36 and 1.74 ms of uncovered
  scheduled gameplay audio. Neither gap recurred. All other scored
  gameplay windows had full scheduled coverage. Startup audio still
  had substantial uncovered time. No speaker measurement was made.
* In scene E the browser's drop counter totaled 39, 53, 55 and 52
  respectively. D exceeded A in three of four orders. Both had 2,880
  fresh guest pictures across the four launches. Submitted frames
  and physical display continuity are distinct from guest output.
  The counter alone cannot establish a visible hitch.

The observer recorded 2,604 and 3,308 active intervals, respectively,
with residual CPU of 3.76% and 3.65% and SMT sibling activity of about
0.04%. Active accounting overruns numbered 230 and 307. Process churn
was 21 and 7. The second observer also covered the initial probes.
These samples cannot rule out brief interference or thermal effects.

**Decision.** Retain D as an experimental comparison only. Keep the
release worker and baseline unchanged. The combined result needs 19.2%
less thread CPU to reach 3× and 46.1% less to reach 2×. Before considering
integration, investigate scene C's long non-wait intervals and scene E's
presentation drops in the real player. If those checks pass, measure a
single traversal with the five-pass compiler, preserving its full audit.
The direct compiler should next target CPU-heavy paths where shared
guards or retained register state eliminate work across a boundary.

## Reproduce

Use the [public callee prerequisites](native-paths.md#reproduce)
and the audited placement worker matching the reference. Keep all
generated data private. Run only on an idle machine with exclusive
access to the benchmark cores and graphics device.

```sh
umask 077
npm run check:compiler
node test/compiler-oracle.mjs
DOLPHIN_ENDIAN=1 DOLPHIN_CYCLE=1 DOLPHIN_GATHER_STORE=1 DOLPHIN_DEFERRED_CR=1 \
  node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_PLACEMENT_WORKER="$worker" DOLPHIN_LINUX_GPU=1
runner=test/rust-regions/gather-study.mjs
node "$runner" endian probe "$out" "$reference" "$cumulative" "$INPUTS" DBCEA >"$out-probe.json"
node "$runner" endian run "$out" "$reference" "$cumulative" "$INPUTS" DBCEA >"$out-summary.json"
node "$runner" endian check "$out" "$reference" "$cumulative" >"$out-check.json"
cmp "$out-summary.json" "$out-check.json"
```

The first run used separate probe and timing commands. The second
used `run` with `all`, which records its own probes before any timing.
The schedule balances all five treatments including native in opposite
orders for each scene. Retain interrupted ledgers. The `recover` command
takes a new directory, the original inputs and scene order and the
interrupted directory as its last argument. Only complete timing orders
carry over. Use a fresh directory and `all` for the complementary
rotation, then `endian repeat FIRST SECOND REFERENCE CAPTURES` to
check the four distinct orders per scene.
