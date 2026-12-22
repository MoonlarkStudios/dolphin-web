// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use super::{register_save_slot, register_step_slot, return_inline, return_leaf};
use crate::exits::tests::{BCLRL, BCTRL, BLR};
use crate::exits::{FLUSH, JUMP, transfers};

const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0, 0x21, 56,
    0x20, 0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40,
];
const DEPTH: &[u8] = &[
    0x20, 63, 0x20, 0, 0x28, 2, 0xa0, 0x91, 5, 0x41, 0, 0x47, 0x71, 4, 0x40, 0x41, 3, 0x0f, 0x0b,
];
const STOP: &[u8] = &[0x41, 0, 0x0f];

fn fragment(labels: &[u8], bodies: &[&[u8]]) -> Vec<u8> {
    let mut code = FRAME.to_vec();
    code.extend([2, 0x40].repeat(bodies.len()));
    code.extend([
        0x20,
        56,
        0x41,
        4,
        0x6b,
        0x41,
        2,
        0x78,
        0x0e,
        labels.len() as u8,
    ]);
    code.extend(labels);
    code.extend([bodies.len() as u8, 0x0b]);
    for body in bodies {
        code.extend(*body);
        code.push(0x0b);
    }
    code.extend([FLUSH, DEPTH, JUMP, &[0x0b, 0x0b], FLUSH, &[0x41, 0, 0x0b]].concat());
    code
}

fn leaf() -> Vec<u8> {
    let mut body = BLR.concat();
    let end = body.len();
    body[end - 1] = 1; // br $L
    body[end - 7] = 2; // br_if $X
    fragment(&[0], &[&body])
}

#[test]
fn only_one_charged_fallthrough_can_start_a_register_run() {
    let body = [
        0x20, 0, 0x41, 8, 0x21, 57, 0x1a, 0x20, 57, 0x21, 56, 0x20, 58, 0x41, 1, 0x6b, 0x22, 58,
        0x41, 0, 0x4c, 0x0d, 2, 0x41, 0, 0x21, 63, 0x0c, 1,
    ];
    let code = fragment(&[0], &[&body]);
    let mut slots = [0; 4];
    assert_eq!(register_step_slot(&code, &mut slots), Some(2));
    let start = at(&code, &body) as u32;
    assert_eq!(slots, [4, start, 1, start + 7]);
    let mut small = [7; 3];
    assert_eq!(register_step_slot(&code, &mut small), None);
    assert_eq!(small, [7; 3]);
    assert_eq!(register_step_slot(&leaf(), &mut slots), None);
    assert_eq!(
        register_step_slot(&fragment(&[0, 1], &[&body, &body]), &mut slots),
        None
    );
    for (offset, value) in [(3, 12), (14, 2), (22, 1), (24, 1), (28, 0)] {
        let mut invalid = code.clone();
        invalid[start as usize + offset] = value;
        assert_eq!(register_step_slot(&invalid, &mut slots), None);
        assert_eq!(slots, [4, start, 1, start + 7]);
    }
}

fn at(code: &[u8], part: &[u8]) -> usize {
    code.windows(part.len()).position(|s| s == part).unwrap()
}

// Stand in for the separately authenticated register operations. Include
// a helper halt, the reload of downcount and two ordered dirty GPRs.
const SAVE: &[u8] = &[
    0x41, 0, 4, 0x40, 0x10, 0x80, 0x80, 0x80, 0x80, 0, 4, 0x40, 0x41, 2, 0x0f, 0x0b, 0x20, 0, 0x28,
    2, 0xf0, 5, 0x21, 58, 0x0b, 0x41, 1, 0x21, 13, 0x41, 2, 0x21, 39,
];
const DIRTY: &[u8] = &[
    0x20, 0, 0x20, 13, 0x36, 2, 40, 0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1,
];

fn save(cycles: &[u8]) -> Vec<u8> {
    let mut code = leaf();
    let body = at(&code, BLR[0]);
    let charge = at(&code, &BLR[4][..7]);
    let next = at(&code, BLR[3]) + 4;
    code.splice(charge + 7..charge + 8, cycles.iter().copied());
    code.splice(charge..charge, DIRTY.iter().copied());
    code.splice(next..=next, [0x80, 0x81, 0x80, 0x80, 0x78]); // 0x80000080
    code.splice(body..body, SAVE.iter().copied());
    let entry = at(&code, &[0x20, 56, 0x41, 4, 0x6b]) + 3;
    code.splice(entry..=entry, [0x80, 0x80, 0x80, 0x80, 0x78]); // 0x80000000
    code
}

#[test]
fn register_save_reports_original_sites_and_nonunit_cycles() {
    for (bytes, cycles) in [
        (&[42][..], 42),
        (&[63], 63),
        (&[0xc0, 0], 64),
        (&[0x80, 0x20], 4096),
    ] {
        let code = save(bytes);
        let mut out = [99; 5];
        assert_eq!(register_save_slot(&code, &mut out), Some(2));
        let start = at(&code, SAVE) as u32;
        let charge = at(&code, &BLR[4][..7]) as u32;
        assert_eq!(out, [0x8000_0000, start, cycles, charge, 99]);
    }
}

