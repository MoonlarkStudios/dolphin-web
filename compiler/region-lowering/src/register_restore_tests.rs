// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use super::register_restore_slot;
use crate::dispatch::Dispatch;
use crate::exits::{FLUSH, JUMP};
use crate::writer::Writer;
use crate::{lower_guards, lower_tables};

const PC: u32 = 0x8000_1000;
const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 3, 0x7f, 0x20, 0,
    0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 11, 0x20, 0, 0x28, 2, 0, 0x21, 56,
    0x20, 0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40,
];
const HEAP: &[u8] = &[0x41, 0x80, 0x80, 0x80, 0x90, 0];
const VIEW: &[u8] = &[
    0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73, 0x41, 0xff, 0xff, 0xff, 0xff, 0x7b, 0x71,
];
const SWAP: &[u8] = &[
    0x21, 2, 0x20, 2, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 2, 0x41, 8, 0x78, 0x41,
    0x80, 0xfe, 0x83, 0x78, 0x71, 0x72,
];
const SPILL: &[u8] = &[0x20, 0, 0x20, 58, 0x36, 2, 0xf0, 5];
const CALL: &[u8] = &[
    0x10, 0x80, 0x80, 0x80, 0x80, 0, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58,
];
const STOP: &[u8] = &[0x41, 0, 0x0f, 11];

fn constant(code: &mut Vec<u8>, value: u32) {
    let mut buffer = [0; 6];
    let mut output = Writer::new(&mut buffer);
    output.i32_const(value as i32).unwrap();
    code.extend_from_slice(output.finish());
}

fn copy(code: &mut Vec<u8>, registers: impl Iterator<Item = u8>, load: bool) {
    for reg in registers {
        if load {
            code.extend([0x20, 0, 0x28, 2]);
        } else {
            code.extend([0x20, 0, 0x20, 8 + reg, 0x36, 2]);
        }
        code.push(20 + 4 * reg);
        if reg >= 27 {
            code.push(1);
        }
        if load {
            code.extend([0x21, reg + 8]);
        }
    }
}

fn multiple(code: &mut Vec<u8>, lmw: u32) {
    let inputs = || (3..=4).chain(13..32);
    copy(code, inputs(), true);
    code.extend([
        0x20, 11, 0x41, 16, 0x6a, 0x21, 1, 0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 1, 0x71, 0x45, 0x20, 1,
        0x41, 3, 0x71, 0x45, 0x71,
    ]);
    code.extend(VIEW);
    code.extend([0x41, 0xb4, 0xff, 0xff, 11, 0x4d, 0x71, 4, 0x40]);
    for reg in 13..32 {
        code.extend([0x20, 0]);
        code.extend(HEAP);
        code.extend([
            0x20,
            1,
            0x41,
            0xff,
            0xff,
            0xff,
            0xff,
            3,
            0x71,
            0x6a,
            0x28,
            0,
            (reg - 13) * 4,
        ]);
        code.extend(SWAP);
        code.extend([0x21, reg + 8, 0x1a]);
    }
    code.push(5);
    copy(code, 13..32, false);
    code.extend([0x20, 0]);
    constant(code, lmw);
    constant(code, PC);
    code.extend([0x41, 11, 0x41, 0]);
    code.extend(SPILL);
    code.extend([0x20, 0, 0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 57, 0x36, 2, 4]);
    code.extend(CALL);
    code.extend([0x20, 0, 0x28, 2, 4, 0x21, 57, 4, 0x40, 0x41, 2, 0x0f, 11]);
    copy(code, inputs(), true);
    code.push(11);
}

