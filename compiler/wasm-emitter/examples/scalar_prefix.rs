// SPDX-License-Identifier: GPL-2.0-or-later
//! Standalone, synchronous adapter for scalar prefix experiments.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod wasm {
    use region_optimizer::ScalarPrefix;

    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    #[link(wasm_import_module = "scalar")]
    unsafe extern "C" {
        fn read(data: *mut u8, count: usize);
        fn publish(data: *const u8, bytes: usize);
    }

    /// Locate the prefix in the original fragment after its GPR loads.
    // SAFETY: Only this private example defines the symbol.
    #[unsafe(no_mangle)]
    pub extern "C" fn scalar_slot_v1(length: usize, pc: u32, count: usize, guarded: u32) -> u32 {
        let mut words = [0_u32; ScalarPrefix::MAX_WORDS];
        let mut bytes = [0; 262144 + 4 * ScalarPrefix::MAX_WORDS];
        if !(3..=words.len()).contains(&count)
            || !(4 * count + 1..=4 * count + 262144).contains(&length)
        {
            return 0;
        }
        // SAFETY: The host fills the bounded byte slice synchronously.
        unsafe { read(bytes.as_mut_ptr(), length) };
        let (source, code) = bytes[..length].split_at(4 * count);
        for (word, bytes) in words.iter_mut().zip(source.chunks_exact(4)) {
            *word = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        }
        let Some(plan) = ScalarPrefix::new(&words[..count]) else {
            return 0;
        };
        let scan = match guarded {
            0 => region_lowering::scalar_slot,
            1 => region_lowering::scalar_guarded_slot,
            _ => return 0,
        };
        let Some(slot) = scan(code, pc, plan.words()) else {
            return 0;
        };
        let mut result = [0; 4 + 4 * ScalarPrefix::MAX_WORDS];
        result[..4].copy_from_slice(&[
            slot.start as u32,
            slot.end as u32,
            slot.loaded,
            slot.count as u32,
        ]);
        let split = 4 + slot.count;
        let end = split + slot.heap_count;
        result[4..split].copy_from_slice(&slot.imports[..slot.count]);
        result[split..end].copy_from_slice(&slot.heaps[..slot.heap_count]);
        // SAFETY: The host synchronously copies only these initialized u32s.
        unsafe { publish(result.as_ptr().cast(), 4 * end) };
        1
    }

    /// Emit one speculative prefix, without the fallback or its final end.
    // SAFETY: Only this private example defines the symbol.
    #[unsafe(no_mangle)]
    pub extern "C" fn scalar_prefix_v1(count: usize, combined: u32) -> u32 {
        let mut words = [0_u32; ScalarPrefix::MAX_WORDS];
        if !(1..=words.len()).contains(&count) {
            return 0;
        }
        // SAFETY: The synchronous host writes exactly count aligned words,
        // without retaining the address or reentering this instance.
        unsafe { read(words.as_mut_ptr().cast(), count) };
        let Some(plan) = ScalarPrefix::new(&words[..count]) else {
            return 0;
        };
        let mut output = [0; 8 + 8192];
        let checks = match combined {
            0 => wasm_emitter::ScalarChecks::Early,
            1 => wasm_emitter::ScalarChecks::Combined,
            _ => return 0,
        };
        let Some(code) = wasm_emitter::emit_scalar_prefix(&plan, checks, &mut output[8..]) else {
            return 0;
        };
        output[..4].copy_from_slice(&(code.heap as u32).to_le_bytes());
        output[4..8].copy_from_slice(&(code.hot as u32).to_le_bytes());
        // SAFETY: The host copies only the header and the initialized prefix
        // during this call, with no reentry or retained pointers.
        unsafe { publish(output.as_ptr(), 8 + code.length) };
        1
    }
}
