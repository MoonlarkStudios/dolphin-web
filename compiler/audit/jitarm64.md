# Dolphin JITArm64

**Start with conditional fallthrough.** ARM64 can continue compiling after a
conditional branch while writing registers back only along the exit that
needs them. This gives a Rust compiler a small experiment in retaining
guest values across an internal edge without looking up a second function.

This is a source audit of native Dolphin at
`e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1`. Paths and line numbers use
`Source/Core/Core/PowerPC/` in that Git tree, before the browser patches.
No ARM hardware measurements are implied.

## How a block takes shape

- `JitArm64/Jit.cpp:78–113,981–1028` — `Init` and `SetOptimizationEnabled`
  select conditional continuation, carry merging and branch following.
  `Jit` limits analysis to one instruction and disables linking and these
  options when stepping under the debugger with profiling off. A failed
  instruction fetch takes the instruction storage exception path.
- `PPCAnalyst.cpp:915–966` — `PPCAnalyzer::Analyze` can continue through
  conditional branches and traps. Following an unconditional branch and
  continuing down a conditional fallthrough are separate decisions.
  Adopting the analyzer options requires handling every possible exit.
- `JitArm64/JitArm64_Branch.cpp:176–259` — `bcx` emits count register
  updates and tests the branch condition as required. The taken arm emits
  register stores with `FlushMode::MaintainState`, then exits. The compiler
  retains the bindings for the untaken arm. With continuation disabled,
  that arm also flushes and exits. Idle loops take a special timing path.

## Values and observable state

- `JitArm64/Jit.cpp:1382–1429` — `DoJit` folds constants, including carry,
  overflow and condition updates where required. It uses separate masks for
  discardable and live integer, floating point and condition registers.
  A value with no further reads in a block may still be needed on exit.
- `JitArm64/JitArm64_RegCache.cpp:193–211,387–426` — `FlushRegister` and
  `BindForWrite` distinguish a dirty value from a read of the old value.
  A full overwrite can skip the load. In Rust, track the guest value,
  its location and whether guest memory is current. Emit Wasm locals and
  let the browser allocate host registers.
- `JitArm64/JitArm64_RegCache.cpp:813–904` — `Arm64FPRCache::FlushRegister`
  distinguishes lower lanes, pairs and duplicated values. A dirty single
  may need conversion on writeback. Preserve the untouched lane. Keep
  floating point out of the first test.
- `JitArm64/Jit.cpp:257–319,828–895` — `FallBackToInterpreter` flushes
  carry and registers and resets affected bindings after the call.
  `WriteConditionalExceptionExit` emits an exit with the faulting PC and
  preserved compiler state for the path without a fault. Rust should
  capture the values and cycle charge at each exit before optimizing.

## Timing, linking and memory lifetime

- `JitArm64/Jit.cpp:342–368,511–607,1215–1223` — `DoJit` accrues cycles
  per operation. `WriteExit` runs cleanup, including applicable performance
  monitor updates, and `DoDownCount` subtracts the charge and sets flags.
  `JitArm64/JitArm64Cache.cpp:22–92` — `WriteLinkBlock` patches a fixed
  instruction slot. A linked exit with positive budget can enter the
  destination directly. An exhausted budget routes to timing code.
  Unlinked exits go through the dispatcher.
- `JitCommon/JitCache.cpp:470–529` — `UnlinkBlock` removes outgoing and
  matching incoming links during destruction. In
  `JitArm64/JitArm64Cache.cpp:94–111`, `WriteDestroyBlock` invalidates only
  the entry because execution might still be inside the block. `DestroyBlock`
  queues ranges for later reuse by `FreeRanges` in `JitArm64/Jit.cpp:204–229`.
  For Wasm, withdraw stale entries immediately. Keep the old module and
  its handle alive until active calls have left. Validate the actual live
  target on external links even when the cache epoch stays constant.
- `JitArm64/JitArm64_LoadStore.cpp:135–169` — `SafeLoadToReg` separates
  known RAM, optimizable device reads and general accesses.
  `JitArm64/JitArm64_BackPatch.cpp:57–96,262–270,330–359` —
  `EmitBackpatchRoutine` checks data storage exceptions on the checked
  slow path before consuming a load result. `HandleFastmemFault` can
  rewrite a native access into a slow call and restart it. In Wasm,
  validate the full access range and mapping before loading. Route uncertain
  addresses to Dolphin and commit a load result only after success.

## Proposed experiment

Compile one direct conditional branch on a condition register bit and a
short integer fallthrough as a single Wasm function. Exclude calls, count
register changes, idle loops, memory operations and helpers. Require
Dolphin to track every source range for invalidation. At the original
boundary, check the cycle budget, stop request and exceptions before
continuing. On a taken exit, publish only the effects up to the branch.
On an eligible fallthrough, retain dirty values in locals.

Compare against the interpreter on both outcomes, a value overwritten
after the branch, exhausted budget, pending exception, and invalidation
of either source range. Reject any mismatch in cycles, registers, flags
or next PC. Measure coverage first. Reject promotion if either replay
order regresses emulation thread CPU time, picture delivery or pacing.
