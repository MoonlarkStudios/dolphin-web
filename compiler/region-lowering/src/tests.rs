// SPDX-License-Identifier: GPL-2.0-or-later
use super::{Summary, lower};

const HEADER: &[u8] = &[1, 39, 0x7f]; // parameter 0 followed by 39 i32 locals
const READ: &[u8] = &[0x20, 0, 0x28, 2, 20, 0x21, 8]; // local 8 = state.gpr[0]
const WRITE: &[u8] = &[0x41, 1, 0x21, 8];
const USE: &[u8] = &[0x20, 8, 0x1a];
const IF: &[u8] = &[0x41, 0, 0x04, 0x40];
const END: &[u8] = &[0x0b];

#[test]
fn compacts_code_and_sorted_sites_together() {
    let mut body = [HEADER, READ, WRITE, READ, WRITE, END].concat();
    let mut sites = [10, 10, 11, 21, 25];
    let result = lower(&mut body, &mut sites, &mut [0xff; 4]).unwrap();
    assert_eq!(
        result,
        Summary {
            probe_offset: 3,
            redirected: 0,
            guards: 0,
            tables: 0,
            forwarded: 0,
            repeats: 0,
            carried: 0,
            words: 0,
            edges: 0,
            #[cfg(feature = "research")]
            deferred: 0,
            #[cfg(feature = "research")]
            cycles: 0,
            escapes: 0,
            swaps: 0,
            #[cfg(feature = "research")]
            lanes: 0,
            #[cfg(feature = "research")]
            biases: 0,
            output_bytes: 12,
            removed_loads: 2,
            folded_adds: 0
        }
    );
    assert_eq!(
        &body[..result.output_bytes],
        [HEADER, WRITE, WRITE, END].concat()
    );
    assert_eq!(sites, [3, 3, 4, 7, 11]);
}

#[test]
fn refuses_without_partial_publication() {
    let original = [HEADER, READ, WRITE, END].concat();
    for invalid in [[3, 10], [10, 9], [11, 10], [10, 15], [10, u32::MAX]] {
        let mut code = original.clone();
        let mut sites = invalid;
        assert_eq!(lower(&mut code, &mut sites, &mut [0; 2]), None);
        assert_eq!(sites, invalid);
        assert_eq!(code, original);
    }
    let mut code = original.clone();
    assert_eq!(lower(&mut code, &mut [], &mut [0]), None);
    assert_eq!(code, original);
    for end in 0..original.len() {
        assert_eq!(lower(&mut code[..end], &mut [], &mut [0; 4]), None);
        assert_eq!(code, original);
    }
}

#[test]
fn never_discard_an_observed_or_conditionally_overwritten_value() {
    let branch = &[0x41, 0, 0x0d, 0][..];
    let mutate_pointer = &[0x41, 0, 0x21, 0][..];
    let other_slot = &[0x20, 0, 0x28, 2, 24, 0x21, 8][..];
    let tee = &[0x20, 0, 0x28, 2, 20, 0x22, 8, 0x1a][..];
    for mut code in [
        [HEADER, READ, USE, WRITE, END].concat(),
        [HEADER, READ, IF, WRITE, END, USE, END].concat(),
        [HEADER, READ, IF, WRITE, &[0x05], USE, END, WRITE, END].concat(),
        [HEADER, IF, READ, &[0x05], WRITE, END, USE, END].concat(),
        [HEADER, READ, branch, WRITE, END].concat(),
        [HEADER, READ, WRITE, mutate_pointer, END].concat(),
        [HEADER, other_slot, WRITE, END].concat(),
        [HEADER, tee, WRITE, END].concat(),
    ] {
        let original = code.clone();
        assert_eq!(lower(&mut code, &mut [], &mut [0; 32]), None);
        assert_eq!(code, original);
    }
}

