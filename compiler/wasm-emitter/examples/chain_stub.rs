// SPDX-License-Identifier: GPL-2.0-or-later
//! Inline the pinned RegionChainNext cache hit in a diagnostic exit stub.
//!
//! The host authenticates the complete helper and its linked core before
//! copying the body. Both must use the same shared memory and function
//! table. The emitted code reads live slots and never keeps a table index
//! across invocations. It is specific to this linked core and session.
#![cfg_attr(target_arch = "wasm32", no_std)]
#![cfg(any(target_arch = "wasm32", test))]

use dolphin_web_compiler::{CapacityError, Job, Output};

const INPUT: usize = 1488;
const CAPACITY: usize = 512;
const LOCALS_END: usize = 3;
const BUDGET_RETURN: usize = 68;
const HIT_RETURN: usize = 334;
const REFUSAL: usize = 1458;

// Offsets include the local declaration. These checks document each cut,
// including the start of the discarded stack frame. They do not replace
// the host's digest check on the whole function.
fn matches_cuts(code: &[u8; INPUT]) -> bool {
    code[..LOCALS_END] == [1, 11, 0x7f]
        && code[22..24] == [0x02, 0x40] // block $refused
        && code[38..40] == [0x04, 0x40] // if budget exhausted
        && code[63..72] == [0x39, 3, 0, 0x41, 0, 0x0f, 0x0b, 0x02, 0x40]
        && code[326..338] == [0x39, 3, 0, 0x20, 3, 0x28, 2, 4, 0x0f, 0x0b, 0x23, 0]
        && code[REFUSAL - 3..=REFUSAL + 1] == [0x20, 8, 0x0f, 0x0b, 0x41]
        && code[1482..] == [0x39, 3, 0, 0x41, 0, 0x0b]
}

// The stack supplies the byte displacement of one aligned u64. Encode
// the host's address in the unsigned memory immediate.
fn increment(out: &mut Output<'_>, mut base: u32) -> Result<(), CapacityError> {
    out.emit(&[0x42, 1, 0xfe, 0x1f, 3])?; // i64.const 1, i64.atomic.rmw.add
    while base >= 128 {
        out.emit(&[base as u8 | 0x80])?;
        base >>= 7;
    }
    out.emit(&[base as u8, 0x1a]) // drop the old count
}

fn write_stub(
    code: &[u8; INPUT],
    chain: u8,
    probe: u32,
    out: &mut Output<'_>,
) -> Result<(), CapacityError> {
    out.emit(&code[..LOCALS_END])?;
    out.emit(&[0x02, 0x7f])?; // block $target (result i32)

    // No globals, calls or stack frame in the copied path. Preserve the
    // original atomic loads, live guest guards, epoch and stats writes.
    // Both the expired budget and hit return from inside two nested labels.
    out.emit(&code[LOCALS_END..BUDGET_RETURN])?;
    out.emit(&[0x0c, 2])?; // br $target with zero
    out.emit(&code[BUDGET_RETURN + 1..HIT_RETURN])?;
    out.emit(&[0x0c, 2, 0x0b])?; // br $target with handle, end $miss

    // A cache miss has published only stats.enabled. Ask the original
    // resolver to decide again, including any changes to the live switches.
    if probe != 0 {
        // Local 7 is unused in the retained prefix and starts at zero.
        out.emit(&[0x41, 8, 0x21, 7])?;
    }
    out.emit(&[0x20, 0, 0x10, chain, 0x0c, 1])?; // br $target
    // end $refused, increment refused, push zero, end $target
    out.emit(&code[REFUSAL..])?;

    // As in the original exit stub, one indirect tail call handles every
    // nonzero index. A zero from either resolver goes back to the caller.
    out.emit(&[0x22, 1, 0x04, 0x40])?;
    if probe != 0 {
        out.emit(&[0x20, 7])?; // 0 for a hit, 8 for a delegated success
        increment(out, probe)?;
    }
    out.emit(&[0x20, 0, 0x20, 1, 0x13, 0, 0, 0x0b])?;
    if probe != 0 {
        out.emit(&[0x41, 16])?; // every zero, including a spent budget
        increment(out, probe)?;
    }
    out.emit(&[0x41, 0, 0x0b])
}

