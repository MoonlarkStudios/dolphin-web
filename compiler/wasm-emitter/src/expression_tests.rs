// SPDX-License-Identifier: GPL-2.0-or-later
use powerpc_ir::IntegerBlock;

use super::{emit_expression, emit_expression_path, expression_overlap};

fn check(start: u32, words: &[u32], expected: &[u8]) {
    let block = IntegerBlock::decode(start, words).unwrap();
    let mut scratch = [0xcc; 128];
    let len = emit_expression(&block, &mut scratch).unwrap();
    assert_eq!(&scratch[..len], expected);
    assert!(scratch[len..].iter().all(|&byte| byte == 0xcc));

    for size in 0..len {
        assert_eq!(emit_expression(&block, &mut scratch[..size]), None);
    }
    scratch.fill(0);
    assert_eq!(emit_expression(&block, &mut scratch[..len]), Some(len));
    assert_eq!(&scratch[..len], expected);
}

#[test]
fn aliased_inputs_read_once_and_dirty_slots_flush_once() {
    let words = [
        0x7c84_2214, // add r4, r4, r4
        0x7fff_2050, // subf r31, r31, r4
        0x3bff_0001, // addi r31, r31, 1
        0x4800_0008, // b +8
    ];
    check(
        4,
        &words,
        &[
            0x20, 0, 0x28, 2, 36, 0x22, 12, // first use of r4
            0x20, 12, 0x6a, 0x21, 12, // r4 += r4
            0x20, 12, 0x20, 0, 0x28, 2, 0x90, 1, 0x22, 39, // r4, old r31
            0x6b, 0x21, 39, // r31 = r4 - r31
            0x20, 39, 0x41, 1, 0x6a, 0x21, 39, // r31 += 1
            0x20, 0, 0x20, 12, 0x36, 2, 36, // store r4
            0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1, // store r31
            0x41, 24, 0x21, 57, // NPC
        ],
    );
}

#[test]
fn literal_zero_does_not_load_r0_and_logical_operations_keep_its_value() {
    let words = [
        0x3800_ffff, // li r0, -1
        0x601f_0001, // ori r31, r0, 1
        0x6be0_0002, // xori r0, r31, 2
        0x4bff_fff4, // b -12
    ];
    check(
        4,
        &words,
        &[
            0x41, 0, 0x41, 0x7f, 0x6a, 0x21, 8, // r0 = 0 + (-1)
            0x20, 8, 0x41, 1, 0x72, 0x21, 39, // r31 = r0 | 1
            0x20, 39, 0x41, 2, 0x73, 0x21, 8, // r0 = r31 ^ 2
            0x20, 0, 0x20, 8, 0x36, 2, 20, // store r0
            0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1, // store r31
            0x41, 4, 0x21, 57, // NPC
        ],
    );
}

#[test]
fn wrapping_rotate_mask_and_conditional_select_preserve_target_bits() {
    // rlwinm r4, r3, 31, 28, 3 keeps the high and low nibbles.
    let rotate = (21 << 26) | (3 << 21) | (4 << 16) | (31 << 11) | (28 << 6) | (3 << 1);
    for (branch, invert) in [(0x4182_000c, false), (0x4082_000c, true)] {
        let block = IntegerBlock::decode(0x8000_0000, &[rotate, branch]).unwrap();
        let mut scratch = [0; 64];
        let len = emit_expression(&block, &mut scratch).unwrap();
        let prefix = [
            0x20, 0, 0x28, 2, 32, 0x22, 11, // read r3
            0x41, 31, 0x77, // rotate
            0x41, 0x8f, 0x80, 0x80, 0x80, 0x7f, 0x71, // mask 0xf000000f
            0x21, 12, 0x20, 0, 0x20, 12, 0x36, 2, 36, // only r4 is dirty
            0x41, 0x90, 0x80, 0x80, 0x80, 0x78, // taken
            0x41, 0x88, 0x80, 0x80, 0x80, 0x78, // fallthrough
            0x20, 0, 0x28, 2, 0xa0, 5, 0x45, // CR0.EQ
        ];
        assert_eq!(&scratch[..prefix.len()], &prefix);
        let suffix: &[u8] = if invert {
            &[0x45, 0x1b, 0x21, 57]
        } else {
            &[0x1b, 0x21, 57]
        };
        assert_eq!(&scratch[prefix.len()..len], suffix);
    }
}

