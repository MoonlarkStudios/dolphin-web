// SPDX-License-Identifier: GPL-2.0-or-later
use region_optimizer::RegisterSave;

use super::{emit_register_save, fast_path};

const RETURN: u32 = 0x4e80_0020;
const MFCR: u32 = 0x7c00_0026;
const MFMSR: u32 = 0x7c00_00a6;

fn d(op: u32, data: u32, base: u32, displacement: i16) -> u32 {
    (op << 26) | (data << 21) | (base << 16) | u32::from(displacement as u16)
}

fn special(spr: u32) -> u32 {
    0x7c00_02a6 | ((spr & 31) << 16) | ((spr >> 5) << 11)
}

fn locate(code: &[u8], pattern: &[u8]) -> usize {
    code.windows(pattern.len())
        .position(|part| part == pattern)
        .unwrap()
}

#[test]
fn admission_precedes_every_store_and_the_original_frame_is_preserved_on_refusal() {
    // stmw saves the old base as its last word, then stw overwrites that
    // word with the MSR. li may update the base after the final store.
    let path = RegisterSave::plan(&[
        d(47, 30, 31, -4),
        MFMSR,
        d(36, 0, 31, 0),
        d(14, 31, 0, -1),
        RETURN,
    ])
    .unwrap();
    let mut bytes = [0xa5; 512];
    let code = fast_path(&path, 15, &mut bytes).unwrap();
    assert_eq!(code.locals, 2);
    assert_eq!(code.fallback, code.length);
    assert_eq!(bytes[code.length], 0xa5);
    assert_eq!(code.heap, code.hot + 1);
    assert_eq!(
        &bytes[code.hot..code.heap + 5],
        &[0x41, 128, 128, 128, 128, 0]
    );
    let guards = &bytes[..code.hot];
    assert!(guards.starts_with(&[2, 0x40]));
    assert!(guards.ends_with(&[
        0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 0x80, 0x80, 1, 0x71, 0x0d, 0, // PR
        0x20, 0, 0x28, 2, 0x90, 1, 0x22, 66, // old r31
        0x41, 0xfc, 0xff, 0xff, 0xff, 7, 0x6a, 0x22, 65, // normalize EA - 4
        0x41, 2, 0x78, 0x41, 0xfe, 0xff, 0xff, 2, 0x4b, 0x0d, 0, // aligned, at least 8 bytes
    ]));
    let hot = &bytes[code.hot..code.length];
    let first = locate(hot, &[0x36, 2, 0, 0x20, 65, 0x20, 39]);
    let second = locate(hot, &[0x36, 2, 4, 0x20, 0, 0x28, 2, 0xe0, 5, 0x21, 8]);
    let third = locate(hot, &[0x36, 2, 4, 0x41, 0x7f, 0x21, 39]);
    assert!(first < second && second < third);
    assert!(hot.ends_with(&[
        0x20, 0, 0x20, 8, 0x36, 2, 20, // r0
        0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1, // r31
        0x20, 0, 0x28, 2, 0xe0, 6, 0x41, 0x7c, 0x71, 0x22, 57, 0x21, 56, // LR
        0x20, 58, 0x41, 15, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 3, // budget before return
        0x41, 1, 0x21, 63, 0x0c, 2, 0x0b,
    ]));
}

#[test]
fn reads_all_lazy_cr_fields_and_the_split_xer_without_updating_either() {
    let path = RegisterSave::plan(&[
        d(47, 31, 3, 0),
        MFCR,
        special(1),
        special(8),
        special(9),
        special(912),
        special(919),
        RETURN,
    ])
    .unwrap();
    let mut bytes = [0; 1024];
    let code = fast_path(&path, 18, &mut bytes).unwrap();
    let hot = &bytes[code.hot..code.length];
    let mut previous = 0;
    for i in 0..8 {
        let field = locate(hot, &[0x29, 3, 0xa0 + 8 * i, 5, 0x22, 4, 0x42, 59, 0x88]);
        assert!(previous < field);
        previous = field;
    }
    let xer = locate(
        hot,
        &[
            0x2f, 1, 0xf6, 5, 0x20, 0, 0x2d, 0, 0xf4, 5, 0x41, 29, 0x74, 0x72, 0x20, 0, 0x2d, 0,
            0xf5, 5, 0x41, 30, 0x74, 0x72,
        ],
    );
    assert!(previous < xer);
    previous = xer;
    for [low, high] in [[0xe0, 6], [0xe4, 6], [0x80, 35], [0x9c, 35]] {
        let read = locate(hot, &[0x28, 2, low, high, 0x21, 8]);
        assert!(previous < read);
        previous = read;
    }
}

#[test]
fn interpreter_handles_only_the_prefix_through_the_first_privileged_gqr_read() {
    let mut bytes = [0; 4096];
    let mut calls = [0; 2];
    let words = [d(47, 13, 3, -8), special(913), MFMSR, RETURN];
    let code = emit_register_save(&words, 0x1000, 14, &mut bytes, &mut calls).unwrap();
    assert_eq!(code.calls, 2);
    assert!(code.fallback < calls[0] as usize && calls[0] < calls[1]);
    for (offset, charged) in calls.into_iter().zip([11, 12]) {
        let i = offset as usize;
        assert_eq!(
            &bytes[i - 3..i + 5],
            &[0x41, charged, 0x10, 128, 128, 128, 128, 0]
        );
    }
    assert_eq!(&bytes[code.length - 2..code.length], &[0, 11]);
    assert!(emit_register_save(&words, 0x1000, 14, &mut bytes, &mut calls[..1]).is_none());
    assert!(emit_register_save(&words, 0x1000, 13, &mut bytes, &mut calls).is_none());
    assert!(emit_register_save(&words, u32::MAX - 3, 14, &mut bytes, &mut calls).is_none());

    let mut checked = words;
    checked.swap(1, 2);
    let code = emit_register_save(&checked, 0x1000, 14, &mut bytes, &mut []).unwrap();
    assert_eq!(code.calls, 0);
    assert_eq!(code.fallback, code.length);
}

#[test]
fn charge_and_storage_are_bounded_even_for_the_largest_expansion() {
    let mut words = [MFCR; RegisterSave::MAX_WORDS];
    words[..4].fill(d(47, 0, 1, 32764));
    words[RegisterSave::MAX_WORDS - 1] = RETURN;
    let path = RegisterSave::plan(&words).unwrap();
    let mut scratch = [0; 32768];
    let code = fast_path(&path, 4096, &mut scratch).unwrap();
    assert_eq!(
        fast_path(&path, 4096, &mut scratch[..code.length]),
        Some(code)
    );
    for length in [0, code.hot, code.heap + 4, code.length - 1] {
        assert_eq!(fast_path(&path, 4096, &mut scratch[..length]), None);
    }
    for cycles in [0, 4097, u32::MAX] {
        assert_eq!(fast_path(&path, cycles, &mut scratch), None);
    }
}
