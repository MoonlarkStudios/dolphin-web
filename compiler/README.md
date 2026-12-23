# PowerPC-to-Wasm compiler

Dolphin owns PowerPC analysis, the original C++ translation, interpretation
and execution. Two Rust workers can specialize the original fragments
before module assembly.
The [EmulatorJS worker](../emulatorjs/README.md#automatic-compilation-on-the-webgpu-worker)
and [direct host](../browser/README.md#experimental-region-compilation)
use Rust to bound the module transfers they submit to the CPU.

## Module boundaries

- The [browser queue](../browser/region-queue.js) validates ranges, tracks
  cumulative charges and copies accepted payloads into engine memory.
- The [Wasm adapter](region-policy/src/lib.rs) exposes one function,
  `region_bytes`. It maps the seven unsigned counts to the Rust types and
  encodes a refusal as zero. No guest or host pointer crosses this boundary.
- The [transfer policy](src/regions.rs) owns the size calculation, overflow
  checks and limits. Change these here and check the independent arithmetic
  in [the Wasm test](tests/region-policy.mjs).
- The [batch worker](region-worker/src/exports.rs) accepts copied body bytes
  and sorted relocation offsets through `region.read`. It publishes each
  changed stage synchronously through `region.publish`. The result of
  `batch_v1` is a bit mask covering guards, registers, branches, self-loops
  and dispatch tables in that order. A declined pass preserves its input.
- The [paired worker](paired-worker/src/exports.rs) validates the original
  single-entry return shell with `paired_slot_v1`. It uses the
  [PowerPC decoder](powerpc-ir/src/paired_region.rs), [register plan](region-optimizer/src/paired.rs)
  and [Wasm emitter](wasm-emitter/src/paired_body.rs) to compile a guarded
  prefix through `paired_body_v1`. The host verifies the guest source,
  layout, entry ownership, helper relocations and cycle charge.
- The workers use private memory. Callbacks must copy synchronously without
  reentry. Discard an instance after a trap or callback failure. Keep the
  original fragments for fallback until assembly succeeds.
- The [job prototype](src/job.rs) explores bounded storage for future
  translation passes. Only the workspace tests and probe use it.

The [crate root](src/lib.rs) declares modules and reexports types. Keep
APIs in leaf modules and use named fields for pass data, following the
[Google Rust style guide](https://google.github.io/styleguide/rustguide.html).
The library forbids unsafe code. Only the adapters and test probe need
stable symbol names for their standalone Wasm exports.

## Privileged register access

The block and region emitters share the special-register access checks.
The CPU reads MSR.PR at the guest instruction, including after a restore
or mode change. A user-mode privileged access takes the system helper
before the register transfer. Keep prior writes visible and charge cycles
through the fault. XER, LR and CTR remain accessible. Time-base reads
already use the helper. The direct paired worker accepts none of these
privileged operations.

The candidate bumps the translator revision from 37 to 38 to separate
older cached code. The [linked oracle](../test/production-oracle.mjs)
runs the [register cases](../test/production-spr.mjs) on the block JIT,
original regions and rewritten regions. After building the workers and
the `region-continue` dispatch probe, run both `node test/production-oracle.mjs`
and `node test/production-oracle.mjs --no-fprf`. Use the separate
`test:region-xer` comparison for writes that can set XER.SO.

## Compiler research

The [Phase 5B replays](../BENCHMARK.md#phase-5b-region-execution-and-conditional-branches)
found too few eligible integer fallthroughs to justify starting a Rust
backend with that optimization. Keep the branch case as a correctness
fixture.

### Batch rewrite cost during Resume

The `4.2.3-21` trial at `7a4f16b` changes how
[deletions](region-lowering/src/edits.rs) move retained bytes. Copy each
contiguous run once and shift all relocations inside it by the same amount.
Validate the full edit before modifying the body. Duplicate relocation
offsets must stay together. The direct PowerPC worker, compiler policy,
pass order and browser scheduling match `4.2.3-20` at `af29335`.

Two private ROMD Resume sessions supplied complete sequences of input
fragments and the outputs of the original [adapter](../browser/compiler/batch.js).
Capture before assembly, keep the original worker installed and copy
mutable arrays immediately. Do not distribute guest code or relocations.
Replay each sequence on both workers. Check every published body, sorted
offset array, probe, counter and final pass mask, then compare both adapter
outputs with the recorded return, including relocation order.

| Sequence | Input bytes | Fragments | Changed | Publications | Original CPU (s) | Trial CPU (s) | Paired median change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| First | 126,696,318 | 17,436 | 16,132 | 34,914 | 3.182 | 2.515 | −20.96% |
| Second | 38,455,654 | 5,235 | 4,757 | 10,333 | 0.926 | 0.739 | −20.12% |

Every comparison matched. For timing use the ordinary adapter without
the publication observer. With Node 24.22.0 on one fixed logical CPU,
warm each instance with one sequence, then alternate the order of eight
fresh sequence pairs. Use `process.threadCpuUsage` around each full pass
and verify the combined output length. The table shows median times and
the median of the within-pair changes. The trial used less CPU in all
16 pairs. This measures preparation on a replay thread. It provides no
estimate of emulation-thread CPU or native ratio. Compare first Resume
in the [packaged player](../test/romd/README.md) separately.

### Faster five-pass preparation

The private player at `a65f530` keeps the translator, register layout,
compiler policy and direct paired operation eligibility from `a3d069d`.
It changes preparation of C++ fragments. A Node 24.22.0 V8 sampling
profile on the first sequence attributed 46.9% of samples to instruction
iteration and another 16.2% to decoding signed, unsigned and memory
operands. This profile included JavaScript, publication and collection.
Keep the profile separate from timing.

Inline the instruction reader and those operands in Wasm. Retain all
bounds, opcode, signed extension and nesting checks. Keep recent
instructions in an eight-slot ring instead of rotating five entries on
every step. A complete branch scan can rule out a subsequent local loop
when no block assigns its own PC to NPC in the required static form.
Branch edits cannot create such an assignment. A match, an incomplete
scan or a refused edit still requires the original loop proof.
Reuse ordered relocation lists in the player adapter and keep the
stable permutation for an inversion. Check every site either way.

Replay the same two full private ROMD sequences used in the compaction
study. They predate the privilege fix. Their inputs are compiler
workloads and cannot establish correctness of the producer. Independently
compare every stage's bytes, sorted sites, probe and counters, the
return mask and the final adapter output including unchanged identity.
The release worker matched all 22,671 inputs and 45,247 publications. The loop pass changed 830 fragments.

For timings, pin one Node process per sequence to one core and warm
each worker once. Alternate the two possible orders across eight
paired full passes using `process.threadCpuUsage()` around the ordinary
adapter. Check total output length in every run. Keep input loading,
profiling, deep comparisons and compilation outside the timed interval.

| Sequence | Input bytes | Original median (ms) | Candidate median (ms) | Median paired saving | Wins |
| --- | ---: | ---: | ---: | ---: | ---: |
| First | 126,696,318 | 2,511.60 | 1,168.39 | 53.49% | 8/8 |
| Second | 38,455,654 | 808.67 | 340.92 | 58.03% | 8/8 |

A separate four-way replay of the second sequence rotated the start
after each forward and reverse pair. Across eight rounds, inlining
and the ring together saved 42.46% against the original. Changing the
pass driver and skipping disproved self-edges saved another 15.73%
relative to that stage. The ordered adapter saved 4.68% against that
worker with the old adapter. These are conditional reductions. The
two-worker and four-worker comparisons use different sets of resident
instances and have different timings. Use only within-run pairs.

The release region worker grew from 63,325 to 157,467 bytes and the
paired worker from 43,046 to 58,959 because both use the decoder.
These are uncompressed sizes. The emitted guest functions did not
change in these replays. Do not apply the preparation savings to the
emulation-thread ratio or assume a proportional launch improvement.

### What each backend buys us

| Backend | Unit of compilation | What happens at a branch | Lesson for Rust |
| --- | --- | --- | --- |
| [JIT64](audit/jit64.md) | Analyzed PowerPC instructions lowered to x86-64 | A forked register cache can write back the taken exit while retaining values on fallthrough | Compute the values visible on each exit before eliminating writes |
| [JITArm64](audit/jitarm64.md) | Analyzed instructions lowered to AArch64 | The taken exit can flush registers while keeping the compiler's current bindings | Separate the state a guest observes from the compiler's knowledge of live values |
| [Browser block JIT](audit/wasm.md#block-jit) | One eligible block or prefix | A complete block returns to the scanner for accounting and link resolution | Reuse its fallback and timing rules |
| [Optional regions](audit/wasm.md#region-compiler) | Function fragments assembled into region modules | Generated code can continue internally or transfer to another function | Measure guest work reached per installed byte under each mode |
| [Four-block probe](../ARCHITECTURE.md#phase-4m-four-block-gameplay) | Four previously emitted bodies | Each interior transfer checks a live target through an import | Select the compilation unit before emitting its instructions |

Native references use the unpatched Dolphin commit and browser references
use the port snapshot from [runtime.json](../scripts/runtime.json).
The audit distinguishes that snapshot from our own staged sources. Neither
native backend was timed in this phase. See the [prior art review](audit/prior-art.md)
for comparisons with v86, QEMU, PPSSPP and static PowerPC recompilers.

### First candidate

A direct link can avoid a lookup after a block has paid to exit. Both
native compilers can avoid creating that exit on the common path in
the first place. Our [four-block experiment](../BENCHMARK.md#phase-4o-compiled-block-entry)
still committed state at interior boundaries and used more CPU time
than ordinary dispatch in both scenes.

Consider an integer operation writing a register, a conditional branch
and a fallthrough operation that overwrites the same register. On the
taken exit the first value is observable. On fallthrough the compiler
may keep it in a Wasm local. If a stop, exception or exhausted budget
forces an exit at the branch, it must still publish the first value.
The second operation must never be charged on any of those exits.

1. Ask Dolphin for a bounded analysis of the branch and its fallthrough.
   Recompute liveness for the exact range. Exclude count register changes,
   link updates, idle loops, helpers, memory and floating point initially.
   Reject unsupported shapes before emission. Leave unselected entries
   on the ordinary path.
2. Give Rust owned input values and code dependencies. Build a small
   intermediate representation with explicit register effects, next PC,
   cumulative cycles and the values to publish on each exit. Keep every
   required interrupt and budget check. Browser engines choose physical
   registers.
3. Have the emulation thread revalidate every source range, mode, entry
   and live external target. Invalidate the whole unit on a change to
   either source range. Check both paths against Dolphin's interpreter,
   including partial progress, invalidation and a stop before fallthrough.

### Phase 5B decision

The [standalone comparison](../test/desktop/README.md#compare-warm-regions-and-count-conditional-branches)
found 97.66% coverage of non-idle guest cycles in A and 6.31% in B.
Both scenes installed every cached module. In B, both floating-point
exception bits were set at every recorded mode refusal. An integer-only
fallthrough could remove at most 0.103% and 0.289% of compiled entries
under the [measured restrictions](../ARCHITECTURE.md#phase-5b-compiler-measurements).

1. Test an opt-in region adapter in the direct host before committing to
   a new emitter. The [Phase 5C adapter](../ARCHITECTURE.md#phase-5c-direct-region-adapter)
   limits submitted bytes. Installed memory remains an open measurement.
2. For B, measure the cost of mode changes and the work reachable
   before the next sensitive instruction. A mode-specific path must
   preserve exception behavior and return to ordinary execution before
   unsupported operations. Test both exception bits, exact exit state,
   memory faults, budget exhaustion and invalidation against Dolphin.
3. Use Rust for bounded analysis of owned snapshots. Compare coverage
   per installed byte for hot paths with guarded memory operations
   before building another emitter. A successful tiny integer compiler
   alone would say little about the workloads measured here.

Use the [matched protocol](../test/desktop/README.md#compare-compiled-block-entry)
for the direct control. Keep diagnostic runs separate from timings.
Reject mismatched state, input, clocks or picture delivery. Report CPU
and elapsed time in both orders, tail field duration, audio continuity
and [memory by owner](audit/memory.md). Keep a candidate experimental
if its benefit reverses with order or costs playback quality.

### Guarded region experiment

The [Phase 5D probe](../ARCHITECTURE.md#phase-5d-floating-point-exception-modes)
extends the pinned compiler under an explicit execution contract. This
is separate from the direct region demo. A mode restriction at a hot
entry can outweigh the cost of dispatch itself. Measure region cycles,
live code and elapsed time together, and keep the block interpreter
available at the first unsupported instruction.

The [assembled-region tests](../test/region-fe-oracle.mjs) use small
PowerPC programs with no commercial game assets. They cover more than
individual arithmetic instructions. For example, a conversion sets
an inexact flag inside a region, then a guest instruction enables that
exception. Resuming one instruction too late would miss the trap.
The test checks the exception vector and saved state against Dolphin.

## Verify the Rust workspace

The job prototype borrows one caller-supplied buffer. It checks
the complete layout, copies the input snapshot and clears scratch.
An overflow rejects the entire output. The borrow checker prevents
reuse while the caller still uses a result. These guarantees apply to
the job's byte buffers only. The [host contract](audit/memory.md#proposed-handoff)
covers queues, stale work, installation and retirement separately.

From the repository root, run the same [checks](check.sh) as CI. Use
Node.js 22 or later and rustup. The [compiler toolchain](rust-toolchain.toml)
pins Rust 1.93.0, rustfmt, Clippy and the Wasm target for this workspace.
The upstream shader compiler has its own separate nightly toolchain.
All crates inherit the [workspace lints](Cargo.toml).

```sh
npm run check:compiler
```

For just the two compiler workers, run this from `compiler/` with the
pinned toolchain installed. The outputs are `region_worker.wasm` and
`paired_worker.wasm` in `target/wasm32-unknown-unknown/release/`.

```sh
cargo build --target-dir target --locked --offline --release \
  --target wasm32-unknown-unknown -p region-worker -p paired-worker
```

The [batch fixture](tests/region-worker.mjs) checks the ABI, stage order,
offset movement and storage limits. The [paired fixture](tests/paired-worker.mjs)
checks the frame and helper table, then executes a generated prefix with
synthetic inputs, aliases, guard refusals and budget exits.

The [native tests](tests/workspace.rs) cover exact fits, oversized
requests, failed output, cancellation and reuse across passes and jobs.
Rustdoc checks a successful write and an invalid borrow. The
[adapter test](region-policy/src/lib.rs) checks argument order at the
session boundary. The [Wasm fixture](examples/workspace_probe.rs)
exports one test function. Its [Node runner](tests/wasm.mjs) checks
1,369 combinations of sizes, including 32-bit overflow boundaries,
and verifies zero imports and unchanged memory length. The separate
[admission test](tests/region-policy.mjs) checks the sole function export,
its arity and memory isolation. It compares results against independent
arithmetic over 20,480 cases, including overflow, zero-sized jobs and
exact limits.
