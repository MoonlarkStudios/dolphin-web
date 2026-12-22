# Register forwarding in the first Rust compiler probe

The [Rust compiler](compiler-jobs/src/request.rs) accepts four PowerPC
instructions and produces an executable Wasm module. This is an offline
correctness experiment. Neither browser player loads the worker. The
[gameplay baseline](baseline.md) remains the performance reference.

## What changed

A block adds a signed immediate to a register, then tests a condition
register bit. On fallthrough, a second block adds another immediate and
branches out of the region. For example, both additions can use r3.

```text
A    addi r3, r3, 5
     beq  taken
B    addi r3, r3, 1
     b    done
```

With r3 initially 10, an ordinary A → B execution should leave 16.
The [optimizer](region-optimizer/src/plan.rs) keeps 15 in a Wasm local,
avoiding one store and one reload. Two independent decisions govern
the edge. Forward the first result if B actually reads it. Omit A's
store on that edge if B overwrites the same register. Writing r0 is
legal, but an `addi` source encoded as zero always means literal zero.

| Execution | Visible r3 | Next PC | Cycles charged |
| --- | ---: | --- | ---: |
| Enter A and take the branch | 15 | taken | 2 |
| Fall through with only one or two cycles left on entry | 15 | B | 2 |
| Fall through with at least three cycles left on entry | 16 | done | 4 |
| Enter B directly with r3 reset to 10 | 11 | done | 2 |

The first two exits must publish A's value. The direct entry must
load its own input. Each block charges two cycles before the next
budget check, so a short slice can finish with a negative downcount.

## Comparison with Dolphin

The [CPU-only test](../test/compiler-oracle.mjs) uses the tracked
interpreter and C++ translator from the [pinned port](../scripts/runtime.json).
It verifies the upstream revision, JS and Wasm artifact digests, helper
sources, code generation mask and floating-point result flag (FPRF) setting.
The browser's patched mode 30 worker is outside this comparison.

There are 64 synthetic programs covering both branch polarities and all
32 condition bits. Each has eight executions covering both entries,
branch outcomes and short budgets. Each test starts with the interpreter.
It compares all 248 state words, next PC and remaining budget with each
of four alternatives, both with counters off and on. The Rust modules
also have to return the expected exit reason. Repeating with FPRF off
and on gives 1,024 interpreter comparisons and 8,192 candidate executions.
These integer programs leave floating-point state unchanged.

**Executed Wasm accesses to the guest register file per FPRF setting**.
Both settings gave identical counts.

| Variant | Loads | Stores | Total |
| --- | ---: | ---: | ---: |
| Pinned C++ output | 920 | 640 | 1,560 |
| Same C++ output with destination-only loads removed | 494 | 640 | 1,134 |
| Rust with explicit writes at both block boundaries | 494 | 640 | 1,134 |
| Rust with forwarding and delayed stores | 398 | 612 | 1,010 |

The [C++ output probe](../test/gpr-traffic/instrument.mjs) decodes the
fixture's Wasm instructions and checks register slots, local indices
and relocation sites before inserting counters. For the second row
it replaces only the fully overwritten destination loads with no-ops,
preserving byte offsets. It leaves the original fragment intact. This
control exercises a change to emitted bytes in the test harness. The
C++ source and production modules are unchanged.

Of the 640 executed blocks, 426 loaded a destination they never read.
Eliminating those loads accounts for most of the difference with the
original C++ output. Across 128 executed A → B fallthroughs, 96 read
the value that A wrote and 28 overwrote A's destination. The two sets
can overlap. The optimized Rust output removed those 96 reloads and 28
stores, a further 10.9% of register accesses relative to the Rust control.

The fixture deliberately includes many forwarding opportunities. These
counts describe Wasm instructions, independent of what the browser may
eliminate or combine when generating machine code. See the
[gameplay probe](gameplay.md) for how often the current worker loads
an overwritten destination or reloads a value on a conditional edge.
The CPU impact requires a separate timing experiment.

## Boundaries and failure cases

