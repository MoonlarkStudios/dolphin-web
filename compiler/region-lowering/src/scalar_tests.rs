// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use super::{FRAME, scalar_guarded_slot, scalar_slot};
use crate::exits::FLUSH;
use crate::lower_guards;
use crate::writer::Writer;

const WORDS: [u32; 4] = [
    0xc001_fffc, // lfs f0,-4(r1)
    0xec20_002a, // fadds f1,f0,f0
    0xec20_0828, // fsubs f1,f0,f1
    0xec01_0072, // fmuls f0,f1,f1
];

// Sparse dispatch. Only the second entry (PC 4) requires the FPU.
fn frame() -> Vec<u8> {
    [
        &[
            9, 3, 127, 2, 126, 1, 124, 1, 127, 32, 127, 16, 124, 3, 127, 4, 123, 2, 127,
        ][..],
        FRAME,
        &[2, 64, 3, 64, 2, 64, 2, 64, 2, 64],
        &[
            32, 64, 4, 64, 2, 64, 2, 64, 32, 56, 65, 4, 70, 13, 0, 12, 1, 11,
        ],
        FLUSH,
        &[65, 1, 15, 11, 11],
        &[
            32, 56, 65, 48, 70, 13, 0, 32, 56, 65, 4, 70, 13, 1, 12, 2, 11,
        ],
        &[1, 11],
    ]
    .concat()
}

fn long(code: &mut Vec<u8>, mut value: i64) {
    code.push(0x42);
    loop {
        let byte = value as u8 & 127;
        value >>= 7;
        if value == -(i64::from(byte >> 6)) {
            code.push(byte);
            return;
        }
        code.push(byte | 128);
    }
}

fn helper(code: &mut Vec<u8>, calls: &mut Vec<u32>) {
    code.extend([32, 0, 32, 58, 54, 2, 0xf0, 5, 16]);
    calls.push(code.len() as u32);
    code.extend([128, 128, 128, 128, 0, 32, 0, 40, 2, 0xf0, 5, 33, 58]);
    code.extend([4, 64, 65, 2, 15, 11]);
}

fn load_arms(code: &mut Vec<u8>, heaps: &mut Vec<usize>) {
    for cache in [false, true] {
        let mut bytes = [0; 64];
        let mut guard = Writer::new(&mut bytes);
        guard
            .push(&[65, 1, 32, 1, 65, 3, 113, 69, 113, 32, 1])
            .unwrap();
        if cache {
            guard.i32_const(-0x2000_0000).unwrap();
            guard.push(&[79, 32, 1]).unwrap();
            guard.i32_const(-0x2000_0000 + 256 * 1024 - 4).unwrap();
            guard.push(&[77, 113]).unwrap();
        } else {
            guard.i32_const(i32::MIN).unwrap();
            guard.push(&[115]).unwrap();
            guard.i32_const(!(1 << 30)).unwrap();
            guard.push(&[113]).unwrap();
            guard.i32_const(24 * 1024 * 1024 - 4).unwrap();
            guard.push(&[77]).unwrap();
        }
        code.extend_from_slice(guard.finish());
        code.extend([113, 4, 64, 65]);
        heaps.push(code.len());
        code.extend([128, 128, 128, 0x90, 0, 32, 1, 65]);
        if cache {
            code.extend([255, 255, 255, 255, 0]);
        } else {
            code.extend([255, 255, 255, 255, 3]);
        }
        code.extend([
            113, 106, 40, 0, 0, 33, 2, 32, 2, 65, 8, 119, 65, 255, 129, 252, 7,
        ]);
        code.extend([
            113, 32, 2, 65, 8, 120, 65, 128, 254, 131, 120, 113, 114, 33, 2,
        ]);
        code.extend([
            32, 2, 65, 255, 255, 255, 255, 7, 113, 65, 128, 128, 128, 252, 7, 75,
        ]);
        code.extend([4, 124, 32, 2, 173, 34, 4]);
        long(code, 0xc000_0000);
        code.extend([131, 66, 32, 134]);
        long(code, 7 << 59);
        code.extend([132, 32, 4]);
        long(code, 0x3fff_ffff);
        code.extend([131, 66, 29, 134, 132, 191, 5, 32, 2, 190, 187, 11, 33, 6]);
        code.extend([32, 0, 32, 6, 57, 3, 160, 1, 32, 0, 32, 6, 57, 3, 168, 1, 5]);
    }
}

