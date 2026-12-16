# Memory ownership for the Rust compiler

**Use a private compiler workspace.** A compiler job needs a stable
description of the code, a bounded area for analysis and space to emit
bytes. It never needs a live pointer to Dolphin's CPU or RAM.

## What the current probes account for

The [Phase 5B standalone probe](../../BENCHMARK.md#what-the-regions-ran)
counted **136.73 MiB in A and 151.21 MiB in B** at module installation.
These are sums of accepted Wasm byte lengths. There were no drops in
the measured replays. The browser can retain both source bytes and
compiled code. Cache storage, active module references, table entries,
worker memory and peak process memory still require separate accounting.
Guest cycle coverage does not identify how many installed bytes were used.

The [Phase 4O measurements](../../BENCHMARK.md#phase-4o-compiled-block-entry)
retained compiled bodies during training and installed up to 128 paths.
These are the two `entry` execution trials for each scene, excluding
the tracking and lookup controls. The figures come from the existing
replays. No games ran against the Rust prototype.

| Scene | Order | Captured bytes | Emitted bytes installed | Paths | Freeze ms |
| --- | --- | ---: | ---: | ---: | ---: |
| A | Forward | 22,486,840 | 719,090 | 128 | 13.05 |
| A | Reverse | 22,486,840 | 719,090 | 128 | 12.23 |
| B | Forward | 14,902,900 | 327,126 | 128 | 15.92 |
| B | Reverse | 14,899,485 | 327,126 | 128 | 16.66 |

To reproduce the table, run the [two matched lists](../../test/desktop/README.md#compare-compiled-block-entry)
in both orders. In each result select `target === 'direct-entry'` and
read `guest.join` fields `captured`, `bytes`, `installed` and `compileMs`.
The [timer](../../test/join/install.inc) covers selection, emission,
installation and cleanup inside `freeze`. It excludes training.

[Session::retain](../../test/join/session.h) accounts for body objects
and their vector capacities against 64 MiB. The count spans candidates
captured before restore and during training. It excludes the sparse
index, selector, pending body, allocation overhead and temporary copies.
`bytes` sums the successful modules' binary lengths. These counters cover
different populations and lifetimes. Their ratio cannot predict savings
or peak memory.

**Measure selection before capture.** Collect edge frequencies and
dependency identities first. For selected candidates, ask Dolphin to
analyze the original code again and verify it still matches. Compare
the cost of that extra analysis with retaining all candidates. Record
declined jobs and lost coverage alongside memory savings.

## Direct region transfers

The [Rust quote](../src/regions.rs) checks seven unsigned counts through
an [isolated Wasm export](../region-policy/src/lib.rs). A zero result
declines the job. Each admitted transfer costs its module length plus
four bytes per entry PC, eight per range and twelve per member. The
ceilings are 16 MiB per job, 192 MiB per session, 256 modules and 524,288
entry PCs. Checked arithmetic prevents a wrapped size from passing.

The [queue](../../browser/region-queue.js) owns the cumulative totals.
It packs metadata and code into a single temporary engine allocation.
Dolphin copies them before returning. The host frees the allocation
even if submission throws. Charges survive restore and CPU rejection.
Closing the player discards the session. The limits apply after
translation and cover neither peak process memory nor the lifetime of
code installed in the VM.

## Ownership and limits

| Owner | What it retains | Release or refusal |
| --- | --- | --- |
| Dolphin emulation thread | CPU state, guest memory, code ranges, live links and slots | Invalidate dependents on code or mapping changes. Keep active calls valid through return. |
| Host queue | Request identities and owned input or result buffers in transit | Bound both job count and total bytes before copying. Continue ordinary execution if admission fails. |
| Rust worker | One decoded snapshot, scratch and bounded output per workspace | Decline oversized jobs before mutation. Reuse storage after the last result borrow ends. |
| Browser engine | Compiled code, instances and runtime allocation overhead | Track retained references, table length and browser memory separately. Releasing a buffer does not reclaim installed code. |

For the pinned port, the ordinary block installer appends handles. The
region path can release fragment slots for reuse. See the [port source
convention](wasm.md#which-code-runs) and C lines 122–131, 231–276, 308–354
and 9568–9585. Count slots consumed even if publication fails after
[table growth](https://developer.mozilla.org/en-US/docs/WebAssembly/Reference/JavaScript_interface/Table/grow).
Stop new installation at the session limit. A restore in the same engine
must not reset the count of still-allocated slots.

## Proposed handoff

1. The CPU thread selects a candidate. Snapshot only decoded fields,
   cycle and effect information, feature assumptions, entry PC, physical
   source ranges and code identities. Include the engine and compiler
   revisions, layout and helper ABI identity, session, generation and
   request number. Keep the live dependency records with Dolphin.
2. Transfer a dedicated [ArrayBuffer](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects)
   to a worker. The receiver owns it after transfer. Budget for the
   staging copy into the workspace and the result copy out. Never
   transfer the engine's memory or expose the worker's scratch storage.
3. Return bytes and exit metadata. The emulation thread validates the
   request and every dependency again at a safe installation point.
   Reject late, duplicate, cancelled or stale results. Recheck the live
   target on each external transfer, including [same-epoch relinking](../../ARCHITECTURE.md#compiler-and-execution-research).
   A readiness flag or a matching PC alone is insufficient.
4. Bind the current memory and helpers on the executing thread. Publish
   an entry only after successful validation, instantiation and slot
   assignment. On restore, discard unpublished work from the old
   generation. On invalidation, unlink immediately and retire references
   after active invocations return. On shutdown, drain or cancel
   outstanding work and destroy the worker.

A separate [Rust wasm32 module](https://doc.rust-lang.org/rustc/platform-support/wasm32-unknown-unknown.html)
keeps the compiler independent of Dolphin's Emscripten allocator and
[toolchain ABI](https://doc.rust-lang.org/rustc/platform-support/wasm32-unknown-emscripten.html).
The host would start the worker. Only **generated guest modules** import
[Dolphin's shared memory](wasm.md#state-and-memory-contracts). The worker
handoff above is a proposal. The current [Rust implementation](../src/lib.rs)
covers only per-job storage. Its bound excludes the stack, transport,
multiple workers, browser compilation and installed code.

For the next measurements, record peak live bytes by owner, queue depth,
refusal reason, first compile latency, installation time, executable
slots and the trend across repeated restores. Measure simultaneous
occupancy. Adding peaks from different times would overstate the total.