#[test]
fn a_logical_operation_can_read_the_incoming_r0_slot() {
    // xoris r31, r0, 0x8000 followed by b +8.
    check(
        4,
        &[0x6c1f_8000, 0x4800_0008],
        &[
            0x20, 0, 0x28, 2, 20, 0x22, 8, // read r0
            0x41, 0x80, 0x80, 0x80, 0x80, 0x78, // shifted immediate
            0x73, 0x21, 39, // r31 = r0 ^ 0x80000000
            0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1, // only r31 is dirty
            0x41, 16, 0x21, 57,
        ],
    );
}

#[test]
fn a_jump_still_publishes_the_full_lazy_comparison() {
    // cmpwi cr0, r0, -1 and b +8. Both operands use signed extension.
    check(
        4,
        &[0x2c00_ffff, 0x4800_0008],
        &[
            0x20, 0, // store address
            0x20, 0, 0x28, 2, 20, 0x22, 8, 0xac, // incoming r0
            0x41, 0x7f, 0xac, 0x7d, 0x22, 4, // subtract -1
            0x42, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x77, 0x83, // clear SO
            0x20, 4, 0x50, 0xad, 0x42, 63, 0x86, 0x84, // set bit 63 on equality
            0x37, 3, 0xa0, 5, // CR0
            0x41, 16, 0x21, 57,
        ],
    );
}

#[test]
fn branches_on_the_new_field_reuse_the_difference_for_both_polarities() {
    // cmplwi cr7, r31, 65535. Only the operands are unsigned. Their
    // widened difference can be negative and its sign determines LT.
    let cases: &[(u32, u32, &[u8])] = &[
        (28, 12, &[0x20, 4, 0x42, 0, 0x53]), // LT
        (28, 4, &[0x20, 4, 0x42, 0, 0x59]),  // GE
        (29, 12, &[0x20, 4, 0x42, 0, 0x55]), // GT
        (29, 4, &[0x20, 4, 0x42, 0, 0x57]),  // LE
        (30, 12, &[0x20, 4, 0x50]),          // EQ
        (30, 4, &[0x20, 4, 0x50, 0x45]),     // NE
        (31, 12, &[0x41, 0]),                // SO is clear
        (31, 4, &[0x41, 1]),
    ];
    for &(bit, bo, predicate) in cases {
        let branch = (16 << 26) | (bo << 21) | (bit << 16) | 8;
        let block = IntegerBlock::decode(4, &[0x2b9f_ffff, branch]).unwrap();
        let mut scratch = [0; 96];
        let len = emit_expression(&block, &mut scratch).unwrap();
        let code = &scratch[..len];
        assert!(code.starts_with(&[
            0x20, 0, 0x20, 0, 0x28, 2, 0x90, 1, 0x22, 39, 0xad, 0x41, 0xff, 0xff, 3, 0xad, 0x7d,
        ]));
        let at = len - 3 - predicate.len();
        assert_eq!(&code[at - 8..at], &[0x37, 3, 0xd8, 5, 0x41, 16, 0x41, 12]);
        assert_eq!(&code[at..len - 3], predicate);
        assert_eq!(&code[len - 3..], &[0x1b, 0x21, 57]);
    }
}