- The [decoder](powerpc-ir/src/region.rs) accepts `addi`, relative `bc`
  with BO 4 or 12, either `addi` or a [guarded `lwz`](guarded-load.md),
  and a relative `b`. It rejects links, internal targets, misaligned or
  wrapping code addresses and every other instruction shape.
- The [adapter](compiler-worker/src/exports.rs) takes a PC, four numeric
  instruction words and two flags through `compile_v1`. Bit 0 enables
  optimization and bit 1 requests counters. It reserves 1,152 bytes for
  the copied instructions, staged body and output. The host copies the
  result synchronously during `publish`. A failed job publishes nothing.
- The [emitter](wasm-emitter/src/probe.rs) produces a standalone function
  with private memory and no imports. It refuses an unknown entry, a
  nonpositive starting budget, pending exceptions, or an unsupported
  translation or byte order setting without modifying state. The Dolphin
  comparison fixes MSR to `0x2032` and clears XER.SO. The offline ABI
  has no live interrupts, helper calls, access to Dolphin's RAM or
  invalidation. The load fixture reads a private copy of guest bytes.
- The [standalone tests](tests/two-blocks.mjs) cover refusals, reused
  instances, aliasing and wrapping arithmetic independently of the
  upstream core. [Native tests](compiler-jobs/tests/two_blocks.rs)
  exercise insufficient capacity, malformed inputs and workspace reuse.

## Emitting a Dolphin fragment

The [second emitter](wasm-emitter/src/fragment.rs) translates the
integer form `addi; bc; addi; b` directly from four instruction words.
It emits the entire function body, local declarations and both tail
call sites. Dolphin supplies the assembler and state. The Rust body
uses the same [register plan](region-optimizer/src/plan.rs) as the
standalone module. It declines the `lwz` form.

The [CPU comparison](../test/rust-regions/direct-oracle.mjs) first
loads a synthetic program into guest RAM and asks Dolphin's production
region translator to accept its hashed range. It checks the current
compiler key, state layout, heap bases and ownership of both entries
after claiming. It checks the instruction bytes again against RAM and
the original range hash. The C++ fragment supplies a control and confirms
eligibility. Its generated bytes never enter the Rust compiler.

The host pins compiler version 37, both tested mode and layout pairs,
and the separate state offsets for PC, NPC and downcount. The
[worker](compiler-worker/src/exports.rs) takes the entry, four numeric
words, layout and optimization flag through `fragment_v1`. The
[job](compiler-jobs/src/fragment.rs) reserves 536 bytes, including a
24-byte header. The [adapter](../test/rust-regions/direct.js) verifies
the header and both padded relocation sites before assembly. Unsupported
input produces no publication.

The function takes a state pointer and returns a region status. It
refuses XER.SO and unknown entries with status 1. It tests the selected
bit in Dolphin's internal condition-register representation. Each block
charges two cycles before checking the signed remaining budget. At
expiry it stores the next PC in PC and NPC, stores downcount and
returns 0. An exit with budget remaining publishes the same state
before tail-calling the dispatcher for A's taken branch or the jump
target for B. Entry at B ignores any result A could have supplied.

- The [isolated test](tests/direct.mjs) checks 256 executions with
  different statuses at the two tail calls, budget wraparound, direct
  entry, refusal and full-memory comparison.
- The interpreter, original C++ fragment and both Rust plans agreed
  on 2,324 cases across the two floating-point result flag settings.
  Each setting covered all 32 condition bits and both polarities.
  Twenty cases linked C++ successors to exercise transfer and expiry
  at each exit. The test also rejected stale code, mismatched keys,
  changed ranges and trimmed entry claims.

This is an isolated CPU test. It has no concurrent restore, code
invalidation or worker installation. It does not measure gameplay.

## Reproduce

Use Node.js 22 or newer and the [pinned Rust toolchain](rust-toolchain.toml).
From the project root, `npm run check:compiler` runs the standalone
suite offline. To include the Dolphin comparison, point `DOLPHIN_SOURCE`
at a clean checkout of the pinned port, or use `vendor/wasm-dolphin`.

```sh
npm run test:compiler-oracle
```

This command includes the standalone suite and uses no game media, GPU
or locally linked Dolphin binary.