fn compile(code: &[u8; INPUT], chain: u32, probe: u32, output: &mut [u8]) -> Option<usize> {
    // The chain import follows a subset of the 16 pinned helper imports.
    if chain > 16
        || !probe.is_multiple_of(8)
        || probe.checked_add(23).is_none()
        || !matches_cuts(code)
    {
        return None;
    }
    let mut job = Job::start(output, &[], 0, output.len()).ok()?;
    write_stub(code, chain as u8, probe, &mut job.parts().output).ok()?;
    Some(job.finish().ok()?.len())
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::{CAPACITY, INPUT, compile};

    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    static mut SOURCE: [u8; INPUT] = [0; INPUT];
    static mut RESULT: [u8; CAPACITY] = [0; CAPACITY];

    // SAFETY: This standalone module defines each Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn input_ptr() -> u32 {
        (&raw mut SOURCE) as u32
    }

    // SAFETY: This standalone module defines each Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn output_ptr() -> u32 {
        (&raw const RESULT) as u32
    }

    // SAFETY: This standalone module defines each Wasm export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn emit(chain_import: u32, probe: u32) -> u32 {
        // SAFETY: This single-threaded compiler instance has no imports.
        // The host accesses its private memory only between calls. Both
        // buffers are copied by value and no references escape.
        let source = unsafe { SOURCE };
        let mut result = [0; CAPACITY];
        let Some(length) = compile(&source, chain_import, probe, &mut result) else {
            return 0;
        };
        // SAFETY: As above. Publish only after a complete successful write.
        unsafe { RESULT = result };
        length as u32
    }
}

#[cfg(test)]
mod tests {
    use super::{CAPACITY, INPUT, compile};

    // Only the boundaries matter here. The linked comparison authenticates
    // and runs the real core's atomic loads, guards, accounting and tail.
    const CUTS: &[(usize, &[u8])] = &[
        (0, &[1, 11, 0x7f]),
        (22, &[2, 0x40]),
        (38, &[4, 0x40]),
        (63, &[0x39, 3, 0, 0x41, 0, 0x0f, 0x0b, 2, 0x40]),
        (326, &[0x39, 3, 0, 0x20, 3, 0x28, 2, 4, 0x0f, 0x0b, 0x23, 0]),
        (1455, &[0x20, 8, 0x0f, 0x0b, 0x41]),
        (1482, &[0x39, 3, 0, 0x41, 0, 0x0b]),
    ];

    fn fixture() -> [u8; INPUT] {
        let mut code = [0; INPUT];
        for &(start, bytes) in CUTS {
            code[start..start + bytes.len()].copy_from_slice(bytes);
        }
        code
    }

    #[test]
    fn preserves_hit_and_refusal_around_one_delegation() {
        let source = fixture();
        let mut result = [0; CAPACITY];
        assert_eq!(compile(&source, 16, 0, &mut result), Some(391));
        assert_eq!(&result[5..70], &source[3..68]);
        assert_eq!(&result[70..72], &[0x0c, 2]);
        assert_eq!(&result[72..337], &source[69..334]);
        assert_eq!(
            &result[337..346],
            &[0x0c, 2, 0x0b, 0x20, 0, 0x10, 16, 0x0c, 1]
        );
        assert_eq!(&result[346..376], &source[1458..]);
        assert_eq!(compile(&source, 0, 0, &mut result[..390]), None);
        assert_eq!(compile(&source, 0, 0xffff_ffe8, &mut result), Some(421));
    }

    #[test]
    fn refuses_unknown_boundaries_and_invalid_inputs() {
        let mut source = fixture();
        let mut result = [0; CAPACITY];
        for &(start, bytes) in CUTS {
            for i in start..start + bytes.len() {
                source[i] ^= 1;
                assert_eq!(compile(&source, 0, 0, &mut result), None);
                source[i] ^= 1;
            }
        }
        for (index, probe) in [(17, 0), (0, 4), (0, 0xffff_fff0)] {
            assert_eq!(compile(&source, index, probe, &mut result), None);
        }
    }
}
