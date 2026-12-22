// SPDX-License-Identifier: GPL-2.0-or-later
use super::super::tests::{BCLRL, BCTRL, BLR, DIRECT, END, HEAD};
use super::{Dispatch, calls, transfers};

// Keep both paths in the trailer. The earlier return 3 is nested, and
// the shared budget exit still returns zero after the second frame flush.
const FLUSH: &[u8] = &[
    0x20, 0, 0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 58, 0x36, 2, 0xf0,
    5,
];
const CHECK: &[u8] = &[
    0x20, 63, 0x20, 0, 0x28, 2, 96, 0x41, 0, 0x47, 0x71, 4, 0x40, 0x41, 3, 0x0f, 0x0b, 0x20, 0,
    0x12, 0x80, 0x80, 0x80, 0x80, 0, 0x0b, 0x0b,
];
const BUDGET: &[u8] = &[0x41, 0, 0x0b];
const SECOND: &[u8] = END.split_at(END.len() - 5).0;

// Offsets relative to the first instruction of DIRECT. The target PC
// uses a five-byte signed immediate. LR is the one-byte constant 8.
fn direct(start: u32, redispatch: u32) -> [[u32; 2]; 8] {
    [
        [start, 4],
        [start + 33, 1],
        [start + 83, 96],
        [start + 153, 0x8000_0000],
        [start + 179, 8],
        [start + 206, 0],
        [start + 210, 0],
        [redispatch, 0],
    ]
}

#[test]
fn direct_transfer_emits_exact_sites_and_omits_the_backedge() {
    let body = DIRECT.concat();
    // An earlier conditional exit is not the final budget test.
    let prefix = &[0x41, 0, 0x0d, 3][..];
    let code = [HEAD, prefix, &body, SECOND, FLUSH, CHECK, FLUSH, BUDGET].concat();
    let mut row = [u32::MAX; 16];
    assert_eq!(transfers(&code, &mut row), Some(8));
    let mut expected = direct((HEAD.len() + prefix.len()) as u32, 0);
    expected[0][0] = HEAD.len() as u32;
    assert_eq!(row, expected.as_flattened());
    for end in 0..code.len() {
        assert_eq!(transfers(&code[..end], &mut row), None, "end {end}");
    }
}

#[test]
fn linked_register_and_direct_sites_preserve_body_order_and_zero_unused_pairs() {
    let mut second = DIRECT.concat();
    second[34] = 2; // $X is one label closer
    second.truncate(second.len() - 2);
    second.extend_from_slice(&[0x41, 0, 0x21, 63, 0x0c, 1]); // LR is not a forward edge
    for linked in [BCTRL, BCLRL] {
        let first = linked.concat();
        let code = [
            HEAD,
            &first,
            &[0x0b],
            &second,
            &[0x0b],
            FLUSH,
            CHECK,
            FLUSH,
            BUDGET,
        ]
        .concat();
        let mut rows = [u32::MAX; 33];
        assert_eq!(transfers(&code, &mut rows[..31]), None);
        assert_eq!(rows, [u32::MAX; 33]);
        assert_eq!(transfers(&code, &mut rows), Some(16));
        let start = HEAD.len() as u32;
        let end = start + first.len() as u32;
        assert_eq!(&rows[..5], &[start, 4, end - 15, 2, end - 2]);
        assert_eq!(&rows[5..16], &[0; 11]);
        let mut expected = direct(end + 1, end + 1 + 226);
        expected[0][1] = 8;
        assert_eq!(&rows[16..32], expected.as_flattened());
        assert_eq!(rows[32], u32::MAX);
    }
}

#[test]
fn omit_conditional_links_returns_and_unrecognized_register_exits() {
    let mut linked = BCTRL;
    linked[0] = &[0x41, 0, 0x41, 1, 0x46];
    let mut row = [0; 16];
    for body in [linked.concat(), BLR.concat()] {
        let code = [HEAD, &body, SECOND, FLUSH, CHECK, FLUSH, BUDGET].concat();
        assert!(calls(&code, &mut row).is_some());
        assert_eq!(transfers(&code, &mut row), None);
    }
    let body = BCTRL.concat();
    let mut code = [HEAD, &body, SECOND, FLUSH, CHECK, FLUSH, BUDGET].concat();
    assert_eq!(transfers(&code, &mut row), Some(8));
    // Target SPR, link PC, signed comparison, budget label, local
    // continuation, returning flag, and final loop depth.
    for relative in [10, 21, 48, 50, 57, 59, 63] {
        let at = HEAD.len() + relative;
        code[at] ^= 1;
        assert_eq!(transfers(&code, &mut row), None, "byte {at}");
        code[at] ^= 1;
    }
}

