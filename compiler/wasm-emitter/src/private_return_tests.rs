// SPDX-License-Identifier: GPL-2.0-or-later
use super::emit_private_return;

#[test]
fn only_a_matching_nested_return_transfers_the_frame() {
    let mut callee = [0xa5; 32];
    let mut caller = [0xa5; 64];
    let (end, resume) = emit_private_return(0x8000_0000, &mut callee, &mut caller).unwrap();
    assert_eq!(
        &callee[..end],
        &[
            0x20, 56, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x46, // full PC equality
            0x20, 0, 0x28, 2, 0xa0, 0x91, 5, // depth at 84128
            0x41, 0, 0x47, 0x71, 4, 0x40, // and depth != 0
            0x41, 0, 0x20, 58, 0x6b, 0x0f, 0x0b, // return negative budget
        ]
    );
    assert_eq!(
        &caller[..resume],
        &[
            0x41, 0, 0x48, 4, 0x40, // consume signed status
            0x41, 0, 0x20, 3, 0x6b, 0x21, 58, // recover budget
            0x41, 3, 0x21, 3, // status 3
            0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x22, 56, 0x21, 57, // both PC locals
            0x20, 0, 0x20, 56, 0x36, 2, 0, // PC
            0x20, 0, 0x20, 56, 0x36, 2, 4, // NPC
            0x20, 0, 0x20, 58, 0x36, 2, 0xf0, 5, // downcount
            5, 0x20, 3, // feed original comparison on the else arm
        ]
    );
    assert_eq!(callee[end], 0xa5);
    assert_eq!(caller[resume], 0xa5);
}

#[test]
fn requires_two_complete_insertions_and_a_valid_continuation() {
    let mut callee = [0; 29];
    let mut caller = [0; 51];
    for pc in [0, 1, 0x8000_0002, u32::MAX] {
        assert_eq!(emit_private_return(pc, &mut callee, &mut caller), None);
    }
    for pc in [4, 64, 0x8000_0000, 0xffff_fffc] {
        let (a, b) = emit_private_return(pc, &mut callee, &mut caller).unwrap();
        assert_eq!(
            emit_private_return(pc, &mut callee[..a], &mut caller[..b]),
            Some((a, b))
        );
        assert_eq!(
            emit_private_return(pc, &mut callee[..a - 1], &mut caller),
            None
        );
        assert_eq!(
            emit_private_return(pc, &mut callee, &mut caller[..b - 1]),
            None
        );
    }
}