#[test]
fn register_save_refuses_invalid_charge_frame_and_return_without_publishing() {
    let mut out = [99; 4];
    for cycles in [&[0][..], &[0x7f], &[0xaa, 0], &[0x81, 0x20]] {
        assert_eq!(register_save_slot(&save(cycles), &mut out), None);
    }
    let mut code = save(&[42]);
    assert_eq!(register_save_slot(&code, &mut out[..3]), None);
    for end in 0..code.len() {
        assert_eq!(register_save_slot(&code[..end], &mut out), None);
    }
    for (part, field, value) in [
        (FRAME, 17, 3),        // original local 65 already in use
        (FRAME, 23, 0xf4),     // XER.SO
        (FRAME, 52, 0xf4),     // wrong downcount
        (BLR[0], 3, 0),        // condition changed
        (BLR[1], 8, 0xe4),     // CTR
        (BLR[2], 1, 0x7e),     // wrong LR mask
        (DIRTY, 6, 44),        // dirty value written to a different GPR
        (&BLR[4][..7], 15, 1), // exhaustion to the loop
        (&BLR[4][..7], 17, 0), // clear returning flag
        (DEPTH, 16, 2),        // nested halt instead of return
        (JUMP, 2, 0x10),       // ordinary call
    ] {
        let i = at(&code, part) + field;
        let original = code[i];
        code[i] = value;
        assert_eq!(register_save_slot(&code, &mut out), None, "byte {i}");
        code[i] = original;
    }
    let multiple = fragment(&[0, 1], &[&BLR.concat(), STOP]);
    assert_eq!(register_save_slot(&multiple, &mut out), None);
    assert_eq!(out, [99; 4]);
}

#[test]
fn leaf_requires_one_entry_exactly_one_blr_and_the_pinned_frame() {
    let mut out = [99; 3];
    let mut code = leaf();
    assert_eq!(return_leaf(&code, &mut out[..1]), None);
    assert_eq!(out, [99; 3]);
    assert_eq!(return_leaf(&code, &mut out), Some(1));
    assert_eq!(out, [4, 1, 99]);
    assert_eq!(
        return_leaf(&fragment(&[0, 1], &[&BLR.concat(), STOP]), &mut out),
        None
    );
    for end in 0..code.len() {
        assert_eq!(return_leaf(&code[..end], &mut out), None, "length {end}");
    }
    // The synthetic entry and fallthrough each use a one-byte immediate.
    // Even a one-byte mutation of either must break their relationship.
    for i in 0..code.len() {
        code[i] ^= 1;
        assert_eq!(return_leaf(&code, &mut out), None, "byte {i}");
        code[i] ^= 1;
    }
    let charge = at(&code, &[0x20, 58, 0x41, 1, 0x6b]);
    code[charge + 3] = 2;
    assert_eq!(return_leaf(&code, &mut out), None);
    code[charge + 3] = 1;
    let first = at(&code, BLR[0]);
    code.splice(first..first, [0x41, 1, 0x21, 8]);
    assert_eq!(return_leaf(&code, &mut out), None);
}

fn unpack(words: &[u32]) -> Vec<u8> {
    words[6..]
        .iter()
        .flat_map(|word| word.to_le_bytes())
        .collect()
}

#[test]
fn both_link_register_forms_insert_after_the_original_budget_and_before_redispatch() {
    for linked in [BCTRL, BCLRL] {
        let code = fragment(&[0, 1], &[&linked.concat(), STOP]);
        let mut transfer = [0; 16];
        assert_eq!(transfers(&code, &mut transfer), Some(8));
        let mut out = [u32::MAX; 23];
        assert_eq!(return_inline(&code, 4, 12, 8, &mut out[..21]), None);
        assert_eq!(out, [u32::MAX; 23]);
        assert_eq!(return_inline(&code, 4, 12, 8, &mut out), Some(11));
        assert_eq!(out[22], u32::MAX);
        let offset = transfer[4] as usize;
        assert_eq!(&code[offset - 4..offset + 2], &[0x41, 0, 0x21, 63, 0x0c, 2]);
        assert_eq!(&out[..6], &[transfer[4], 58, 18, 48, 36, 55]);
        let bytes = unpack(&out[..22]);
        assert_eq!(
            bytes,
            [
                0x20, 56, 0x41, 12, 0x46, // target match
                0x20, 0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 0x45, 0x71, 4, 0x40, // SO clear
                0x41, 8, 0x22, 56, 0x21, 57, // install continuation
                0x20, 58, 0x41, 1, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 4, 0x40, // one cycle
                0x0c, 5, 0x0b, // exhausted, br $X
                0x20, 0, 0x28, 2, 0xa0, 0x91, 5, 4, 0x40, // depth
                0x41, 1, 0x21, 63, 0x0c, 3, 0x0b, // nested, br $D
                0x0c, 1, 0x0b, // flat, br $b1
                0, 0, 0, 0, 0, 0, // pair padding
            ]
        );
    }
}

