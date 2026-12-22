// SPDX-License-Identifier: GPL-2.0-or-later
use super::{CallOp, CallRegion};

const SPLIT: usize = 7;
const WORDS: [u32; 17] = [
    0x9421_ffe0, // stwu r1,-32(r1)
    0x7c08_02a6, // mflr r0
    0x9001_0024, // stw r0,36(r1)
    0x8183_0000, // lwz r12,0(r3)
    0x7ce3_4378, // or r3,r7,r8
    0x7d89_03a6, // mtctr r12
    0x4e80_0421, // bctrl
    0x8001_0024, // lwz r0,36(r1)
    0x7c08_03a6, // mtlr r0
    0x3821_0020, // addi r1,r1,32
    0x4e80_0020, // blr
    0x80a3_0000, // lwz r5,0(r3)
    0x80c4_0000, // lwz r6,0(r4)
    0x7c05_3040, // cmplw r5,r6
    0x4d82_0020, // beqlr
    0x38e7_0001, // addi r7,r7,1
    0x4e80_0020, // blr
];

#[test]
fn decodes_store_before_update_and_both_restore_orders() {
    let path = CallRegion::decode(&WORDS, SPLIT).unwrap();
    let [
        CallOp::Store {
            source,
            base: Some(base),
            displacement: -32,
            update: true,
        },
        CallOp::ReadLink(saved),
        CallOp::Store {
            source: value,
            base: store_base,
            displacement: 36,
            update: false,
        },
        CallOp::Load(target),
        CallOp::Or {
            operands,
            destination,
        },
        CallOp::WriteCount(count),
    ] = path.prefix()
    else {
        panic!("unexpected call prefix")
    };
    assert_eq!(*source, *base);
    assert_eq!(source.index(), 1);
    assert_eq!(*saved, *value);
    assert_eq!(saved.index(), 0);
    assert_eq!(*store_base, Some(*base));
    assert_eq!(*count, target.destination);
    assert_eq!(count.index(), 12);
    assert_eq!(operands.map(|reg| reg.index()), [7, 8]);
    assert_eq!(destination.index(), 3);
    let mut restore = path.continuation();
    assert_eq!(restore.load.source, Some(*base));
    assert_eq!(restore.link, *saved);
    assert!(!restore.add_first);
    let mut swapped = WORDS;
    swapped.swap(8, 9);
    restore.add_first = true;
    assert_eq!(
        CallRegion::decode(&swapped, SPLIT).unwrap().continuation(),
        restore
    );
}

#[test]
fn refuses_dependent_restore_address_and_unmodeled_side_effects() {
    for (index, replacement) in [
        (0, 0x9420_ffe0),          // invalid stwu with RA=0
        (1, WORDS[2]),             // third store
        (1, WORDS[5]),             // second mtctr
        (1, WORDS[1] ^ 1),         // mflr Rc
        (3, WORDS[3] ^ (1 << 26)), // lwzu
        (4, WORDS[4] ^ 1),         // or.
        (5, WORDS[8]),             // mtlr in prefix
        (6, WORDS[6] ^ 1),         // bctr
        (7, 0x8005_0004),          // first leaf load writes r5
        (7, 0x8006_0004),          // second leaf load writes r6
        (7, 0x8007_0004),          // conditional add writes r7
        (8, WORDS[5]),             // mtctr in continuation
        (9, WORDS[7]),             // second continuation load
        (10, WORDS[10] ^ 1),       // blrl
        (14, WORDS[14] ^ 1),       // leaf updates LR
    ] {
        let mut words = WORDS;
        words[index] = replacement;
        assert_eq!(CallRegion::decode(&words, SPLIT), None);
    }
}

#[test]
fn checks_packet_and_prefix_limits() {
    for split in [0, 1, SPLIT - 1, SPLIT + 1, usize::MAX] {
        assert_eq!(CallRegion::decode(&WORDS, split), None);
    }
    assert_eq!(CallRegion::decode(&WORDS[1..], SPLIT), None);
    assert_eq!(
        CallRegion::decode(&WORDS[5..], 2).unwrap().prefix().len(),
        1
    );
    let mut words = [WORDS[4]; CallRegion::MAX_WORDS + 1];
    let start = words.len() - WORDS.len();
    words[start..].copy_from_slice(&WORDS);
    assert_eq!(CallRegion::decode(&words, start + SPLIT), None);
    assert!(CallRegion::decode(&words[1..], start + SPLIT - 1).is_some());
}

#[test]
fn checked_restore_tracks_address_versions_and_update_semantics() {
    let proof = |words: &[u32]| {
        CallRegion::decode(words, SPLIT)
            .unwrap()
            .checked_restore()
            .map(|p| (p.store, p.span))
    };
    assert_eq!(proof(&WORDS), Some((1, 36)));

    // A new base before the final store prevents sharing the two guards,
    // but the restore still refers to that last store.
    let mut changed = WORDS;
    changed[1] = 0x7c28_02a6; // mflr r1
    assert_eq!(proof(&changed), Some((1, 0)));

    let mut one = WORDS;
    one[2] = WORDS[1]; // only the initial stwu remains
    assert_eq!(proof(&one), None);
    one[SPLIT] = 0x8001_0000; // displacement zero from the updated base
    assert_eq!(proof(&one), Some((0, 0)));

    for displacement in [0_u16, 2, 0xfffc] {
        let mut separate = WORDS;
        separate[2] = 0x9001_0000 | u32::from(displacement);
        separate[SPLIT] = 0x8001_0000 | u32::from(displacement);
        assert_eq!(proof(&separate), Some((1, 0)));
    }
}

#[test]
fn checked_restore_refuses_changed_addresses_without_rejecting_the_region() {
    for (i, word) in [
        (2, 0x9002_0024),     // last store uses a different base
        (3, 0x8023_0000),     // lwz r1,0(r3)
        (3, 0x7c28_02a6),     // mflr r1
        (4, 0x7ce1_4378),     // or r1,r7,r8
        (SPLIT, 0x8001_0020), // different displacement
        (SPLIT, 0x8000_0024), // literal zero base
    ] {
        let mut words = WORDS;
        words[i] = word;
        let path = CallRegion::decode(&words, SPLIT).unwrap();
        assert_eq!(path.checked_restore(), None);
    }
}
