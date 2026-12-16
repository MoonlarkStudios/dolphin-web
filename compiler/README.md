# PowerPC-to-Wasm compiler

**Use the inherited region compiler as a performance reference.**
The [Phase 5B replays](../BENCHMARK.md#phase-5b-region-execution-and-conditional-branches)
found too few eligible integer fallthroughs to justify starting a Rust
backend with that optimization. Keep the branch case as a correctness
fixture. Dolphin owns analysis, instruction translation, interpretation
and execution. The [experimental direct build](../browser/README.md#experimental-region-compilation)
uses Rust to bound queue transfers. The [workspace prototype](src/lib.rs)
remains separate from the live translator.

## What each backend buys us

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

## First candidate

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

## Phase 5B decision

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

## Guarded region experiment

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

The dependency-free crate borrows one caller-supplied buffer. It checks
the complete layout, copies the input snapshot and clears scratch.
An overflow rejects the entire output. The borrow checker prevents
reuse while the caller still uses a result. These guarantees apply to
the job's byte buffers only. The [host contract](audit/memory.md#proposed-handoff)
covers queues, stale work, installation and retirement separately.

From `compiler/`, use Rust with the `wasm32-unknown-unknown` target and
Node.js 22 or later. The local audit used Rust 1.93.0 and Node.js 24.

```sh
cargo fmt --all --check
cargo clippy --workspace --locked --offline --all-targets -- -D warnings
cargo test --locked --offline
cargo build --locked --offline --release --target wasm32-unknown-unknown --example workspace_probe
node tests/wasm.mjs
cargo build --locked --offline --release --target wasm32-unknown-unknown -p region-policy
node tests/region-policy.mjs
```

The [native tests](tests/workspace.rs) cover exact fits, oversized
requests, failed output, cancellation and reuse. A compile-fail test
checks the output lifetime. The [Wasm fixture](examples/workspace_probe.rs)
exports one test function. Its [Node runner](tests/wasm.mjs) checks
1,369 combinations of sizes, including 32-bit overflow boundaries,
and verifies zero imports and unchanged memory length. The separate
[admission test](tests/region-policy.mjs) checks the production export
against independent arithmetic over 20,480 cases, including overflow,
zero-sized jobs and exact limits.
