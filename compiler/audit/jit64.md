# JIT64 and the cost of leaving a block

**Study how Dolphin chooses where compiled execution stops.** On x86-64,
an untaken branch can stay inside a block with registers still live. A
taken branch can leave through a separate exit. A direct link between
two compiled blocks solves a different problem. It skips dispatcher
lookup after the source has already prepared an exit.

Source locations below are relative to `Source/Core/Core/PowerPC/` in
[unpatched Dolphin at e22551e](https://github.com/dolphin-emu/dolphin/tree/e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1/Source/Core/Core/PowerPC).
Use the pinned Git object for line numbers. The browser port adds an
instruction reader to `PPCAnalyst.cpp` and changes `JitCommon/JitCache.cpp`.
The JIT64 files match that object. This is a source audit.

## Where a branch becomes an exit

1. `Jit64::EnableOptimization` in `Jit64/Jit.cpp:1319-1326` requests
   conditional continuation, branch following and branch, carry and
   condition register OR merging. `Jit64::Jit` at `Jit64/Jit.cpp:799-866`
   clears these options for unprofiled single stepping, analyzes the
   instructions, handles initial fetch failure and finalizes a block
   only after successful emission.
2. `PPCAnalyzer::Analyze` in `PPCAnalyst.cpp:800-979` records physical
   instruction ranges, follows selected unconditional transfers within
   a limit and can continue down a conditional branch's fallthrough.
   A conditional continuation cancels the tracked call for return
   following. The backward pass at `PPCAnalyst.cpp:981-1046` limits
   discardable values at exits, exceptions, breakpoints and possible
   gather pipe interrupts.
3. `Jit64::bcx` in `Jit64/Jit_Branch.cpp:155-229` emits the count and
   condition tests. It forks the compiler's register cache to flush the
   taken exit, including a distinct idle-loop path. With continuation
   enabled the untaken arm can keep its cached values. Enabling the
   analyzer option alone would leave a backend responsible for every
   new interior exit, including traps.

## What the generated code must preserve

- **Registers.** `Jit64::DoJit` at `Jit64/Jit.cpp:1138-1182` propagates
  constants, preloads reusable operands and handles carry, overflow and
  condition updates even for folded instructions. At `Jit64/Jit.cpp:1211-1234`
  a memory fault reverts tentative bindings before flushing. Successful
  operations commit them. Discarding an overwritten value and writing
  back a live value at last use have different semantics.
- **Time and interrupts.** `DoJit` at `Jit64/Jit.cpp:993-1058` tracks
  cumulative cycles and emits gather pipe interrupt checks. `Cleanup`
  at `Jit64/Jit.cpp:454-490` handles pending FIFO work, performance
  counts and profiling as configured. `WriteExit` and `JustWriteExit`
  at `Jit64/Jit.cpp:574-632` subtract cycles and divert an exhausted
  budget to timing before a linked transfer. The generated timing path
  checks CPU state and can return to `CoreTiming::GlobalAdvance`
  (`Jit64/JitAsm.cpp:67-75` and `Jit64/JitAsm.cpp:223-235`).
- **Faults and helpers.** `FallBackToInterpreter` at `Jit64/Jit.cpp:351-412`
  flushes carry and registers, calls the interpreter and invalidates
  assumptions about outputs. `WriteExceptionExit` and
  `WriteExternalExceptionExit` at `Jit64/Jit.cpp:706-730` use distinct
  exception checks and refresh the memory base. `HandleFault` and
  `BackPatch` at `Jit64/Jit.cpp:130-215` can redirect a native fast
  memory access to a trampoline. In Wasm, guard the entire access and
  route unsupported mappings and device accesses through Dolphin.
- **Link lifetime.** `FinalizeBlock` at `JitCommon/JitCache.cpp:144-190`
  indexes physical code ranges. `InvalidateICacheInternal` at
  `JitCommon/JitCache.cpp:305-378` can destroy overlapping blocks.
  Linking matches feature flags and destruction unlinks incoming and
  outgoing edges (`JitCommon/JitCache.cpp:440-515`). `WriteLinkBlock` at
  `Jit64Common/BlockCache.cpp:14-44` rewrites native calls and jumps.
  Keep Dolphin in charge of the live target in the browser. A saved
  address and epoch cannot detect every [link replacement](../../ARCHITECTURE.md#compiler-and-execution-research).

## First Rust experiment

Compile one integer conditional branch and its fallthrough as a single
Wasm function. Limit the first version to a condition register test
without a count decrement, link update, idle loop, helper or memory
access. Reject unsupported shapes before installation. Leave unrelated
blocks on the ordinary path.

Give Rust an owned snapshot of decoded operations, input and output
masks, cycle charges and code dependencies. Keep guest values in Wasm
locals where useful. Describe the dirty values and cumulative charges
at each possible exit. Recompute liveness if trimming or extending the
analyzed range. Browser compilation controls physical registers.

Compare taken and untaken exits with the interpreter. Include a value
overwritten only on fallthrough, a budget exhausted at the branch, a
pending interrupt and invalidation of the second code range. Require
matching state and a single charge for completed work. Reject stale
execution even if the destination PC repeats.

Measure eligible fallthroughs first. Compare the prototype with ordinary
dispatch on both [matched replays](../../BENCHMARK.md#phase-4o-compiled-block-entry).
Report CPU time, field latency, compile time, retained bytes and fresh
pictures. A smaller module or fewer dispatches alone cannot establish a
speedup. Keep the prototype experimental if gains reverse with order.
