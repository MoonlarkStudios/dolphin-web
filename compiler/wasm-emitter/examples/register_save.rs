// SPDX-License-Identifier: GPL-2.0-or-later
//! Isolated adapter for a direct register save inside a checked Dolphin
//! dispatch shell. The two calls use private, synchronous copy buffers.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod wasm {
    use region_optimizer::RegisterSave;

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

    /// Verify the original entry, insertion site, charge and return.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn register_save_slot_v1(length: usize) -> u32 {
        let mut code = [0; 262144];
        if !(1..=code.len()).contains(&length) {
            return 0;
        }
        // SAFETY: The host copies length bytes synchronously into the
        // bounded buffer without retaining the address or reentering.
        unsafe { read(code.as_mut_ptr(), length) };
        let mut slots = [0; 4];
        if region_lowering::register_save_slot(&code[..length], &mut slots) != Some(2) {
            return 0;
        }
        // SAFETY: The host copies both initialized pairs before returning.
        unsafe { publish(slots.as_ptr().cast(), core::mem::size_of_val(&slots)) };
        1
    }

    /// Emit a guarded prefix with a RAM relocation and two probe offsets.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn register_save_v1(count: usize, cycles: u32, pc: u32) -> u32 {
        const HEADER: usize = (5 + RegisterSave::MAX_WORDS) * size_of::<u32>();
        let mut words = [0_u32; RegisterSave::MAX_WORDS];
        if !(1..=words.len()).contains(&count) {
            return 0;
        }
        // SAFETY: The host copies count aligned u32 words synchronously
        // without retaining the address or reentering.
        unsafe { read(words.as_mut_ptr().cast(), count) };
        let mut output = [0; HEADER + 32768];
        let mut calls = [0; RegisterSave::MAX_WORDS];
        let Some(code) = wasm_emitter::emit_register_save(
            &words[..count],
            pc,
            cycles,
            &mut output[HEADER..],
            &mut calls,
        ) else {
            return 0;
        };
        let fields = [
            code.heap as u32,
            code.hot as u32,
            code.fallback as u32,
            code.locals,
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
        // SAFETY: The host copies exactly the initialized header and prefix
        // while output is live. The emitter bounds length by the given slice.
        unsafe { publish(output[start..].as_ptr(), HEADER + code.length - start) };
        1
    }
}
