// SPDX-License-Identifier: GPL-2.0-or-later
// The Rust test harness provides its own panic implementation.
#[cfg(not(test))]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

#[link(wasm_import_module = "region")]
unsafe extern "C" {
    fn read(code: *mut u8, offsets: *mut u32);
    fn publish(
        code: *const u8,
        length: usize,
        offsets: *const u32,
        removed_loads: u32,
        folded_adds: u32,
        probe_offset: usize,
        redirected: u32,
        guards: u32,
        tables: u32,
        forwarded: u32,
        repeats: u32,
        carried: u32,
        words: u32,
        edges: u32,
        escapes: u32,
        swaps: u32,
        #[cfg(feature = "research")] deferred: u32,
        #[cfg(feature = "research")] cycles: u32,
        #[cfg(feature = "research")] lanes: u32,
        #[cfg(feature = "research")] biases: u32,
    );
}

// Either input can select a larger tier.
const BYTES_PER_SLOT: usize = 16;
const MAX_SLOTS: usize = 16_384;
const MAX_INPUT: usize = MAX_SLOTS * BYTES_PER_SLOT;
// Up to 64 self-loops or indirect exits add at most 18 bytes each.
// A self-loop needs 2 label, 9 PC, 4 FP, 2 branch and 1 end byte.
// Local cycles add at most 36 bytes per two bodies or 51 per three.
const GROWTH: usize = 64 * 18;

const GUARDS: Pass = Pass::Compact(region_lowering::lower_guards);
const REGISTERS: Pass = Pass::Compact(region_lowering::lower);
const BRANCHES: Pass = Pass::Compact(region_lowering::lower_branches);
const REPEAT: Pass = Pass::Repeat;
const TABLES: Pass = Pass::Compact(region_lowering::lower_tables);

/// Read once and publish each changed stage synchronously at the same
/// addresses. Bits 0 through 4 indicate guards, registers, branches,
/// repeat and tables in that order. A refusal leaves the prior result live.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn batch_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[
            GUARDS,
            REGISTERS,
            Pass::BranchesBeforeRepeat,
            REPEAT,
            TABLES,
        ],
    )
}

/// Lower up to 256 KiB of code and 16,384 sorted relocation offsets.
/// Return one after a single publication or zero if the fragment is refused.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn lower_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(code_length, relocation_count, &[REGISTERS])
}

/// Run only the conditional branch pass, using the same buffer bounds.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn branches_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(code_length, relocation_count, &[BRANCHES])
}

/// Run only the memory predicate pass, using the same buffer bounds.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn guards_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(code_length, relocation_count, &[GUARDS])
}

/// Replace sparse dispatch comparisons with table lookups.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn tables_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(code_length, relocation_count, &[TABLES])
}

/// Let proven forward edges reuse cached GPRs at the successor.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn forward_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[Pass::Expand(region_lowering::lower_forward)],
    )
}

/// Repeat a proven self-edge locally after the original budget check.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn repeat_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(code_length, relocation_count, &[REPEAT])
}

/// Fold the displacement into normalization on non-updating word accesses.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn word_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[Pass::Expand(region_lowering::lower_word)],
    )
}

/// Materialize the frame only where a branch successor needs it.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn edge_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[Pass::Expand(region_lowering::lower_edge)],
    )
}

/// Bypass a sparse dispatch search for an out-of-range register branch.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn escape_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[Pass::Expand(region_lowering::lower_escape)],
    )
}

/// Share one shuffle mask across repeated four-byte loads.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn swap_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[Pass::Expand(region_lowering::lower_swap)],
    )
}

/// Research only. Bypass a lazy CR store on a proven forward edge.
#[cfg(feature = "research")]
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn deferred_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[Pass::Expand(region_lowering::lower_deferred)],
    )
}

type Compact = fn(&mut [u8], &mut [u32], &mut [u8]) -> Option<region_lowering::Summary>;
type Expand = fn(&[u8], &mut [u32], &mut [u8]) -> Option<region_lowering::Summary>;

enum Pass {
    Compact(Compact),
    Expand(Expand),
    BranchesBeforeRepeat,
    Repeat,
}

fn run(code_length: usize, relocation_count: usize, passes: &[Pass]) -> u32 {
    if code_length == 0 {
        return 0;
    }
    let slots = code_length.div_ceil(BYTES_PER_SLOT).max(relocation_count);
    if slots <= 256 {
        lower::<256, { 4096 + GROWTH }>(code_length, relocation_count, passes)
    } else if slots <= 2048 {
        lower::<2048, { 32768 + GROWTH }>(code_length, relocation_count, passes)
    } else if slots <= MAX_SLOTS {
        lower::<MAX_SLOTS, { MAX_INPUT + GROWTH }>(code_length, relocation_count, passes)
    } else {
        0
    }
}

