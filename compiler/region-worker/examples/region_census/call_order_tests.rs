// SPDX-License-Identifier: GPL-2.0-or-later
use super::rewrite;

// Synthetic entries at 4 and 8. Entry 4 calls out and resumes at 8, which
// jumps back to 4. The trailer includes both the nested and budget exits.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20,
    0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2,
    0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2, 0, 1, 2, 0x0b,
];
const FLUSH: &[u8] = &[
    0x20, 0, 0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 58, 0x36, 2, 0xf0,
    5,
];
const JUMP: &[u8] = &[0x20, 0, 0x12, 0x80, 0x80, 0x80, 0x80, 0];

fn fragment(depth_low: u8) -> (Vec<u8>, usize, usize) {
    let load = |code: &mut Vec<u8>, field: u8| {
        code.extend([0x20, 0, 0x28, 2, depth_low + field, 0x91, 5]);
    };
    let add = |code: &mut Vec<u8>, field: u8, delta: u8| {
        code.extend([0x20, 0]);
        load(code, field);
        code.extend([0x41, delta, 0x6a, 0x36, 2, depth_low + field, 0x91, 5]);
    };
    let mut code = HEAD.to_vec();
    code.extend([0x20, 0, 0x41, 8, 0x36, 2, 0xe0, 6]);
    code.extend([0x20, 0, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x21, 57, 0x1a]);
    code.extend([
        0x20, 57, 0x21, 56, 0x20, 58, 0x41, 1, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 3,
    ]);
    code.extend_from_slice(FLUSH);
    load(&mut code, 0);
    code.extend([0x41, 0xc0, 0, 0x4f, 4, 0x40]);
    add(&mut code, 24, 1);
    let cap = code.len() + 2;
    code.extend_from_slice(JUMP);
    code.push(0x0b);
    add(&mut code, 0, 1);
    load(&mut code, 4);
    code.extend([4, 0x40]);
    add(&mut code, 8, 1);
    code.extend([0x20, 0]);
    for field in [0, 28, 0, 28] {
        load(&mut code, field);
    }
    code.extend([0x4b, 0x1b, 0x36, 2, depth_low + 28, 0x91, 5, 0x0b, 0x20, 0]);
    let invoke = code.len();
    code.extend([0x10, 0x80, 0x80, 0x80, 0x80, 0]);
    add(&mut code, 0, 0x7f);
    code.extend([0x22, 3, 0x41, 3, 0x47, 4, 0x40, 0x20, 3, 0x0f, 0x0b]);
    code.extend([0x20, 0, 0x28, 2, 0, 0x41, 8, 0x47, 4, 0x40]);
    add(&mut code, 16, 1);
    code.extend([0x41, 3, 0x0f, 0x0b, 0x41, 8, 0x21, 56, 0x41, 8, 0x21, 57]);
    code.extend([0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 0x0c, 0, 0x0b]);
    code.extend([0x20, 0, 0x41, 4, 0x21, 57, 0x1a, 0x20, 57, 0x21, 56]);
    code.extend([0x20, 58, 0x41, 1, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 2]);
    code.extend([0x41, 0, 0x21, 63, 0x0c, 1, 0x0b]);
    code.extend_from_slice(FLUSH);
    code.extend([0x20, 63]);
    load(&mut code, 0);
    code.extend([0x41, 0, 0x47, 0x71, 4, 0x40, 0x41, 3, 0x0f, 0x0b]);
    code.extend_from_slice(JUMP);
    code.extend([0x0b, 0x0b]);
    code.extend_from_slice(FLUSH);
    code.extend([0x41, 0, 0x0b]);
    (code, cap, invoke)
}

#[test]
fn preserves_both_arms_and_all_padding() {
    let (code, cap, invoke) = fragment(0xa0);
    assert_eq!(invoke - cap, 90);
    for normal_first in [false, true] {
        let mut out = [u32::MAX; 37];
        assert_eq!(rewrite(&code, normal_first, &mut out), Some(18));
        assert_eq!(&out[..4], &[4, cap as u32, invoke as u32, 0x148a0]);
        let bytes: Vec<_> = out[4..36].iter().flat_map(|n| n.to_le_bytes()).collect();
        let (op, capped, normal, split) = if normal_first {
            (0x4d, 95, 5, 94)
        } else {
            (0x4b, 5, 31, 30)
        };
        assert_eq!(&bytes[..5], &[0x41, 63, op, 4, 0x7f]);
        assert_eq!(&bytes[capped..capped + 25], &code[cap - 19..cap + 6]);
        assert_eq!(&bytes[normal..normal + 89], &code[cap + 7..invoke + 6]);
        assert_eq!(bytes[split], 5);
        assert_eq!(bytes[120], 0x0b);
        assert_eq!(&bytes[121..], &[0; 7]);
        assert_eq!(out[36], u32::MAX);
    }
}

#[test]
fn requires_the_pinned_layout_and_complete_transfer_protocol() {
    let (mut code, cap, invoke) = fragment(0xa0);
    let mut out = [0; 36];
    assert_eq!(rewrite(&code, true, &mut out[..35]), None);
    assert_eq!(rewrite(&fragment(0xa4).0, true, &mut out), None);
    assert_eq!(rewrite(&code[..code.len() - 1], true, &mut out), None);
    for at in [cap - 22, cap + 1, invoke - 7, invoke + 1, invoke + 16] {
        code[at] ^= 1;
        assert_eq!(rewrite(&code, false, &mut out), None, "byte {at}");
        code[at] ^= 1;
    }
}
