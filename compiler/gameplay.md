# Register traffic in compiled gameplay

The [two-block Rust experiment](two-blocks.md) eliminated two kinds of
register loads. Some blocks overwrote a register before using it. Other
blocks reloaded a value their predecessor had just stored. This diagnostic
checks how often those patterns occur in the current C++ compiler's output
during gameplay. The [native comparison](baseline.md) remains the reference
for CPU cost. Both players still use their existing compiler.

## Results

**Test removing destination-only loads first.** In every scene, the
integer-prefix test marked more loads than the matching reloads on the
conditional edges we counted. The median scene had 10.84% of prologue
loads in the integer-prefix subset and 1.52% in matching reloads. Give
each scene one vote, averaging the two D percentages before ranking.
These are percentages of Wasm register loads. They cannot be applied
to the CPU ratio. The browser can already eliminate unused loads.

The table counts executions per video field, rounded to the nearest
whole number. The three percentages use all prologue loads in that row.
The integer-prefix column is a subset of the first-write column.

| Scene | Blocks per field | Loads per field | First write | Integer prefix | Matching reload |
| --- | ---: | ---: | ---: | ---: | ---: |
| D1 | 1,286,962 | 4,556,297 | 48.73% | 11.94% | 2.74% |
| A | 390,637 | 1,475,956 | 43.35% | 10.84% | 1.52% |
| B | 436,667 | 1,371,095 | 44.17% | 10.58% | 1.86% |
| E | 897,306 | 2,505,276 | 43.51% | 16.16% | 0.78% |
| C | 552,016 | 1,912,887 | 40.15% | 10.60% | 0.92% |
| D2 | 1,287,041 | 4,556,470 | 48.73% | 11.94% | 2.74% |

The following counts cover only successful conditional fallthroughs.
The final column uses matching reloads as its denominator. For example,
in A about 22,501 reloads per field matched a preceding dirty register.
Only 2.4% of those matches were on edges where neither block contained
a memory instruction. The [integer-only Rust fixture](two-blocks.md)
is useful for checking exit behavior but cannot exercise most of these
edges.

| Scene | Edges per field | Dirty registers per field | Matching reloads per field | Overwrites per field | Matches involving a memory block |
| --- | ---: | ---: | ---: | ---: | ---: |
| D1 | 216,523 | 450,589 | 124,810 | 34,083 | 88.1% |
| A | 67,009 | 129,137 | 22,501 | 7,265 | 97.6% |
| B | 96,646 | 151,842 | 25,525 | 17,836 | 97.3% |
| E | 115,206 | 147,793 | 19,540 | 8,332 | 95.9% |
| C | 67,011 | 127,930 | 17,538 | 16,884 | 98.3% |
| D2 | 216,510 | 450,561 | 124,833 | 34,092 | 88.1% |

### Next experiment

Use the existing C++ integer-prefix rule in an isolated region build.
Preserve the local for the destination, its dirty bit and all writebacks.
Compare the original and changed prologues against the interpreter, then
time both builds without counters. The existing browser compiler might
already remove much of this work. If so, the measured count can be large
while the CPU improvement is small.

The [Rust load experiment](guarded-load.md) now checks a guarded load
after a branch. For example, A advances r3 and B executes `lwz r4,0(r3)`.
A's r3 must be visible on a fault or an exit before B. B's original r4
must survive a failed load. Direct entry into B must read its own r3.
This case exercises both a matching input and a destination that fails
the integer-prefix test. Measuring its frequency requires identifying
the consuming instruction within B and checking the actual address.

## What the counters measure

A PowerPC general-purpose register (GPR) normally lives in guest state.
The compiler copies selected registers into Wasm locals at block entry
and writes dirty values back on exit. The denominator below is **all
executed GPR loads in compiled region block prologues**. It excludes
ordinary block JIT code, accesses made by helpers, mid-block reloads and
other state such as floating-point registers.

- **First write** counts loaded registers whose first analyzed use in
  the emitted block is a write. Operands are read before results are
  written, so `addi r3,r3,1` needs the incoming r3. The analysis uses the
  final translated prefix and skips instructions the analyzer discarded.
  A fault or helper can prevent a later write. This broad count alone
  cannot justify removing a load.
