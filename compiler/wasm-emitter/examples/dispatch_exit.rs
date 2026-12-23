// SPDX-License-Identifier: GPL-2.0-or-later
//! Emit a prefix for a verified region exit with flushed guest state.
//!
//! The host proves the original dispatch suffix, the two available i32
//! locals, and each selected module-local destination or chain stub. Each
//! zeroed six-word record has one emulation-thread writer. Shared readers
//! can observe an incomplete visit until its outcome counter advances.
#![cfg_attr(target_arch = "wasm32", no_std)]
#![cfg(any(target_arch = "wasm32", test))]

use dolphin_web_compiler::{CapacityError, Job, Output};

const CAPACITY: usize = 160;
const LAST_RECORD: u32 = 24_576 * 65_536 - 6 * 8;
const RECORD: u8 = 1;
const PC: u8 = 2;
const VISITS: u8 = 0;
const FIRST_COUNT: u8 = 16;
const SECOND_COUNT: u8 = 32;
const OTHER: u8 = 40;

type Written = Result<(), CapacityError>;

#[derive(Clone, Copy)]
struct Prediction {
    pc: u32,
    target: u32,
}

fn unsigned(out: &mut Output<'_>, mut n: u32) -> Written {
    while n >= 128 {
        out.emit(&[n as u8 | 0x80])?;
        n >>= 7;
    }
    out.emit(&[n as u8])
}

fn constant(out: &mut Output<'_>, bits: u32) -> Written {
    out.emit(&[0x41])?;
    let mut value = bits as i32;
    loop {
        let low = (value & 0x7f) as u8;
        value >>= 7;
        if (value == 0 && low & 0x40 == 0) || (value == -1 && low & 0x40 != 0) {
            return out.emit(&[low]);
        }
        out.emit(&[low | 0x80])?;
    }
}

fn increment(out: &mut Output<'_>, offset: u8) -> Written {
    // i64.const 1, i64.atomic.rmw.add, drop the previous value
    out.emit(&[0x20, RECORD, 0x42, 1, 0xfe, 0x1f, 3, offset, 0x1a])
}

// The PC is already on the stack. Zero is a possible destination.
// Only the count tells us that a slot is still available.
fn train(out: &mut Output<'_>) -> Written {
    out.emit(&[0x21, PC, 0x02, 0x40])?; // local.set, block $done
    for count in [FIRST_COUNT, SECOND_COUNT] {
        let slot = count - 8;
        out.emit(&[0x20, RECORD, 0xfe, 0x11, 3, count, 0x50, 0x04, 0x40])?;
        // Publish the zero-extended PC before its first count.
        out.emit(&[0x20, RECORD, 0x20, PC, 0xad, 0xfe, 0x18, 3, slot, 0x0b])?;
        out.emit(&[0x20, RECORD, 0xfe, 0x11, 3, slot])?;
        out.emit(&[0x20, PC, 0xad, 0x51, 0x04, 0x40])?; // i64.eq, if
        increment(out, count)?;
        out.emit(&[0x0c, 1, 0x0b])?; // br $done, end if
    }
    increment(out, OTHER)?;
    out.emit(&[0x0b])
}

// Compare the published PC on the stack. A hit leaves by tail call,
// so only a mismatch reaches the next comparison or original suffix.
fn guard(out: &mut Output<'_>, prediction: Prediction, count: Option<u8>) -> Written {
    constant(out, prediction.pc)?;
    out.emit(&[0x46, 0x04, 0x40])?; // i32.eq, if
    if let Some(offset) = count {
        increment(out, offset)?;
    }
    out.emit(&[0x20, 0, 0x12])?; // local.get state, return_call
    unsigned(out, prediction.target)?;
    out.emit(&[0x0b])
}

fn prefix(
    out: &mut Output<'_>,
    mode: u32,
    pc_offset: u32,
    counters: u32,
    first: Prediction,
    second: Option<Prediction>,
) -> Written {
    if counters != 0 {
        constant(out, counters)?;
        out.emit(&[0x21, RECORD])?;
        increment(out, VISITS)?;
    }
    out.emit(&[0x20, 0, 0x28, 2])?; // local.get state, i32.load
    unsigned(out, pc_offset)?;
    if mode == 0 {
        return train(out);
    }
    if second.is_some() {
        out.emit(&[0x22, PC])?; // local.tee: both guards observe the same load
    }
    guard(out, first, (counters != 0).then_some(FIRST_COUNT))?;
    if let Some(next) = second {
        out.emit(&[0x20, PC])?;
        guard(out, next, (counters != 0).then_some(SECOND_COUNT))?;
    }
    if counters != 0 {
        increment(out, OTHER)?;
    }
    // No function end here. A miss continues through the original suffix.
    Ok(())
}

