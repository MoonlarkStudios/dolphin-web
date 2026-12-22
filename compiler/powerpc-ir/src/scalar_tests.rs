// SPDX-License-Identifier: GPL-2.0-or-later
use super::{ScalarKind, ScalarOp};

#[test]
fn memory_uses_a_nonzero_gpr_and_signed_displacement() {
    let load = ScalarOp::decode(0xc01f_8000).unwrap(); // lfs f0,-32768(r31)
    let ScalarOp::Load {
        target,
        base,
        displacement,
    } = load
    else {
        panic!("expected lfs");
    };
    assert_eq!((target, base.index(), displacement), (0, 31, i16::MIN));
    assert_eq!(load.inputs(), 0);
    assert_eq!(load.output(), Some(0));
    assert!(!load.is_fused());

    let store = ScalarOp::decode(0xd3e1_7fff).unwrap(); // stfs f31,32767(r1)
    let ScalarOp::Store {
        source,
        base,
        displacement,
    } = store
    else {
        panic!("expected stfs");
    };
    assert_eq!((source, base.index(), displacement), (31, 1, i16::MAX));
    assert_eq!(store.inputs(), 1 << 31);
    assert_eq!(store.output(), None);
    assert!(!store.is_fused());

    for word in [
        0xc000_0000,
        0xd000_0000,
        0xc401_0000,
        0xd401_0000,
        0xc801_0000,
        0xd801_0000,
    ] {
        assert_eq!(ScalarOp::decode(word), None);
    }
}

#[test]
fn arithmetic_uses_the_correct_fields_even_when_the_target_aliases_a() {
    for (xo, kind, b, c) in [
        (20, ScalarKind::Subtract, Some(3), None),
        (21, ScalarKind::Add, Some(3), None),
        (25, ScalarKind::Multiply, None, Some(7)),
        (28, ScalarKind::MultiplySubtract, Some(3), Some(7)),
        (29, ScalarKind::MultiplyAdd, Some(3), Some(7)),
        (30, ScalarKind::NegativeMultiplySubtract, Some(3), Some(7)),
        (31, ScalarKind::NegativeMultiplyAdd, Some(3), Some(7)),
    ] {
        let word = 0xefff_0000
            | (u32::from(b.unwrap_or(0)) << 11)
            | (u32::from(c.unwrap_or(0)) << 6)
            | (xo << 1);
        let op = ScalarOp::decode(word).unwrap();
        assert_eq!(
            op,
            ScalarOp::Arithmetic {
                target: 31,
                kind,
                a: 31,
                b,
                c
            }
        );
        let expected = (1 << 31) | (u32::from(b.is_some()) << 3) | (u32::from(c.is_some()) << 7);
        assert_eq!(op.inputs(), expected);
        assert_eq!(op.output(), Some(31));
        assert_eq!(op.is_fused(), xo >= 28);
        assert_eq!(ScalarOp::decode(word | 1), None);
    }
}

#[test]
fn zero_operands_are_real_registers_and_repeated_operands_share_a_bit() {
    for word in [0xec00_002a, 0xec00_0032, 0xec00_003a] {
        let op = ScalarOp::decode(word).unwrap();
        assert_eq!(op.inputs(), 1);
        assert_eq!(op.output(), Some(0));
    }
    let fused = ScalarOp::decode(0xec1f_003a).unwrap(); // fmadds f0,f31,f0,f0
    assert!(matches!(
        fused,
        ScalarOp::Arithmetic {
            b: Some(0),
            c: Some(0),
            ..
        }
    ));
    assert_eq!(fused.inputs(), (1 << 31) | 1);
    assert!(fused.is_fused());
}

#[test]
fn rejects_reserved_fields_and_other_arithmetic() {
    for bit in 0..5 {
        assert_eq!(ScalarOp::decode(0xec00_0028 | (1 << (6 + bit))), None);
        assert_eq!(ScalarOp::decode(0xec00_002a | (1 << (6 + bit))), None);
        assert_eq!(ScalarOp::decode(0xec00_0032 | (1 << (11 + bit))), None);
    }
    for xo in 0..32 {
        if !matches!(xo, 20 | 21 | 25 | 28..=31) {
            assert_eq!(ScalarOp::decode(0xec00_0000 | (xo << 1)), None);
        }
        // Similar encodings for paired singles and double precision.
        for primary in [4, 63] {
            assert_eq!(ScalarOp::decode((primary << 26) | (xo << 1)), None);
        }
    }
}
