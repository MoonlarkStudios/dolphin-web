// SPDX-License-Identifier: GPL-2.0-or-later
use super::{Point, groups};
use crate::dispatch::Dispatch;
use crate::paths;

// Two bodies. These fixtures deliberately have opaque exits.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2,
    0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2, 0, 1, 2, 0x0b,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];

// lwz r0,-4(r1), including the direct access and padded slow call.
const LOAD: &[u8] = &[
    0x20, 9, 0x41, 0x7c, 0x6a, 0x21, 1, 0x20, 0, 0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73,
    0x41, 0xff, 0xff, 0xff, 0xff, 0x7b, 0x71, 0x22, 3, 0x41, 0xfc, 0xff, 0xff, 0x0b, 0x4d, 4, 0x7f,
    0x41, 0x80, 0x80, 0x80, 0x90, 0, 0x20, 3, 0x6a, 0x28, 0, 0, 0x21, 2, 0x20, 2, 0x41, 8, 0x77,
    0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 2, 0x41, 8, 0x78, 0x41, 0x80, 0xfe, 0x83, 0x78, 0x71,
    0x72, 5, 0x20, 0, 0x20, 1, 0x20, 0, 0x20, 58, 0x36, 2, 0xf0, 5, 0x10, 0x80, 0x80, 0x80, 0x80,
    0, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 0x0b, 0x21, 8, 0x1a,
];

fn scan(code: &[u8], out: &mut [Point]) -> Option<usize> {
    let head = Dispatch::parse(code)?;
    let blocks = paths::analyze(code, &head)?;
    groups(code, &blocks[..head.len()], out)
}

fn check(code: &[u8], kinds: &[u32]) {
    let mut points = [Point::default(); 8];
    assert_eq!(scan(code, &mut points), Some(kinds.len()));
    let mut previous = 0;
    for (point, &kind) in points.iter().zip(kinds) {
        assert_eq!(point.kind, kind);
        assert!(point.guard > previous);
        assert_eq!(code[point.guard], 4);
        previous = point.guard;
    }
}

#[test]
fn compare_with_the_first_displacement_across_arithmetic_and_calls() {
    // stw r2,8(r1) shares the pinned view, swap, heap and helper frame.
    let store = [
        &[0x20, 9, 0x41, 8, 0x6a, 0x21, 1, 0x20, 10, 0x21, 2][..],
        &LOAD[9..33],
        &[4, 0x40],
        &LOAD[49..72],
        &[0x21, 2],
        &LOAD[35..44],
        &[0x20, 2, 0x36, 0, 0, 5, 0x20, 0, 0x20, 1, 0x20, 2],
        &LOAD[77..100],
    ]
    .concat();
    let add = &[0x20, 0, 0x20, 10, 0x41, 1, 0x6a, 0x21, 10, 0x1a][..];
    let call = &[0x10, 0x80, 0x80, 0x80, 0x80, 0][..];
    let code = [HEAD, LOAD, add, &store, call, &store, LOAD, END].concat();
    check(&code, &[3, 5, 5, 4]);
    let mut short = [Point::default(); 3];
    assert!(scan(&code, &mut short).is_none());
}

#[test]
fn nested_writes_split_only_their_own_base_and_nested_accesses_do_not_count() {
    let mut other = LOAD.to_vec();
    other[1] = 39;
    for write in [&[0x41, 7, 0x21, 9][..], &[0x41, 7, 0x22, 9, 0x1a]] {
        let code = [
            HEAD,
            LOAD,
            &other,
            &[0x20, 8, 4, 0x40],
            LOAD,
            write,
            &[0x0b],
            LOAD,
            &other,
            END,
        ]
        .concat();
        check(&code, &[2, 3, 2, 4]);
    }
}

#[test]
fn load_destinations_helper_reloads_and_block_entries_start_new_versions() {
    let mut overwrite = LOAD.to_vec();
    overwrite[1] = 10;
    overwrite[LOAD.len() - 2] = 9;
    let reload = &[
        0x10, 0x80, 0x80, 0x80, 0x80, 0, 0x20, 0, 0x28, 2, 24, 0x21, 9,
    ][..];
    let code = [
        HEAD,
        LOAD,
        &overwrite,
        LOAD,
        reload,
        LOAD,
        &[0x0b],
        LOAD,
        LOAD,
        &END[1..],
    ]
    .concat();
    check(&code, &[2, 2, 2, 2, 3, 4]);
}

#[test]
fn reject_updates_zero_bases_clobbers_and_changed_guards() {
    let update = &[0x20, 0, 0x20, 1, 0x21, 9, 0x1a][..];
    check(&[HEAD, LOAD, update, END].concat(), &[]);
    for (at, byte) in [(1, 8), (LOAD.len() - 2, 9), (26, 2)] {
        let mut bad = LOAD.to_vec();
        bad[at] = byte;
        check(&[HEAD, &bad, END].concat(), &[]);
    }
}