fn math(code: &mut Vec<u8>, calls: &mut Vec<u32>, i: usize, cycles: u8) {
    let (a, b, d) = [(160, 160, 176), (160, 176, 176), (176, 176, 160)][i - 1];
    code.extend([
        65, 1, 4, 64, 65, 1, 33, 3, 32, 0, 43, 3, a, 1, 32, 0, 43, 3, b, 1,
    ]);
    if i == 3 {
        code.extend([34, 40, 189, 66, 1, 134, 66, 1, 125]);
        long(code, (1 << 53) - 1);
        code.extend([90, 32, 3, 113, 33, 3, 32, 40, 189, 34, 4]);
        long(code, -(1 << 27));
        code.extend([131, 32, 4]);
        long(code, 1 << 27);
        code.extend([131, 124, 191]);
    }
    code.extend([159 + i as u8, 34, 40, 189, 66, 1, 134, 34, 5, 80, 32, 5]);
    long(code, 0x7020_0000_0000_0000);
    code.push(125);
    long(code, 0x1fbf_ffff_e000_0000);
    code.extend([
        84, 114, 32, 3, 113, 33, 3, 32, 40, 182, 187, 33, 40, 32, 3, 4, 64,
    ]);
    code.extend([32, 0, 32, 40, 57, 3, d, 1, 32, 0, 32, 40, 57, 3, d + 8, 1]);
    if i == 3 {
        code.extend([
            32, 0, 32, 0, 40, 2, 228, 5, 65, 255, 255, 103, 113, 54, 2, 228, 5,
        ]);
    }
    for _ in 0..2 {
        code.extend([5, 32, 0]);
        let mut bytes = [0; 6];
        let mut word = Writer::new(&mut bytes);
        word.i32_const(WORDS[i] as i32).unwrap();
        code.extend_from_slice(word.finish());
        code.extend([65, 4 * cycles, 65, cycles, 65, 0]);
        helper(code, calls);
        code.push(11);
    }
}

struct Fixture {
    code: Vec<u8>,
    heaps: Vec<usize>,
    calls: Vec<u32>,
    start: usize,
    end: usize,
}

fn fixture(local: bool, loads: u8) -> Fixture {
    let mut code = frame();
    let mut heaps = Vec::new();
    let mut calls = Vec::new();
    if local {
        code.extend([32, 0, 40, 2, 24, 33, 9]);
    }
    let start = code.len();
    for cycles in 1..=loads {
        if local {
            code.extend([32, 9]);
        } else {
            code.extend([32, 0, 40, 2, 24]);
        }
        code.extend([65, 124, 106, 33, 1]);
        load_arms(&mut code, &mut heaps);
        code.extend([32, 0, 32, 1, 65, 0, 65, 4 * cycles, 65, cycles]);
        helper(&mut code, &mut calls);
        code.extend([11, 11]);
    }
    for i in 1..=3 {
        math(&mut code, &mut calls, i, loads + i as u8);
    }
    let end = code.len();
    code.extend([1, 11, 11, 11, 65, 0, 11]);
    Fixture {
        code,
        heaps,
        calls,
        start,
        end,
    }
}

#[test]
fn keeps_the_prologue_and_suffix_outside_the_prefix() {
    for local in [false, true] {
        let mut f = fixture(local, 1);
        for extra in [2, 3] {
            f.code[17] = extra;
            let slot = scalar_slot(&f.code, 4, &WORDS).unwrap();
            assert_eq!((slot.start, slot.end), (f.start, f.end));
            assert_eq!(slot.loaded, if local { 2 } else { 0 });
            assert_eq!(slot.imports[..slot.count], f.calls);
            assert!(slot.imports[slot.count..].iter().all(|&v| v == 0));
            assert_eq!(slot.heap_count, 2);
            assert_eq!(slot.heaps[..2], [f.heaps[0] as u32, f.heaps[1] as u32]);
            assert!(slot.heaps[2..].iter().all(|&v| v == 0));
        }
    }
}

