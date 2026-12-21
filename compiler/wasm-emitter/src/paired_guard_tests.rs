// SPDX-License-Identifier: GPL-2.0-or-later
use powerpc_ir::PairedRegion;

use super::emit_paired_guard;

const BLR: u32 = 0x4e80_0020;
const GQR_ZERO: &[u8] = &[0x20, 0, 0x28, 2, 0x80, 0x23, 0x45];
const VIEW: &[u8] = &[0x41, 0xff, 0xff, 0xff, 0xff, 0x7b, 0x71];

#[test]
fn checks_the_entire_interval_before_any_guest_effect() {
    // psq_l -4(r3), psq_st 8(r3), lfd 4(r3). The last byte is at r3+15.
    let region = PairedRegion::decode(&[0xe023_0ffc, 0xf043_0008, 0xc863_0004, BLR]).unwrap();
    let expected = [
        GQR_ZERO,
        &[0x20, 0, 0x28, 2, 32],                  // state.gpr[3]
        &[0x41, 0xfc, 0xff, 0xff, 0xff, 7, 0x6a], // + 0x7fff_fffc
        VIEW,
        &[0x41, 0xec, 0xff, 0xff, 11, 0x4d, 0x71], // <= 24 MiB - 20
        &[0x20, 0, 0x28, 2, 32, 0x41, 3, 0x71, 0x41, 0, 0x46, 0x71],
    ];
    let mut bytes = [0xa5; 128];
    let length = emit_paired_guard(&region, &mut bytes).unwrap();
    assert!(bytes[..length].iter().eq(expected.into_iter().flatten()));
    assert_eq!(bytes[length], 0xa5);
    for n in 0..length {
        assert_eq!(emit_paired_guard(&region, &mut bytes[..n]), None);
    }
    assert_eq!(
        emit_paired_guard(&region, &mut bytes[..length]),
        Some(length)
    );
}

#[test]
fn preserves_literal_and_dynamic_roots_and_double_alignment() {
    let region = PairedRegion::decode(&[
        0x3c60_8000, // lis r3,0x8000
        0xe023_0000, // psq_l 0(r3) now uses a literal base
        0xf05f_0ffc, // psq_st -4(r31)
        0xd87f_0005, // stfd 5(r31) requires r31 mod 4 == 3
        BLR,
    ])
    .unwrap();
    let mut bytes = [0; 128];
    let length = emit_paired_guard(&region, &mut bytes).unwrap();
    let expected = [
        GQR_ZERO,
        &[0x41, 0, 0x41, 0, 0x6a], // zero root and biased cached alias
        VIEW,
        &[0x41, 0xf8, 0xff, 0xff, 11, 0x4d, 0x71], // <= 24 MiB - 8
        &[0x20, 0, 0x28, 2, 0x90, 1],              // state.gpr[31]
        &[0x41, 0xfc, 0xff, 0xff, 0xff, 7, 0x6a],
        VIEW,
        &[0x41, 0xef, 0xff, 0xff, 11, 0x4d, 0x71], // <= 24 MiB - 17
        &[
            0x20, 0, 0x28, 2, 0x90, 1, 0x41, 3, 0x71, 0x41, 3, 0x46, 0x71,
        ],
    ];
    assert!(bytes[..length].iter().eq(expected.into_iter().flatten()));
}

#[test]
fn rejects_a_span_one_byte_larger_than_mem1() {
    // addis r4,r3,384 places r4 exactly 24 MiB after r3.
    let decode = |store| PairedRegion::decode(&[0xe023_0000, 0x3c83_0180, store, BLR]).unwrap();
    let mut bytes = [0; 128];
    let length = emit_paired_guard(&decode(0xf044_0ff8), &mut bytes).unwrap();
    assert!(bytes[..length].ends_with(&[0x41, 0, 0x4d, 0x71]));
    assert_eq!(emit_paired_guard(&decode(0xf044_0ff9), &mut bytes), None);
}
