// SPDX-License-Identifier: GPL-2.0-or-later
//! Diagnostic Wasm module. Return insertion sites separately from the
//! lowering ABI so that timed workers never need a profiling import.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "region_census/call_order.rs"]
mod call_order;

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "region_census/transfer_ranges.rs"]
mod transfer_ranges;

#[cfg(target_arch = "wasm32")]
mod wasm {
    // The Rust test harness provides its own panic implementation.
    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    #[link(wasm_import_module = "census")]
    unsafe extern "C" {
        fn read(code: *mut u8, length: usize);
        fn sites(records: *const u32, pairs: usize);
    }

    /// Copy one validated list of (instruction offset, counter) pairs to
    /// the synchronous host. Return zero on refusal without publishing.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn census_v1(length: usize) -> u32 {
        run(length, region_lowering::census)
    }

    /// Locate activations, internal block starts, returns and dispatch misses.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn multi_entry_v1(length: usize) -> u32 {
        run(length, region_lowering::multi_entry)
    }

    /// Verify the single FP-guarded entry and original return charge.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn paired_slot_v1(length: usize) -> u32 {
        run(length, region_lowering::paired_slot)
    }

    /// Verify the original caller and locate its guarded insertion point.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn paired_call_slot_v1(
        length: usize,
        block_pc: u32,
        target_pc: u32,
        continuation_pc: u32,
    ) -> u32 {
        run(length, |code, out| {
            region_lowering::paired_call_slot(code, block_pc, target_pc, continuation_pc, out)
        })
    }

    /// Verify the two adjacent word-return entries and their cycle charges.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn word_return_slot_v1(length: usize) -> u32 {
        run(length, region_lowering::word_return_slot)
    }

    /// Return just the candidate locations for adjacent word accesses.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn words_v1(length: usize) -> u32 {
        run(length, region_lowering::word_runs)
    }

    /// Classify the chosen constant successors in the original fragment.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn loops_v1(length: usize) -> u32 {
        run(length, region_lowering::loop_edges)
    }

    /// Count entrances by exit shape and accesses by base-register use.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn effects_v1(length: usize) -> u32 {
        run(length, region_lowering::effects)
    }

    /// Count marked returns and outcomes of nested calls.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn calls_v1(length: usize) -> u32 {
        run(length, region_lowering::calls)
    }

    /// Return eight pairs for each direct or unconditional linked register call.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn transfers_v1(length: usize) -> u32 {
        run(length, region_lowering::transfers)
    }

    /// Preserve verified exit boundaries for a post-lowering diagnostic.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn transfer_ranges_v1(length: usize) -> u32 {
        run(length, super::transfer_ranges::locate)
    }

    /// Return eighteen pairs per verified direct call in original body order.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn call_order_v1(length: usize, normal_first: u32) -> u32 {
        if normal_first > 1 {
            return 0;
        }
        run(length, |code, out| {
            super::call_order::rewrite(code, normal_first != 0, out)
        })
    }

    /// Verify a one-instruction blr and publish its sole entry and cost.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn return_leaf_v1(length: usize) -> u32 {
        run(length, region_lowering::return_leaf)
    }

    /// Compile a guarded transfer to a separately verified return leaf.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn return_inline_v1(
        length: usize,
        block_pc: u32,
        target_pc: u32,
        continuation_pc: u32,
    ) -> u32 {
        run(length, |code, out| {
            region_lowering::return_inline(code, block_pc, target_pc, continuation_pc, out)
        })
    }

    /// Weight actual register traffic and candidate direct transfers.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn carry_v1(length: usize) -> u32 {
        run(length, region_lowering::carry)
    }

    /// Locate canonical register runs inside a linked owner. Offset bit
    /// 31 marks reloads. The other word is the full 32-bit GPR mask.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn register_copies_v1(length: usize) -> u32 {
        run(length, region_lowering::register_copies)
    }

    /// Return three pairs per block in the original discovery order.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn expression_slots_v1(length: usize) -> u32 {
        run(length, |code, out| {
            region_lowering::expression_slots(code, out)?.checked_mul(3)
        })
    }

    /// Return eight pairs per block for the leading cached word loads.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn expression_loads_v1(length: usize) -> u32 {
        run(length, |code, out| {
            region_lowering::expression_loads(code, out)?.checked_mul(8)
        })
    }

    /// Return three pairs per ungated direct branch between expressions.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn expression_edges_v1(length: usize) -> u32 {
        run(length, |code, out| {
            region_lowering::expression_edges(code, out)?.checked_mul(3)
        })
    }

    /// Measure structural candidates separately from the compiler.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn expressions_v1(length: usize) -> u32 {
        run(length, |code, out| {
            let count = region_lowering::expression_census(code, out)?;
            // Retain the first experiment's bins. Comparisons counted as
            // other static exits before the CR writer was available.
            for pair in out.get_mut(..2 * count)?.chunks_exact_mut(2) {
                if matches!(pair[1], 8 | 9) {
                    pair[1] = 3;
                }
            }
            Some(count)
        })
    }

    /// Separate compare-and-branch visits from other static exits.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn compares_v1(length: usize) -> u32 {
        run(length, region_lowering::expression_census)
    }

    type Scan<'a> = dyn Fn(&[u8], &mut [u32]) -> Option<usize> + 'a;

    fn run(length: usize, scan: impl Fn(&[u8], &mut [u32]) -> Option<usize>) -> u32 {
        match length {
            0 => 0,
            1..=4096 => inspect::<256>(length, &scan),
            4097..=32768 => inspect::<2048>(length, &scan),
            32769..=262144 => inspect::<16384>(length, &scan),
            _ => 0,
        }
    }

    // Allow one pair per eight input bytes. The largest tier consumes
    // 512 KiB for code and results together. Keep it out of shorter calls.
    #[inline(never)]
    fn inspect<const SLOTS: usize>(length: usize, scan: &Scan<'_>) -> u32 {
        let mut storage = [[0; 16]; SLOTS];
        let mut records = [[0; 4]; SLOTS];
        let code = &mut storage.as_flattened_mut()[..length];
        // SAFETY: The synchronous host fills only this live slice and
        // cannot reenter the module or retain its pointer.
        unsafe { read(code.as_mut_ptr(), code.len()) };
        let records = records.as_flattened_mut();
        let Some(count) = scan(code, records) else {
            return 0;
        };
        if count == 0 || count > records.len() / 2 {
            return 0;
        }
        // SAFETY: The host copies exactly two words per approved pair
        // before this call returns and the scratch frame is released.
        unsafe { sites(records.as_ptr(), count) };
        1
    }
}
