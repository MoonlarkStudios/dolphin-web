// SPDX-License-Identifier: GPL-2.0-or-later
use super::classify;
use crate::dispatch::Dispatch;
use crate::paths;

// Two bodies at PCs 4 and 8. The second has a known backedge to 4.
pub(super) const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20,
    0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2,
    0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2, 0, 1, 2, 0x0b,
];
pub(super) const END: &[u8] = &[
    0x0b, 0x20, 0, 0x41, 4, 0x21, 57, 0x1a, 0x20, 57, 0x21, 56, 0x20, 58, 0x41, 1, 0x6b, 0x22, 58,
    0x41, 0, 0x4c, 0x0d, 2, 0x41, 0, 0x21, 63, 0x0c, 1, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b,
];
const CHARGE: &[u8] = &[
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 1, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 3,
];
const LINK: &[u8] = &[0x20, 0, 0x41, 8, 0x36, 2, 0xe0, 6];
const CTR: &[u8] = &[4, 0x40, 0x20, 0, 0x20, 0, 0x28, 2, 0xe4, 6];
const LR: &[u8] = &[4, 0x40, 0x20, 0, 0x20, 0, 0x28, 2, 0xe0, 6];
const TAKEN: &[u8] = &[0x41, 0x7c, 0x71, 0x21, 57, 0x1a];
const ELSE: &[u8] = &[5, 0x20, 0, 0x41, 8, 0x21, 57, 0x1a, 0x0b];
const ALWAYS: &[u8] = &[0x41, 1];
const BOTH: &[u8] = &[0x41, 1, 0x41, 1, 0x71];
const NEXT: &[u8] = &[0x20, 56, 0x41, 8, 0x46, 0x0d, 0];
const LOOP: &[u8] = &[0x41, 0, 0x21, 63, 0x0c, 2];
const RETURN: &[u8] = &[0x41, 1, 0x21, 63, 0x0c, 2];
pub(super) const BLR: [&[u8]; 6] = [BOTH, LR, TAKEN, ELSE, CHARGE, RETURN];
pub(super) const BCTRL: [&[u8]; 8] = [ALWAYS, CTR, TAKEN, LINK, ELSE, CHARGE, NEXT, LOOP];
pub(super) const BCLRL: [&[u8]; 8] = [BOTH, LR, TAKEN, LINK, ELSE, CHARGE, NEXT, LOOP];

fn first(body: &[u8]) -> u32 {
    let code = [HEAD, body, END].concat();
    let head = Dispatch::parse(&code).unwrap();
    let blocks = paths::analyze(&code, &head).unwrap();
    let bins = classify(&code, &head, &blocks[..head.len()]).unwrap();
    assert_eq!(bins[1], 2);
    assert_eq!(&bins[2..], &[0; 62]);
    bins[0]
}

#[test]
fn separate_unconditional_links_from_other_register_branches() {
    for linked in [BCTRL, BCLRL] {
        assert_eq!(first(&linked.concat()), 5);
    }
    let conditional = &[0x41, 0, 0x41, 1, 0x46][..];
    let linked = [conditional, CTR, TAKEN, LINK, ELSE, CHARGE, NEXT, LOOP].concat();
    let jump = [ALWAYS, CTR, TAKEN, ELSE, CHARGE, LOOP].concat();
    let ordinary = BLR.concat();
    assert_eq!(first(&linked), 7);
    assert_eq!(first(&jump), 7);
    assert_eq!(first(&ordinary), 6);
}

#[test]
fn conditional_return_checks_fallthrough_and_flushes_gprs() {
    let condition = &[0x41, 1, 0x41, 0, 0x41, 1, 0x46, 0x71][..];
    let flush = &[0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1][..];
    let marker = &[0x20, 56, 0x41, 8, 0x47, 0x21, 63, 0x0c, 2][..];
    let body = [condition, LR, TAKEN, ELSE, flush, CHARGE, NEXT, marker].concat();
    assert_eq!(first(&body), 6);
    assert_eq!(
        first(&[&body[..body.len() - marker.len()], RETURN].concat()),
        1
    );
}