#[test]
fn rejects_changes_to_the_original_control_flow_operands_and_helper_arguments() {
    let mut f = fixture(true, 1);
    for at in f.start..f.end {
        if f.heaps.iter().any(|&base| (base..base + 5).contains(&at)) {
            continue;
        }
        f.code[at] ^= 1;
        assert!(scalar_slot(&f.code, 4, &WORDS).is_none(), "byte {at}");
        f.code[at] ^= 1;
    }
    f.code.splice(f.start..f.start, [12, 0]);
    assert!(scalar_slot(&f.code, 4, &WORDS).is_none());
}

#[test]
fn requires_a_matching_guard_and_the_given_source() {
    let mut f = fixture(true, 1);
    for pc in [0, 8, 48] {
        assert!(scalar_slot(&f.code, pc, &WORDS).is_none());
    }
    for words in [&WORDS[1..], &WORDS[..1], &[], &[WORDS[0]; 65]] {
        assert!(scalar_slot(&f.code, 4, words).is_none());
    }
    for i in 0..WORDS.len() {
        let mut changed = WORDS;
        changed[i] ^= 1;
        assert!(scalar_slot(&f.code, 4, &changed).is_none());
    }
    // Move the FPU guard to the other dispatch label.
    f.code[19 + FRAME.len() + 10 + 11] = 48;
    assert!(scalar_slot(&f.code, 4, &WORDS).is_none());
}

#[test]
fn reduced_loads_require_the_exact_guard_pass_and_relocated_sites() {
    let f = fixture(true, 2);
    let words = [WORDS[0], WORDS[0], WORDS[1], WORDS[2], WORDS[3]];
    assert!(scalar_slot(&f.code, 4, &words).is_some());
    assert!(scalar_guarded_slot(&f.code, 4, &words).is_none());

    let mut code = f.code.clone();
    let mut sites = f.calls.clone();
    sites.extend(f.heaps.iter().map(|&at| at as u32));
    sites.sort_unstable();
    let pass = lower_guards(&mut code, &mut sites, &mut [0; 256]).unwrap();
    assert_eq!(pass.guards, 2);
    code.truncate(pass.output_bytes);
    assert!(scalar_slot(&code, 4, &words).is_none());
    let slot = scalar_guarded_slot(&code, 4, &words).unwrap();
    assert_eq!(slot.start, f.start);
    assert_eq!(&code[slot.end..], &f.code[f.end..]);
    assert_eq!(slot.heap_count, 4);
    assert_eq!(slot.heaps[..4], [sites[0], sites[1], sites[3], sites[4]]);
    assert!(slot.heaps[4..].iter().all(|&v| v == 0));
    assert_eq!(slot.count, f.calls.len());
    assert_eq!(slot.imports[0], sites[2]);
    assert_eq!(slot.imports[1..slot.count], sites[5..]);

    // Join inside the first load, just after its guard. Each resulting
    // body has one reduced and one original guard, in opposite orders.
    let before = f.heaps[0];
    let after = slot.heaps[0] as usize;
    for mixed in [
        [&code[..after], &f.code[before..]].concat(),
        [&f.code[..before], &code[after..]].concat(),
    ] {
        assert!(scalar_slot(&mixed, 4, &words).is_none());
        assert!(scalar_guarded_slot(&mixed, 4, &words).is_none());
    }
    // Reject changes to the rotation, bound, comparison or following if.
    for at in pass.probe_offset + 16..after {
        code[at] ^= 1;
        assert!(scalar_guarded_slot(&code, 4, &words).is_none(), "byte {at}");
        code[at] ^= 1;
    }
}

