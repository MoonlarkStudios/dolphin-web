// SPDX-License-Identifier: GPL-2.0-or-later
//! Emit a test-only (state, address, value) -> () integer store wrapper.
//!
//! The host authenticates the linked core, its shared linear memory and
//! the original helper import. Only the two authenticated layouts below
//! are supported. A successful append runs on the owning CPU thread with
//! no intervening calls. Dolphin handles every burst, alias and refusal.
#![cfg_attr(target_arch = "wasm32", no_std)]
#![cfg(any(target_arch = "wasm32", test))]

use dolphin_web_compiler::{CapacityError, Job, Output};

const CAPACITY: usize = 1024;
const MEMORY_BYTES: u32 = 24_576 * 65_536;
const PORT: u32 = 0xcc00_8000;
const STATE_OFFSET: u32 = 2_367_984;
const PIPE_OFFSET: u32 = 2_098_912;
const PIPE_SYSTEM: u32 = 2_099_424;
const MMU: u32 = 2_452_512;
const BAT: u32 = MMU + 131_160 + (PORT >> 17) * 4;
const CHECKS_BEGIN: u32 = 84_252;
const CHECKS_END: u32 = 84_256;

// i32 parameters and scratch in the emitted body.
const STATE: u8 = 0;
const ADDRESS: u8 = 1;
const VALUE: u8 = 2;
const SYSTEM: u8 = 3;
const POINTER: u8 = 4;
const BEFORE: u8 = 5;
const SELECTED: u8 = 6;

struct Layout {
    system: u32,
    stats: u32,
}

type Written = Result<(), CapacityError>;

fn constant(out: &mut Output<'_>, value: u32) -> Written {
    out.emit(&[0x41])?;
    let mut signed = value as i32;
    loop {
        let low = (signed & 0x7f) as u8;
        signed >>= 7;
        if (signed == 0 && low & 0x40 == 0) || (signed == -1 && low & 0x40 != 0) {
            return out.emit(&[low]);
        }
        out.emit(&[low | 0x80])?;
    }
}

fn word(out: &mut Output<'_>, base: u8, mut offset: u32) -> Written {
    out.emit(&[0x20, base, 0x28, 2])?;
    while offset >= 128 {
        out.emit(&[offset as u8 | 0x80])?;
        offset >>= 7;
    }
    out.emit(&[offset as u8])
}

// Reject null, unaligned and out-of-bounds pointers before dereferencing.
// An unsigned comparison of ptr - 1 also rejects null.
fn system_pointer(out: &mut Output<'_>) -> Written {
    out.emit(&[0x22, SYSTEM, 0x41, 1, 0x6b])?;
    constant(out, MEMORY_BYTES - BAT - 4)?;
    out.emit(&[0x4f, 0x0d, 0])?; // ge_u, br_if $slow
    out.emit(&[0x20, SYSTEM, 0x41, 3, 0x71, 0x0d, 0])
}

fn guards(out: &mut Output<'_>, layout: &Layout, width: u8) -> Written {
    out.emit(&[0x20, ADDRESS])?;
    constant(out, PORT)?;
    out.emit(&[0x47, 0x0d, 0])?;
    constant(out, layout.stats)?;
    out.emit(&[0x2d, 0, 0, 0x0d, 0])?;

    // Acquire the completed singleton initialization before reading Impl.
    constant(out, layout.system + 12)?;
    out.emit(&[0xfe, 0x12, 0, 0, 0x41, 1, 0x71, 0x45, 0x0d, 0])?;
    constant(out, layout.system)?;
    out.emit(&[0x28, 2, 0])?;
    system_pointer(out)?;
    for offset in [MMU, PIPE_SYSTEM] {
        word(out, SYSTEM, offset)?;
        constant(out, layout.system)?;
        out.emit(&[0x47, 0x0d, 0])?;
    }
    out.emit(&[0x20, SYSTEM])?;
    constant(out, STATE_OFFSET)?;
    out.emit(&[0x6a, 0x20, STATE, 0x47, 0x0d, 0])?;
    // Both linked layouts place PPCState at offset zero in PowerPC.
    for offset in [MMU + 8, MMU + 12] {
        word(out, SYSTEM, offset)?;
        out.emit(&[0x20, STATE, 0x47, 0x0d, 0])?;
    }
    // MSR.DR, the live memory-check vector and the data BAT entry must
    // agree that this effective address reaches the physical gather port.
    out.emit(&[0x20, STATE, 0x2d, 0, 0xe0, 5, 0x41, 16, 0x71, 0x45, 0x0d, 0])?;
    word(out, STATE, CHECKS_BEGIN)?;
    word(out, STATE, CHECKS_END)?;
    out.emit(&[0x47, 0x0d, 0])?;
    word(out, SYSTEM, BAT)?;
    constant(out, !6)?;
    out.emit(&[0x71])?;
    constant(out, 0x0c00_0001)?;
    out.emit(&[0x47, 0x0d, 0])?;

    // Even an exactly full pipe requires Dolphin's CheckGatherPipe.
    word(out, STATE, 16)?;
    out.emit(&[0x20, SYSTEM])?;
    constant(out, PIPE_OFFSET)?;
    out.emit(&[0x6a, 0x47, 0x0d, 0])?;
    word(out, STATE, 12)?;
    out.emit(&[0x22, POINTER])?;
    word(out, STATE, 16)?;
    out.emit(&[0x6b, 0x41, 32 - width, 0x4f, 0x0d, 0])
}

