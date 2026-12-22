# Moving the MEM1 sign bit into the heap constant

**December 22, 2026.** Keep this pass experimental. Replacing a
per-access XOR reduced optimized code size in all five isolated examples.
The incremental gameplay saving on top of SIMD was 0.37%, with slower
preparation in every pair. The unmodified C++ control and the ROMD
release player remain available without these edits.

## What changed

The [research lowering](region-lowering/src/bias.rs) recognizes the
pinned C++ word load and store guards. The original expression is
`((EA ^ 0x80000000) & 0xbfffffff) <=u 0x017ffffc`. The mask preserves
the sign bit. Flipping that bit on both sides and comparing signed
therefore gives `(EA & 0xbfffffff) <=s 0x817ffffc`. Addition of
`1 << 31` modulo 2³² flips the same bit. Add it to the relocated heap
constant in the successful arm to recover the original word address.
Both aliases and the final four valid bytes are covered. Helpers still
receive the original effective address.

The shorter predicate saves six bytes, exactly enough for the bias
expression after the heap immediate. The optional branch hint and
required padded heap relocation move six bytes earlier. Other offsets
and the body length stay fixed. The [host audit](../test/rust-regions/relocations.js)
checks relocation types and bytes independently. Installed module sizes
can still differ because the hint offsets have variable-length encodings.

The temporary in local 3 now has the opposite sign bit. Restrict edits
to the recognized top-level pattern and reject any unaccounted read
before a new definition. Check the fast and slow arms, alternate entries,
fallthrough and loop backedges. Preserve the direct paired-single
fragment in full, including its original fallback. Run the guard pass
before any [SIMD word reversals](endian.md).

