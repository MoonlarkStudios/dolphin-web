// SPDX-License-Identifier: GPL-2.0-or-later
//! Isolated register restore emitter for the linked synthetic oracle.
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
        fn read(data: *mut u32, count: usize);
        fn publish(data: *const u8, length: usize);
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
        unsafe { read(words.as_mut_ptr(), count) };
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
