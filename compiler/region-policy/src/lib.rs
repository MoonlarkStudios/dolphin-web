// SPDX-License-Identifier: GPL-2.0-or-later
//! Scalar Wasm boundary for the browser's region queue.
//!
//! The queue owns the totals and checks each value fits in a `u32` before
//! crossing the boundary. Admission operates on counts alone.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32;
#[cfg(target_arch = "wasm32")]
use core::panic::PanicInfo;

use dolphin_web_compiler::regions::{Region, Usage};

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_: &PanicInfo<'_>) -> ! {
    wasm32::unreachable()
}

/// Returns the transfer size in bytes, or zero to decline the region.
///
/// The first three arguments are the session's running totals. The final
/// four describe one candidate. A quote does not consume the budget.
// SAFETY: This standalone library exports this symbol exactly once.
// The browser requires this literal name. No pointer crosses the boundary.
#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn region_bytes(
    modules: u32,
    entries: u32,
    bytes: u32,
    code_bytes: u32,
    targets: u32,
    ranges: u32,
    members: u32,
) -> u32 {
    let usage = Usage {
        modules,
        entries,
        bytes,
    };
    let region = Region {
        code_bytes,
        entries: targets,
        ranges,
        members,
    };
    usage.admit(region).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    #[test]
    fn scalar_arguments_distinguish_session_totals_from_candidate_counts() {
        // Three entry PCs, seven range pairs, two member triples and 313 code bytes.
        let transfer = 405;
        let entries = 524_288 - 3;
        let bytes = (192 << 20) - transfer;
        assert_eq!(
            super::region_bytes(255, entries, bytes, 313, 3, 7, 2),
            transfer
        );
        assert_eq!(
            super::region_bytes(255, entries, bytes + 1, 313, 3, 7, 2),
            0
        );
        assert_eq!(
            super::region_bytes(255, entries + 1, bytes, 313, 3, 7, 2),
            0
        );
    }
}
