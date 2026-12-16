// SPDX-License-Identifier: GPL-2.0-or-later
#![cfg_attr(target_arch = "wasm32", no_std)]

use dolphin_web_compiler::regions::{Region, Usage};

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// SAFETY: the isolated policy module exports this symbol exactly once.
// No memory, pointers or guest data are shared with the engine.
#[unsafe(no_mangle)]
pub extern "C" fn region_bytes(
    modules: u32,
    entries: u32,
    bytes: u32,
    code_bytes: u32,
    targets: u32,
    ranges: u32,
    members: u32,
) -> u32 {
    Usage {
        modules,
        entries,
        bytes,
    }
    .admit(Region {
        code_bytes,
        entries: targets,
        ranges,
        members,
    })
    .unwrap_or(0)
}
