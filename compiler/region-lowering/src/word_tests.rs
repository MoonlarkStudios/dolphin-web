// SPDX-License-Identifier: GPL-2.0-or-later
use super::lower_word;
use crate::decode::instructions;

// Two dispatch entries at 4 and 8.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2,
    0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2, 0, 1, 2, 0x0b,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const VIEW: &[u8] = &[
    0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73, 0x41, 0xff, 0xff, 0xff, 0xff, 0x7b, 0x71,
    0x22, 3, 0x41, 0xfc, 0xff, 0xff, 0x0b, 0x4d,
];
const HEAP: &[u8] = &[0x41, 0x80, 0x80, 0x80, 0x90, 0, 0x20, 3, 0x6a];
const SWAP: &[u8] = &[
    0x20, 2, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 2, 0x41, 8, 0x78, 0x41, 0x80,
    0xfe, 0x83, 0x78, 0x71, 0x72,
];
const CALL: &[u8] = &[
    0x20, 0, 0x20, 58, 0x36, 2, 0xf0, 5, 0x10, 0x80, 0x80, 0x80, 0x80, 0, 0x20, 0, 0x28, 2, 0xf0,
    5, 0x21, 58, 0x0b,
];
const LOAD: &[u8] = &[0x28, 0, 0, 0x21, 2];
const READ: &[u8] = &[0x20, 9, 0x41, 0x7c, 0x6a, 0x21, 1, 0x20, 0]; // lwz r0,-4(r1)
const WRITE: &[u8] = &[
    0x20, 9, 0x41, 0xff, 0xff, 1, 0x6a, 0x21, 1, 0x20, 9, 0x21, 2,
]; // stw r1,32767(r1)
const EA: &[u8] = &[0x20, 1, 0x1a];

#[test]
fn both_aliases_use_the_original_mask_and_only_helpers_rebuild_ea() {
    let read = [
        READ,
        VIEW,
        &[4, 0x7f],
        HEAP,
        LOAD,
        SWAP,
        &[5, 0x20, 0, 0x20, 1],
        CALL,
        &[0x21, 8, 0x1a],
    ]
    .concat();
    let store = [
        WRITE,
        VIEW,
        &[4, 0x40],
        SWAP,
        &[0x21, 2],
        HEAP,
        &[0x20, 2, 0x36, 0, 0, 5, 0x20, 0, 0x20, 1, 0x20, 2],
        CALL,
    ]
    .concat();
    let after = &[0x41, 0, 0x0d, 0][..];
    let code = [HEAD, &read, &store, after, END].concat();
    let guard = (HEAD.len() + READ.len() + VIEW.len()) as u32;
    let base = guard + 3;
    let middle = HEAD.len() + read.len();
    let helper = (middle - 3 - CALL.len() + 9) as u32;
    let check = (middle + WRITE.len() + VIEW.len()) as u32;
    let heap = check + 2 + SWAP.len() as u32 + 2 + 1;
    let write = (middle + store.len() - CALL.len() + 9) as u32;
    let tail = (middle + store.len() + 2) as u32;
    let mut sites = [
        27, guard, guard, base, base, helper, check, heap, write, write, tail,
    ];
    let mut out = [0; 400];
    let summary = lower_word(&code, &mut sites, &mut out).unwrap();
    assert_eq!((summary.probe_offset, summary.words), (HEAD.len(), 2));
    assert_eq!(summary.output_bytes, code.len() - 11);
    assert_eq!(
        sites,
        [
            27,
            guard - 9,
            guard - 9,
            base - 9,
            base - 9,
            helper - 6,
            check - 16,
            heap - 16,
            write - 11,
            write - 11,
            tail - 11,
        ]
    );
    let expected = [
        HEAD,
        &[0x20, 9, 0x41, 0xfc, 0xff, 0xff, 0xff, 7, 0x6a],
        &VIEW[9..],
        &[4, 0x7f],
        HEAP,
        LOAD,
        SWAP,
        &[5, 0x20, 0],
        &READ[..5],
        CALL,
        &[0x21, 8],
        &[0x20, 9, 0x41, 0xff, 0xff, 0x81, 0x80, 0x78, 0x6a],
        &WRITE[9..],
        &VIEW[9..],
        &[4, 0x40],
        SWAP,
        &[0x21, 2],
        HEAP,
        &[0x20, 2, 0x36, 0, 0, 5, 0x20, 0],
        &WRITE[..7],
        &[0x20, 2],
        CALL,
        after,
        END,
    ]
    .concat();
    assert_eq!(&out[..summary.output_bytes], expected);
}