For each floating-point flag mode, the [interpreter comparison](../test/rust-regions/bias-oracle.mjs)
covered 30 cases and 234 comparisons, including 58 with both edits,
102 guard visits and 28 helper calls. Tests exercise original and
batch-optimized fragments, cached and uncached accesses, overlapping
memory, alignment and range boundaries, a fault between accesses,
budget exits and alternate entry. Retain the separate
[uncached misaligned store discrepancy](endian.md#correctness) in the
reversal suite. These checks do not resolve that C++ behavior.

## Machine code

The [compile-only diagnostic](../test/desktop/machine/bias-code.mjs)
selects the highest CPU-ranked eligible retained function per scene
outside the direct owner. It reconstructs heap locations at decoded
guards in the historical five-pass modules. The linked bytes cannot
attest the original relocation types. Never execute these reconstructions.
The table shows whole functions before and after, using isolated
TurboFan with inlining disabled on V8 14.5.201.2.

| Scene | CPU rank | Edits | Instruction bytes | X64Xor32 | Spills / reloads |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 2 | 11 | 23,816 → 23,768 | 32 → 21 | 117 / 517 → 118 / 517 |
| B | 4 | 27 | 41,920 → 40,936 | 48 → 23 | 142 / 627 → 143 / 630 |
| C | 2 | 24 | 6,872 → 6,760 | 22 → 0 | 66 / 179 → 71 / 183 |
| D | 1 | 60 | 18,568 → 18,264 | 58 → 8 | 108 / 411 → 114 / 417 |
| E | 1 | 6 | 1,784 → 1,744 | 6 → 0 | 36 / 52 → 39 / 55 |

The recognizable unsigned limits became signed in 11, 27, 24, 56
and 6 comparisons respectively. All five functions acquired more
spills. Counts include unrelated XORs and cold branches. Neither the
counts nor the size changes identify which instructions executed in
the ordinary browser.

## Gameplay experiment

A uses weighted placement, the five-pass pipeline, the integer FIFO
helper and the direct public paired-single callee. B adds the signed
guard. C adds both reversal templates to A. D applies both changes.
N is native JIT64. This measures changes to existing Wasm in the
cumulative configuration. It cannot estimate the independent effect
of direct Rust translation.

Each campaign first ran P and H diagnostics on all five scenes. H
counts visits to the first changed site of each class per eligible
body. A guard visit includes slow accesses. This establishes execution
without measuring all access attempts or successful RAM hits.
Site and owner totals matched in the second campaign. The guard
counts differed by less than 0.06% per scene.

| Scene | Guard sites | Owners | First-site visits in first H run |
| --- | ---: | ---: | ---: |
| A | 86,919 | 9,948 | 69.87 M |
| B | 139,844 | 15,304 | 87.00 M |
| C | 80,467 | 7,622 | 72.80 M |
| D | 110,003 | 12,857 | 253.38 M |
| E | 85,865 | 10,102 | 333.13 M |

Two balanced rotations, each with its reverse, yielded four distinct
launch orders per scene. The 120 accepted launches comprise 20 probes,
80 uninstrumented browser runs and 20 native runs. Each timed run
covered 1,440 guest fields, about 24 guest seconds. Compute ratios
of emulation-thread CPU per guest second within each order, average
the four observations per scene and take the median of five scenes.
Negative changes favor the numerator. The last column gives the
range of control CPU divided by its mean.

| Scene | A / N | B / N | C / N | D / N | B vs A | D vs C | C vs A | D vs A | A spread |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 3.876× | 3.902× | 3.858× | 3.830× | +0.67% | −0.73% | −0.44% | −1.18% | 2.25% |
| B | 3.199× | 3.182× | 3.148× | 3.136× | −0.52% | −0.37% | −1.59% | −1.96% | 1.69% |
| C | 2.839× | 2.824× | 2.797× | 2.767× | −0.53% | −1.08% | −1.48% | −2.55% | 0.76% |
| D | 3.814× | 3.795× | 3.761× | 3.750× | −0.50% | −0.26% | −1.40% | −1.67% | 0.90% |
| E | 4.301× | 4.247× | 4.253× | 4.276× | −1.23% | +0.53% | −1.09% | −0.58% | 1.69% |
| Median | 3.814× | 3.795× | 3.761× | 3.750× | −0.52% | −0.37% | −1.40% | −1.67% | |

B beat A in 14 of 20 pairs. D beat C in 12. C beat A in 15 and D
beat A in 18. The median interaction, (D/C)/(B/A) − 1, was +0.15%.
The D vs C saving fell from 1.26% in the first campaign to 0.20% in
the second. Scene E reversed direction when SIMD was active despite
the highest probe count. The small incremental effect is difficult
to distinguish from ordinary run variation. Avoid comparing ratios
against a different day's control to infer a regression.

### Costs and playback

These are paired differences aggregated like the CPU changes. Times
are milliseconds. Code is installed Wasm, excluding host machine code.
Renderer RSS is sampled.

| Pair | Preparation | Slower starts / 20 | Install | Code bytes | Runtime compile | RSS MiB | Field P99 | Longest field | Uncovered warmup audio |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| B − A | +460 | 16 | +5.14 | −810 | +0.47 | −4.24 | +0.190 | −0.006 | +0.98 |
| D − C | +877 | 20 | +4.92 | −407 | +0.77 | +5.58 | +0.071 | +0.589 | −3.76 |
| C − A | +411 | 17 | −1.48 | −1,496,467 | −0.09 | −22.75 | +0.009 | −0.228 | −6.33 |
| D − A | +1,287 | 20 | −4.25 | −1,496,848 | +0.66 | −10.62 | +0.035 | +0.616 | −9.11 |

Every browser run achieved at least 99.95% of real time. Fresh guest
pictures matched within every order, totaling 23,040 per arm. A
through D had 27, 31, 34 and 34 intervals over 33.367 ms, 186, 196,
173 and 159 reported drops, and longest fields of 42.59, 42.92, 42.79
and 46.60 ms. The last occurred in scene E, where C peaked at 41.53 ms.
All scored gameplay windows had full scheduled Web Audio coverage.
Startup remained separate. These short runs cannot establish speaker
output, physical presentation or sustained quality in the ROMD player.

Native produced profiles in scenes E and B but failed to exit before
the timeout on two attempts. The cause remains unknown. Reject both
profiles. Preserve the interrupted logs, copy only verified probes and
complete orders (40 and 30 records respectively) and repeat the entire
incomplete order in a new ledger. This also excluded one browser row
in E and three in B. The timeout stayed fixed. Independent score
replays reproduced both accepted reports and their combination exactly.

The observer covered both interruptions. Residual CPU on the benchmark
cores was 3.43–3.52%, with 0.05–0.06% activity on their SMT siblings,
697 active accounting overruns and 52 process changes. Sampling cannot
rule out brief interference or thermal effects.

**Decision.** Keep both passes outside the release. Even D needs
20.0% less CPU to reach 3× and 46.7% less to reach 2×. The startup
penalty and weak marginal result argue against a separate guard pass.
Next, investigate [retaining scalar factors](native-paths.md#locally-defined-factors)
across memory and floating-point operations in the direct compiler.

## Reproduce

Use the [linked analysis core](word-spans.md#reproduce), the
[public callee inputs](native-paths.md#reproduce) and a private output
directory per run. Both frozen worker variables point to the same
audited binary. Verify SHA-256 before starting.

| Worker | SHA-256 |
| --- | --- |
| Placement and reference | `5ded86e9d28b17bcd49999ac065eb1691a402315aa8b9039a0118acdb08551c6` |
| Research | `bc71df5e8e3d498159fa2f435fcf477e97be9db5c052f496c528a289f1e484f4` |

Keep all inputs, logs and profiles private. Reserve the benchmark
cores and GPU throughout timing. On the original host, observe each
running study from another terminal with
`taskset -c 0 node test/qualification/hardware/workload.mjs "$pid" 8-11`.

```sh
umask 077
unset DOLPHIN_PLACEMENT_WORKER DOLPHIN_REFERENCE_WORKER
npm run check:compiler
node test/compiler-oracle.mjs
DOLPHIN_BIAS=1 DOLPHIN_ENDIAN=1 DOLPHIN_LANES=1 DOLPHIN_GATHER_STORE=1 \
  DOLPHIN_CYCLE=1 DOLPHIN_DEFERRED_CR=1 node test/rust-regions/analysis-oracle.mjs
DOLPHIN_MACHINE_CHROME=1 npm test
export DOLPHIN_PLACEMENT_WORKER="$worker" DOLPHIN_REFERENCE_WORKER="$worker" DOLPHIN_LINUX_GPU=1
DOLPHIN_BIAS=1 node test/rust-regions/analysis-oracle.mjs --bias
node test/desktop/machine/bias-code.mjs "$reference" "$cumulative" "$newCodeDirectory"
runner=test/rust-regions/gather-study.mjs
node "$runner" bias run "$out1" "$reference" "$cumulative" "$INPUTS" DBCEA >"$out1-report.json"
node "$runner" bias run "$out2" "$reference" "$cumulative" "$INPUTS" all >"$out2-report.json"
for out in "$out1" "$out2"; do
  node "$runner" bias check "$out" "$reference" "$cumulative" >"$out-check.json"
  cmp "$out-report.json" "$out-check.json"
done
node "$runner" bias repeat "$out1" "$out2" "$reference" "$cumulative"
```

For an interruption use `node "$runner" bias recover "$fresh" "$reference" "$cumulative" "$INPUTS" "$selection" "$interrupted"`
with the original scene order. Check and score the recovered ledger.
