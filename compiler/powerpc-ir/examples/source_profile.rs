// SPDX-License-Identifier: GPL-2.0-or-later
//! Test-only Wasm adapter for classifying a bounded, copied PowerPC range.
//! A classification cannot authorize compilation or installation.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod wasm {
    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    #[link(wasm_import_module = "source")]
    unsafe extern "C" {
        fn read(words: *mut u32, count: usize);
    }

    /// Reuse the exact single-GPR assignment vocabulary in offline call studies.
    // SAFETY: This standalone Wasm module defines the export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn integer_op_v1(word: u32) -> u32 {
        u32::from(powerpc_ir::IntegerOp::decode(word).is_some())
    }

    /// The host supplies numeric words, never a pointer into guest memory.
    // SAFETY: This standalone Wasm module defines the export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn vocabulary_v1(entry: u32, count: usize) -> u32 {
        if count == 0 || count > 4096 {
            return 0;
        }
        let mut buffer = [0; 4096];
        let words = &mut buffer[..count];
        // SAFETY: The synchronous import copies into exactly this slice
        // without reentering the instance or retaining the pointer.
        unsafe { read(words.as_mut_ptr(), count) };
        powerpc_ir::classify(entry, words).map_or(0, |category| category as u32)
    }
}
