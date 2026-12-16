// SPDX-License-Identifier: GPL-2.0-or-later
//! Exercise wasm32 slice arithmetic without importing the emulator or a host allocator.
#![cfg_attr(target_arch = "wasm32", no_std)]

use dolphin_web_compiler::{CapacityError, Job};

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

// SAFETY: the standalone test module defines this symbol exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn workspace_probe(scratch_size: usize, output_size: usize, first: u8) -> u32 {
    let mut storage = [0x55; 32];
    let Ok(mut job) = Job::start(&mut storage, &[first, 2, 3, 4], scratch_size, output_size) else {
        assert_eq!(storage, [0x55; 32]);
        return 1;
    };
    let (snapshot, scratch, mut output) = job.parts();
    assert!(scratch.iter().all(|&byte| byte == 0));
    if output.emit(snapshot).is_err() || output.emit(&[7]).is_err() {
        assert_eq!(job.finish(), Err(CapacityError::Output));
        return 2;
    }
    assert_eq!(job.finish().unwrap(), [first, 2, 3, 4, 7]);
    0
}