#[test]
fn register_compare_reads_the_new_gpr_and_preserves_an_unrelated_so() {
    for (compare, extend) in [(0x7c83_1800, 0xac), (0x7c83_1840, 0xad)] {
        // addi r3,r3,1 then cmp[w/lw] cr1,r3,r3 then branch on CR7.SO.
        let block = IntegerBlock::decode(4, &[0x3863_0001, compare, 0x419f_0008]).unwrap();
        let mut scratch = [0; 96];
        let len = emit_expression(&block, &mut scratch).unwrap();
        let code = &scratch[..len];
        assert!(code.starts_with(&[
            0x20, 0, 0x28, 2, 32, 0x22, 11, 0x41, 1, 0x6a, 0x21, 11, 0x20, 0, 0x20, 11, extend,
            0x20, 11, extend, 0x7d,
        ]));
        assert!(code.ends_with(&[
            0x37, 3, 0xa8, 5, // CR1
            0x20, 0, 0x20, 11, 0x36, 2, 32, // updated r3
            0x41, 20, 0x41, 16, // taken and fallthrough
            0x20, 0, 0x28, 2, 0xdc, 5, 0x41, 0x80, 0x80, 0x80, 0xc0, 0, 0x71, // CR7.SO
            0x1b, 0x21, 57,
        ]));
    }
}

#[test]
fn inline_update_reuses_the_first_result_and_commits_each_dirty_slot_once() {
    let first = IntegerBlock::decode(4, &[0x3863_0001, 0x3883_0002, 0x4182_0008]).unwrap();
    let second = IntegerBlock::decode(20, &[0x3863_0003, 0x38a3_0004, 0x4800_0008]).unwrap();
    assert_eq!(expression_overlap(&first, &second), (1, 1));
    let mut scratch = [0xcc; 128];
    let (len, inline) = emit_expression_path(&first, &second, &mut scratch).unwrap();
    assert_eq!(
        &scratch[..inline],
        &[
            0x20, 0, 0x28, 2, 32, 0x22, 11, // read r3
            0x41, 1, 0x6a, 0x21, 11, // r3 += 1
            0x20, 11, 0x41, 2, 0x6a, 0x21, 12, // r4 = r3 + 2
            0x41, 20, 0x41, 16, // taken and fallthrough
            0x20, 0, 0x28, 2, 0xa0, 5, 0x45, 0x1b, 0x21, 57, // select on CR0.EQ
            0x20, 58, 0x41, 3, 0x6b, 0x41, 0, 0x4a, // (budget - 3) > 0 signed
            0x20, 57, 0x41, 20, 0x46, 0x71, 4, 0x40, // and NPC == 20, if
        ]
    );
    assert_eq!(
        &scratch[inline..len],
        &[
            0x20, 58, 0x41, 3, 0x6b, 0x21, 58, // extra charge
            0x20, 11, 0x41, 3, 0x6a, 0x21, 11, // r3 += 3
            0x20, 11, 0x41, 4, 0x6a, 0x21, 13, // r5 = r3 + 4
            0x41, 36, 0x21, 57, // B's NPC
            0x20, 0, 0x20, 13, 0x36, 2, 40,   // only B writes r5
            0x0b, // end
            0x20, 0, 0x20, 11, 0x36, 2, 32, // both write r3
            0x20, 0, 0x20, 12, 0x36, 2, 36, // only A writes r4
        ]
    );
    assert!(scratch[len..].iter().all(|&byte| byte == 0xcc));
    for size in 0..len {
        assert_eq!(
            emit_expression_path(&first, &second, &mut scratch[..size]),
            None
        );
    }
    assert_eq!(
        emit_expression_path(&first, &second, &mut scratch[..len]),
        Some((len, inline))
    );
    // A separate cold entry still reads the original guest register.
    let cold = emit_expression(&second, &mut scratch).unwrap();
    assert!(scratch[..cold].starts_with(&[0x20, 0, 0x28, 2, 32, 0x22, 11]));
}