- **Integer prefix** is the subset that also passes Dolphin's existing
  `DeadGprInputs` test. It stops before the first possible block end,
  exception, non-integer operation or instruction outside the direct
  emitter's candidates. The diagnostic does not enable load removal.
- **Matching reload** counts registers in the preceding block's final
  dirty flush that the next block both loads and lists as inputs before
  a local definition. The transition actually executed. A conditional
  read, guard or helper in the successor can still limit forwarding.
- **Overwrite** counts dirty registers whose next block passes the
  integer-prefix test for that same destination. This is separate from
  a matching reload. It excludes read-modify-write cases in which a
  delayed store could also help. The dirty mask remains set across
  helper flushes, so an earlier store may already have been visible.

The edge counters cover relative PowerPC `bc` with BO 4 or 12, no link,
distinct targets, and a fallthrough to a later block in the same fragment.
They fire on the final branch predicate, after budget, mode and floating-point
checks. Direct entry at the second block counts its prologue only. Other
branch types, backedges and cross-fragment transfers are outside this
measurement. The memory class includes an edge if either block contains
an instruction flagged `FL_LOADSTORE`. It says nothing about which
memory path ran or whether that instruction executed.

## Checking the measurement

In the first attempt, adding counters before the planner selected
continuations changed the compiler's decisions. D mapped 192,861 entries
instead of 193,147. We discarded that attempt.

The [test-only C++ overlay](../test/gpr-traffic/CachedInterpreter.cpp.patch)
records insertion offsets and [histogram bins](../test/gpr-traffic/counters.h).
The [loopback test server](../test/gpr-traffic/routes.mjs) copies this
table before the next translation. Planning and entry selection use
original body lengths. Immediately before assembly, the
[instrumenter](../test/gpr-traffic/emit.js) inserts 64-bit increments and
moves relocation offsets. The [normal queue](../browser/region-queue.js)
charges the actual enlarged modules. The CPU clears the bins after
warmup and reads them at the end of the measured fields.

The [runner](../test/gpr-traffic/gameplay.mjs) pairs an uninstrumented
continuation worker with the counter worker in fresh browser processes.
The runs used the [baseline machine and source revision](baseline.md#what-the-comparison-measures)
with the test changes here. After 300 warmup fields, each launch covered
1,440 fields. We alternated the two workers' launch order across scenes
and repeated D in reverse order. Its percentages agreed at the precision
shown. Only D was repeated.

The runner compares the [ordered queue metadata](../test/gpr-traffic/plan.mjs)
for each module, including entry addresses, member ranges and source
hashes. This checks which entries were submitted together. It does not
compare machine code or prove that two launches took identical paths.
Both replays must install the full submitted plan and pass checks on
controller input, guest clocks, CPU affinity, picture delivery and audio.
All six pairs passed. The counters added 2.65–5.91 MiB of Wasm per scene.
In D, both workers mapped 193,147 entries across 173 modules. The
comparison reports no speed or CPU ratio.

The [synthetic check](../test/gpr-traffic/oracle.mjs) uses the same
translator overlay and counter insertion code with a Node-loadable
Dolphin core. It compares both original and instrumented Wasm with
the interpreter on 44 inputs across both floating-point result flag
settings. It verifies state, next PC, cycle budget and exact counts,
including zero hits after reset. Cases cover both branch polarities,
short budgets, direct entry, r0, a guarded word load and a refused
floating-point entry.

## Reproduce

Use the [linked build setup](../emulatorjs/README.md) and the same
[private A–E aliases](../test/desktop/README.md#compare-direct-playback).
The native desktop binary is unnecessary for this diagnostic. From the
repository root, use a fresh private output directory and a four-core
Linux CPU mask appropriate to the host.

```sh
npm run build
npm run build:emulatorjs
npm run build:direct-regions
npm run build:guest-gpr
npm run test:guest-gpr
DOLPHIN_LINUX_GPU=1 node test/gpr-traffic/gameplay.mjs run "$OUT" "$INPUTS" 8-11
node test/gpr-traffic/gameplay.mjs check "$OUT"
```

The oracle itself needs no media. Keep raw reports, build artifacts and
inputs private. Do not change the staged player, benchmark scripts or input
files while a campaign is in progress.
