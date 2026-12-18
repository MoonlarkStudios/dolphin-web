// SPDX-License-Identifier: GPL-2.0-or-later
//! Exercise wasm32 slice arithmetic without importing the emulator or a host allocator.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32;
#[cfg(target_arch = "wasm32")]
use core::panic::PanicInfo;

use dolphin_web_compiler::{CapacityError, Job};

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_: &PanicInfo<'_>) -> ! {
    wasm32::unreachable()
}

/// Returns zero for success, one for an invalid layout or two for output overflow.
///
/// # Panics
///
/// Violating a workspace invariant traps the fixture and fails the host test.
// SAFETY: the standalone test module defines this symbol exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn workspace_probe(scratch_size: usize, output_size: usize, first: u8) -> u32 {
    let mut storage = [0x55; 32];
    let Ok(mut job) = Job::start(&mut storage, &[first, 2, 3, 4], scratch_size, output_size) else {
        assert_eq!(storage, [0x55; 32]);
        return 1;
    };
    let mut pass = job.parts();
    assert!(pass.scratch.iter().all(|&byte| byte == 0));
    if pass.output.emit(pass.snapshot).is_err() || pass.output.emit(&[7]).is_err() {
        assert_eq!(job.finish(), Err(CapacityError::Output));
        return 2;
    }
    assert_eq!(job.finish(), Ok([first, 2, 3, 4, 7].as_slice()));
    0
}
