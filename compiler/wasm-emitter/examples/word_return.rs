// SPDX-License-Identifier: GPL-2.0-or-later
//! Direct compilation of one verified two-entry fragment.
//! The host owns the snapshot, original function and relocations.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod wasm {
    use powerpc_ir::WordReturn;

    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    #[link(wasm_import_module = "region")]
    unsafe extern "C" {
        fn read(words: *mut u32, count: usize);
        fn publish(bytes: *const u8, length: usize);
    }

    /// Publish two relocation offsets and three marker positions followed
    /// by the public function body. All offsets are body-relative.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn word_return_v1(count: usize, pc: u32) -> u32 {
        const HEADER: usize = 5 * size_of::<u32>();
        let mut words = [0; 6];
        if count != words.len() {
            return 0;
        }
        // SAFETY: The synchronous host fills six words without retaining
        // the pointer or reentering this module.
        unsafe { read(words.as_mut_ptr(), words.len()) };
        let Some(path) = WordReturn::decode(&words) else {
            return 0;
        };
        let mut out = [0; HEADER + 1024];
        let Some(code) = wasm_emitter::emit_word_return(&path, pc, &mut out[HEADER..]) else {
            return 0;
        };
        let fields = [
            code.heap,
            code.delegate,
            code.hot,
            code.second,
            code.fallback,
        ];
        for (slot, value) in out[..HEADER].chunks_exact_mut(4).zip(fields) {
            slot.copy_from_slice(&(value as u32).to_le_bytes());
        }
        // SAFETY: The host copies only the initialized prefix and emitted
        // body synchronously while the array is live.
        unsafe { publish(out.as_ptr(), HEADER + code.length) };
        1
    }
}
