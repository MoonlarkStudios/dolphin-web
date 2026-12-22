# Separating the direct function from its fallback

The [combined paired-single body](paired-body.md) made it possible
to compile a complete 51-operation path directly from PowerPC. The
isolated Chromium compiler produced a much larger instruction listing
for D than for A. The new `pairedSplit` experiment gives Rust control of
the public function and places the original dispatcher and fallback in
a separate private function in the same Wasm module.

The [controlled follow-up](fallback-study.md) rejoins the same
translation and compares both structures with fresh C++ controls.
The independent performance benefit of splitting did not hold across
scenes. The [gameplay compilation traces](fallback-study.md#compilation-during-gameplay)
also produced much smaller combined code than the isolated listings.

## Why split the function

In D, compiling the combined body twice with default inlining produced
228,672 instruction bytes each time. The allocated x64 listing contained
comparisons for all 2,250 entries of the module's dispatcher. The
combined body's only local tail target was that dispatcher, with 67,686
Wasm bytes. Turning off Wasm inlining removed the expansion and reduced
the instruction size to 55,816 bytes, the same size as in A.

This points to the dispatcher being inlined during isolated compilation.
The [browser diagnostic](machine-code.md#what-the-instruction-listings-show)
forces TurboFan and records the selected instructions after register
allocation. It cannot identify the exact tier or machine bytes in use
during a gameplay sample. The earlier D slowdown could have other causes.

## Ownership and exit rules

The [Rust emitter](wasm-emitter/src/paired_split.rs) shares the
[direct path](paired-body.md#entry-and-memory) and arithmetic helpers
with the combined experiment. It owns the frame, mode and range checks,
register lifetimes, cycle accounting and exits. The
[shell validator](region-lowering/src/paired.rs) checks the pinned
return sequence, including the nested call depth location. The
[diagnostic assembler](../test/rust-regions/private-assembler.mjs)
appends private functions after the public ones, reuses the helper
imports and relocates the direct tail transfer. No extra guest entry,
export or function table slot is registered.

- A failed entry check transfers control before guest effects. The
  original function retains the special interpreter path for potentially
  unsafe cache-inhibited writes.
- Once memory effects begin, unsafe arithmetic uses a helper in place.
  Replaying earlier stores would be incorrect.
- A completed return publishes dirty registers, PC, NPC and downcount.
  Exhaustion takes priority. A self-return repeats the checks with the
  new state. A return to a nested caller reports status 3.
- At depth zero a completed return to another address delegates with
  the new PC. It misses the original function's sole entry and uses
  Dolphin's normal dispatch tail. The private function can therefore
  run after a successful direct completion.

The [linked interpreter checks](../test/rust-regions/paired-oracle.mjs)
exercise 96 scenarios per flag mode. With FPRF off they compare
both direct variants, with and without counters, and eight additional
return and budget scenarios including calls from an assembled C++
caller. With FPRF on both variants refuse replacement. The
[three C++ cache-inhibited store discrepancies](paired-body.md#interpreter-checks)
remain visible in both modes.

## Optimized instruction listings

The same ordered guest words matched JIT64 and the original browser
body in each scene. These are static counts including all exits. The
native row uses actual near code and excludes 88 bytes of far code.
Browser call counts cover indirect call sites. The native count covers
all calls. A GQR0 test in native code is compared with reads of the
corresponding displacement in the browser.

| Function | Wasm bytes | x64 instruction bytes | GQR0 | Packed FMA | Calls |
| --- | ---: | ---: | ---: | ---: | ---: |
| Native near code | | 1,220 | 1 | 15 | 0 |
| C++ browser control | 23,971 | 33,612 | 19 | 15 | 53 |
| Rust public | 9,997 | 16,420 | 1 | 30 | 21 |
| Private fallback | 26,594 | 40,072 | 20 | 15 | 103 |

The two new functions had the same sizes in A and D. Disabling
inlining in D produced the same sizes again. Together the functions
contain 36,591 Wasm bytes, 367 more than the previous combined body.
The two instruction sizes sum to 56,492 bytes. The split reduced the
size of the public function while increasing total code relative to
the combined body with inlining off.

One GQR0 read is enough for the public function. It still has 21 sites
for arithmetic helpers and an extra 15 packed operations for the
[rounding residual](paired-body.md#arithmetic-and-exits). The static
number of sites does not tell us how often they execute.

## Matched gameplay

The [gameplay runner](../test/rust-regions/gameplay.mjs) completed all
35 launches. Each scene had one unscored counter launch and two
opposite-order comparisons with fresh native, C++ and Rust processes.
The CPU columns are emulation-thread milliseconds per guest second in
each order. The multiples average the two within-order ratios per scene.

| Scene | Native | C++ | Rust | C++ / native | Rust / native | Paired CPU change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| D | 196.36 / 194.73 | 854.93 / 858.13 | 844.78 / 835.47 | 4.380× | 4.296× | −1.19% / −2.64% |
| A | 122.17 / 120.93 | 512.38 / 519.56 | 497.62 / 512.78 | 4.245× | 4.157× | −2.88% / −1.30% |
| B | 117.97 / 118.00 | 406.94 / 422.46 | 397.82 / 401.64 | 3.515× | 3.388× | −2.24% / −4.93% |
| E | 124.03 / 122.47 | 606.71 / 608.44 | 600.77 / 602.17 | 4.930× | 4.880× | −0.98% / −1.03% |
| C | 97.97 / 98.42 | 306.92 / 306.51 | 301.40 / 301.10 | 3.123× | 3.068× | −1.80% / −1.77% |
| **Median** | | | | **4.245×** | **4.157×** | |

The median of all ten paired CPU changes was **−1.782%**. Rust used
less CPU in every pair. C++ varied between orders by as much as 3.81%
in B. Two orders demonstrate consistent direction in this experiment
but offer little precision about the effect size. The earlier combined
experiment had its own controls. Its 4.148× result cannot establish
whether the split itself made playback faster. A direct comparison of
the two variants would be needed.

Reaching 3× from 4.157× requires 27.8% less thread CPU. Reaching 2×
requires 51.9% less. The [multi-entry study](multi-entry.md) investigates
a broader group of functions. The original C++ path remains the control.

### Separate execution and CPU profiles

| Scene | Functions replaced | Fast completions | Exceptional completions | Original entries | Fast in 51-op body |
| --- | ---: | ---: | ---: | ---: | ---: |
| D | 2 | 417,409 | 2,405 | 0 | 388,329 |
| A | 8 | 10,045,338 | 0 | 0 | 4,745,590 |
| B | 4 | 2,884,356 | 0 | 2,253,221 | 2,867,347 |
| E | 2 | 3,998,410 | 0 | 0 | 2,251,682 |
| C | 5 | 2,007,982 | 0 | 1,751,276 | 1,765,750 |

Each scene had one accepted 51-operation function. That function
accounted for all exceptional completions in D. All original-body
entries were in other functions. No instrumented function recorded an
interpreted entry. As with the [combined experiment](paired-body.md#five-scene-execution-probes),
these counts cover more than the timed window.

Four additional CPU sampling launches captured the installed modules
for A and D. The [machine comparison](../test/desktop/machine/direct-code.mjs)
verified the original source, plans, installed sizes and normalized
Rust digest against both timing orders. Values below are estimated
milliseconds per guest second in these separate launches.

| Scene | C++ function | Rust public function | C++ thread | Rust thread |
| --- | ---: | ---: | ---: | ---: |
| D | 1.82 | 0.93 | 850.63 | 849.74 |
| A | 21.04 | 12.39 | 514.91 | 507.42 |

The named public sample excludes the private function. Both named
samples exclude separately called helpers. Subtracting the two function
estimates would overstate the known saving. Whole-thread timings
include that work.

### Playback and preparation

Median preparation increased 302.5 ms and installed size increased
22,572 bytes. Rust maintained at least 99.96% of paced speed, and
fresh-picture counts matched in every pair. The median field p99
change was −0.01 ms. It rose in both orders in B and D, with the
largest increase of 1.96 ms in B. The median slow-field change was
zero. Dropped presentations changed by −2 to +4, with a median of
−0.5. These comparisons do not prove pixel equality.

All 20 timed browser windows recorded zero uncovered gameplay audio.
Warmup is separate and its median change was −28.08 ms. The
[earlier gap in E](live-regions.md#separate-audio-observation) did
not recur, even though E had a 44.62 ms field in the second Rust run.
A field maximum alone cannot identify an audio scheduling problem.

## Reproduce locally

Use the [same prerequisites](paired-body.md#reproduce-locally), including
the native machine profile directory in `$n`. Use a fresh output directory
and profile name. The private outputs contain guest code. Keep all
captures local and preserve the same build through the comparison.

```sh
umask 077
npm run test:compiler-analysis
npm run test:compiler-oracle
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_LINUX_GPU=1
out=test-results/split-run
node test/rust-regions/gameplay.mjs run "$out" "$INPUTS" 8-11 pairedSplit
node test/rust-regions/gameplay.mjs check "$out"
node test/rust-regions/gameplay.mjs score "$out"
profiles=split-profiles
for pair in D-split D-browser A-browser A-split
do
  node test/desktop/machine/record.mjs "${pair#*-}" "$profiles" "$INPUTS" 8-11 "${pair%-*}" || exit 1
done
p=test-results/$profiles
for scene in D A
do
  node test/desktop/machine/direct-code.mjs "$n" "$p" "$p" "$out" "$scene" "$p/$scene-default"
done
node test/desktop/machine/direct-code.mjs "$n" "$p" "$p" "$out" D "$p/D-no-inline" --no-inline
```
