# Compiling from Dolphin's analyzed operations

The [Node comparison](../test/rust-regions/analysis-oracle.mjs) builds a
Rust fragment from the operations Dolphin accepted for a region.
The original C++ body remains available for comparison. A separate
[gameplay worker](../test/rust-regions/live-blocks.js) can replace
individual integer blocks inside a C++ fragment.

## Why the control changed

A floating-point addition in the new probe lacked the expected
`canCauseException` flag. The temporary `PPCAnalyst::CodeBlock` had no
backing objects for its statistics. The analyzer updated the cycle count
before consulting the first-FPU flag. In the Wasm build those accesses
could overlap at address zero. Providing separate objects restored the
flag. This finding alone does not establish a gameplay timing error.

The [shared patch](../emulatorjs/patches/CachedInterpreter.cpp.patch)
now supplies independent block, integer and floating-point statistics
in the chain, synthetic and region paths. The objects stay alive through
prefix reanalysis. Compiler bit 22 and the `STAT` layout salt distinguish
newly compiled code from previous blobs. The patch also incorporates
the alignment correction from `b73e998`. Misaligned scalar updates now
take the alignment exception before updating the base register.

The continuation compiler ID changed from `0x72800025` to `0x72c00025`.
The standalone [original comparison](two-blocks.md#emitting-a-dolphin-fragment)
keeps its own version and layout checks. The new test uses fused multiply-add
and checks these two configurations separately.

| Floating-point result flags | Code generation mask | Layout |
| --- | --- | --- |
| Disabled | `0x48270000` | `0x225b3795` |
| Enabled | `0xc8270000` | `0x9ad4b883` |

## Snapshot contract

Only the [two analysis targets](../test/targets.cmake) apply the
[extra overlay](../test/rust-regions/CachedInterpreter.cpp.patch).
The translator records operations from the final analysis of each
accepted block, including skipped operations. A shortened prefix
uses the second analysis. Publication requires a nonzero expected
hash, at least one range, successful translation and a second matching
hash. An unsupported record discards the entire snapshot. The export
borrows the result until the next translation on that thread. Either
translation entry point clears it even on failure.

The `ANA1` packet contains little-endian 32-bit words. The maximum is
64 blocks of 264 operations each, or 203,080 words including headers.
No analyzer pointers cross the boundary.

| Record | Words in order |
| --- | --- |
| Header | Tag, total words, entry, raw mask, layout, hash low, hash high, block count |
| Block | Start, resume PC, charged cycles, guard and exit flags, operation count |
| Operation | PC, instruction, cycles, flags, target, GPR inputs, outputs, in use, discardable, FPR inputs, outputs, packed CR masks |

The host copies the packet immediately. It verifies the live words,
range, hash, layout, heap bases and final entry ownership. The
[worker](compiler-worker/examples/analysis_worker.rs) reads a private
copy and returns at most one [fragment](compiler-jobs/src/fragment.rs).
The [whole-fragment job](compiler-jobs/src/analysis.rs) accepts exactly 66 words for
two blocks of two operations each. It checks the independently supplied
session identity, hash in guest byte order, PC sequence, flags, costs
and both branch targets. The PowerPC decoder reconstructs the registers
and branches from the instruction words. Liveness hints never authorize
a rewrite.

Only `addi`, conditional branch, `addi`, direct branch in the supported
forms can reach this emitter. The [adapter](../test/rust-regions/analysis.js)
validates the result before assembly. Other inputs yield no Rust body.
The whole-fragment test is synchronous and uses synthetic programs.

## Replacing one integer block

The [source study](live-regions.md#which-powerpc-instructions-would-a-full-fragment-require)
found no complete matches for the four-instruction fixture in gameplay.
A second entry point targets an integer block within a larger function.
This lets the original compiler handle a neighboring floating-point
block, helper call or exceptional exit.

1. The [region scanner](region-lowering/src/expression.rs) finds each
   block in the dispatch table. It checks register loads, assignments,
   the NPC update, dirty stores and the start of cycle accounting. Each
   candidate specifies its byte interval, PC, cycles and branch targets.
   A block the scanner cannot prove safe keeps its original bytes.
2. The [compiler job](compiler-jobs/src/analysis/expression.rs) rebuilds
   a single range of at most 256 instructions from their PCs. Discovery
   order can differ from address order. Holes, overlaps, moved code,
   skipped operations in the selected block or conflicting exits cause
   refusal. The host independently compares the live source words.
3. The [integer decoder](powerpc-ir/src/integer_block.rs) accepts one
   to 63 operations and a relative unconditional or CR-only branch.
   Operations include immediate addition and logic, rotate and mask,
   and non-recording register addition, subtraction, OR and XOR.
   The last operation may be a signed or unsigned 32-bit comparison
   against a register or immediate. It may be the only operation.
   Instruction decoding is independent of the original Wasm scan.
4. The [emitter](wasm-emitter/src/expression.rs) reads a register on
   first use, writes the final value of each dirty register once and
   puts the next PC in local 57. Every entry starts cold. The original
   code advances PC, charges the budget once and performs transfers.
5. The [test adapter](../test/rust-regions/expressions.js) retains a
   private copy of the original translation. It rejects a different
   owner, a changed or trimmed body, or a relocation that overlaps an edit.
   It moves downstream offsets by the cumulative size change and keeps
   the original ordering, including repeated branch hints.

The [comparison reader](region-lowering/src/expression/condition.rs)
recognizes Dolphin's lazy CR store and the branch that follows it.
Rust widens both inputs with the requested signedness and subtracts
in 64 bits. The region entry guard requires XER.SO clear, so the stored
value clears bit 59. A zero difference also sets bit 63 to keep the
sign test consistent with equality. A branch testing the same field
can use the difference directly. Other fields still come from state.

These checks assume the original body and analysis came from the same
trusted translator. The scanner cannot recover every operand. The
[gameplay diagnostic](live-regions.md#integer-block-visits) counts
candidate blocks separately from the five live optimization passes.

## Batching direct compilation by fragment

The [fragment job](compiler-jobs/src/analysis/expression/batch.rs)
shares one validated source across the blocks of a single translation.
The scanner still reads the original Wasm once. For fragments with
candidates, `expression_batch_v1` takes one copy of the ANA1 packet
followed by one six-word row per dispatch entry in discovery order.
Each row supplies the PC, start and end offsets, cycles, taken PC and
fallthrough PC. Opaque entries supply their PC and five zeros.

Rust checks the packet, reconstructs up to 256 words and computes one
source hash. It keeps borrowed analysis slices for up to 64 blocks.
Malformed rows invalidate the batch. A well-formed block that the
PowerPC decoder declines retains its C++ implementation. Zero edits
or inadequate scratch space produce no publication.

One EXB1 result holds a four-word header (tag, total bytes, edit count,
reserved zero), then three little-endian words per edit (dispatch index,
byte offset from the beginning of EXB1, length) and contiguous bodies.
The entire packet fits in 32 KiB with at most 4 KiB per body. The
adapter checks order, bounds, exact consumption and ownership before
splicing. It reads PCs and intervals from the original scanner rows.
The separate host checks of live memory still run before and after
compilation. The single-hash guarantee applies inside the Rust job.

`blockBatch` selects this path. Its execution probe runs
`expression_v1` in a separate instance on the same candidates and
requires identical edits, refusals and bytes. Both share Rust decoding
and emission. The interpreter comparison checks their semantics.
The timed arm omits the per-block calls. Use `blocks` for the per-block
control and `batch` for the separate five Wasm rewriting passes.

## Verifying the complete source separately

`blockSource` appends the entire live range in guest address order to
the batch input. The host copies the words while the translation is
current. The Rust job checks the hash over those words and compares
each recorded operation with the corresponding word. The same 256-word
source, 256-operation and 64-entry bounds apply independently.

The analyzer can jump over a word or stop before the end of the range.
Unvisited words still participate in the hash and both live comparisons.
They can never supply an operation to the decoder. A branch can also
enter the middle of a sequence. In this case the two blocks must have
different starting PCs, the same exclusive end and identical overlapping
words. Each occurrence keeps its own analyzer flags, cycle count, exit
checks and Wasm interval. Partial crossings, conflicting words and
duplicate entry PCs are refused. The original strict batch still
requires exact coverage, with each source word recorded once.

The [path diagnostic](region-lowering/src/expression/edges.rs)
recognizes forward, ungated branches after a successful budget test.
The [host](../test/rust-regions/expression-paths.js) keeps an edge
only if both endpoints were actually replaced. It moves the probe by
the cumulative size change and checks the original branch depth.
Each taken transfer contributes to one of five disjoint counts.

| Counter | What a transfer could save |
| --- | --- |
| `independent` | Neither a reload nor a store |
| `reuse` | A reload from a register already available at the source |
| `overwrite` | A store of a value overwritten in the successor |
| `both` | Both opportunities on different registers |
| `update` | The successor consumes and overwrites the same dirty register |

These are transfer counts. One transfer can involve several registers.
They do not establish that removing any particular access preserves
state. A direct path must still commit dirty registers on expiry, keep
the ordinary cold entry and preserve all observable exits to Dolphin.

## Inlining a second integer block

`blockPaths` uses the same snapshot as `blockSource`. The
[Rust job](compiler-jobs/src/analysis/expression/batch/paths.rs) first
reserves space for the ordinary edits. For each block it considers
later integer successors costing up to eight guest cycles. It picks
at most one by adding the number of available inputs to the number
of writes that would supersede dirty values. A zero score or insufficient
space keeps the ordinary edit. This score measures register overlap,
not host CPU time.

EXB2 uses the last header word for the pair count. Each record adds
the successor's dispatch index and the offset within the edit where
its instructions begin. An ordinary edit uses `u32::MAX` and zero.
The [host](../test/rust-regions/expression-paths.js) separately
checks the original direct branch, target depth and register overlap.
A pair must have an ungated forward transfer after the budget check.

The [emitter](wasm-emitter/src/expression/path.rs) computes the first
block's next PC and tests the signed result of the wrapping cycle
subtraction. If the budget remains positive and the chosen successor
matches, it executes that block once with the current GPR locals and
charges its cycles. It stores registers first dirtied by the successor
inside this arm. Both arms then publish the latest values of registers
dirtied by the first block. No helper can observe the deferred writes.
The original suffix charges the first block, updates the PC and
handles expiry and dispatch. The successor retains its normal entry
for callers with an unrelated register file.

## Grouped word loads

The [Node fixture](../test/rust-regions/load-group-oracle.mjs) tests
synthetic PowerPC programs in the real Dolphin frame. A separate
[two-site diagnostic](word-spans.md#replaying-the-two-sites)
targets scene D. Production and scored runs exclude the diagnostic.

The [scanner](region-lowering/src/load_group.rs) recognizes a prefix of
two to four non-updating `lwz` operations with one cached, nonzero base
register that none of the loads overwrite. Its 16-word rows describe the
PC, byte interval, count, four instruction words and four pairs of heap
and helper offsets. The [adapter](../test/rust-regions/load-groups.js)
checks the RAM and `read_u32` relocations. The [job](compiler-jobs/src/analysis/expression/loads.rs)
binds the words to the analysis and snapshot. EXL1 records contain the
entry index, byte offset, length and relative fast arm offset.

For a block with a return guard, require the pinned one-cycle
unconditional `blr` analyzer record, no earlier terminating operation
and no FP use. A conditional `bclr` can have the same guard. Leave the
entire suffix including LR handling, cycles and the return in Dolphin.
If the five-pass batch moved a prefix, locate it by the first RAM
relocation. Check every original byte and every relocation intersecting
either interval before inserting the new arm.

The [emitter](wasm-emitter/src/load_group.rs) computes the address
at the smallest signed displacement with wrapping arithmetic. After
normalizing either MEM1 alias, the unsigned offset must be at most
24 MiB minus the displacement span minus four bytes. This includes
the last byte of every word. The fast arm loads in program order,
permits unaligned addresses, swaps byte order and restores the final
access's scratch locals. On a miss the complete original sequence
runs, including the first load even if only a later word is out of
range. Dolphin retains the prologue, FP guard, slow helpers, register
writeback and exit. A passing test establishes no gameplay saving.

## Live block handoff

The [local server](../test/rust-regions/routes.mjs) hooks the successful
return from the pinned translator. A continuation can immediately
reuse the analysis buffer. The host copies the packet inside that
return path and associates the snapshot with the exact code object.
The optimizer marks only an intact primary after translating the
batch. A retry, carved continuation or trimmed claim cannot take over
the original permission to replace code.

The [block pass](../test/rust-regions/live-blocks.js) runs only in the
local direct compiler experiments. Both browser players load the same analysis
worker, copy the same class of snapshots and use normal installation.
The control skips the Rust modules. After entry selection the candidate
uses [two private Wasm instances](../test/rust-regions/expressions.js)
to read the original control flow and emit replacements from the PowerPC
instructions. It keeps C++ on refusal. The original assembler, queue
budget, CPU checks and transfer order remain in effect.

The runner compares ordered original groups, entries, source identities
for captured ranges, original lengths and the submitted queue plan.
The Rust timing and probe arms must also agree on the replaced PCs and
intervals. For `blockPaths` the selection digest also covers the
successor, inline offset and bytes of paired edits. Only digests and
totals enter the reports. Only the execution probe inserts counters.
It counts ordinary entries and inlined successors separately. Visits
include some warmup and trace shutdown. Aggregate counts do not
identify individual hot sites.

Preparation includes the extra analysis work in **both** browser
players. The candidate also binds, checks and emits new expressions
during this interval. Fetching and compiling its two private Wasm modules
happens earlier. Digest computation follows preparation. A production
player would need an independent end-to-end cost comparison.

This synchronous experiment does not test cancellation during compilation,
restoring another game with a reply in flight or a separate asynchronous
compiler worker. Keep it out of the regular player.

## Reproduction

Use the [pinned environment](two-blocks.md#reproduce) from the project
root. The Node host must pass Dolphin's fused multiply-add probe. Use
the same staged source and toolchain for configuration and linking.

```sh
node scripts/build-libretro.mjs --configure-probes
export PATH="$DOLPHIN_SOURCE/.tools/emsdk/upstream/emscripten:$DOLPHIN_SOURCE/.tools/python/bin:$PATH"
cmake --build libretro-build/cmake --parallel "$JOBS" --target dolphin_browser_region-analysis
npm run test:compiler-analysis
```

- The [isolated test](tests/analysis.mjs) compares both emission plans
  with the original fragment ABI and checks refusal and recovery.
- The linked test checks the two FP modes, a shortened prefix, first
  and subsequent FP operations, stale and unbound requests, and the
  64-block limit. It compares the interpreter, C++ and Rust on 2,324
  cases, including 20 that transfer to C++ successors. These cases
  exercise integer execution. The FP assertions check metadata only.
- The corrected core also runs the [guard test](../test/rust-regions/guard-oracle.mjs)
  on 336 inputs and the [combined passes](../test/rust-regions/batch-oracle.mjs)
  on 32. The corrected control must agree with the interpreter on the
  exception vector, saved PC, fault address and unchanged base register.
  The historical pinned test separately detects the original discrepancy.
- The [block comparison](../test/rust-regions/expression-oracle.mjs)
  adds 1,428 interpreter comparisons across the two modes. Each mode
  covers 66 programs with 67 replaced blocks. The selected spans shrank
  from 8,113 bytes to 5,206. This includes boundary lengths, a jump to
  an FP block, entry at an interior block, both branch outcomes and
  budget expiry.
- The [comparison and branch tests](../test/rust-regions/compare-oracle.mjs)
  add 2,832 cases. Including one repeated program with probes, each mode
  compiles 131 programs with 134 replaced blocks, reducing selected spans
  from 12,850 to 9,152 bytes. The tests
  compare architectural state with the interpreter and all eight raw
  CR fields with C++. They include signed extremes, equality, register
  zero, unrelated fields, direct entry and XER.SO refusal. Another 22
  cases across the two block suites check counters on original code.
  Six more exercise the instrumented mixed output, including cold entry
  after two edits. Each flag mode compares 198 batches covering 202
  candidates against independent per-block calls, including four
  batches with more than one replacement.
  None of these synthetic sizes estimates gameplay performance.
- The [two-block comparisons](../test/rust-regions/expression-path-oracle.mjs)
  add 338 cases across the two modes. They cover cold entry, either
  branch, budget expiry and signed wraparound, shared suffixes, raw CR
  values, disabled FP, and refusal to inline self-edges and backedges.
- The [grouped load comparisons](../test/rust-regions/load-group-oracle.mjs)
  add 134 cases across the two modes. Each mode exercises 15 programs,
  with 49 fast arm entries, 18 fallback entries and 38 helper calls.
  Each mode also checks 24 cases after batch compilation, including
  five with a displaced prefix. Six counters isolate a single selected
  prefix even when another group runs in the same fragment.
  One case can enter two groups. Cases cover both RAM aliases, the
  final word, unaligned addresses, reversed offsets, repeated destinations,
  cold entry, exhausted budgets, stack restoration, alternate entries,
  partial fallback and mixed FP blocks. Separate negative checks reject
  altered relocation data, stale guest words and unsupported prefixes.

For the local block comparison, use the [matched playback setup](../test/desktop/README.md#pair-native-and-emulatorjs-worker-playback)
and a fresh private output directory. The guest package requires the
analysis export. Both the regular player and other test workers exclude it.

```sh
npm run build:guest-analysis
npm run test:compiler-analysis
DOLPHIN_LINUX_GPU=1 node test/rust-regions/gameplay.mjs run "$OUT" "$INPUTS" 8-11 blockBatch
node test/rust-regions/gameplay.mjs check "$OUT"
node test/rust-regions/gameplay.mjs score "$OUT"
```

Use `blockSource` for full source verification and `blockPaths` to
enable two-block compilation. Use a new output directory for each run.

For a separate synthetic cost comparison, run
`node test/rust-regions/analysis-oracle.mjs --profile-expressions`.
The [profiler](../test/rust-regions/expression-profile.mjs) reuses
one real translation and two prebound compilers for each size. It
checks byte identity before timing, warms up four rounds, then takes
ten rounds in alternating order. This includes scanning, comparing
live sources, transferring, compiling and splicing the expressions.
Translation, initial binding, assembly and gameplay are outside that
interval.
