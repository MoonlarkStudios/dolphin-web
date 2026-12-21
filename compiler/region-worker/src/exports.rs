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
    // Reserved count positions in the version-one ABI must remain zero.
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
        _reserved_forwarded: u32,
        repeats: u32,
        carried: u32,
        _reserved_words: u32,
        _reserved_edges: u32,
        _reserved_escapes: u32,
        _reserved_swaps: u32,
    );
}

// Either input can select a larger tier.
const BYTES_PER_SLOT: usize = 16;
const MAX_SLOTS: usize = 16_384;
const MAX_INPUT: usize = MAX_SLOTS * BYTES_PER_SLOT;
// At most 64 loops can add two label bytes, a nine-byte PC check,
// a four-byte FP predicate, a two-byte branch and one end each.
const GROWTH: usize = 64 * 18;

const GUARDS: Pass = Pass::Compact(region_lowering::lower_guards);
const REGISTERS: Pass = Pass::Compact(region_lowering::lower);
const BRANCHES: Pass = Pass::Compact(region_lowering::lower_branches);
const REPEAT: Pass = Pass::Expand(region_lowering::lower_repeat);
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
        &[GUARDS, REGISTERS, BRANCHES, REPEAT, TABLES],
    )
}

type Compact = fn(&mut [u8], &mut [u32], &mut [u8]) -> Option<region_lowering::Summary>;
type Expand = fn(&[u8], &mut [u32], &mut [u8]) -> Option<region_lowering::Summary>;

enum Pass {
    Compact(Compact),
    Expand(Expand),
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
    apply(
        passes,
        &mut storage,
        code_length,
        offsets,
        &mut [0; CAPACITY],
    )
}

fn apply(
    passes: &[Pass],
    storage: &mut [u8],
    mut length: usize,
    offsets: &mut [u32],
    scratch: &mut [u8],
) -> u32 {
    let mut changed = 0;
    for (index, pass) in passes.iter().enumerate() {
        // Repeat can cross a storage tier. Preserve the standalone input
        // limit for tables even when the current buffer has room.
        if length > MAX_INPUT {
            break;
        }
        let code = &mut storage[..length];
        // Compact passes clear their own bitmap and commit in place.
        // An expansion may leave partial output on refusal. Only a complete
        // result can replace the current body. Both preserve sites on refusal.
        let result = match pass {
            Pass::Compact(compact) => compact(code, offsets, scratch),
            Pass::Expand(expand) => expand(code, offsets, scratch),
        };
        let Some(summary) = result else {
            continue;
        };
        length = summary.output_bytes;
        let Some(output) = storage.get_mut(..length) else {
            return 0;
        };
        if matches!(pass, Pass::Expand(_)) {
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
            0,
            summary.repeats,
            summary.carried,
            0,
            0,
            0,
            0,
        );
    }
}