// Keep window sizes fixed so the host reads and publishes at the same address.
#[inline(never)]
fn lower<const SLOTS: usize, const CAPACITY: usize>(
    code_length: usize,
    relocation_count: usize,
    passes: &[Pass],
) -> u32 {
    let mut storage = [0; CAPACITY];
    let mut relocations = [0; SLOTS];
    let code = &mut storage[..code_length];
    let offsets = &mut relocations[..relocation_count];
    // SAFETY: Both nonoverlapping slices are live for the synchronous copy.
    // The host writes exactly the requested byte and u32 counts into them.
    unsafe { read(code.as_mut_ptr(), offsets.as_mut_ptr()) };
    if matches!(passes, [Pass::Compact(_)]) {
        let mut bits = [[0; BYTES_PER_SLOT / 8]; SLOTS];
        apply(
            passes,
            &mut storage,
            code_length,
            offsets,
            bits.as_flattened_mut(),
        )
    } else {
        apply(
            passes,
            &mut storage,
            code_length,
            offsets,
            &mut [0; CAPACITY],
        )
    }
}

fn apply(
    passes: &[Pass],
    storage: &mut [u8],
    mut length: usize,
    offsets: &mut [u32],
    scratch: &mut [u8],
) -> u32 {
    let mut changed = 0;
    let mut skip_repeat = false;
    for (index, pass) in passes.iter().enumerate() {
        // Repeat can cross a storage tier. Preserve the standalone input
        // limit for tables even when the current buffer has room.
        if length > MAX_INPUT {
            break;
        }
        let code = &mut storage[..length];
        // Only the immediately preceding complete branch scan can rule
        // out a repeat. Standalone calls always run the full analysis.
        let skip = core::mem::take(&mut skip_repeat);
        // Compact passes clear their own bitmap and commit in place.
        // An expansion may leave partial output on refusal. Only a complete
        // result can replace the current body. Both preserve sites on refusal.
        let result = match pass {
            Pass::Compact(compact) => compact(code, offsets, scratch),
            Pass::Expand(expand) => expand(code, offsets, scratch),
            Pass::BranchesBeforeRepeat => {
                let Some(scan) =
                    region_lowering::lower_branches_before_repeat(code, offsets, scratch)
                else {
                    continue;
                };
                skip_repeat = !scan.may_repeat;
                scan.summary
            }
            Pass::Repeat if skip => continue,
            Pass::Repeat => region_lowering::lower_repeat(code, offsets, scratch),
        };
        let Some(summary) = result else {
            continue;
        };
        length = summary.output_bytes;
        let Some(output) = storage.get_mut(..length) else {
            return 0;
        };
        if matches!(pass, Pass::Expand(_) | Pass::Repeat) {
            output.copy_from_slice(&scratch[..length]);
        }
        send(output, offsets, summary);
        changed |= 1 << index;
    }
    changed
}

fn send(output: &[u8], offsets: &[u32], summary: region_lowering::Summary) {
    // SAFETY: The host only reads this checked prefix and the original
    // number of offsets. It copies both before the next pass can run.
    unsafe {
        publish(
            output.as_ptr(),
            output.len(),
            offsets.as_ptr(),
            summary.removed_loads,
            summary.folded_adds,
            summary.probe_offset,
            summary.redirected,
            summary.guards,
            summary.tables,
            summary.forwarded,
            summary.repeats,
            summary.carried,
            summary.words,
            summary.edges,
            summary.escapes,
            summary.swaps,
            #[cfg(feature = "research")]
            summary.deferred,
            #[cfg(feature = "research")]
            summary.cycles,
            #[cfg(feature = "research")]
            summary.lanes,
            #[cfg(feature = "research")]
            summary.biases,
        );
    }
}

/// Research only. Repeat a pair of blocks without redispatch.
#[cfg(feature = "research")]
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn cycle_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[Pass::Expand(region_lowering::lower_cycle)],
    )
}

/// Research only. Reverse words outside the complete load template.
#[cfg(feature = "research")]
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn endian_other_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[Pass::Expand(region_lowering::lower_other_swaps)],
    )
}

/// Research only. Share one mask for both word reversal templates.
#[cfg(feature = "research")]
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn endian_both_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[Pass::Expand(region_lowering::lower_all_swaps)],
    )
}

/// Research only. Store two identical FPR lanes from one scalar local.
#[cfg(feature = "research")]
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn lanes_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[Pass::Expand(region_lowering::lower_lanes)],
    )
}

/// Research only. Fold the MEM1 sign bit into the relocated heap base.
#[cfg(feature = "research")]
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn bias_v1(code_length: usize, relocation_count: usize) -> u32 {
    run(
        code_length,
        relocation_count,
        &[Pass::Expand(region_lowering::lower_bias)],
    )
}
