// SPDX-License-Identifier: GPL-2.0-or-later
use powerpc_ir::WordReturn;

use super::emit_word_return;

const PC: u32 = 0x8000_0100;
// lwz r0,-32768(r31); lwz r31,32767(r31); cmplw r31,r0; beqlr; li r0,-1; blr.
const WORDS: [u32; 6] = [
    0x801f_8000,
    0x83ff_7fff,
    0x7c1f_0040,
    0x4d82_0020,
    0x3800_ffff,
    0x4e80_0020,
];

fn count(code: &[u8], pattern: &[u8]) -> usize {
    code.windows(pattern.len())
        .filter(|w| *w == pattern)
        .count()
}

#[test]
fn reports_distinct_arm_markers_and_two_relocations() {
    let path = WordReturn::decode(&WORDS).unwrap();
    let mut code = [0xa5; 512];
    let f = emit_word_return(&path, PC, &mut code).unwrap();
    assert!(f.heap < f.hot && f.hot < f.second && f.second < f.fallback);
    assert_eq!(
        &code[f.heap - 1..f.heap + 5],
        &[0x41, 128, 128, 128, 128, 0]
    );
    assert_eq!(code[f.hot], 0x20);
    assert_eq!(code[f.second], 0x20);
    assert_eq!(&code[f.fallback..f.delegate], &[0x0b, 0x20, 0, 0x12]);
    assert_eq!(&code[f.delegate..f.length], &[128, 128, 128, 128, 0, 0x0b]);
    assert_eq!(code[f.length], 0xa5);
    for limit in 0..f.length {
        assert_eq!(emit_word_return(&path, PC, &mut code[..limit]), None);
    }
    assert_eq!(emit_word_return(&path, PC, &mut code[..f.length]), Some(f));
    for pc in [PC + 1, 0xffff_ffe8] {
        assert_eq!(emit_word_return(&path, pc, &mut code), None);
    }
}

#[test]
fn checks_both_addresses_up_front_and_defers_frame_publication() {
    let path = WordReturn::decode(&WORDS).unwrap();
    let mut code = [0; 512];
    let f = emit_word_return(&path, PC, &mut code).unwrap();
    assert_eq!(count(&code[..f.hot], &[0x4b, 0x0d, 4]), 2); // gt_u, br_if $memory_miss
    let first = &code[f.hot..f.second];
    assert_eq!(count(first, &[0x28, 0, 0]), 2); // both words may be unaligned
    assert_eq!(count(first, &[0x20, 6, 0xad, 0x20, 5, 0xad, 0x7d]), 1);
    assert_eq!(count(first, &[0x20, 9, 0x50, 0x0d, 1]), 1); // beqlr
    assert!(first.ends_with(&[0x20, 2, 0x41, 0, 0x4c, 0x0d, 3, 0x0b]));
    let store_pc = [0x20, 0, 0x20, 1, 0x36, 2, 0];
    assert_eq!(count(&code[..f.second], &store_pc), 0);
    assert_eq!(count(&code[f.second..f.fallback], &store_pc), 2); // exit and failed re-entry
}

#[test]
fn second_load_wins_and_second_entry_reads_its_own_state() {
    let mut words = WORDS;
    words[1] = 0x801f_0004; // lwz r0,4(r31)
    words[2] = 0x7f80_f840; // cmplw cr7,r0,r31
    words[3] = 0x4c9e_0020; // bnelr cr7
    words[4] = 0x3bff_0001; // addi r31,r31,1
    let path = WordReturn::decode(&words).unwrap();
    let mut code = [0; 512];
    let f = emit_word_return(&path, PC, &mut code).unwrap();
    let first = &code[f.hot..f.second];
    assert_eq!(
        count(
            first,
            &[0x20, 6, 0xad, 0x20, 0, 0x28, 2, 0x90, 1, 0xad, 0x7d]
        ),
        1
    );
    assert_eq!(count(first, &[0x37, 3, 0xd8, 5]), 1); // i64.store cr7
    assert_eq!(count(first, &[0x20, 9, 0x50, 0x45, 0x0d, 1]), 1);
    assert!(code[f.second..].starts_with(&[0x20, 0, 0x20, 0, 0x28, 2, 0x90, 1, 0x41, 1, 0x6a]));
}
