# Which blocks run in memory-heavy functions?

The [CPU sample](machine-code.md#matching-the-five-scenes) put a median
52.04% of browser emulation-thread CPU in multi-entry functions with
at least one displacement memory instruction. The experiment below
asks which of their blocks were reached. A function can dispatch to
one of many blocks, and a block can exit before a memory access.

## Recovering analyzer boundaries

The original sampled functions retain the entry list and the flat
sequence of every analyzed PC and word. The pinned analyzer disables
branch following and has no reordering options. In this configuration,
a break in consecutive PCs must start a block. Its unique entry fixes
how many blocks precede it. Within a contiguous run each intermediate
entry has one possible position. The
[reconstruction](../test/desktop/machine/multi-entry.mjs) checks that
the cuts use every entry in order, that no interior branch remains and
that repeated guest words agree.

This recovered all 5,231 sampled, verified multi-entry memory functions.
Of these, 3,525 had overlapping source occurrences. The screen preserves
overlap. Flattening by unique PC would lose part of a block.

Each column sums whole-function CPU once per matching function, divided
by total sampled thread CPU including helpers and unidentified work.
The columns overlap. The threshold of four accesses within one block
screens out short sequences. These structural tests give no guarantee
about memory safety or support in the compiler.

| Scene | Four word accesses | Same base in a row | Scalar single | Paired single |
| --- | ---: | ---: | ---: | ---: |
| D | 30.80% | 14.91% | 11.72% | 2.52% |
| A | 32.13% | 2.34% | 23.64% | 9.83% |
| B | 30.68% | 10.34% | 19.48% | 0.18% |
| E | 19.06% | 2.00% | 9.53% | 1.67% |
| C | 30.85% | 9.86% | 12.78% | 0.04% |
| **Median** | **30.80%** | **9.86%** | **12.78%** | **1.67%** |

- **Word accesses** count `lwz` and `stw`. The narrower column requires
  consecutive accesses through the same nonzero base. A load overwriting
  that base interrupts the run.
- **Scalar single** requires four `lfs` or `stfs` instructions and an
  operation with primary opcode 59.
- **Paired single** requires four non-updating two-lane GQR0 accesses
  and a paired multiply or multiply-add. The actual GQR0 value and
  floating-point configuration still need runtime checks.

## Independent block counters

The [Rust scanner](region-lowering/src/multi_entry.rs) recognizes the
original dispatch head, direct transfers and exit sequence. The
[diagnostic](../test/rust-regions/multi-probe.js) inserts counters at
function activation and each block start, including starts reached from
inside the same function. A dispatch miss counts arrival at the shared
miss handler. Explicit returns include entry refusals, helper stops and
propagated return statuses. These two counters exclude some exits, such
as a direct tail transfer or budget stop. They do not form a balance
equation. Counter snapshots are sequential and the diagnostic window
can include warmup.

The [reconciliation](../test/desktop/machine/active-blocks.mjs) requires
the same replay, CPU topology, browser, compiler, plan, function names,
entries and ordered source words as the independent original sample.
It also checks every reconstructed cut against block lengths copied
directly from the new analyzer packet. Functions without a probe remain
separate from functions with zero hits. Only the original sample
supplies CPU weights. The instrumented launch never contributes to the
performance score.

### Results

The first D probe failed the installation check and was discarded.
The [counter emitter](../test/gpr-traffic/emit.js) now uses its compact
frame for this probe. One local holds the base of each function's
counters. With the original 192 MiB queue limit, the fresh D launch
installed 173 of 173 modules using 197,665,197 bytes. All five fresh
launches passed the installation and replay checks.

| Scene | Marked functions | Block sites | Sites reached | Activations | Block starts | Dispatch misses | Explicit returns |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D | 11,166 | 160,627 | 18,517 | 430,775,930 | 1,834,695,679 | 292,395,262 | 137,416,451 |
| A | 10,154 | 124,813 | 17,956 | 111,842,913 | 575,893,667 | 102,894,136 | 8,401,819 |
| B | 15,918 | 187,183 | 19,249 | 103,028,857 | 683,207,393 | 94,355,725 | 8,322,693 |
| E | 10,576 | 138,776 | 18,935 | 376,010,703 | 1,349,867,691 | 363,000,252 | 11,876,308 |
| C | 8,082 | 88,225 | 12,703 | 89,544,763 | 885,481,991 | 85,615,165 | 3,397,776 |

Of 699,624 marked block sites, 87,360 were reached. These counts include
functions without a CPU sample. Of 5,231 sampled multi-entry memory
functions, 5,228 had a matching counter record. Two in A and one in E
exceeded the 256 KiB scanner limit. They accounted for 0.295% and
1.015% of their scenes' thread CPU, respectively.

For a given screen, **only** means every block reached in that function
was a match. **Mixed** means both matching and other blocks ran.
**None** means no matching block ran, including functions with no block
visits. **Unmarked** means the counter record was missing. **Reached**
combines only and mixed within each scene before computing the median.

| Scene, four word accesses | Only | Mixed | None | Unmarked | Reached |
| --- | ---: | ---: | ---: | ---: | ---: |
| D | 0.287% | 29.287% | 1.227% | 0% | 29.574% |
| A | 0.700% | 30.001% | 1.286% | 0.139% | 30.701% |
| B | 0.170% | 28.575% | 1.940% | 0% | 28.745% |
| E | 0.207% | 16.331% | 1.506% | 1.015% | 16.539% |
| C | 0.466% | 28.235% | 2.154% | 0% | 28.701% |

| Median across scenes | Only | Mixed | None | Unmarked | Reached |
| --- | ---: | ---: | ---: | ---: | ---: |
| Four word accesses | 0.287% | 28.575% | 1.506% | 0% | 28.745% |
| Same base in a row | 0% | 9.052% | 0.342% | 0% | 9.077% |
| Scalar single | 0.102% | 10.512% | 1.088% | 0% | 11.601% |
| Paired single | 0% | 1.670% | 0% | 0% | 1.670% |

Each column has its own median. The medians need not add up. Even
a function in the only column can spend CPU on dispatch, arithmetic,
state management and exits. A block start does not prove that a later
memory access completed.

## Decision

A median 28.745% of thread CPU fell in functions which reached a block
with at least four word accesses. Almost all that weight came from
functions that reached other blocks too. Treating it as the cost of
word accesses would make the opportunity look misleadingly close to
the [27.8% reduction needed for 3×](paired-split.md#matched-gameplay).
The 88.1–98.3% [register result](gameplay.md#results) also has a specific
denominator, matching reloads on successful conditional fallthroughs.

The [exact native comparison](word-return.md) identified five owners
whose active entries matched either a single joined native block or
an exclusive set of native blocks. The two-entry E pilot regressed
in both orders. A separate [destination check](word-return.md#does-the-hot-caller-target-this-function)
connected two high-CPU functions across a module boundary. The
[guarded experiment](call-region.md) checked the return behavior and
compared both direct modes with regrouped C++. Its [transfer
screen](call-region.md#how-far-does-this-reach) includes five scenes.
For larger mixed functions
we still need path-level CPU profiles with controls for extra dispatch
introduced by instrumentation. Keep the [experimental rewrites](live-regions.md)
and the C++ compiler available for comparison.

## Reproduce locally

Use the [original CPU profile instructions](machine-code.md#reproduce-locally)
for the browser control directory `$b`. Build the diagnostic Rust module
with `npm run test:compiler-analysis`. Keep all records under private
`test-results` directories, including the source rosters and counters.

```sh
umask 077
export DOLPHIN_LINUX_GPU=1
node test/desktop/machine/multi-entry.mjs "$b"
for scene in D A B E C
do
  node test/desktop/machine/record.mjs multi block-study "$INPUTS" 8-11 "$scene" || exit 1
done
node test/desktop/machine/active-blocks.mjs "$b" test-results/block-study
```