fn append(out: &mut Output<'_>, width: u8) -> Written {
    out.emit(&[0x20, POINTER, 0x20, VALUE])?;
    match width {
        1 => out.emit(&[0x3a, 0, 0])?,
        2 => {
            // Store only the two low bytes of the helper's i32 argument.
            out.emit(&[0x41, 8, 0x76])?;
            constant(out, 0xff)?;
            out.emit(&[0x71, 0x20, VALUE, 0x41, 8, 0x74, 0x72, 0x3b, 0, 0])?;
        }
        _ => {
            // A packed FIFO may start at any byte. Use byte alignment
            // for the data store and exactly the original access width.
            out.emit(&[0x41, 8, 0x77])?;
            constant(out, 0x00ff_00ff)?;
            out.emit(&[0x71, 0x20, VALUE, 0x41, 8, 0x78])?;
            constant(out, 0xff00_ff00)?;
            out.emit(&[0x71, 0x72, 0x36, 0, 0])?;
        }
    }
    out.emit(&[0x20, STATE, 0x20, POINTER, 0x41, width, 0x6a, 0x36, 2, 12])
}

fn count(out: &mut Output<'_>, counters: u32, index: u32) -> Written {
    constant(out, counters + 8 * index)?;
    out.emit(&[0x42, 1, 0xfe, 0x1f, 3, 0, 0x1a]) // i64.atomic.rmw.add, drop
}

fn observe_before(out: &mut Output<'_>, layout: &Layout, width: u8, counters: u32) -> Written {
    count(out, counters, 0)?;
    out.emit(&[0x20, ADDRESS])?;
    constant(out, PORT)?;
    out.emit(&[0x46, 0x04, 0x40])?;
    count(out, counters, 1)?;
    out.emit(&[0x0b])?;
    if width != 1 {
        out.emit(&[0x20, ADDRESS])?;
        constant(out, 4095)?;
        out.emit(&[0x71])?;
        constant(out, 4096 - u32::from(width))?;
        out.emit(&[0x4b, 0x04, 0x40])?;
        count(out, counters, 2)?;
        out.emit(&[0x0b])?;
    }
    constant(out, layout.stats)?;
    out.emit(&[0x2d, 0, 0, 0x04, 0x40])?;
    count(out, counters, 8)?;
    out.emit(&[0x0b])?;
    // The imported helper ignores its state argument. Do not turn an
    // out-of-range argument into a trap when observing a refusal.
    out.emit(&[0x20, STATE])?;
    constant(out, MEMORY_BYTES - 16)?;
    out.emit(&[0x4d, 0x04, 0x40])?;
    word(out, STATE, 12)?;
    out.emit(&[0x21, BEFORE, 0x0b])
}

fn observe_after(out: &mut Output<'_>, width: u8, counters: u32) -> Written {
    out.emit(&[0x20, STATE])?;
    constant(out, MEMORY_BYTES - 16)?;
    out.emit(&[0x4d, 0x04, 0x40])?;
    word(out, STATE, 12)?;
    out.emit(&[0x20, BEFORE, 0x6b, 0x22, POINTER])?;
    out.emit(&[0x41, width, 0x46, 0x04, 0x40])?;
    count(out, counters, 3)?;
    out.emit(&[0x0f, 0x0b])?;
    out.emit(&[0x20, SELECTED, 0x04, 0x40])?;
    count(out, counters, 7)?;
    out.emit(&[0x0b, 0x20, POINTER])?;
    constant(out, u32::from(width).wrapping_sub(32))?;
    out.emit(&[0x46, 0x04, 0x40])?;
    count(out, counters, 4)?;
    out.emit(&[0x0f, 0x0b, 0x0b])?;
    count(out, counters, 5)
}

fn write_store(
    out: &mut Output<'_>,
    layout: &Layout,
    width: u8,
    import: u8,
    mode: u32,
    counters: u32,
) -> Written {
    let original = [0x20, STATE, 0x20, ADDRESS, 0x20, VALUE, 0x10, import];
    if mode == 3 {
        out.emit(&[0])?;
        out.emit(&original)?;
        return out.emit(&[0x0b]);
    }
    out.emit(&[1, if counters == 0 { 2 } else { 4 }, 0x7f])?;
    if counters != 0 {
        observe_before(out, layout, width, counters)?;
    }
    out.emit(&[0x02, 0x40, 0x02, 0x40])?; // block $done, block $slow
    guards(out, layout, width)?;
    if counters != 0 {
        count(out, counters, 6)?;
        out.emit(&[0x41, 1, 0x21, SELECTED])?;
    }
    if mode != 0 {
        append(out, width)?;
        out.emit(&[0x0c, 1])?; // br $done
    }
    out.emit(&[0x0b])?;
    out.emit(&original)?;
    out.emit(&[0x0b])?;
    if counters != 0 {
        observe_after(out, width, counters)?;
    }
    out.emit(&[0x0b])
}

