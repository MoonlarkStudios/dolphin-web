// SPDX-License-Identifier: GPL-2.0-or-later
use region_optimizer::PairedPath;

use super::{PAD, emit_paired_body, emit_paired_split};

const LOAD: u32 = 0xe023_0000;
const STORE: u32 = 0xf024_0000;
const MULTIPLY: u32 = 0x1021_0058;
const RETURN: u32 = 0x4e80_0020;
const WORDS: &[u32] = &[LOAD, MULTIPLY, STORE, RETURN];

#[test]
fn private_prefix_and_standalone_function_have_independent_sites() {
    let path = PairedPath::plan(WORDS).unwrap();
    let mut scratch = [0xa5; 4096];
    let mut sites = [0; 4];
    let split = emit_paired_split(&path, 0x8000_0000, &mut scratch, &mut sites).unwrap();
    let code = split.code;
    assert_eq!(scratch[code.length], 0xa5);
    let (prefix, public) = scratch[..code.length].split_at(split.prefix);
    assert!(code.interpreted < sites[0] as usize);
    for &at in &sites[..3] {
        let at = at as usize;
        assert_eq!(prefix[at - 1], 0x10);
        assert_eq!(&prefix[at..at + 5], PAD);
    }
    let fp = sites[3] as usize;
    assert!(code.heap < fp && fp < code.cold && code.cold < code.hot && code.hot < split.delegate);
    for (at, op) in [(code.heap, 0x41), (fp, 0x10), (split.delegate, 0x12)] {
        assert_eq!(public[at - 1], op);
        assert_eq!(&public[at..at + 5], PAD);
    }
    assert_eq!(&public[split.delegate + 5..], &[0x0b, 0, 0x0b]);
    for len in [0, split.prefix - 1, split.prefix, code.length - 1] {
        assert!(emit_paired_split(&path, 0x8000_0000, &mut scratch[..len], &mut sites).is_none());
    }
    assert!(
        emit_paired_split(&path, 0x8000_0000, &mut scratch[..code.length], &mut sites).is_some()
    );
}

#[test]
fn separates_interpreter_and_fp_relocations_and_charges_once_per_exit() {
    let path = PairedPath::plan(WORDS).unwrap();
    let mut buffer = [0xa5; 4096];
    let mut calls = [0; 4];
    let code = emit_paired_body(&path, 0x8000_0000, &mut buffer, &mut calls).unwrap();
    assert_eq!(buffer[code.length], 0xa5);
    assert_eq!(buffer[code.heap - 1], 0x41);
    assert_eq!(&buffer[code.heap..code.heap + 5], PAD);
    assert!(code.interpreted < calls[0] as usize);
    assert!(calls.windows(2).all(|pair| pair[0] + 5 < pair[1]));
    for (i, at) in calls.into_iter().enumerate() {
        let at = at as usize;
        assert_eq!(buffer[at - 1], 0x10);
        assert_eq!(&buffer[at..at + 5], PAD);
        assert_eq!(at < code.heap, i < 3);
        assert!(at + 5 < code.cold);
    }
    assert_eq!(buffer[code.cold], 0x05);
    assert_eq!(code.hot, code.cold + 1);
    assert_eq!(buffer[code.hot], 0x0b);
    let charge = [0x20, 58, 0x41, 4, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 3];
    for arm in [
        &buffer[code.interpreted..code.heap],
        &buffer[code.hot..code.length],
    ] {
        assert_eq!(
            arm.windows(charge.len()).filter(|&w| w == charge).count(),
            1
        );
    }
    assert!(buffer[..code.length].ends_with(&[0x41, 1, 0x21, 63, 0x0c, 2, 0x0b]));
}

#[test]
fn refuses_bad_pc_wrong_import_count_and_short_workspace() {
    let path = PairedPath::plan(WORDS).unwrap();
    let mut buffer = [0; 4096];
    assert!(emit_paired_body(&path, 0, &mut buffer, &mut [0; 3]).is_none());
    assert!(emit_paired_body(&path, 0, &mut buffer, &mut [0; 5]).is_none());
    for pc in [2, 0xffff_fff0] {
        assert!(emit_paired_body(&path, pc, &mut buffer, &mut [0; 4]).is_none());
    }
    let code = emit_paired_body(&path, 0, &mut buffer, &mut [0; 4]).unwrap();
    assert!(emit_paired_body(&path, 0, &mut buffer[..code.length - 1], &mut [0; 4]).is_none());
    assert!(emit_paired_body(&path, 0, &mut buffer[..code.length], &mut [0; 4]).is_some());
}

#[test]
fn keeps_address_locals_in_the_declared_frame() {
    let mut words = [RETURN; 32];
    let mut buffer = [0; 16384];
    for i in 1..=31 {
        words[i - 1] = (LOAD & !0x1f_0000) | ((i as u32) << 16);
        if i >= 30 {
            let path = PairedPath::plan(&words[..=i]).unwrap();
            let mut sites = [0; 31];
            let code = emit_paired_body(&path, 0, &mut buffer, &mut sites[..i]);
            assert_eq!(code.is_some(), i == 30);
        }
    }
}
