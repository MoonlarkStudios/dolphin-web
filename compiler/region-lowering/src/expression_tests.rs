// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use crate::{expression_census, expression_edges, expression_slots};

const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0, 0x21, 56,
    0x20, 0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58,
];
const LABELS: &[u8] = &[2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40];
const DISPATCH: &[u8] = &[0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 1, 0, 1, 0x0b];
const LOAD: &[u8] = &[0x20, 0, 0x28, 2, 32, 0x21, 11]; // r3
const ADD: &[u8] = &[0x20, 0, 0x20, 11, 0x41, 7, 0x6a, 0x21, 11, 0x1a];
const TAKEN: &[u8] = &[0x20, 0, 0x41, 4, 0x21, 57, 0x1a];
const FALL: &[u8] = &[5, 0x20, 0, 0x41, 12, 0x21, 57, 0x1a, 0x0b];
const FLUSH: &[u8] = &[0x20, 0, 0x20, 11, 0x36, 2, 32];
const CHARGE: &[u8] = &[
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 2, 0x41, 0, 0x21,
    63, 0x0c, 1,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const START: u32 = (FRAME.len() + LABELS.len() + DISPATCH.len()) as u32;
const OPAQUE: [u32; 6] = [4, 0, 0, 0, 0, 0];

fn row(body: &[u8]) -> [u32; 6] {
    let code = [FRAME, LABELS, DISPATCH, body, CHARGE, END].concat();
    let mut result = [99; 6];
    assert_eq!(expression_slots(&code, &mut result), Some(1));
    result
}

#[test]
fn arithmetic_forms_have_one_exact_store_and_stop_before_charging() {
    for opcode in [0x6a, 0x72, 0x73] {
        for imm in [&[7][..], &[0x80, 0x80, 0x04]] {
            let body = [LOAD, &ADD[..5], imm, &[opcode], &ADD[7..], TAKEN, FLUSH].concat();
            assert_eq!(
                row(&body),
                [4, START, START + body.len() as u32, 2, 4, u32::MAX]
            );
        }
    }
    let scratch = &[0x21, 3, 0x20, 0, 0x20, 3, 0x21, 11, 0x1a][..];
    for opcode in [0x6a, 0x6b, 0x72, 0x73] {
        let body = [LOAD, &[0x20, 11, 0x20, 11, opcode], scratch, TAKEN, FLUSH].concat();
        assert_eq!(row(&body)[1], START);
    }
    let mut rotate = [
        LOAD,
        &[0x20, 11, 0x41, 31, 0x77, 0x41, 0x7e, 0x71],
        scratch,
        TAKEN,
        FLUSH,
    ]
    .concat();
    assert_eq!(row(&rotate)[1], START);
    rotate[LOAD.len() + 6] = 5; // disjoint mask
    assert_eq!(row(&rotate), OPAQUE);
}

#[test]
fn high_registers_and_literal_zero_preserve_the_final_dirty_set() {
    let load31 = &[0x20, 0, 0x28, 2, 0x90, 1, 0x21, 39][..];
    let write31 = &[0x20, 0, 0x41, 0, 0x41, 0x7f, 0x6a, 0x21, 39, 0x1a][..];
    let flush31 = &[0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1][..];
    let body = [load31, write31, TAKEN, flush31].concat();
    assert_eq!(row(&body)[1], START);
    assert_eq!(row(&[LOAD, &body].concat()), OPAQUE);
    assert_eq!(row(&[load31, write31, TAKEN, FLUSH].concat()), OPAQUE);
    assert_eq!(row(&[load31, write31, TAKEN].concat()), OPAQUE);
}

#[test]
fn recognize_both_polarities_of_all_four_condition_tests() {
    let low = &[0x20, 0, 0x28, 2, 0xa0, 5][..];
    let high = &[0x20, 0, 0x28, 2, 0xa4, 5][..];
    let sign = &[0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x71, 0x45][..];
    let gt = [high, sign, high, low, &[0x72, 0x41, 0, 0x47, 0x71]].concat();
    for field in [
        [high, &[0x41, 30, 0x76, 0x41, 1, 0x71]].concat(),
        gt,
        [low, &[0x45]].concat(),
        [high, &[0x41, 27, 0x76, 0x41, 1, 0x71]].concat(),
    ] {
        for bo in [0, 1] {
            let mut body = [
                LOAD,
                ADD,
                &[0x41, 1],
                &field,
                &[0x41, bo, 0x46, 0x71, 4, 0x40],
                TAKEN,
                FALL,
                FLUSH,
            ]
            .concat();
            assert_eq!(row(&body), [4, START, START + body.len() as u32, 2, 4, 12]);
            let end = body.len() - FLUSH.len() - FALL.len();
            body[end + 4] = 16; // branch fallthrough must be the next word
            assert_eq!(row(&body), OPAQUE);
            body[end + 4] = 12;
            body[LOAD.len() + ADD.len() + 2 + 4] = 0xe0; // outside CR
            assert_eq!(row(&body), OPAQUE);
        }
    }
}

#[test]
fn refuse_extra_effects_uninitialized_registers_and_critical_locals() {
    let body = [LOAD, ADD, TAKEN, FLUSH].concat();
    for extra in [
        &[0x10, 0][..],                           // helper
        &[0x41, 1, 0x21, 58],                     // downcount
        &[0x20, 0, 0x41, 0, 0x36, 2, 4],          // NPC in memory
        &[0x20, 0, 0x41, 0, 0x36, 2, 32],         // premature GPR flush
        &[0x41, 1, 0x41, 0, 0x6d, 0x1a],          // trap
        &[0x41, 1, 4, 0x40, 0x41, 2, 0x0f, 0x0b], // nested halt
    ] {
        assert_eq!(row(&[extra, &body].concat()), OPAQUE);
    }
    for (at, value) in [
        (4, 36),                // mismatched state offset
        (6, 58),                // downcount local instead of r3
        (LOAD.len() + 3, 12),   // unloaded r4
        (LOAD.len() + 6, 0x6d), // division instead of addition
        (LOAD.len() + 8, 3),    // scratch local as destination
    ] {
        let mut changed = body.clone();
        changed[at] = value;
        assert_eq!(row(&changed), OPAQUE);
    }
    assert_eq!(row(&[LOAD, ADD, ADD, TAKEN, FLUSH].concat()), OPAQUE);
    assert_eq!(
        row(&[LOAD, &ADD[..5], &[0x87, 0], &ADD[6..], TAKEN, FLUSH].concat()),
        OPAQUE
    );
}

#[test]
fn keep_opaque_rows_in_dispatch_order_and_decline_partial_results() {
    let dispatch = &[
        2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 3, 1, 2, 0, 2, 0x0b,
    ][..];
    let prefix = [FRAME, LABELS, dispatch, &[0x10, 0, 0x0b]].concat();
    let body = [LOAD, ADD, TAKEN, FLUSH].concat();
    let code = [&prefix[..], &body, CHARGE, END].concat();
    let mut rows = [99; 13];
    assert_eq!(expression_slots(&code, &mut rows), Some(2));
    assert_eq!(rows[..6], [12, 0, 0, 0, 0, 0]);
    let start = prefix.len() as u32;
    assert_eq!(
        rows[6..12],
        [4, start, start + body.len() as u32, 2, 4, u32::MAX]
    );
    assert_eq!(rows[12], 99);
    assert_eq!(expression_slots(&code, &mut rows[..11]), None);
    assert_eq!(expression_slots(&code[..code.len() - 1], &mut rows), None);
}

#[test]
fn fp_guarded_entry_is_opaque_even_with_an_integer_body() {
    let fp = &[
        0x20, 0, 0x28, 2, 16, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
    ][..];
    let guard = &[
        0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 1, 0, 1,
        0x0b, 0x20, 0, 0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 58,
        0x36, 2, 0xf0, 5, 0x41, 1, 0x0f, 0x0b, 0x0b,
    ][..];
    let code = [
        FRAME, fp, LABELS, guard, DISPATCH, LOAD, ADD, TAKEN, FLUSH, CHARGE, END,
    ]
    .concat();
    let mut row = [99; 6];
    assert_eq!(expression_slots(&code, &mut row), Some(1));
    assert_eq!(row, OPAQUE);
}

// cmpi cr0,r3,-1 and its lazy CR field store. Use the wire bytes here so
// changing the reader's template cannot also change its test inputs.
const CMP: &[u8] = &[0x20, 0, 0x20, 11, 0xac, 0x42, 0x7f];
const FIELD: &[u8] = &[
    0x7d, 0x42, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x77, 0x83, 0x22, 4, 0x20, 4, 0x50,
    0xad, 0x42, 63, 0x86, 0x84, 0x37, 3, 0xa0, 5,
];
const FUSED: &[u8] = &[0x41, 1, 0x20, 11, 0x41, 0x7f, 0x48];
const IF: &[u8] = &[0x41, 1, 0x46, 0x71, 4, 0x40];
const EQ: &[u8] = &[0x41, 1, 0x20, 0, 0x28, 2, 0xa0, 5, 0x45];

fn inspect(body: &[u8], cycles: u8) -> ([u32; 6], u32) {
    let mut charge = CHARGE.to_vec();
    charge[7] = cycles;
    if cycles >= 64 {
        charge[7] |= 0x80;
        charge.insert(8, 0);
    }
    let code = [FRAME, LABELS, DISPATCH, body, &charge, END].concat();
    let mut slot = [99; 6];
    let mut counts = [99; 4];
    assert_eq!(expression_slots(&code, &mut slot), Some(1));
    assert_eq!(expression_census(&code, &mut counts), Some(2));
    assert_eq!(&counts[..3], &[19, 0, START]);
    (slot, counts[3])
}

#[test]
fn compare_immediates_keep_width_sign_and_branch_operands() {
    for (extend, immediate, relation) in [
        (0xac, &[0x80, 0x80, 0x7e][..], 0x48), // -32768
        (0xac, &[0xff, 0xff, 1], 0x4a),        // 32767
        (0xad, &[0], 0x49),
        (0xad, &[0xff, 0xff, 3], 0x4b), // 65535
    ] {
        let comparison = [LOAD, &CMP[..4], &[extend, 0x42], immediate, FIELD].concat();
        let jump = [&comparison[..], TAKEN].concat();
        assert_eq!(
            inspect(&jump, 2),
            ([4, START, START + jump.len() as u32, 2, 4, u32::MAX], 8)
        );
        for test in [relation, 0x46] {
            for polarity in [0, 1] {
                let body = [
                    &comparison[..],
                    &FUSED[..5],
                    immediate,
                    &[test, 0x41, polarity],
                    &IF[2..],
                    TAKEN,
                    FALL,
                ]
                .concat();
                assert_eq!(
                    inspect(&body, 2),
                    ([4, START, START + body.len() as u32, 2, 4, 12], 9)
                );
            }
        }
    }
    for (extend, immediate) in [
        (0xac, &[0x80, 0x80, 2][..]), // signed overflow
        (0xac, &[0xff, 0xff, 0x7d]),  // signed underflow
        (0xad, &[0x7f]),              // negative unsigned operand
        (0xad, &[0x80, 0x80, 4]),     // 65536
        (0xad, &[0x80, 0]),           // padded zero
    ] {
        let body = [LOAD, &CMP[..4], &[extend, 0x42], immediate, FIELD, TAKEN].concat();
        assert_eq!(inspect(&body, 2), (OPAQUE, 3));
    }
}

#[test]
fn register_comparisons_require_the_same_pair_and_extension_in_the_fused_test() {
    let load4 = &[0x20, 0, 0x28, 2, 36, 0x21, 12][..];
    for (extend, test) in [(0xac, 0x4a), (0xad, 0x49)] {
        let operands = &[extend, 0x20, 12, extend][..];
        let compare = [LOAD, load4, &CMP[..4], operands, FIELD].concat();
        let fused = &[0x41, 1, 0x20, 11, 0x20, 12, test][..];
        let body = [&compare[..], fused, IF, TAKEN, FALL].concat();
        assert_eq!(inspect(&body, 2).1, 9);
        for (at, value) in [
            (LOAD.len() + load4.len() + 7, extend ^ 1),
            (compare.len() + 3, 12),
            (compare.len() + 5, 11),
            (compare.len() + 6, test ^ 1),
        ] {
            let mut bad = body.clone();
            bad[at] = value;
            assert_eq!(inspect(&bad, 2), (OPAQUE, 3));
        }
        let missing = [LOAD, &CMP[..4], operands, FIELD, TAKEN].concat();
        assert_eq!(inspect(&missing, 2), (OPAQUE, 3));
    }
}

#[test]
fn stored_tests_read_so_or_an_independent_field() {
    let so = &[
        0x41, 1, 0x20, 0, 0x28, 2, 0xa4, 5, 0x41, 27, 0x76, 0x41, 1, 0x71,
    ][..];
    let body = [LOAD, CMP, FIELD, so, IF, TAKEN, FALL].concat();
    assert_eq!(inspect(&body, 2).1, 9);
    for field in 0..8 {
        let mut store = FIELD.to_vec();
        store[24] += 8 * field;
        let body = [LOAD, CMP, &store, EQ, IF, TAKEN, FALL].concat();
        // EQ of a just-written field must use the fused form.
        assert_eq!(inspect(&body, 2).1, if field == 0 { 3 } else { 9 });
    }
}

#[test]
fn reject_wrong_field_stores_extra_effects_and_stale_fused_tests() {
    let body = [LOAD, CMP, FIELD, FUSED, IF, TAKEN, FALL].concat();
    let start = LOAD.len() + CMP.len();
    for (at, value) in [
        (0, 0x7c),               // add instead of subtract
        (10, 0x76),              // different SO mask
        (13, 5),                 // wrong scratch local
        (19, 62),                // wrong equality marker
        (23, 2),                 // alignment
        (24, 0xa4),              // half a field
        (24, 0xe0),              // past CR7
        (FIELD.len() + 5, 0),    // different immediate
        (FIELD.len() + 6, 0x49), // unsigned LT
    ] {
        let mut bad = body.clone();
        bad[start + at] = value;
        assert_eq!(inspect(&bad, 2), (OPAQUE, 3));
    }
    // An i64.store32 must have alignment <= 2 to be a valid instruction.
    let mut narrow = body.clone();
    narrow[start + 22..start + 24].copy_from_slice(&[0x3e, 2]);
    assert_eq!(inspect(&narrow, 2), (OPAQUE, 3));
    for extra in [&[0x10, 0][..], &[0x20, 0, 0x41, 7, 0x36, 2, 32], FLUSH] {
        assert_eq!(row(&[LOAD, CMP, FIELD, extra, TAKEN].concat()), OPAQUE);
    }
    for body in [
        [LOAD, CMP, FIELD, ADD, TAKEN, FLUSH].concat(),
        [LOAD, CMP, FIELD, CMP, FIELD, TAKEN].concat(),
        [LOAD, ADD, CMP, FIELD, TAKEN].concat(), // missing flush
    ] {
        assert_eq!(inspect(&body, 3), (OPAQUE, 3));
    }
}

#[test]
fn compare_is_the_only_optional_operation_before_the_branch() {
    for count in [1, 4, 62] {
        let adds = ADD.repeat(count);
        let cycles = count as u8 + 1;
        let jump = [LOAD, &adds, TAKEN, FLUSH].concat();
        let bin = if cycles > 4 { 6 } else { 4 };
        assert_eq!(inspect(&jump, cycles).1, bin);
        let compare = [LOAD, &adds, CMP, FIELD, TAKEN, FLUSH].concat();
        assert_eq!(inspect(&compare, cycles + 1).1, 8);
        if count < 62 {
            let mut fall = FALL.to_vec();
            fall[4] = 4 + 4 * cycles;
            let body = [LOAD, &adds, EQ, IF, TAKEN, &fall, FLUSH].concat();
            assert_eq!(inspect(&body, cycles).1, bin + 1);
            fall[4] += 4;
            let body = [LOAD, &adds, CMP, FIELD, FUSED, IF, TAKEN, &fall, FLUSH].concat();
            assert_eq!(inspect(&body, cycles + 1).1, 9);
        }
    }
    let over = [LOAD, &ADD.repeat(63), CMP, FIELD, TAKEN, FLUSH].concat();
    assert_eq!(inspect(&over, 65), (OPAQUE, 3));
}

const LOAD31: &[u8] = &[0x20, 0, 0x28, 2, 0x90, 1, 0x21, 39];

// A writes r3 = r3 + r31 and branches to C or B, in that order.
// B only compares r3 before jumping to C. C returns to the head.
fn triangle(last: &[u8], cycles: u8) -> (Vec<u8>, [u32; 3]) {
    let dispatch = &[
        2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 5, 0, 3, 1, 3, 2, 3, 0x0b,
    ][..];
    let add = &[
        0x20, 11, 0x20, 39, 0x6a, 0x21, 3, 0x20, 0, 0x20, 3, 0x21, 11, 0x1a,
    ][..];
    let jump = &[0x20, 0, 0x41, 20, 0x21, 57, 0x1a][..];
    let mut code = [
        FRAME, LABELS, dispatch, LOAD, LOAD31, add, EQ, IF, jump, FALL, FLUSH,
    ]
    .concat();
    code.extend_from_slice(&CHARGE[..15]);
    code.extend([4, 0x20, 56, 0x41, 20, 0x46]);
    let ac = code.len() as u32;
    code.extend([0x0d, 1, 0x20, 56, 0x41, 12, 0x46]);
    let ab = code.len() as u32;
    code.extend([0x0d, 0, 0x41, 0, 0x21, 63, 0x0c, 3, 0x0b]);
    for part in [LOAD, CMP, FIELD, jump, &CHARGE[..15]] {
        code.extend_from_slice(part);
    }
    code.extend([3, 0x20, 56, 0x41, 20, 0x46]);
    let bc = code.len() as u32;
    code.extend([0x0d, 0, 0x41, 0, 0x21, 63, 0x0c, 2, 0x0b]);
    code.extend_from_slice(last);
    let mut charge = CHARGE.to_vec();
    charge[7] = cycles;
    code.extend(charge);
    code.extend_from_slice(END);
    (code, [ac, ab, bc])
}

#[test]
fn edges_keep_branch_order_and_separate_clean_and_dirty_matches() {
    let (code, [ac, ab, bc]) = triangle(&[LOAD, ADD, TAKEN, FLUSH].concat(), 2);
    let mut out = [99; 19];
    assert_eq!(expression_edges(&code, &mut out), Some(3));
    assert_eq!(out[..6], [0, 2, ac, 8, 8, 8]);
    assert_eq!(out[6..12], [0, 1, ab, 8, 0, 0]);
    assert_eq!(out[12..18], [1, 2, bc, 8, 0, 0]);
    assert_eq!(out[18], 99);
    assert_eq!(expression_edges(&code, &mut out[..17]), None);
    assert_eq!(expression_edges(&code[..code.len() - 1], &mut out), None);
}

#[test]
fn edges_use_both_compare_inputs_but_exclude_reads_after_assignment() {
    let registers = [LOAD, LOAD31, &CMP[..5], &[0x20, 39, 0xac], FIELD, TAKEN].concat();
    let (code, [ac, _, bc]) = triangle(&registers, 2);
    let mut out = [0; 18];
    assert_eq!(expression_edges(&code, &mut out), Some(3));
    assert_eq!(out[..6], [0, 2, ac, 0x8000_0008, 0, 0]);
    assert_eq!(out[12..], [1, 2, bc, 8, 0, 0]);

    // C writes a literal, increments r3 and compares the new value.
    // Only the first write can eliminate A's store. No input is live.
    let literal = &[0x20, 0, 0x41, 0, 0x41, 1, 0x6a, 0x21, 11, 0x1a][..];
    let last = [LOAD, literal, ADD, CMP, FIELD, TAKEN, FLUSH].concat();
    let (code, [ac, _, bc]) = triangle(&last, 4);
    assert_eq!(expression_edges(&code, &mut out), Some(3));
    assert_eq!(out[..6], [0, 2, ac, 0, 8, 0]);
    assert_eq!(out[12..], [1, 2, bc, 0, 0, 0]);
}

#[test]
fn edges_exclude_gates_opaque_endpoints_and_misdirected_labels() {
    let (code, [ac, ab, bc]) = triangle(&[LOAD, ADD, TAKEN, FLUSH].concat(), 2);
    let (prefix, suffix) = code.split_at(ac as usize);
    let gated = [prefix, &[0x20, 64, 0x45, 0x71], suffix].concat();
    let mut out = [0; 18];
    assert_eq!(expression_edges(&gated, &mut out), Some(2));
    assert_eq!(out[..6], [0, 1, ab + 4, 8, 0, 0]);
    assert_eq!(out[6..12], [1, 2, bc + 4, 8, 0, 0]);

    let (mut code, [ac, ab, _]) = triangle(&[0x10, 0], 2);
    assert_eq!(expression_edges(&code, &mut out), Some(1));
    assert_eq!(out[..6], [0, 1, ab, 8, 0, 0]);
    code[ac as usize + 1] = 0; // A's first label no longer matches C.
    assert_eq!(expression_edges(&code, &mut out), Some(0));
}