fn compile(
    link: u32,
    width: u32,
    import: u32,
    mode: u32,
    counters: u32,
    output: &mut [u8],
) -> Option<usize> {
    let layout = match link {
        1 => Layout {
            system: 97_795_792,
            stats: 6_605_728,
        },
        2 => Layout {
            system: 95_436_512,
            stats: 5_861_088,
        },
        _ => return None,
    };
    if !matches!(width, 1 | 2 | 4)
        || import >= 16
        || mode > 3
        || (mode <= 1) != (counters != 0)
        || !counters.is_multiple_of(8)
        || counters > MEMORY_BYTES - 9 * 8
    {
        return None;
    }
    let mut job = Job::start(output, &[], 0, output.len()).ok()?;
    write_store(
        &mut job.parts().output,
        &layout,
        width as u8,
        import as u8,
        mode,
        counters,
    )
    .ok()?;
    Some(job.finish().ok()?.len())
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::{CAPACITY, compile};

    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    static mut RESULT: [u8; CAPACITY] = [0; CAPACITY];

    // SAFETY: These exports are defined exactly once by this standalone module.
    #[unsafe(no_mangle)]
    pub extern "C" fn output_ptr() -> u32 {
        (&raw const RESULT) as u32
    }

    // SAFETY: As above. The host supplies only integer arguments, no borrows.
    #[unsafe(no_mangle)]
    pub extern "C" fn emit(link: u32, width: u32, import: u32, mode: u32, counters: u32) -> u32 {
        let mut result = [0; CAPACITY];
        let Some(length) = compile(link, width, import, mode, counters, &mut result) else {
            return 0;
        };
        // SAFETY: The compiler module has private memory and no imports.
        // The host copies the published bytes only between synchronous calls.
        unsafe { RESULT = result };
        length as u32
    }
}

#[cfg(test)]
mod tests {
    use super::{CAPACITY, MEMORY_BYTES, compile};

    #[test]
    fn refuses_unknown_layouts_and_invalid_counter_reservations() {
        let mut output = [0; CAPACITY];
        for (link, width, import, mode, counters) in [
            (0, 1, 0, 2, 0),
            (3, 1, 0, 2, 0),
            (1, 0, 0, 2, 0),
            (1, 3, 0, 2, 0),
            (1, 8, 0, 2, 0),
            (1, 1, 16, 2, 0),
            (1, 1, 0, 4, 0),
            (1, 1, 0, 0, 0),
            (1, 1, 0, 1, 0),
            (2, 1, 0, 2, 8),
            (2, 1, 0, 3, 8),
            (2, 1, 0, 0, 12),
            (2, 1, 0, 1, MEMORY_BYTES - 64),
            (2, 1, 0, 1, u32::MAX - 7),
        ] {
            assert_eq!(
                compile(link, width, import, mode, counters, &mut output),
                None
            );
        }
    }

    #[test]
    fn forwarder_has_no_guards_or_counters() {
        let mut output = [0; CAPACITY];
        assert_eq!(compile(1, 1, 15, 3, 0, &mut output), Some(10));
        assert_eq!(
            &output[..10],
            &[0, 0x20, 0, 0x20, 1, 0x20, 2, 0x10, 15, 0x0b]
        );
    }

    #[test]
    fn only_fast_modes_store_and_only_probes_count() {
        let mut output = [0; CAPACITY];
        for link in [1, 2] {
            for (width, opcode) in [(1, 0x3a), (2, 0x3b), (4, 0x36)] {
                for mode in 0..3 {
                    let counters = if mode == 2 { 0 } else { MEMORY_BYTES - 72 };
                    let len = compile(link, width, 15, mode, counters, &mut output).unwrap();
                    let code = &output[..len];
                    let occurrences =
                        |bytes: &[u8]| code.windows(bytes.len()).filter(|w| *w == bytes).count();
                    assert_eq!(occurrences(&[0x20, 2, 0x10, 15]), 1);
                    assert_eq!(occurrences(&[0xfe, 0x12, 0, 0]), 1);
                    assert_eq!(
                        occurrences(&[0xfe, 0x1f, 3, 0]),
                        match (mode, width) {
                            (2, _) => 0,
                            (_, 1) => 8,
                            _ => 9,
                        }
                    );
                    assert_eq!(occurrences(&[opcode, 0, 0]), usize::from(mode != 0));
                    assert_eq!(occurrences(&[0x36, 2, 12]), usize::from(mode != 0));
                    assert_eq!(
                        compile(link, width, 15, mode, counters, &mut output[..len - 1]),
                        None
                    );
                }
            }
        }
    }
}
