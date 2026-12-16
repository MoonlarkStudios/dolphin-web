# PowerPC to WebAssembly

The pinned port already emits Wasm at runtime. Its block JIT and optional
ahead-of-time (AOT) regions share an instruction emitter. Phase 4 also
tests joining emitted block bodies. A Rust backend can reuse Dolphin's
analysis and execution contracts while replacing how it selects and emits
code.

## Which code runs

[Runtime pins](../../scripts/runtime.json) identify the port at
`aff2fd53` and Dolphin at `e22551ea`. Below, C refers to the port's
patched `vendor/dolphin/Source/Core/Core/PowerPC/CachedInterpreter/CachedInterpreter.cpp`.
Numbers count physical lines before this repository's staging patches.
Sibling headers and sources share that directory. Paths beginning with
`src/` below refer to the port.

- The direct host (`browser/bindings.cpp` lines 21–24) and Libretro
  (`libretro/core.cpp` lines 232–256) both use `engine/engine.cpp`
  lines 109–134. In `engine/dolphin.cpp` lines 110–139, they select the
  cached interpreter and arm policy 1 to engage after 60 fields. This
  restricts compilation to direct candidates. Applying a new policy
  clears cached callbacks on the CPU thread (C 13486–13500, 13536–13556).
- Mask bits 17 and 21 disable chain merging and short prefixes. Bits
  16, 18 and 27 enable region features **only when regions run** (C
  428–451). The region switch starts false (C 9153). The normal direct
  and Libretro adapters leave it disabled. The [experimental direct
  adapter](../../browser/regions.js) queues the current session's work
  and explicitly enables regions on successful preparation.
- [Staging](../../scripts/stage_sources.py) lines 41–68 checks the
  pinned file digest before applying our patches. The [worker targets](../../emulatorjs/target.cmake)
  lines 55–79 and [direct targets](../../browser/target.cmake) lines
  14–47 compile the staged interpreter for probes. Ordinary builds
  retain the port's interpreter from the core archive.

## Block JIT

1. Dolphin's analyzer supplies `CodeOp` records (C 16459).
   `TryWriteWasmBlock` (C 12865–12972) budgets compilation, rejects
   profiling and memory checks, and scans for an eligible prefix.
   The linked policy normally requires four instructions. Breakpoints,
   high-level emulation replacements and unavailable FP can shorten it.
2. `BuildWasmCachedInterpreterBlock` (C 8540, 13215) emits module
   bytes. The module key hashes those bytes (C 356–369). The browser
   instantiates the module with the engine's memory and helpers, then
   appends its function to the Wasm table (C 207–284). Distinguish
   compile or link rejection, transient failure, exhausted table and
   deferred worker compilation (C 13253–13282). Table exhaustion stops
   new installations for the session. Dropping a Rust buffer cannot
   shrink that table.
3. `RunWasmBlock` (C 12835–12863) passes the CPU state address to
   the installed function. A complete normal block commits the next PC,
   debits cycles, updates performance counts and publishes the exit.
   A prefix resumes at the next callback. A halted helper owns the
   partial exit. Repeating the full charge would corrupt timing.

### State and memory contracts

- The ordinary direct engine and the `both` and `entry` probes each
  imported one shared 32-bit memory with minimum and maximum 24,576
  pages (1.5 GiB) in the local build. This is a logical size. It does
  not measure physical memory use. The block emitter (C 8575–8592)
  imports that same memory with a **one-page minimum** and the build's
  configured maximum. A compiler worker can validate modules with a
  small scratch memory. At execution the owner must bind Dolphin's
  memory. Derive limits from the [pinned contract](../../scripts/check-dolphin.mjs)
  and check the [linked engine](../../scripts/browser-engine.mjs) separately.
- Pass explicit layout offsets and sizes from Dolphin (`WasmStateLayout`,
  C 2210 and 15001). Guard the full access width in each allowed MEM1
  view or locked cache range before computing a host address. Preserve
  big-endian transfers and the helper path for other accesses, including
  device I/O (C 3562–3642, 3702–3771).
- Flush dirty guest registers before a helper can inspect them or
  halt. Reload registers that the helper can modify on continuation
  (C 2481–2518, 4027–4050). When a new exit truncates a block, repeat
  liveness analysis for the retained prefix. The region builder does
  this for observable FP flags, condition fields and registers that the
  omitted tail would have overwritten (C 15156–15174).