#[test]
fn track_outer_and_nested_reads_independently_at_both_mask_ends() {
    let high_read = &[0x20, 0, 0x28, 2, 0x90, 1, 0x21, 39][..]; // r31
    let high_write = &[0x41, 1, 0x21, 39][..];
    let branch = &[0x41, 0, 0x0d, 0][..];
    let otherwise = &[0x05][..];

    for (outer, inner, write_outer, write_inner) in [
        (READ, high_read, WRITE, high_write),
        (high_read, READ, high_write, WRITE),
    ] {
        let mut code = [
            HEADER,
            outer,
            IF,
            inner,
            otherwise,
            write_inner,
            END,
            write_outer,
            END,
        ]
        .concat();
        let summary = lower(&mut code, &mut [], &mut [0; 16]).unwrap();
        assert_eq!(summary.removed_loads, 1);
        assert_eq!(
            &code[..summary.output_bytes],
            [
                HEADER,
                IF,
                inner,
                otherwise,
                write_inner,
                END,
                write_outer,
                END
            ]
            .concat()
        );
    }
    let original = [HEADER, high_read, READ, branch, high_write, WRITE, END].concat();
    let mut code = original.clone();
    assert_eq!(lower(&mut code, &mut [], &mut [0; 16]), None);
    assert_eq!(code, original);
}

#[test]
fn helper_and_nested_writes_do_not_read_caller_locals() {
    let mut code = [
        HEADER,
        READ,
        IF,
        WRITE,
        &[0x05, 0x10, 1],
        END,
        WRITE,
        USE,
        END,
    ]
    .concat();
    let mut offsets = [18];
    let result = lower(&mut code, &mut offsets, &mut [0; 8]).unwrap();
    assert_eq!(result.removed_loads, 1);
    assert_eq!(offsets, [11]);
}

#[test]
fn all_registers_must_match_their_actual_slot() {
    for r in 0..32 {
        for index in 0..32 {
            let offset = 20 + 4 * r;
            let mut code = [
                1,
                39,
                0x7f,
                0x20,
                0,
                0x28,
                2,
                offset | 128,
                offset >> 7,
                0x21,
                index + 8,
                0x41,
                1,
                0x22,
                index + 8,
                0x1a,
                0x0b,
            ];
            let result = lower(&mut code, &mut [], &mut [0; 3]);
            assert_eq!(result.is_some(), r == index);
        }
    }
}

#[test]
fn load_and_add_patterns_cross_every_history_boundary() {
    let add = &[0x20, 0, 0x41, 1, 0x41, 0, 0x6a, 0x21, 8, 0x1a][..];
    for padding in 0..16 {
        let nops = &[1; 16][..padding];
        let mut code = [HEADER, nops, READ, add, END].concat();
        let result = lower(&mut code, &mut [], &mut [0; 8]).unwrap();
        assert_eq!((result.removed_loads, result.folded_adds), (1, 1));
        assert_eq!(
            &code[..result.output_bytes],
            [HEADER, nops, WRITE, END].concat()
        );

        // A no-op between the assignment and drop breaks the match.
        let mut broken = [HEADER, nops, &add[..9], &[1, 0x1a], END].concat();
        assert_eq!(lower(&mut broken, &mut [], &mut [0; 8]), None);
    }
}

#[test]
fn keep_the_nonzero_operand_and_observe_source_aliases() {
    for (left, right, expected) in [
        ([0x20, 8], [0x41, 0], &[0x20, 8][..]),
        ([0x41, 0], [0x41, 1], &[0x41, 1][..]),
        ([0x20, 8], [0x41, 1], &[0x20, 8, 0x41, 1, 0x6a][..]),
    ] {
        let mut code = [
            HEADER,
            READ,
            &[0x20, 0],
            &left,
            &right,
            &[0x6a, 0x21, 8, 0x1a],
            END,
        ]
        .concat();
        let result = lower(&mut code, &mut [], &mut [0; 8]).unwrap();
        let retained = if left[0] == 0x20 { READ } else { &[] };
        let want = [HEADER, retained, expected, &[0x21, 8], END].concat();
        assert_eq!(&code[..result.output_bytes], want);
        assert_eq!(result.folded_adds, 1);
    }
}
