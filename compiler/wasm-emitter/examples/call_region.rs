// SPDX-License-Identifier: GPL-2.0-or-later
//! Direct compilation of a caller, guarded indirect leaf and continuation.
//! The host verifies analyzer metadata and installs all owners together.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod wasm {
    use powerpc_ir::CallRegion;
    use wasm_emitter::{
        CallMode, ParentRegionCode, ParentSite, emit_call_region, emit_parent_frame,
        emit_parent_region,
    };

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

    /// Publish three relocation offsets and four marker positions followed
    /// by the public function body. All offsets are body-relative.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn call_region_v1(
        count: usize,
        caller_pc: u32,
        callee_pc: u32,
        split_index: usize,
        mode: u32,
    ) -> u32 {
        let mode = match mode {
            0 => CallMode::Materialize,
            1 => CallMode::Carry,
            2 => CallMode::Reuse,
            _ => return 0,
        };
        compile(count, split_index, |path, out| {
            let code = emit_call_region(path, caller_pc, callee_pc, mode, out)?;
            let fields = [
                code.heap,
                code.delegate,
                code.dispatch,
                code.hot,
                code.second,
                code.continuation,
                code.fallback,
            ];
            Some((code.length, fields))
        })
    }

    /// Publish a guarded insertion, its RAM relocation, four markers and
    /// the number of extra i32 and i64 locals required by the parent.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn parent_region_v1(
        count: usize,
        caller_pc: u32,
        callee_pc: u32,
        split_index: usize,
        parent_start: u32,
        parent_end: u32,
        continuation: u32,
        depth: u32,
        label: u32,
    ) -> u32 {
        let site = ParentSite {
            start: parent_start,
            end: parent_end,
            continuation,
            depth,
            label,
        };
        compile(count, split_index, |path, out| {
            emit_parent_region(path, caller_pc, callee_pc, site, out).map(parent_output)
        })
    }

    /// Use the parent's original frame exits to publish PC, NPC and budget.
    // SAFETY: This standalone module defines the Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn parent_frame_v1(
        count: usize,
        caller_pc: u32,
        callee_pc: u32,
        split_index: usize,
        parent_start: u32,
        parent_end: u32,
        continuation: u32,
        depth: u32,
        label: u32,
    ) -> u32 {
        let site = ParentSite {
            start: parent_start,
            end: parent_end,
            continuation,
            depth,
            label,
        };
        compile(count, split_index, |path, out| {
            emit_parent_frame(path, caller_pc, callee_pc, site, out).map(parent_output)
        })
    }

    fn parent_output(code: ParentRegionCode) -> (usize, [usize; 7]) {
        let fields = [
            code.heap,
            code.hot,
            code.second,
            code.continuation,
            code.refusal,
            usize::from(code.i32_count),
            usize::from(code.i64_count),
        ];
        (code.length, fields)
    }

    fn compile(
        count: usize,
        split_index: usize,
        emit: impl FnOnce(&CallRegion, &mut [u8]) -> Option<(usize, [usize; 7])>,
    ) -> u32 {
        const HEADER: usize = 7 * size_of::<u32>();
        let mut words = [0; CallRegion::MAX_WORDS];
        if count > words.len() || split_index < 2 || split_index.checked_add(10) != Some(count) {
            return 0;
        }
        // SAFETY: The synchronous host fills exactly count words without
        // retaining the pointer or reentering this module.
        unsafe { read(words.as_mut_ptr(), count) };
        let Some(path) = CallRegion::decode(&words[..count], split_index) else {
            return 0;
        };
        let mut out = [0; HEADER + 4096];
        let Some((length, fields)) = emit(&path, &mut out[HEADER..]) else {
            return 0;
        };
        for (slot, value) in out[..HEADER].chunks_exact_mut(4).zip(fields) {
            slot.copy_from_slice(&(value as u32).to_le_bytes());
        }
        // SAFETY: The host copies only the initialized prefix and emitted
        // body synchronously while the array is live.
        unsafe { publish(out.as_ptr(), HEADER + length) };
        1
    }
}