#[cfg(feature = "research")]
mod run {
    use super::{WORDS, fixture};
    use crate::scalar::{ScalarSlot, scalar_run_slot};

    // Leave the first load outside the interval. The charge and PC of
    // every helper must still account for that preceding instruction.
    fn arithmetic(code: &[u8]) -> Option<ScalarSlot> {
        scalar_run_slot(code, 4, 1, 1, &WORDS[1..], false)
    }

    #[test]
    fn requires_one_unconditional_run_in_the_selected_dispatch_entry() {
        let f = fixture(true, 1);
        let slot = arithmetic(&f.code).unwrap();
        assert!(slot.start > f.start);
        assert_eq!(slot.end, f.end);
        assert_eq!(slot.loaded, 2);
        assert_eq!(slot.heap_count, 0);
        assert_eq!(slot.imports[..slot.count], f.calls[1..]);
        for (offset, prior) in [(0, 0), (1, 0), (1, 2), (2, 1)] {
            assert!(scalar_run_slot(&f.code, 4, offset, prior, &WORDS[1..], false).is_none());
        }

        let mut nested = f.code.clone();
        nested.insert(slot.end, 0x0b);
        nested.splice(slot.start..slot.start, [0x20, 9, 4, 0x40]);
        assert!(arithmetic(&nested).is_none());

        let mut duplicate = f.code.clone();
        duplicate.splice(
            slot.end..slot.end,
            f.code[slot.start..slot.end].iter().copied(),
        );
        assert!(arithmetic(&duplicate).is_none());
    }

    #[test]
    fn checks_the_charge_and_exit_shape_of_both_helper_arms() {
        let f = fixture(false, 1);
        let slot = arithmetic(&f.code).unwrap();
        for (i, &offset) in slot.imports[..slot.count].iter().enumerate() {
            // Two i32 constants, downcount store and call opcode.
            let charge = offset as usize - 12;
            assert_eq!(
                &f.code[charge - 1..charge + 3],
                &[65, 2 + i as u8 / 2, 65, 0]
            );
            let mut wrong = f.code.clone();
            wrong[charge] -= 1;
            assert!(arithmetic(&wrong).is_none(), "charge at helper {i}");

            // Replace the halt return with a well-formed local branch.
            let halt = offset as usize + 5 + 8;
            assert_eq!(&f.code[halt..halt + 6], &[4, 64, 65, 2, 15, 11]);
            wrong = f.code.clone();
            wrong[halt + 2..halt + 5].copy_from_slice(&[12, 0, 1]);
            assert!(arithmetic(&wrong).is_none(), "exit at helper {i}");
        }
    }

    #[test]
    fn requires_fresh_scratch_definitions_after_the_run() {
        let f = fixture(true, 1);
        let slot = arithmetic(&f.code).unwrap();
        let accepts = |suffix: &[u8]| {
            let mut code = f.code.clone();
            code.splice(slot.end..slot.end, suffix.iter().copied());
            arithmetic(&code).is_some()
        };
        // The untouched load writes local 1. Only scratch overwritten
        // by the replacement itself needs a new dominating definition.
        assert!(accepts(&[32, 1, 26]));
        for local in [3, 4, 5, 40] {
            assert!(!accepts(&[32, local, 26]), "read of local {local}");
        }
        assert!(accepts(&[65, 0, 33, 3, 32, 3, 26]));
        assert!(accepts(&[32, 6, 33, 40, 32, 40, 26]));
        // A write on only one path cannot justify a read in the other
        // arm or after the join, even inside another block.
        assert!(!accepts(&[32, 9, 4, 64, 32, 6, 33, 40, 5, 32, 40, 26, 11]));
        assert!(!accepts(&[
            2, 64, 32, 9, 4, 64, 32, 6, 33, 40, 11, 11, 32, 40, 26
        ]));
        assert!(!accepts(&[
            2, 64, 32, 9, 13, 0, 65, 0, 33, 3, 11, 32, 3, 26
        ]));
    }
}
