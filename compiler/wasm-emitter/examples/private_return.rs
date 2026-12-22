// SPDX-License-Identifier: GPL-2.0-or-later
//! Offline adapter for a paired caller and private return body.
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

    /// Prove the caller including the depth cap, charge and forward resume.
    // SAFETY: Only this standalone module defines this symbol.
    #[unsafe(no_mangle)]
    pub extern "C" fn private_caller_v1(length: usize, pc: u32, entry: u32, lr: u32) -> u32 {
        let mut code = [0; 262144];
        if !(1..=code.len()).contains(&length) {
            return 0;
        }
        // SAFETY: The host fills exactly length bytes synchronously.
        unsafe { read(code.as_mut_ptr(), length) };
        let mut sites = [0; 10];
        if region_lowering::paired_call_slot(&code[..length], pc, entry, lr, &mut sites) != Some(5)
        {
            return 0;
        }
        // SAFETY: The host copies only this initialized result without reentry.
        unsafe { publish(sites.as_ptr().cast(), core::mem::size_of_val(&sites)) };
        1
    }

    /// Produce both insertions only after checking the callee's frame.
    // SAFETY: Only this standalone module defines this symbol.
    #[unsafe(no_mangle)]
    pub extern "C" fn private_return_v1(length: usize, entry: u32, lr: u32) -> u32 {
        let mut code = [0; 262144];
        if !(1..=code.len()).contains(&length) {
            return 0;
        }
        // SAFETY: The host fills exactly length bytes without retaining pointers.
        unsafe { read(code.as_mut_ptr(), length) };
        let Some(at) = region_lowering::private_return_slot(&code[..length], entry, lr) else {
            return 0;
        };
        let mut record = [0; 12 + 256];
        let (callee, caller) = record[12..].split_at_mut(128);
        let Some((a, b)) = wasm_emitter::emit_private_return(lr, callee, caller) else {
            return 0;
        };
        record.copy_within(140..140 + b, 12 + a);
        let header = [at as u32, a as u32, b as u32];
        for (field, value) in record[..12].chunks_exact_mut(4).zip(header) {
            field.copy_from_slice(&value.to_le_bytes());
        }
        // SAFETY: The host copies just the initialized fields and instructions.
        unsafe { publish(record.as_ptr(), 12 + a + b) };
        1
    }
}