fn scalar(code: &mut Vec<u8>, words: &mut [u32]) {
    let targets = [913, 914, 915, 916, 917, 918, 919, 0, 8, 9];
    for (i, pair) in words.chunks_mut(2).enumerate() {
        let disp = 4 * i as i32 - 16;
        pair[0] = 0x8083_0000 | (disp as u32 & 0xffff);
        code.extend([0x20, 11]);
        constant(code, disp as u32);
        code.extend([0x6a, 0x21, 1, 0x20, 0]);
        code.extend(VIEW);
        code.extend([0x22, 3, 0x41, 0xfc, 0xff, 0xff, 11, 0x4d, 4, 0x7f]);
        code.extend(HEAP);
        code.extend([0x20, 3, 0x6a, 0x28, 0, 0]);
        code.extend(SWAP);
        code.extend([5, 0x20, 0, 0x20, 1]);
        code.extend(SPILL);
        code.extend(CALL);
        code.extend([11, 0x21, 12, 0x1a]);
        let Some(&spr) = targets.get(i) else {
            break;
        };
        if spr == 0 {
            pair[1] = 0x7c8f_f120;
            for j in 0..8 {
                code.extend([
                    0x20,
                    12,
                    0x41,
                    28 - 4 * j,
                    0x76,
                    0x41,
                    15,
                    0x71,
                    0x21,
                    2,
                    0x20,
                    0,
                    0x20,
                    2,
                    0x41,
                    2,
                    0x71,
                    0x45,
                    0x36,
                    2,
                    0xa0 + 8 * j,
                    5,
                    0x20,
                    0,
                    0x41,
                    1,
                    0x20,
                    2,
                    0x41,
                    1,
                    0x71,
                    0x41,
                    27,
                    0x74,
                    0x72,
                    0x20,
                    2,
                    0x41,
                    4,
                    0x71,
                    0x45,
                    0x41,
                    31,
                    0x74,
                    0x72,
                    0x20,
                    2,
                    0x41,
                    8,
                    0x71,
                    0x41,
                    27,
                    0x74,
                    0x72,
                    0x36,
                    2,
                    0xa4 + 8 * j,
                    5,
                ]);
            }
        } else {
            pair[1] = 0x7c80_03a6 | ((spr % 32) << 16) | ((spr / 32) << 11);
            let offset = 832 + 4 * spr;
            code.extend([
                0x20,
                12,
                0x21,
                3,
                0x20,
                0,
                0x20,
                3,
                0x36,
                2,
                offset as u8 | 128,
                (offset / 128) as u8,
            ]);
        }
    }
}

// Synthetic guest offsets and six public entries. Only the long entry
// has a real expression. Other entries exercise the local lifetime proof.
fn fixture() -> (Vec<u8>, [u32; 22], usize, usize) {
    let mut code = FRAME.to_vec();
    code.extend([2, 0x40].repeat(6));
    for (i, displacement) in [4, 0, 88, 92, 96, 116].into_iter().enumerate() {
        code.extend([0x20, 56]);
        constant(&mut code, PC + displacement);
        code.extend([0x46, 0x0d, i as u8]);
    }
    code.extend([0x0c, 6, 11]);
    code.extend(STOP);
    let start = code.len();
    let mut words = [0; 22];
    words[0] = 0xb9a3_0010;
    multiple(&mut code, words[0]);
    scalar(&mut code, &mut words[1..]);
    copy(&mut code, (4..=4).chain(13..32), false);
    let end = code.len();
    code.extend([0x20, 0]);
    constant(&mut code, PC + 88);
    code.extend([
        0x21, 57, 0x1a, 0x20, 57, 0x21, 56, 0x20, 58, 0x41, 41, 0x6b, 0x22, 58, 0x41, 0, 0x4c,
        0x0d, 6, 0x20, 56,
    ]);
    constant(&mut code, PC + 88);
    code.extend([0x46, 0x0d, 0, 0x41, 0, 0x21, 63, 0x0c, 5, 11]);
    code.extend(STOP.repeat(4));
    code.extend(FLUSH);
    code.extend([
        0x20, 63, 0x20, 0, 0x28, 2, 0xa0, 0x91, 5, 0x41, 0, 0x47, 0x71, 4, 0x40, 0x41, 3, 0x0f, 11,
    ]);
    code.extend(JUMP);
    code.extend([11, 11]);
    code.extend(FLUSH);
    code.extend([0x41, 0, 11]);
    (code, words, start, end)
}