#[test]
fn use_body_order_for_a_nonadjacent_continuation() {
    let mut link = BCTRL.concat();
    link[50] = 4; // $X
    link[57] = 1; // $b2
    link[63] = 3; // $L
    let code = fragment(&[0, 2, 1], &[&link, STOP, STOP]);
    let mut out = [0; 22];
    assert_eq!(return_inline(&code, 4, 16, 12, &mut out), None); // wrong forward PC
    assert_eq!(return_inline(&code, 4, 16, 8, &mut out), Some(11));
    let bytes = unpack(&out);
    assert_eq!(bytes[out[3] as usize + 5], 4);
    assert_eq!(bytes[out[4] as usize + 1], 6);
    assert_eq!(bytes[out[5] as usize + 1], 2);
}

#[test]
fn five_byte_signed_immediates_preserve_high_target_and_link_bits() {
    let mut code = leaf();
    let next = at(&code, BLR[3]) + 4;
    let base = at(&code, &[0x20, 56, 0x41, 4]) + 3;
    for i in [next, base] {
        code.splice(i..=i, [code[i] | 128, 128, 128, 128, 0x78]);
    }
    let mut out = [0; 24];
    assert_eq!(return_leaf(&code, &mut out), Some(1));
    assert_eq!(&out[..2], &[0x8000_0004, 1]);

    let mut code = fragment(&[0, 1], &[&BCTRL.concat(), STOP]);
    let start = at(&code, &BCTRL.concat());
    let base = at(&code, &[0x20, 56, 0x41, 4]) + 3;
    for i in [start + 54, start + 30, start + 21, base] {
        code.splice(i..=i, [code[i] | 128, 128, 128, 128, 0x78]);
    }
    assert_eq!(
        return_inline(&code, 0x8000_0004, 0x8000_000c, 0x8000_0008, &mut out),
        Some(12)
    );
    assert_eq!(&out[1..6], &[66, 22, 56, 44, 63]);
    let bytes = unpack(&out);
    assert_eq!(&bytes[2..8], &[0x41, 140, 128, 128, 128, 0x78]);
    assert_eq!(&bytes[22..28], &[0x41, 136, 128, 128, 128, 0x78]);
    assert_eq!(&bytes[66..], &[0; 6]);
}

#[test]
fn refuse_an_fp_gated_or_absent_forward_edge_even_on_a_verified_link() {
    let mut code = fragment(&[0, 1], &[&BCTRL.concat(), STOP]);
    let branch = at(&code, BCTRL[6]) + 5;
    code.splice(branch..branch, [0x20, 64, 0x45, 0x71]); // and !FP_off
    let labels = FRAME.len() + 4;
    let guard = &[
        0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2, 1, 0,
        1, 0x0b,
    ][..];
    code.splice(
        labels..labels,
        [guard, FLUSH, &[0x41, 1, 0x0f, 0x0b, 0x0b]].concat(),
    );
    let frame = FRAME.len() - 6;
    code.splice(
        frame..frame,
        [
            0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
        ],
    );
    let mut out = [0; 24];
    assert_eq!(transfers(&code, &mut out), Some(8));
    assert_eq!(return_inline(&code, 4, 12, 8, &mut out), None);

    let mut body = BCTRL;
    body[6] = &[]; // LR = 8 is a hole in this dense table
    let code = fragment(&[0, 2, 1], &[&body.concat(), STOP]);
    assert_eq!(transfers(&code, &mut out), Some(8));
    assert_eq!(return_inline(&code, 4, 16, 12, &mut out), None);
}

#[test]
fn refuse_wrong_source_aliases_incomplete_links_and_changed_frames() {
    let mut code = fragment(&[0, 1], &[&BCTRL.concat(), STOP]);
    let mut out = [99; 24];
    for (block, target, next) in [
        (12, 16, 8),
        (8, 12, 4),
        (4, 0, 8),
        (4, 4, 8),
        (4, 8, 8),
        (4, 13, 8),
        (4, 12, 4),
        (4, 12, 16),
    ] {
        assert_eq!(return_inline(&code, block, target, next, &mut out), None);
    }
    for end in 0..code.len() {
        assert_eq!(return_inline(&code[..end], 4, 12, 8, &mut out), None);
    }
    let start = at(&code, &BCTRL.concat());
    let depth = at(&code, DEPTH);
    for i in [17, 23, 46, 51, depth + 6, depth + 16, code.len() - 2] {
        code[i] ^= 1;
        assert_eq!(return_inline(&code, 4, 12, 8, &mut out), None, "byte {i}");
        code[i] ^= 1;
    }
    for offset in [1, 10, 21, 30, 48, 50, 54, 57, 59, 63] {
        code[start + offset] ^= 1;
        assert_eq!(
            return_inline(&code, 4, 12, 8, &mut out),
            None,
            "offset {offset}"
        );
        code[start + offset] ^= 1;
    }
    let mut conditional = BCTRL;
    conditional[0] = &[0x41, 0, 0x41, 1, 0x46];
    for body in [conditional.concat(), BLR.concat()] {
        let code = fragment(&[0, 1], &[&body, STOP]);
        assert_eq!(return_inline(&code, 4, 12, 8, &mut out), None);
    }
    assert_eq!(out, [99; 24]);
}