#[test]
fn canonical_displacements_fold_modulo_i32_without_a_hint() {
    for (bytes, displacement) in [
        (&[0x80, 0x80, 0x7e][..], -32768i32),
        (&[0xbf, 0x7f], -65),
        (&[0x40], -64),
        (&[0], 0),
        (&[63], 63),
        (&[0xc0, 0], 64),
        (&[0xff, 0xff, 1], 32767),
    ] {
        let address = [&READ[..3], bytes, &READ[4..]].concat();
        let code = [
            HEAD,
            &address,
            VIEW,
            &[4, 0x7f],
            HEAP,
            LOAD,
            SWAP,
            &[5, 0x20, 0, 0x20, 1],
            CALL,
            &[0x21, 8, 0x1a],
            END,
        ]
        .concat();
        let heap = (HEAD.len() + address.len() + VIEW.len() + 3) as u32;
        let helper = (code.len() - END.len() - 3 - CALL.len() + 9) as u32;
        let mut sites = [heap, helper];
        let mut out = [0; 256];
        let result = lower_word(&code, &mut sites, &mut out[..code.len() - 7]).unwrap();
        assert_eq!(result.output_bytes, code.len() - 7);
        let ops = instructions(&out[..result.output_bytes]).unwrap();
        let mut adds = ops.map(Result::unwrap).filter(|op| op.opcode == 0x41);
        assert_eq!(
            adds.find(|op| op.start == HEAD.len() + 2).unwrap().argument,
            (displacement ^ i32::MIN) as u32
        );
        assert!(adds.any(|op| op.start > sites[0] as usize && op.argument == displacement as u32));
        assert_eq!(sites, [heap - 8 - bytes.len() as u32, helper - 6]);
    }
}

#[test]
fn keep_a_live_address_and_rewrite_a_later_independent_access() {
    let load = [
        READ,
        VIEW,
        &[4, 0x7f],
        HEAP,
        LOAD,
        SWAP,
        &[5, 0x20, 0, 0x20, 1],
        CALL,
        &[0x21, 8, 0x1a],
    ]
    .concat();
    let nested = [0x20, 8, 4, 0x40, 0x20, 1, 0x1a, 0x0b];
    for use_after in [EA, &nested] {
        let code = [HEAD, &load, use_after, &load, END].concat();
        let heap = (HEAD.len() + READ.len() + VIEW.len() + 3) as u32;
        let helper = (HEAD.len() + load.len() - 3 - CALL.len() + 9) as u32;
        let stride = (load.len() + use_after.len()) as u32;
        let mut sites = [heap, helper, heap + stride, helper + stride];
        let mut out = [0; 400];
        let summary = lower_word(&code, &mut sites, &mut out).unwrap();
        assert_eq!(summary.words, 1);
        assert_eq!(summary.probe_offset, HEAD.len() + stride as usize);
        assert_eq!(&out[..summary.probe_offset], &code[..summary.probe_offset]);
        assert_eq!(
            sites,
            [heap, helper, heap + stride - 9, helper + stride - 6]
        );
    }
}

#[test]
fn refuse_unproven_addresses_or_bad_sites_without_changing_offsets() {
    let load = [
        READ,
        VIEW,
        &[4, 0x7f],
        HEAP,
        LOAD,
        SWAP,
        &[5, 0x20, 0, 0x20, 1],
        CALL,
        &[0x21, 8, 0x1a],
    ]
    .concat();
    let code = [HEAD, &load, END].concat();
    let guard = (HEAD.len() + READ.len() + VIEW.len()) as u32;
    let heap = guard + 3;
    let helper = (HEAD.len() + load.len() - 3 - CALL.len() + 9) as u32;
    let mut out = [0; 256];
    for bad in [
        [27, guard, helper],
        [27, guard, heap],
        [heap, helper, guard],
        [guard + 1, heap, helper],
        [heap, helper - 1, helper],
        [heap, helper, code.len() as u32],
        [HEAD.len() as u32 + 3, heap, helper],
    ] {
        let mut sites = bad;
        assert!(lower_word(&code, &mut sites, &mut out).is_none());
        assert_eq!(sites, bad);
    }
    let mut sites = [heap, helper];
    for bad in [
        [HEAD, &load, EA, END].concat(),
        [HEAD, &load, &[0x0b], EA, &END[1..]].concat(),
        [HEAD, &load, &[0xff], END].concat(),
        [HEAD, &load, &END[..5]].concat(),
    ] {
        assert!(lower_word(&bad, &mut sites, &mut out).is_none());
    }
    assert!(lower_word(&code, &mut sites, &mut out[..code.len() - 8]).is_none());
    assert_eq!(sites, [heap, helper]);
}
