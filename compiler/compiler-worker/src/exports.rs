// SPDX-License-Identifier: GPL-2.0-or-later
use compiler_jobs::{FragmentRequest, Instrumentation, Request};

// The Rust test harness provides its own panic implementation.
#[cfg(not(test))]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

// SAFETY: the test host copies an immutable byte range synchronously from
// this instance's memory. Both arguments are scalar wasm32 values. The
// host never retains a view or writes into the compiler's stack frame.
#[link(wasm_import_module = "compiler")]
unsafe extern "C" {
    safe fn publish(offset: usize, length: usize);
}

/// Accept four numeric instruction words and two flags. Return one after
/// publication or zero on refusal. Never accept a guest memory pointer.
// SAFETY: this standalone Wasm adapter defines the symbol exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn compile_v1(pc: u32, a: u32, bc: u32, b: u32, jump: u32, flags: u32) -> u32 {
    if flags > 3 {
        return 0;
    }
    let words = [a, bc, b, jump].map(u32::to_be_bytes);
    let request = Request {
        entry: pc,
        code: words.as_flattened(),
        optimize: flags & 1 != 0,
        instrumentation: if flags & 2 != 0 {
            Instrumentation::RegisterTraffic
        } else {
            Instrumentation::None
        },
    };
    let mut storage = [0; Request::WORKSPACE_BYTES];
    let Ok(bytes) = request.compile(&mut storage) else {
        return 0;
    };
    publish(bytes.as_ptr() as usize, bytes.len());
    1
}

/// Publish an unassembled Dolphin region, with its two relocation offsets.
/// Only the integer-only test fixture and the pinned layout are accepted.
// SAFETY: this standalone Wasm adapter defines the symbol exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn fragment_v1(
    entry: u32,
    a: u32,
    bc: u32,
    b: u32,
    jump: u32,
    layout: u32,
    flags: u32,
) -> u32 {
    if flags > 1 {
        return 0;
    }
    let request = FragmentRequest {
        entry,
        words: [a, bc, b, jump],
        layout,
        optimize: flags == 1,
    };
    let mut storage = [0; FragmentRequest::MAX_BYTES];
    let Some(bytes) = request.compile(&mut storage) else {
        return 0;
    };
    publish(bytes.as_ptr() as usize, bytes.len());
    1
}