#[test]
fn unknown_exits_stay_local_to_their_body() {
    let prefix = [ALWAYS, CTR, TAKEN, LINK, ELSE, CHARGE, NEXT].concat();
    let mut body = [prefix.as_slice(), LOOP].concat();
    for at in [
        ALWAYS.len() + 8,                           // target SPR
        ALWAYS.len() + CTR.len() + 1,               // target mask
        ALWAYS.len() + CTR.len() + TAKEN.len() + 3, // link PC
        prefix.len() - 1,                           // branch label
        prefix.len() + 1,                           // wrong return flag
    ] {
        body[at] ^= 1;
        assert_eq!(first(&body), 1, "byte {at}");
        body[at] ^= 1;
    }
    assert_eq!(first(&[body.as_slice(), &[1]].concat()), 1);
    assert_eq!(first(&[0x41, 0, 0x0f]), 1);
    let code = [HEAD, &body, END].concat();
    let head = Dispatch::parse(&code).unwrap();
    let blocks = paths::analyze(&code, &head).unwrap();
    assert_eq!(classify(&code, &head, &blocks[..1]), None);
    assert_eq!(classify(&code, &head, &blocks), None);
}

const EXTERNAL: &[u8] = &[0x20, 0, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x21, 57, 0x1a];
const FRAME: &[u8] = &[
    0x20, 0, 0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 58, 0x36, 2, 0xf0,
    5,
];
const JUMP: &[u8] = &[0x20, 0, 0x12, 0x80, 0x80, 0x80, 0x80, 0];

#[test]
fn external_jump_requires_the_exact_return_call_trailer() {
    let mut body = [EXTERNAL, CHARGE, FRAME, JUMP].concat();
    assert_eq!(first(&body), 4);
    let at = body.len() - JUMP.len() + 2;
    body[at] = 0x10;
    assert_eq!(first(&body), 1);
    let internal = &[0x20, 0, 0x41, 8, 0x21, 57, 0x1a][..];
    assert_eq!(first(&[internal, CHARGE, FRAME, JUMP].concat()), 1);
}

// Use compact synthetic field offsets starting at depth = 96.
const CAP: &[u8] = &[
    0x20, 0, 0x28, 2, 96, 0x41, 0xc0, 0, 0x4f, 4, 0x40, 0x20, 0, 0x20, 0, 0x28, 2, 120, 0x41, 1,
    0x6a, 0x36, 2, 120,
];
const INVOKE: &[u8] = &[
    0x0b, 0x20, 0, 0x20, 0, 0x28, 2, 96, 0x41, 1, 0x6a, 0x36, 2, 96, 0x20, 0, 0x28, 2, 100, 4,
    0x40, 0x20, 0, 0x20, 0, 0x28, 2, 104, 0x41, 1, 0x6a, 0x36, 2, 104, 0x20, 0, 0x20, 0, 0x28, 2,
    96, 0x20, 0, 0x28, 2, 124, 0x20, 0, 0x28, 2, 96, 0x20, 0, 0x28, 2, 124, 0x4b, 0x1b, 0x36, 2,
    124, 0x0b, 0x20, 0, 0x10, 0x80, 0x80, 0x80, 0x80, 0, 0x20, 0, 0x20, 0, 0x28, 2, 96, 0x41, 0x7f,
    0x6a, 0x36, 2, 96,
];
const RESUME: &[u8] = &[
    0x22, 3, 0x41, 3, 0x47, 4, 0x40, 0x20, 3, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0, 0x41, 8, 0x47, 4,
    0x40, 0x20, 0, 0x20, 0, 0x28, 2, 112, 0x41, 1, 0x6a, 0x36, 2, 112, 0x41, 3, 0x0f, 0x0b, 0x41,
    8, 0x21, 56, 0x41, 8, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 0x0c, 0,
];
pub(super) const DIRECT: [&[u8]; 8] = [LINK, EXTERNAL, CHARGE, FRAME, CAP, JUMP, INVOKE, RESUME];

#[test]
fn direct_guest_call_requires_a_balanced_depth_and_matching_continuation() {
    let mut body = DIRECT.concat();
    assert_eq!(first(&body), 3);
    let at = body.len() - RESUME.len();
    for index in [at - 1, at + 3, at + 17] {
        body[index] ^= 1;
        assert_eq!(first(&body), 1);
        body[index] ^= 1;
    }
}