- `CachedInterpreterLink.h` lines 170–191 validates the owner, state,
  epoch and features before dereferencing the completed descriptor.
  `CachedInterpreterBlockCache.cpp` lines 40–46 can rewrite a target
  without advancing the epoch. Validate the live link even on a
  predicted edge. A module handle alone says nothing about its cycles.

## Region compiler

The upstream standalone host reads `aot=1` in `src/core-host.js`
lines 206–222. `src/upstream-discio-worker.js` lines 3433–3438 and
3744 gate activation on tail-call support. `src/aot-orchestrator.js`
line 838 requests translation. The fragment path reuses the block
emitter (C 15167–15175). `src/aot-region-module.js` line 345 assembles
fragments. `prepareAotRegion` in `src/upstream-discio-worker.js` lines
9284–9356 queues bytes and plan metadata.

`ExecuteOneBlock` attempts regions before ordinary dispatch (C 10835).
The fragment owns its PC and cycle updates (C 13564–13575, 15280–15286).
Region result 1 returns to block dispatch at the current PC. Result 2
signals a stop. Result 3 propagates a guest return past the Wasm calls.
Block modules use 1 for a halt (C 4027–4036, 10329–10350).
Give these exit protocols distinct types in Rust.

- `BuildRegionFragment` rejects MMU mode (C 15265–15274). `TryRunRegion`
  requires address translation, big-endian mode, LSQE, clear FE0, FE1
  and XER.SO, and inactive performance monitoring. Reverification checks
  RAM and L1 bases, state layout, code ranges and members (C 10253–10303).
- FP availability and exception mode are separate. With MSR.FP clear
  the fragment can run integer blocks and leave at a block containing
  an FPU operation (C 15387–15404, 15453). Either FE bit blocks region
  entry entirely. [Scene B samples](../../BENCHMARK.md#why-the-shortcut-had-little-effect)
  observed both set at selected operations. The [direct scan](../../BENCHMARK.md#floating-point-exception-modes)
  sees both at every outer mode refusal in B. The generated
  `EmitFpFastPathMsrCondition` emits constant true for region code
  (C 4224–4236). Dropping the entry restriction alone would break
  that assumption, even if every sampled FPSCR enable bit was clear.
  The [separate probe](../../ARCHITECTURE.md#phase-5d-floating-point-exception-modes)
  keeps every enable clear for the full span. See
  `Interpreter/Interpreter_FPUtils.h` lines 28–50 for the FEX summary,
  `PPCTables.cpp` lines 235–236, 369–370 and 445–453 for the excluded
  control operations and C 15137–15165 for prefix reanalysis. These
  two paths are relative to Dolphin's PowerPC directory.

## Phase 4 evidence and Phase 5B checks

The [four-block probe](../../test/join/emit.h) lines 158–176 reuses
identical adjacent register initializers and resets scratch locals.
Each internal transfer still invokes `path_next` and rechecks live state
and links ([dispatch](../../test/join/dispatch.inc) lines 37–70). The
[capture budget](../../test/join/session.h) lines 24–74 estimates retained
body storage up to 64 MiB. It excludes browser-compiled code and table
growth. [Phase 4O](../../BENCHMARK.md#phase-4o-compiled-block-entry)
covered 16.62% and 8.70% of compiled entries through internal transfers.
The ordinary control took less CPU time in every paired period.

1. Compare standalone regions off and on in the same build, with a
   cold preparation pass and separate warm replays in both orders.
   Check installed regions, actual region cycles, total and idle cycles,
   and mode refusals separately. `DolphinWeb_JitRegionStats(0)`
   (C 10824) requests a reset. Confirm `ApplyRegionStatsRequest`
   (C 10201) has applied it on the CPU thread before measuring.
   Take both snapshots on that thread or while it is quiescent.
   Use deltas of the separate cumulative `DolphinWeb_RegionGuardRefusals`
   (C 16045) while stats are on. A filter hit may lack an entry, and
   refusal reasons overlap. Track chaining separately (C 10431–10441).
2. Test budget exhaustion, FP-unavailable entry, helper faults, changed
   heap bases and same-epoch relinking against interpreter state and RAM.
   Time clean runs separately. Reject mismatched clocks, input or pictures.
3. Keep selection and bounded emission in Rust. Leave guest state,
   memory, helpers and link ownership with Dolphin. Measure compiler
   scratch high-water usage, retained bytes, module installations and
   table growth across restores before expanding coverage.
