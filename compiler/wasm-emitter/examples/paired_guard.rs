// SPDX-License-Identifier: GPL-2.0-or-later
//! Separate probe exports for the address predicate and the direct body.
//! The host must verify the source, layout, dispatch and charge before use.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod wasm {
    use powerpc_ir::PairedRegion;
    use region_optimizer::PairedPath;

    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    #[link(wasm_import_module = "guard")]
    unsafe extern "C" {
        fn read(words: *mut u32, count: usize);
        fn publish(bytes: *const u8, length: usize);
    }

    // SAFETY: This standalone Wasm module defines the export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn paired_body_v1(count: usize, pc: u32) -> u32 {
        emit(count, pc, false)
    }

    // SAFETY: This standalone Wasm module defines the export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn paired_split_v1(count: usize, pc: u32) -> u32 {
        emit(count, pc, true)
    }

    // SAFETY: This standalone Wasm module defines the export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn paired_inline_v1(
        count: usize,
        target: u32,
        continuation: u32,
        depth: u32,
        label: u32,
        available: u32,
    ) -> u32 {
        if !(1..=PairedRegion::MAX_WORDS).contains(&count) {
            return 0;
        }
        let mut words = [0; PairedRegion::MAX_WORDS];
        // SAFETY: The host copies the exact bounded slice synchronously.
        unsafe { read(words.as_mut_ptr(), count) };
        let Some(path) = PairedPath::plan(&words[..count]) else {
            return 0;
        };
        let forwarded_gprs = available & wasm_emitter::PairedInlineSite::inputs(&path);
        if available != 0 && forwarded_gprs == 0 {
            return 0;
        }
        let site = wasm_emitter::PairedInlineSite {
            target,
            continuation,
            depth,
            label,
            forwarded_gprs,
        };
        let mut calls = [0; PairedRegion::MAX_WORDS];
        let calls = &mut calls[..path.region().arithmetic_count()];
        let mut out = [0; 65536];
        let header = 4 * (6 + calls.len());
        let Some(code) = wasm_emitter::emit_paired_inline(&path, site, &mut out[header..], calls)
        else {
            return 0;
        };
        let fields = [
            calls.len() as u32,
            code.heap as u32,
            code.hot as u32,
            code.cold as u32,
            code.fallback as u32,
            forwarded_gprs,
        ];
        for (slot, value) in out[..header]
            .chunks_exact_mut(4)
            .zip(fields.into_iter().chain(calls.iter().copied()))
        {
            slot.copy_from_slice(&value.to_le_bytes());
        }
        // SAFETY: Only initialized offsets and code are visible. The host
        // takes a copy before returning and cannot reenter this instance.
        unsafe { publish(out.as_ptr(), header + code.length) };
        1
    }

    fn emit(count: usize, pc: u32, split: bool) -> u32 {
        if !(1..=PairedRegion::MAX_WORDS).contains(&count) {
            return 0;
        }
        let mut words = [0; PairedRegion::MAX_WORDS];
        // SAFETY: The synchronous host copies exactly count words without
        // reentry or retaining the destination pointer.
        unsafe { read(words.as_mut_ptr(), count) };
        let Some(path) = PairedPath::plan(&words[..count]) else {
            return 0;
        };
        let mut calls = [0; 2 * PairedRegion::MAX_WORDS];
        let calls = &mut calls[..count - 1 + path.region().arithmetic_count()];
        let mut out = [0; 65536];
        let header = 4 * (5 + usize::from(split) * 2 + calls.len());
        let data = &mut out[header..];
        let (code, extra) = if split {
            let Some(result) = wasm_emitter::emit_paired_split(&path, pc, data, calls) else {
                return 0;
            };
            (result.code, Some([result.prefix, result.delegate]))
        } else {
            let Some(code) = wasm_emitter::emit_paired_body(&path, pc, data, calls) else {
                return 0;
            };
            (code, None)
        };
        let fields = [
            calls.len(),
            code.heap,
            code.hot,
            code.cold,
            code.interpreted,
        ];
        for (slot, value) in out[..header].chunks_exact_mut(4).zip(
            fields
                .into_iter()
                .chain(extra.into_iter().flatten())
                .map(|n| n as u32)
                .chain(calls.iter().copied()),
        ) {
            slot.copy_from_slice(&value.to_le_bytes());
        }
        // SAFETY: Only initialized offsets and code are visible. The host
        // takes a copy before returning and cannot reenter this instance.
        unsafe { publish(out.as_ptr(), header + code.length) };
        1
    }

    // SAFETY: This standalone Wasm module defines the export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn paired_guard_v1(count: usize) -> u32 {
        if !(1..=PairedRegion::MAX_WORDS).contains(&count) {
            return 0;
        }
        let mut words = [0; PairedRegion::MAX_WORDS];
        // SAFETY: The host copies exactly count numeric words synchronously.
        // It cannot retain the pointer or reenter the instance.
        unsafe { read(words.as_mut_ptr(), count) };
        let Some(region) = PairedRegion::decode(&words[..count]) else {
            return 0;
        };
        if region.paired_count() == 0 {
            return 0;
        }

        let mut out = [0u8; 4096];
        let Some(n) = wasm_emitter::emit_paired_guard(&region, &mut out[4..]) else {
            return 0;
        };
        out[0] = region.accesses().len() as u8;
        out[1] = region.ranges().len() as u8;
        out[2] = region.paired_count() as u8;
        out[3] = region.arithmetic_count() as u8;
        // SAFETY: The last operation must be a return, leaving at most 255
        // accesses or arithmetic operations. The host copies the initialized
        // header and emitted bytes before returning, without retaining them.
        unsafe { publish(out.as_ptr(), 4 + n) };
        1
    }
}
