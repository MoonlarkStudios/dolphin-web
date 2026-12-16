# Prior art for a browser PowerPC compiler

Both [JIT64](jit64.md) and [JITArm64](jitarm64.md) can keep guest values
live across a conditional fallthrough. The [existing port](wasm.md) already
implements a block JIT, a region translator and a fallback interpreter.
The question for a new backend is which work can safely disappear
between guest instructions. These projects offer designs to test.
Their performance figures would not predict ours.

## Where to stop compiling

[v86](https://github.com/copy/v86/blob/master/docs/how-it-works.md)
uses the interpreter to discover entries and frequently executed pages.
It separates block discovery from emission and describes browser memory
pressure from large functions with many targets and long-lived locals.

**Adopt** a planning pass before emission. Count both outcomes of each
eligible branch. Limit guest operations, exits, live values and emitted
bytes independently. Measure how much execution those limits cover.
Extending a path by a fixed number of blocks can add cold code to
every compilation.

[V8's tail-call description](https://v8.dev/blog/wasm-tail-call)
explains the stack behavior of `return_call` and `return_call_indirect`.
The pinned region translator already uses tail calls. They can bound
call depth but do not preserve a caller's Wasm locals in the callee.
For the first experiment, keep the conditional branch and its fallthrough
in one function. Count any calls back to the dispatcher separately.

## What an exit must know

[QEMU's translation blocks](https://www.qemu.org/docs/master/devel/tcg.html)
associate compiled code with CPU state assumptions and track links
for invalidation. An interrupt may need attention before control can
continue into another block. The [TCG helper contract](https://www.qemu.org/docs/master/devel/tcg-ops.html)
describes when a helper can read or change guest state or raise an
exception.

**Adopt** explicit state obligations on each exit. Start with every
unknown helper ending the compiled path. Relax a boundary only with
evidence about the state it reads, writes and can expose on failure.
A source range, feature or mapping change can invalidate code even if
the PC and predicted successor are unchanged. Native code patching
stays with the native backends.

## How to distinguish compiler bugs

PPSSPP separates its [MIPS frontend](https://github.com/hrydgard/ppsspp/blob/master/Core/MIPS/IR/IRFrontend.cpp),
[optimization passes](https://github.com/hrydgard/ppsspp/blob/master/Core/MIPS/IR/IRPassSimplify.cpp)
and [intermediate representation interpreter](https://github.com/hrydgard/ppsspp/blob/master/Core/MIPS/IR/IRInterpreter.cpp).
A small executable intermediate representation (IR) makes it possible
to test the compiler before involving the browser.

**Adopt** separate comparisons at each step, always retaining Dolphin's
interpreter as the independent reference.

| Comparison | First place to investigate on mismatch |
| --- | --- |
| Interpreter vs unoptimized IR | Decoding, instruction semantics, exit state or cycle accounting |
| Unoptimized vs optimized IR | Liveness, removed writes or reordered effects |
| Optimized IR vs generated Wasm | Emission, import layout or host binding |
| Isolated module vs live dispatch | Installation, invalidation, helper behavior or timing |

Matching the IR alone could reproduce the same translation error twice.
Use the same initial state and compare all observable results, including
the effects of a partially completed path.

## What static PowerPC recompilers can teach us

[Wii Recomp](https://github.com/Zontex/wii-recomp) describes discovering
code from control flow and recovering missed code through interpretation.
[XenonRecomp](https://github.com/hedge-dev/XenonRecomp) describes how
indirect transfers complicate function boundaries and uses per-title
configuration to resolve some cases. Its target is Xbox 360.

**Adopt** counts of executed instructions that discovery missed and
report why compiled code returned to the interpreter. Keep an unknown
target legal. A general-purpose player must work with dynamically loaded
code and cannot require a new native build or a hand-edited jump table
for each disc.

## Rust tooling

[wasm-encoder](https://docs.rs/wasm-encoder/latest/wasm_encoder/struct.Module.html)
and [wasmparser](https://docs.rs/wasmparser/latest/wasmparser/struct.Validator.html)
are candidates for reference emission and structural validation in
native tests. Neither is a dependency of the [workspace prototype](../src/lib.rs).
Before putting an encoder in the worker, measure temporary allocations
as well as the final byte count. A growing vector can have more capacity
than requested even with [exact reservation](https://doc.rust-lang.org/alloc/vec/struct.Vec.html#method.try_reserve_exact).
A structurally valid module still needs the correct helper types, memory
contract and PowerPC behavior.