#[test]
fn batch_changes_the_guard_and_moves_the_site() {
    let (mut code, words, start, end) = fixture();
    for locals in [2, 3] {
        code[17] = locals;
        assert_eq!(
            register_restore_slot(&code, PC, &words),
            Some([start as u32, end as u32, 41])
        );
    }
    let mut scratch = [0; 1024];
    let guards = lower_guards(&mut code, &mut [], &mut scratch).unwrap();
    assert_eq!(guards.output_bytes + 4, code.len());
    code.truncate(guards.output_bytes);
    let tables = lower_tables(&mut code, &mut [], &mut scratch).unwrap();
    let shift = code.len() - tables.output_bytes;
    code.truncate(tables.output_bytes);
    assert!(shift > 0 && Dispatch::parse(&code).is_none());
    assert_eq!(
        register_restore_slot(&code, PC, &words),
        Some([(start - shift) as u32, (end - shift - 4) as u32, 41])
    );
    let at = tables.probe_offset;
    assert_eq!(code[at..at + 4], [14, 30, 1, 0]);
    for (offset, replacement) in [
        (at + 2, 6),
        (at + 3, 1),
        (at + 4, 0),
        (at + 31, 6),
        (at + 32, 1),
    ] {
        let mut wrong = code.clone();
        wrong[offset] = replacement;
        assert_eq!(register_restore_slot(&wrong, PC, &words), None);
    }
}

#[test]
fn every_guest_word_and_the_entire_expression_are_bound() {
    let (code, words, start, end) = fixture();
    for i in 0..words.len() {
        let mut changed = words;
        changed[i] ^= 4;
        assert_eq!(register_restore_slot(&code, PC, &changed), None);
    }
    for pc in [PC + 4, PC + 88, PC - 4, PC + 1, u32::MAX] {
        assert_eq!(register_restore_slot(&code, pc, &words), None);
    }
    let call = code.windows(CALL.len()).position(|s| s == CALL).unwrap();
    for at in [
        23,
        start + 4,
        start + 155,
        call - 2,
        call + 1,
        call + 24,
        end - 1,
        end - 7,
        end + 3,
        end + 18,
        end + 26,
        end + 37,
        code.len() - 2,
    ] {
        let mut changed = code.clone();
        changed[at] ^= 1;
        assert_eq!(
            register_restore_slot(&changed, PC, &words),
            None,
            "byte {at}"
        );
    }
    for at in [start, call, end - 8, end] {
        let mut changed = code.clone();
        changed.splice(at..at, [0x41, 0, 0x0d, 1]);
        assert_eq!(register_restore_slot(&changed, PC, &words), None);
    }
    for size in [0, start, call, end, code.len() - 1] {
        assert_eq!(register_restore_slot(&code[..size], PC, &words), None);
    }
}

#[test]
fn an_alternate_entry_must_define_every_changed_local_before_reading_it() {
    let (code, words, start, _) = fixture();
    let insert = |bytes: &[u8]| {
        let mut changed = code.clone();
        let at = start - STOP.len();
        changed.splice(at..at, bytes.iter().copied());
        register_restore_slot(&changed, PC, &words)
    };
    for local in [1, 2, 3, 11, 12, 21, 39, 59] {
        assert_eq!(insert(&[0x20, local, 0x1a]), None);
    }
    assert_eq!(
        insert(&[0x41, 0, 4, 0x40, 0x41, 0, 0x21, 12, 5, 0x20, 12, 0x1a, 11]),
        None
    );
    assert_eq!(
        insert(&[0x41, 0, 4, 0x40, 0x41, 0, 0x21, 12, 11, 0x20, 12, 0x1a]),
        None
    );
    assert!(insert(&[0x41, 0, 0x21, 12, 0x20, 12, 0x1a]).is_some());
    assert_eq!(insert(&[0x41, 0, 0x22, 0, 0x1a]), None);
}
