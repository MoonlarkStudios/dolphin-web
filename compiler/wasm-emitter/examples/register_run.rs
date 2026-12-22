// SPDX-License-Identifier: GPL-2.0-or-later
//! Private adapter for independent checks of the original owner frames
//! and direct compilation of each contiguous suffix of the verified run.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod wasm {
    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    #[link(wasm_import_module = "region")]
    unsafe extern "C" {
        fn read(data: *mut u8, count: usize);
        fn publish(data: *const u8, bytes: usize);
    }

    /// Check the frame and charge. A final owner must return through LR.
    // SAFETY: This export belongs only to the standalone analysis module.
    #[unsafe(no_mangle)]
    pub extern "C" fn register_run_slot_v1(length: usize, tail: u32) -> u32 {
        let mut code = [0; 262144];
        if !(1..=code.len()).contains(&length) {
            return 0;
        }
        // SAFETY: The host writes exactly length bytes synchronously and
        // never retains the pointer or reenters the instance.
        unsafe { read(code.as_mut_ptr(), length) };
        let mut slots = [0; 4];
        let scan = match tail {
            0 => region_lowering::register_step_slot,
            1 => region_lowering::register_save_slot,
            _ => return 0,
        };
        if scan(&code[..length], &mut slots) != Some(2) {
            return 0;
        }
        // SAFETY: The host copies the live output before returning.
        unsafe { publish(slots.as_ptr().cast(), core::mem::size_of_val(&slots)) };
        1
    }

    /// Compile one public entry. The last owner includes a terminal blr.
    // SAFETY: This export belongs only to the standalone analysis module.
    #[unsafe(no_mangle)]
    pub extern "C" fn register_run_v1(count: usize, pc: u32, singles: usize) -> u32 {
        compile(count, pc, singles, false)
    }

    /// Compile the same public entry with four-word SIMD byte swaps.
    // SAFETY: This export belongs only to the standalone analysis module.
    #[unsafe(no_mangle)]
    pub extern "C" fn register_run_lanes_v1(count: usize, pc: u32, singles: usize) -> u32 {
        compile(count, pc, singles, true)
    }

    fn compile(count: usize, pc: u32, singles: usize, lanes: bool) -> u32 {
        let mut words = [0_u32; 19];
        if !(1..=words.len()).contains(&count) {
            return 0;
        }
        // SAFETY: The host writes count aligned u32 words synchronously.
        unsafe { read(words.as_mut_ptr().cast(), count) };
        const HEADER: usize = 3 * size_of::<u32>();
        let mut output = [0; HEADER + 4096];
        let emit = if lanes {
            wasm_emitter::emit_register_run_lanes
        } else {
            wasm_emitter::emit_register_run
        };
        let Some(code) = emit(&words[..count], pc, singles, &mut output[HEADER..]) else {
            return 0;
        };
        let offsets = [code.heap as u32, code.hot as u32, code.locals];
        for (slot, value) in output[..HEADER].chunks_exact_mut(4).zip(offsets) {
            slot.copy_from_slice(&value.to_le_bytes());
        }
        // SAFETY: The host copies only the complete header and initialized
        // prefix, which remain live until the synchronous import returns.
        unsafe { publish(output.as_ptr(), HEADER + code.length) };
        1
    }
}