#[test]
fn inline_only_a_distinct_successor_and_test_the_selected_pc_when_needed() {
    let second = IntegerBlock::decode(12, &[0x3883_0002, 0x4800_0008]).unwrap();
    for branch in [0x4800_0004, 0x4182_0004, 0x4082_000c] {
        let first = IntegerBlock::decode(4, &[0x3863_0001, branch]).unwrap();
        let mut scratch = [0; 128];
        let (_, inline) = emit_expression_path(&first, &second, &mut scratch).unwrap();
        if branch == 0x4082_000c {
            // Only fallthrough enters the second block.
            assert!(scratch[..inline].ends_with(&[0x20, 57, 0x41, 12, 0x46, 0x71, 4, 0x40]));
        } else {
            // Unconditional or identical targets. The budget still gates B.
            assert!(scratch[..inline].ends_with(&[0x6b, 0x41, 0, 0x4a, 4, 0x40]));
        }
    }
    let first = IntegerBlock::decode(4, &[0x3863_0001, 0x4bff_fffc]).unwrap();
    let mut scratch = [0xcc; 128];
    assert_eq!(emit_expression_path(&first, &first, &mut scratch), None);
    assert_eq!(emit_expression_path(&first, &second, &mut scratch), None);
    assert_eq!(scratch, [0xcc; 128]);
}

#[test]
fn comparisons_supply_and_consume_cached_values_even_without_assignments() {
    let first = IntegerBlock::decode(4, &[0x2c00_ffff, 0x4800_0004]).unwrap();
    let second = IntegerBlock::decode(12, &[0x2c00_0001, 0x4182_0008]).unwrap();
    assert_eq!(expression_overlap(&first, &second), (1, 0));
    let mut scratch = [0; 192];
    let (len, inline) = emit_expression_path(&first, &second, &mut scratch).unwrap();
    assert!(scratch[inline..len].starts_with(&[
        0x20, 58, 0x41, 2, 0x6b, 0x21, 58, // B's charge
        0x20, 0, 0x20, 8, 0xac, // compare the r0 cached by A
    ]));
    assert!(scratch[..len].ends_with(&[
        0x37, 3, 0xa0, 5, // commit CR0
        0x41, 24, 0x41, 20, 0x20, 4, 0x50, 0x1b, 0x21, 57, 0x0b,
    ]));
}

#[test]
fn overlap_distinguishes_live_inputs_from_overwrites_and_literal_zero() {
    let first =
        IntegerBlock::decode(4, &[0x3800_ffff, 0x601f_0001, 0x2c03_0001, 0x4800_0004]).unwrap();
    // Both blocks write r0 and r31. B overwrites r0 with a literal before
    // reading it and compares r3 with itself. Only r3 is a live input.
    let second =
        IntegerBlock::decode(20, &[0x3800_0007, 0x601f_0001, 0x7c83_1800, 0x4800_0004]).unwrap();
    assert_eq!(expression_overlap(&first, &second), (1, 2));
    let update = IntegerBlock::decode(20, &[0x3bff_0001, 0x601f_0001, 0x4800_0004]).unwrap();
    assert_eq!(expression_overlap(&first, &update), (2, 1));
}

#[test]
fn both_charges_preserve_the_full_signed_leb_width() {
    let mut words = [0x3863_0001; 64];
    words[63] = 0x4800_0004;
    let first = IntegerBlock::decode(4, &words).unwrap();
    let second = IntegerBlock::decode(260, &words).unwrap();
    let mut scratch = [0; 1024];
    let (len, inline) = emit_expression_path(&first, &second, &mut scratch).unwrap();
    assert!(scratch[..inline].ends_with(&[0x20, 58, 0x41, 0xc0, 0, 0x6b, 0x41, 0, 0x4a, 4, 0x40]));
    assert!(scratch[inline..len].starts_with(&[0x20, 58, 0x41, 0xc0, 0, 0x6b, 0x21, 58]));
}
