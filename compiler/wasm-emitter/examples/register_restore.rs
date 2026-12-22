// SPDX-License-Identifier: GPL-2.0-or-later
//! Isolated register restore scanner and emitter for linked comparisons.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod wasm {
    use region_optimizer::RegisterRestore;

    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    #[link(wasm_import_module = "region")]
    unsafe extern "C" {
        // Counts are in elements of the input view, output lengths in bytes.
        fn read(data: *mut u8, count: usize);
        fn publish(data: *const u8, length: usize);
    }

    /// Check the unassembled frame and locate the exact expression to wrap.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn register_restore_slot_v1(length: usize, pc: u32) -> u32 {
        const HEADER: usize = 22 * size_of::<u32>();
        let mut input = [0; HEADER + 262144];
        if !(1..=input.len() - HEADER).contains(&length) {
            return 0;
        }
        // SAFETY: The host copies the little-endian words and code bytes
        // synchronously without retaining the address or reentering.
        unsafe { read(input.as_mut_ptr(), HEADER + length) };
        let (header, code) = input[..HEADER + length].split_at(HEADER);
        let words = core::array::from_fn(|i| {
            let at = 4 * i;
            u32::from_le_bytes([header[at], header[at + 1], header[at + 2], header[at + 3]])
        });
        let Some(slot) = region_lowering::register_restore_slot(code, pc, &words) else {
            return 0;
        };
        // SAFETY: The host copies the three initialized words synchronously.
        unsafe { publish(slot.as_ptr().cast(), core::mem::size_of_val(&slot)) };
        1
    }

    /// Read guest words, then publish offsets and the unassembled prefix.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn register_restore_v1(count: usize, pc: u32, cycles: u32, simd: u32) -> u32 {
        const HEADER: usize = (4 + RegisterRestore::MAX_WORDS) * size_of::<u32>();
        let mut words = [0; RegisterRestore::MAX_WORDS];
        if !(1..=words.len()).contains(&count) || simd > 1 {
            return 0;
        }
        // SAFETY: The host copies count aligned words synchronously into
        // the bounded buffer and neither reenters nor retains the pointer.
        unsafe { read(words.as_mut_ptr().cast(), count) };
        let mut output = [0; HEADER + 32768];
        let mut calls = [0; RegisterRestore::MAX_WORDS];
        let Some(code) = wasm_emitter::emit_register_restore(
            &words[..count],
            pc,
            cycles,
            simd != 0,
            &mut output[HEADER..],
            &mut calls,
        ) else {
            return 0;
        };
        let fields = [
            code.heap as u32,
            code.hot as u32,
            code.fallback as u32,
            code.calls as u32,
        ];
        let start = HEADER - (fields.len() + code.calls) * size_of::<u32>();
        let offsets = calls[..code.calls].iter().copied();
        for (slot, value) in output[start..HEADER]
            .chunks_exact_mut(4)
            .zip(fields.into_iter().chain(offsets))
        {
            slot.copy_from_slice(&value.to_le_bytes());
        }
        // SAFETY: The header and the emitted prefix are initialized.
        // The host copies them synchronously while output remains live.
        unsafe { publish(output[start..].as_ptr(), HEADER + code.length - start) };
        1
    }
}
