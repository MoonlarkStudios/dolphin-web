// SPDX-License-Identifier: GPL-2.0-or-later
use super::independent;
use crate::dispatch::Dispatch;
use crate::paths;

const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40,
];
const TABLE: &[u8] = &[0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e];
const A: &[u8] = &[0x20, 0, 0x41, 4, 0x21, 57, 0x1a];
const B: &[u8] = &[0x20, 0, 0x41, 8, 0x21, 57, 0x1a];
const CHARGE: &[u8] = &[
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d,
];
const RESUME: &[u8] = &[0x41, 0, 0x21, 63, 0x0c];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];

fn mask(code: &[u8]) -> u64 {
    let head = Dispatch::parse(code).unwrap();
    let blocks = paths::analyze(code, &head).unwrap();
    independent(code, &blocks[..head.len()]).unwrap()
}

fn pair(first: &[u8], second: &[u8]) -> u64 {
    mask(
        &[
            FRAME,
            &[2, 0x40, 2, 0x40],
            TABLE,
            &[2, 0, 1, 2, 0x0b],
            first,
            CHARGE,
            &[3],
            RESUME,
            &[2, 0x0b],
            second,
            CHARGE,
            &[2],
            RESUME,
            &[1],
            END,
        ]
        .concat(),
    )
}

#[test]
fn check_condition_inputs_before_both_arms_assign_npc() {
    let branch = [&[4, 0x40][..], B, &[5], A, &[0x0b]].concat();
    let conditional = [&[0x20, 8][..], &branch].concat();
    assert_eq!(pair(A, B), 3);
    assert_eq!(pair(&conditional, &conditional), 3);
    for local in [56, 57] {
        let stale = [&[0x20, local][..], &branch].concat();
        assert_eq!(pair(&stale, &conditional), 2);
        assert_eq!(pair(&conditional, &stale), 1);
        let read = [&[0x20, local, 0x1a][..], B].concat();
        assert_eq!(pair(&read, &stale), 0);
    }
}

#[test]
fn nested_helper_returns_cannot_consume_stale_locals() {
    let helper = &[0x10, 0, 4, 0x40][..];
    let halt = [helper, &[0x41, 2, 0x0f, 0x0b], A].concat();
    // These opcode-looking bytes are inside a floating-point constant.
    let literal = [&[0x43, 0x20, 56, 0x20, 57, 0x1a][..], B].concat();
    assert_eq!(pair(&halt, &literal), 3);
    for local in [56, 57] {
        let stale = [helper, &[0x20, local | 0x80, 0, 0x0f, 0x0b], B].concat();
        assert_eq!(pair(&halt, &stale), 1);
    }
}

#[test]
fn internal_branches_can_continue_but_escaping_and_opaque_paths_cannot() {
    let nested = &[2, 0x40, 0x20, 8, 0x0d][..];
    let inside = [nested, &[0, 0x0b], A].concat();
    let escape = [nested, &[1, 0x0b], B].concat();
    assert_eq!(pair(&inside, &escape), 1);
    assert_eq!(pair(&[0x0c, 0], &inside), 2);
    assert_eq!(pair(&[0x41, 0, 0x21, 57], &escape), 0);
}

#[test]
fn only_last_of_sixty_four_entries_has_a_static_exit() {
    let mut code = FRAME.to_vec();
    for _ in 0..64 {
        code.extend([2, 0x40]);
    }
    code.extend(TABLE);
    code.push(64);
    code.extend(0..=64); // table targets and miss
    code.extend([0x0b; 64]); // end of dispatch and 63 opaque bodies
    code.extend([A, CHARGE, &[2], RESUME, &[1], END].concat());
    assert_eq!(mask(&code), 1u64 << 63);
}
