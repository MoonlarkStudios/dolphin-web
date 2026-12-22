// SPDX-License-Identifier: GPL-2.0-or-later
use super::emit_load_group;
use powerpc_ir::LoadGroup;

// The pinned rotate-and-mask idiom, with local.tee retaining the raw word.
const SWAP: &[u8] = &[
    0x22, 2, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 2, 0x41, 8, 0x78, 0x41, 0x80,
    0xfe, 0x83, 0x78, 0x71, 0x72,
];
const POINTER: &[u8] = &[0x20, 1, 0x20, 3, 0x6a, 0x21, 1];

#[test]
fn one_guard_covers_two_unaligned_words_and_restores_the_last_access() {
    // lwz r31,-4(r3) and lwz r0,3(r3).
    let group = LoadGroup::decode(&[0x83e3_fffc, 0x8003_0003]).unwrap();
    let mut scratch = [0xcc; 256];
    let (len, hot) = emit_load_group(&group, &mut scratch).unwrap();
    assert_eq!(
        &scratch[..hot],
        &[
            0x41, 0x80, 0x80, 0x80, 0x80, 0, 0x21, 1, // RAM base relocation
            0x20, 11, 0x41, 0x7c, 0x6a, // r3 - 4
            0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73, // flip the high bit
            0x41, 0xff, 0xff, 0xff, 0xff, 0x7b, 0x71, 0x22, 3, // fold the alias
            0x41, 0xf5, 0xff, 0xff, 0x0b, 0x4d, 4, 0x40, // <= 24 MiB - 7 - 4
        ]
    );
    let expected = [
        POINTER,
        &[0x20, 1, 0x28, 0, 0],
        SWAP,
        &[0x21, 39],
        &[0x20, 1, 0x28, 0, 7],
        SWAP,
        &[0x21, 8],
        &[0x20, 11, 0x41, 3, 0x6a, 0x21, 1], // EA = r3 + 3
        &[0x20, 3, 0x41, 7, 0x6a, 0x21, 3],  // normalized offset += 7
        &[0x05],
    ]
    .concat();
    assert_eq!(&scratch[hot..len], expected.as_slice());
    assert!(scratch[len..].iter().all(|&b| b == 0xcc));
}

#[test]
fn preserves_repeated_destinations_and_unsigned_offsets_in_program_order() {
    // All four writes target r3. The last load has the smallest offset.
    let words = [0x807f_7fff, 0x807f_0000, 0x807f_0000, 0x807f_8000];
    let group = LoadGroup::decode(&words).unwrap();
    let mut scratch = [0; 256];
    let (len, hot) = emit_load_group(&group, &mut scratch).unwrap();
    let mut arm = scratch[hot..len].strip_prefix(POINTER).unwrap();
    for offset in [
        &[0xff, 0xff, 3][..],
        &[0x80, 0x80, 2],
        &[0x80, 0x80, 2],
        &[0],
    ] {
        arm = arm.strip_prefix(&[0x20, 1, 0x28, 0]).unwrap();
        arm = arm.strip_prefix(offset).unwrap();
        arm = arm.strip_prefix(SWAP).unwrap();
        arm = arm.strip_prefix(&[0x21, 11]).unwrap();
    }
    // Local 3 already holds the last offset. Restore EA from r31.
    assert_eq!(arm, &[0x20, 39, 0x41, 0x80, 0x80, 0x7e, 0x6a, 0x21, 1, 5]);
    for capacity in 0..len {
        assert_eq!(emit_load_group(&group, &mut scratch[..capacity]), None);
    }
    scratch.fill(0xcc);
    assert_eq!(
        emit_load_group(&group, &mut scratch[..len]),
        Some((len, hot))
    );
    assert_eq!(scratch[len - 1], 5);
    assert_eq!(scratch[len], 0xcc);
}

#[test]
fn emitted_limit_matches_individual_word_bounds_in_both_views() {
    const SIZE: u32 = 24 << 20;
    for words in [
        [0x8065_0007, 0x8085_0007],
        [0x8065_fffc, 0x8085_0003],
        [0x8065_7fff, 0x8085_8000],
    ] {
        let group = LoadGroup::decode(&words).unwrap();
        let mut scratch = [0; 256];
        let (_, hot) = emit_load_group(&group, &mut scratch).unwrap();
        let guard = &scratch[hot - 8..hot];
        assert_eq!(guard[0], 0x41);
        assert_eq!(&guard[5..], &[0x4d, 4, 0x40]);
        let limit = guard[1..5]
            .iter()
            .rev()
            .fold(0u32, |n, b| (n << 7) | u32::from(b & 127));
        for view in [0u32, 0x4000_0000, 0x8000_0000, 0xc000_0000] {
            for delta in [u32::MAX, 0, 1, limit, limit + 1, SIZE - 4, SIZE - 3] {
                let low = view.wrapping_add(delta);
                let base = low.wrapping_sub_signed(i32::from(group.minimum()));
                let fits = group.loads().iter().all(|load| {
                    let ea = base.wrapping_add_signed(i32::from(load.displacement));
                    ea.wrapping_sub(0x8000_0000) <= SIZE - 4
                        || ea.wrapping_sub(0xc000_0000) <= SIZE - 4
                });
                assert_eq!(((low ^ 0x8000_0000) & 0xbfff_ffff) <= limit, fits);
            }
        }
    }
}