fn compile(
    mode: u32,
    pc_offset: u32,
    counters: u32,
    first: Prediction,
    second: Option<Prediction>,
    output: &mut [u8],
) -> Option<usize> {
    if mode > 2
        || pc_offset > 65_532
        || !pc_offset.is_multiple_of(4)
        || (mode == 2) != (counters == 0)
        || !counters.is_multiple_of(8)
        || counters > LAST_RECORD
        || (mode == 0 && (first.pc != 0 || first.target != 0 || second.is_some()))
        || (mode != 0 && !(1..=65_535).contains(&first.target))
        || second.is_some_and(|next| next.pc == first.pc || !(1..=65_535).contains(&next.target))
    {
        return None;
    }
    let mut job = Job::start(output, &[], 0, output.len()).ok()?;
    prefix(
        &mut job.parts().output,
        mode,
        pc_offset,
        counters,
        first,
        second,
    )
    .ok()?;
    Some(job.finish().ok()?.len())
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::{CAPACITY, Prediction, compile};

    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    static mut RESULT: [u8; CAPACITY] = [0; CAPACITY];

    // SAFETY: This standalone module defines the export exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn output_ptr() -> u32 {
        (&raw const RESULT) as u32
    }

    fn publish(
        mode: u32,
        pc_offset: u32,
        counters: u32,
        first: Prediction,
        second: Option<Prediction>,
    ) -> u32 {
        let mut result = [0; CAPACITY];
        let Some(length) = compile(mode, pc_offset, counters, first, second, &mut result) else {
            return 0;
        };
        // SAFETY: The compiler instance has private memory and no imports.
        // Its host copies the output only between synchronous calls.
        unsafe { RESULT = result };
        length as u32
    }

    // SAFETY: As above. The arguments are integers, never host buffers.
    #[unsafe(no_mangle)]
    pub extern "C" fn emit(
        mode: u32,
        pc_offset: u32,
        counters: u32,
        predicted_pc: u32,
        target: u32,
    ) -> u32 {
        let first = Prediction {
            pc: predicted_pc,
            target,
        };
        publish(mode, pc_offset, counters, first, None)
    }

    // SAFETY: As above. Distinct guest entries can share a Wasm function.
    #[cfg(feature = "research")]
    #[unsafe(no_mangle)]
    pub extern "C" fn emit_pair(
        mode: u32,
        pc_offset: u32,
        counters: u32,
        predicted_pc: u32,
        target: u32,
        second_pc: u32,
        second_target: u32,
    ) -> u32 {
        let first = Prediction {
            pc: predicted_pc,
            target,
        };
        let second = Prediction {
            pc: second_pc,
            target: second_target,
        };
        publish(mode, pc_offset, counters, first, Some(second))
    }
}

#[cfg(test)]
mod tests {
    use super::{CAPACITY, LAST_RECORD, Prediction, compile};

    #[test]
    fn rejects_inconsistent_argument_combinations() {
        let mut output = [0; CAPACITY];
        for (mode, offset, record, pc, target) in [
            (3, 0, 0, 0, 1),
            (0, 0, 0, 0, 0),
            (1, 0, 0, 0, 1),
            (2, 0, 8, 0, 1),
            (0, 0, 8, 1, 0),
            (0, 0, 8, 0, 1),
            (0, 0, 4, 0, 0),
            (1, 0, LAST_RECORD + 8, 0, 1),
            (0, 0, u32::MAX - 7, 0, 0),
            (1, 2, 8, 0, 1),
            (2, 65_536, 0, 0, 1),
            (1, 0, 8, 0, 0),
            (2, 0, 0, 0, 65_536),
        ] {
            let first = Prediction { pc, target };
            assert_eq!(
                compile(mode, offset, record, first, None, &mut output),
                None
            );
        }
    }

    #[test]
    fn bounds_training_and_emits_only_the_predicate_and_tail_call_for_timing() {
        let mut output = [0; CAPACITY];
        let empty = Prediction { pc: 0, target: 0 };
        let len = compile(0, 65_532, LAST_RECORD, empty, None, &mut output).unwrap();
        assert!(len < 150);
        assert_eq!(
            compile(0, 65_532, LAST_RECORD, empty, None, &mut output[..len - 1]),
            None
        );
        let verify = Prediction {
            pc: u32::MAX,
            target: 1,
        };
        assert!(compile(1, 0, LAST_RECORD, verify, None, &mut output).is_some());
        let timing = Prediction {
            pc: 0x8000_0001,
            target: 65_535,
        };
        let len = compile(2, 65_532, 0, timing, None, &mut output).unwrap();
        assert_eq!(
            &output[..len],
            &[
                0x20, 0, 0x28, 2, 0xfc, 0xff, 3, 0x41, 0x81, 0x80, 0x80, 0x80, 0x78, 0x46, 0x04,
                0x40, 0x20, 0, 0x12, 0xff, 0xff, 3, 0x0b,
            ]
        );
    }

    #[test]
    fn pair_requires_distinct_pcs_and_valid_targets_without_training() {
        let mut output = [0; CAPACITY];
        for (mode, record, pc, target, second_pc, second_target) in [
            (0, 8, 0, 0, 1, 1),
            (1, 0, 0, 1, 1, 2),
            (2, 8, 0, 1, 1, 2),
            (1, 8, 0, 1, 0, 2),
            (2, 0, u32::MAX, 2, u32::MAX, 1),
            (1, 8, 0, 0, 1, 1),
            (2, 0, 0, 1, 1, 0),
            (1, 8, 0, 1, 1, 65_536),
        ] {
            let first = Prediction { pc, target };
            let second = Prediction {
                pc: second_pc,
                target: second_target,
            };
            assert_eq!(
                compile(mode, 0, record, first, Some(second), &mut output),
                None
            );
        }
    }

    #[test]
    fn pair_fits_exact_capacity_with_maximum_width_immediates() {
        let first = Prediction {
            pc: 0x8000_0000,
            target: 65_535,
        };
        let second = Prediction {
            pc: 0x8000_0001,
            target: 65_535,
        };
        for (mode, record, length) in [(1, LAST_RECORD, 87), (2, 0, 43)] {
            let mut output = [0; CAPACITY];
            let emit = |bytes: &mut [u8]| compile(mode, 65_532, record, first, Some(second), bytes);
            assert_eq!(emit(&mut output), Some(length));
            let mut exact = [0; CAPACITY];
            assert_eq!(emit(&mut exact[..length]), Some(length));
            assert_eq!(exact, output);
            for capacity in 0..length {
                assert_eq!(emit(&mut exact[..capacity]), None);
            }
        }
    }
}
