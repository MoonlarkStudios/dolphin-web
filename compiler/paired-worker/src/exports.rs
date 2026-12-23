// SPDX-License-Identifier: GPL-2.0-or-later
//! Private Wasm stack buffers for the existing slot and body protocols.

use powerpc_ir::PairedRegion;

#[cfg(not(test))]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

#[link(wasm_import_module = "census")]
unsafe extern "C" {
    #[link_name = "read"]
    fn read_code(code: *mut u8, length: usize);
    fn sites(records: *const u32, pairs: usize);
}

#[link(wasm_import_module = "guard")]
unsafe extern "C" {
    #[link_name = "read"]
    fn read_words(words: *mut u32, count: usize);
    fn publish(bytes: *const u8, length: usize);
}

/// Copy the sole verified (entry, insertion site) and (cycles, charge site).
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn paired_slot_v1(length: usize) -> u32 {
    // Match the census input limits without clearing 256 KiB per small body.
    match length {
        1..=4096 => inspect::<4096>(length),
        4097..=32768 => inspect::<32768>(length),
        32769..=262144 => inspect::<262144>(length),
        _ => 0,
    }
}

#[inline(never)]
fn inspect<const SIZE: usize>(length: usize) -> u32 {
    let mut code = [0; SIZE];
    let code = &mut code[..length];
    // SAFETY: The host fills this live slice synchronously without reentry.
    unsafe { read_code(code.as_mut_ptr(), code.len()) };
    let mut records = [0; 4];
    if region_lowering::paired_slot(code, &mut records) != Some(2) {
        return 0;
    }
    // SAFETY: The host copies exactly two initialized pairs before returning.
    unsafe { sites(records.as_ptr(), 2) };
    1
}

/// Publish a combined direct prefix, helper offsets and fallback sites.
// SAFETY: This standalone module defines the Wasm export exactly once.
#[unsafe(no_mangle)]
pub extern "C" fn paired_body_v1(count: usize, pc: u32) -> u32 {
    if !(1..=PairedRegion::MAX_WORDS).contains(&count) {
        return 0;
    }
    let mut words = [0; PairedRegion::MAX_WORDS];
    // SAFETY: The host copies exactly count words into this private buffer
    // before returning, without retaining its address or reentering.
    unsafe { read_words(words.as_mut_ptr(), count) };
    let mut output = [0; 65536];
    let Some(length) = crate::packet::encode(&words[..count], pc, &mut output) else {
        return 0;
    };
    // SAFETY: The host copies only the initialized prefix, synchronously.
    unsafe { publish(output.as_ptr(), length) };
    1
}
