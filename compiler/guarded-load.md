# A guarded PowerPC word load in Rust

The [gameplay study](gameplay.md) found that 97.6% of matching register
reloads in scene A involved a block containing a memory operation.
That count includes many other instructions. It gives us a reason to test
memory exits, without predicting how often this particular pattern will run.

The [offline compiler](two-blocks.md) now accepts a non-updating `lwz`
at the second entry. The most sensitive case loads into the register
that holds its own address.

```text
A    addi r3, r3, 4
     beq  taken
B    lwz  r3, 0(r3)
     b    done
```

On a successful fallthrough the [optimizer](region-optimizer/src/plan.rs)
can forward the new address in a Wasm local and omit the intermediate
store of r3. If the load needs Dolphin, the [emitter](wasm-emitter/src/probe.rs)
must publish that address first. A direct entry into B always uses the
current guest register. An encoded base of zero means literal zero, even
if A just wrote r0. The destination can be r0.

## Test interface

The generated module owns a single 64 KiB Wasm page. The host supplies
an immutable copy of readable guest RAM for one call. The host must verify
the mapping and freshness of those bytes. The [memory check](wasm-emitter/src/word_load.rs)
can validate the range, alignment and size only.

| Location in exported memory | Contents |
| --- | --- |
| Words 0–247 | Pinned Dolphin test state, including PC at word 47 |
| Words 248–249 | Next PC and signed cycle budget |
| Words 250–251 | Optional counts of GPR reads and writes, excluding the RAM read |
| Words 252–253 | Aligned guest base and byte length of the supplied window |
| Bytes 1,024–65,535 | Guest bytes in big-endian order |

Word indices refer to 32-bit little-endian Wasm values. The window must
fit inside cached MEM1 at `[0x80000000, 0x81800000)` and contain 4 to
64,512 bytes. A zero length disables the fast path. Address calculation
adds the signed displacement with 32-bit wrap. The check uses unsigned
differences to reject a partial or misaligned word before reading memory.
Wasm reads one word and reverses its byte order.

| `run()` result | Next action | Cycles charged |
| --- | --- | ---: |
| 0 | Refuse an unknown PC, exhausted budget, pending exception or incompatible MSR. Leave state untouched. | 0 |
| 1 | Take A's branch and publish its result. | 2 |
| 2 | Stop at B after A exhausts the budget. | 2 |
| 3 | Complete B and branch to the final target. | 4 from A, 2 from B |
| 4 | Retry at B. Keep the state immediately before the load, including any result from A. | 2 from A, 0 from B |

These statuses belong to the offline probe. A miss can reflect an absent
window, a different mapping, an unaligned address or an actual guest
fault. Dolphin determines which operation or exception follows. The
probe cannot provide live address translation, device reads, interrupt
delivery or invalidation. It requires MSR.IR and MSR.DR set and MSR.LE
clear. Neither player installs this module.

## Checks against Dolphin

Run `npm run check:compiler` for the [standalone suite](tests/guarded-load.mjs).
It checks all memory after 144 executions, including the last possible
word, overflow, aliases and register counters. It rejects `lwzu`. Four
additional tests retry in the same instance after the host supplies RAM.
An independent check tries every byte offset of the largest window plus
441 combinations of bases, sizes and offsets around mapping boundaries.
The [compiler job tests](compiler-jobs/tests/two_blocks.rs) exercise short
buffers up to a successful publication within the 1,152-byte workspace.

Use [the pinned checkout](two-blocks.md#reproduce) and run
`npm run test:compiler-oracle` for the [interpreter comparison](../test/compiler-load-oracle.mjs).
It runs baseline and optimized Rust with counters off and on. With the
floating-point result flag setting off and on, the combined results were
as follows.

- 152 inputs, including 144 also compared to the pinned C++ compiler.
  The eight literal-zero base cases stop before an unmapped read.
- 72 of those inputs resumed in Dolphin after a miss. The final state,
  next PC and cycle budget match uninterrupted interpretation.
- Eight additional unmapped loads with the MMU enabled. Dolphin raises a
  data storage interrupt at `0x300`. The test checks the saved address of
  `lwz`, the faulting data address, the preserved destination and the full
  state before and after resumption.

The next measurement is how often a real load consumes a forwarded value
before any helper, and how often it could use a verified mapping. The
[current CPU baseline](baseline.md) still describes the C++ worker.