#[test]
fn count_invocation_and_disjoint_outcomes_at_exact_instruction_boundaries() {
    let body = DIRECT.concat();
    let code = [HEAD, &body, SECOND, FLUSH, CHECK, FLUSH, BUDGET].concat();
    let mut pairs = [0; 18];
    assert_eq!(calls(&code, &mut pairs), Some(9));
    let miss = HEAD.len() + body.len() + SECOND.len();
    let check = miss + FLUSH.len();
    let mut previous = 0;
    for (pair, (bin, opcode)) in pairs.chunks_exact(2).zip([
        (0, 0x20),
        (1, 2),
        (5, 0x12),
        (6, 0x10),
        (7, 0x20),
        (8, 0x41),
        (9, 0x41),
        (3, 0x20),
        (4, 0x41),
    ]) {
        let at = pair[0] as usize;
        assert!(at > previous);
        assert_eq!((pair[1], code[at]), (bin, opcode));
        previous = at;
    }
    assert_eq!(pairs[14] as usize, miss);
    assert_eq!(pairs[16] as usize, check + 13);
    assert_eq!(calls(&code, &mut pairs[..17]), None);
    for end in 0..code.len() {
        assert_eq!(calls(&code[..end], &mut pairs), None, "end {end}");
    }
}

#[test]
fn gated_resume_counts_redispatch_only_after_the_direct_branch() {
    let labels = Dispatch::parse(&[HEAD, END].concat()).unwrap().labels_end();
    let frame = labels - 10; // $X, $L, $D and two body labels
    let fp = &[
        0x20, 0, 0x28, 2, 16, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
    ][..];
    let guard = &[
        0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2, 1, 0,
        1, 0x0b,
    ][..];
    let head = [
        &HEAD[..frame],
        fp,
        &HEAD[frame..labels],
        guard,
        FLUSH,
        &[0x41, 1, 0x0f, 0x0b, 0x0b],
        &HEAD[labels..],
    ]
    .concat();
    let mut body = DIRECT.concat();
    body.truncate(body.len() - 2);
    body.extend_from_slice(&[0x20, 64, 0x45, 0x0d, 0, 0x41, 0, 0x21, 63, 0x0c, 2]);
    let mut code = [&head[..], &body, SECOND, FLUSH, CHECK, FLUSH, BUDGET].concat();
    let mut pairs = [0; 22];
    assert_eq!(calls(&code, &mut pairs), Some(11));
    assert_eq!(
        &pairs[4..6],
        &[(head.len() - (HEAD.len() - labels) - 3) as u32, 2]
    );
    let redispatch = head.len() + body.len() - 6;
    assert_eq!(&pairs[16..18], &[redispatch as u32, 10]);
    let mut row = [0; 16];
    assert_eq!(transfers(&code, &mut row), Some(8));
    assert_eq!(
        row,
        direct(head.len() as u32, redispatch as u32).as_flattened()
    );
    code[redispatch - 1] = 1; // branch to $D instead of the continuation
    assert_eq!(calls(&code, &mut pairs), None);
    assert_eq!(transfers(&code, &mut row), None);
}

#[test]
fn reject_unbalanced_call_or_changed_return_protocol() {
    let body = DIRECT.concat();
    let mut code = [HEAD, &body, SECOND, FLUSH, CHECK, FLUSH, BUDGET].concat();
    let mut pairs = [0; 18];
    assert_eq!(calls(&code, &mut pairs), Some(9));
    let check = pairs[14] as usize + FLUSH.len();
    for (at, value) in [
        (pairs[6] as usize + 1, 0x81), // altered call placeholder
        (pairs[8] as usize - 4, 2),    // non-return test
        (pairs[10] as usize + 1, 0),   // mismatch status
        (pairs[12] as usize + 1, 4),   // resumed PC differs from LR
        (check + 1, 62),               // wrong returning local
        (check + 6, 100),              // different depth field
        (check + 9, 0x46),             // depth == 0
        (check + 14, 2),               // helper stop instead of nested return
        (code.len() - 2, 3),           // budget exhaustion cannot be a guest return
    ] {
        let saved = code[at];
        code[at] = value;
        assert_eq!(calls(&code, &mut pairs), None, "byte {at}");
        assert_eq!(transfers(&code, &mut pairs), None, "byte {at}");
        code[at] = saved;
    }
}

#[test]
fn accept_real_bclr_and_reject_stale_return_flags() {
    let body = BLR.concat();
    let mut pairs = [0; 8];
    let code = [HEAD, &body, SECOND, FLUSH, CHECK, FLUSH, BUDGET].concat();
    assert_eq!(calls(&code, &mut pairs), Some(4));
    assert_eq!([pairs[1], pairs[3], pairs[5], pairs[7]], [0, 1, 3, 4]);
    for prefix in [
        &[0x0c, 2][..],             // stale flag on direct loop entry
        &[0x41, 0, 0x0d, 1],        // body branch to $D
        &[2, 0x40, 0x0c, 3, 0x0b],  // nested branch to $L
        &[0x41, 1, 0x21, 63],       // early assignment
        &[0x41, 0, 0x22, 63, 0x1a], // hidden tee
        &[0x41, 1, 0x21, 0xbf, 0],  // padded local index
    ] {
        let code = [HEAD, prefix, &body, SECOND, FLUSH, CHECK, FLUSH, BUDGET].concat();
        assert_eq!(calls(&code, &mut pairs), None);
    }
}
