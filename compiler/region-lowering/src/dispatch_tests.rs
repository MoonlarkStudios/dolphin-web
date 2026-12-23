// SPDX-License-Identifier: GPL-2.0-or-later
use super::Dispatch;

const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, // XER
    0x20, 0, 0x28, 2, 4, 0x21, 56, // PC
    0x20, 0, 0x28, 2, 4, 0x21, 57, // NPC
    0x20, 0, 0x28, 2, 12, 0x21, 58, // downcount
];
const LABELS: &[u8] = &[2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2, 0x40];
const BODIES: &[u8] = &[0x0b, 1, 0x0b, 1, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const DENSE: &[u8] = &[0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 3, 1, 2, 0, 2];
const SPARSE: &[u8] = &[
    0x20, 56, 0x41, 48, 0x46, 0x0d, 0, 0x20, 56, 0x41, 4, 0x46, 0x0d, 1, 0x0c, 2,
];
const FP_MASK: &[u8] = &[
    0x20, 0, 0x28, 2, 16, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
];
const FP_CHECK: &[u8] = &[0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40];
const FP_EXIT: &[u8] = &[
    0x0b, 0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 56, 0x36, 2, 8, 0x20, 0, 0x20, 58, 0x36, 2,
    12, 0x41, 1, 0x0f, 0x0b, 0x0b,
];

#[test]
fn entry_order_is_independent_of_address_order() {
    for (head, first) in [(DENSE, 12), (SPARSE, 48)] {
        let mut code = [FRAME, LABELS, head, BODIES].concat();
        for extra in [2, 3] {
            code[17] = extra;
            let map = Dispatch::parse(&code).unwrap();
            assert_eq!(map.len(), 2);
            assert_eq!(map.index(first), Some(0));
            assert_eq!(map.index(4), Some(1));
            for miss in [0, 5, 8, 52, u32::MAX] {
                assert_eq!(map.index(miss), None);
            }
            assert_eq!(map.body_start(), code.len() - BODIES.len() + 1);
            for end in 0..=map.body_start() {
                assert!(Dispatch::parse(&code[..end]).is_none());
            }
        }
    }
}

#[test]
fn fp_guard_can_only_intercept_real_entries() {
    let dense = &[0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 3, 0, 1, 1, 1][..];
    let sparse = &[0x20, 56, 0x41, 4, 0x46, 0x0d, 0, 0x0c, 1][..];
    for (head, guard, offset, bad) in [(DENSE, dense, 11, 0), (SPARSE, sparse, 3, 8)] {
        let mut code = [
            FRAME, FP_MASK, LABELS, FP_CHECK, guard, FP_EXIT, head, BODIES,
        ]
        .concat();
        let dispatch = Dispatch::parse(&code).unwrap();
        assert_eq!(dispatch.index(4), Some(1));
        assert!(!dispatch.requires_fp(0));
        assert!(dispatch.requires_fp(1));
        // Directing an FP-off miss to the return path would change status.
        let at = FRAME.len() + FP_MASK.len() + LABELS.len() + FP_CHECK.len();
        code[at + offset] = bad;
        assert!(Dispatch::parse(&code).is_none());
        code[at + offset] = guard[offset];
        code[at + guard.len() - 1] = 0; // default now enters the FP exit
        assert!(Dispatch::parse(&code).is_none());
    }
}

#[test]
fn decline_unrecognized_labels_and_frame_writes() {
    let mut code = [FRAME, LABELS, DENSE, BODIES].concat();
    let head = FRAME.len() + LABELS.len();
    for (index, value) in [
        (FRAME.len() - 1, 57), // downcount in wrong local
        (FRAME.len() + 2, 2),  // loop replaced by block
        (head + 1, 57),        // not reading PC
        (head + 3, 5),         // misaligned base
        (head + 7, 0x76),      // shift instead of rotate
        (head + 11, 0),        // duplicate destination
        (head + 13, 1),        // default goes to a real entry
    ] {
        let saved = code[index];
        code[index] = value;
        assert!(Dispatch::parse(&code).is_none());
        code[index] = saved;
    }
    let mut sparse = [FRAME, LABELS, SPARSE, BODIES].concat();
    sparse[head + 6] = 1; // wrong br_if depth
    assert!(Dispatch::parse(&sparse).is_none());
}

#[test]
fn dense_table_includes_a_two_byte_span_and_high_guest_addresses() {
    // 32 labels and 128 words meet the density threshold exactly.
    let mut code = [FRAME, &LABELS[..6]].concat();
    for _ in 0..32 {
        code.extend([2, 0x40]);
    }
    code.extend([
        0x20, 56, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x6b, 0x41, 2, 0x78, 0x0e, 0x80, 1,
    ]);
    code.extend(0..31);
    code.extend([32; 96]);
    code.extend([31, 32]);
    code.extend([0x0b; 35]);
    code.extend([0x41, 0, 0x0b]);
    let map = Dispatch::parse(&code).unwrap();
    assert_eq!(map.len(), 32);
    assert_eq!(map.index(0x8000_0000), Some(0));
    assert_eq!(map.index(0x8000_01fc), Some(31));
    assert_eq!(map.index(0x8000_0080), None);
}
