// SPDX-License-Identifier: GPL-2.0-or-later
use powerpc_ir::LoadGroup;

use crate::AnalysisRequest;
use crate::analysis::{source_hash, tests::HASH_CALLS};

struct Fixture {
    job: AnalysisRequest,
    packet: [u32; 126],
    rows: [u32; 32],
    source: [u32; 9],
}

fn fixture() -> Fixture {
    // Four loads (including r0 and a repeated r4), then an independent
    // entry with two loads before an unchanged floating-point suffix.
    let source = [
        0x8003_fffc,
        0x8083_0000,
        0x8083_0004,
        0x83e3_0008,
        0x4800_0004,
        0x80a3_fff0,
        0x80c3_0000,
        0xc023_0000,
        0x4800_0004,
    ];
    let job = AnalysisRequest {
        entry: 0x1000,
        version: 0x72c0_0025,
        mask: 0x4827_0000,
        layout: 0x225b_3795,
        hash: source_hash(&source),
        optimize: true,
    };
    let mut packet = [0; 126];
    packet[..8].copy_from_slice(&[
        0x3141_4e41,
        126,
        job.entry,
        job.mask,
        job.layout,
        job.hash as u32,
        (job.hash >> 32) as u32,
        2,
    ]);
    let mut at = 8;
    for (range, guard) in [(0..5, 0), (5..9, 8)] {
        let start = job.entry + range.start as u32 * 4;
        let count = range.len() as u32;
        packet[at..at + 5].copy_from_slice(&[start, start + 4 * count, count, guard, count]);
        at += 5;
        for (i, &word) in source[range].iter().enumerate() {
            let pc = start + 4 * i as u32;
            let raw = &mut packet[at..at + 12];
            raw[..3].copy_from_slice(&[pc, word, 1]);
            match word >> 26 {
                18 => raw[3..5].copy_from_slice(&[0x942, pc + 4]),
                32 => raw[3..7].copy_from_slice(&[0x944, u32::MAX, 8, 1 << ((word >> 21) & 31)]),
                48 => {
                    raw[3..6].copy_from_slice(&[0xd44, u32::MAX, 8]);
                    raw[10] = 2;
                }
                _ => unreachable!(),
            }
            at += 12;
        }
    }
    let rows = [
        0x1000, 50, 500, 4, source[0], source[1], source[2], source[3], 70, 125, 175, 230, 270,
        325, 380, 440, 0x1014, 650, 900, 2, source[5], source[6], 0, 0, 670, 725, 775, 830, 0, 0,
        0, 0,
    ];
    Fixture {
        job,
        packet,
        rows,
        source,
    }
}

fn field(bytes: &[u8], index: usize) -> usize {
    let at = index * 4;
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize
}

impl Fixture {
    fn replace_first_block_word(&mut self, i: usize, word: u32) {
        self.source[i] = word;
        self.packet[13 + i * 12 + 1] = word;
        self.job.hash = source_hash(&self.source);
        self.packet[5] = self.job.hash as u32;
        self.packet[6] = (self.job.hash >> 32) as u32;
    }

    fn emit(&self, bytes: &mut [u8]) -> Option<usize> {
        self.job
            .compile_expression_loads(&self.packet, &self.rows, &self.source, bytes)
    }

    fn check(&self, indices: &[usize]) {
        let mut bytes = [0; 1024];
        let before = HASH_CALLS.get();
        let total = self.emit(&mut bytes).unwrap();
        assert_eq!(HASH_CALLS.get() - before, 1);
        assert_eq!(&bytes[..4], b"EXL1");
        assert_eq!(field(&bytes, 1), total);
        assert_eq!(field(&bytes, 2), indices.len());
        assert_eq!(field(&bytes, 3), 0);
        let mut offset = 16 * (1 + indices.len());
        for (i, &index) in indices.iter().enumerate() {
            let row = &self.rows[index * 16..];
            let group = LoadGroup::decode(&row[4..4 + row[3] as usize]).unwrap();
            let mut expected = [0; 512];
            let (length, hot) = wasm_emitter::emit_load_group(&group, &mut expected).unwrap();
            assert_eq!(field(&bytes, 4 * i + 4), index);
            assert_eq!(field(&bytes, 4 * i + 5), offset);
            assert_eq!(field(&bytes, 4 * i + 6), length);
            assert_eq!(field(&bytes, 4 * i + 7), hot);
            assert_eq!(&bytes[offset..offset + length], &expected[..length]);
            offset += length;
        }
        assert_eq!(offset, total);
        assert_eq!(self.emit(&mut bytes[..total]), Some(total));
        assert!(self.emit(&mut bytes[..total - 1]).is_none());
    }
}

const LAST: usize = 13 + 4 * 12;

fn returning() -> Fixture {
    let mut case = fixture();
    case.replace_first_block_word(4, 0x4e80_0020);
    case.packet[11] = 4;
    case.packet[LAST + 4] = u32::MAX;
    case.packet[LAST + 11] = 1;
    case
}

#[test]
fn emits_only_the_load_prefix_before_an_unchanged_return() {
    let mut case = returning();
    case.check(&[0, 1]);

    // Three loads, an untouched addi and blr. Shortening the selected
    // interval does not change the five-cycle block charge.
    case.rows[3] = 3;
    case.rows[7] = 0;
    case.rows[14..16].fill(0);
    case.replace_first_block_word(3, 0x3863_0001);
    let add = LAST - 12;
    case.packet[add + 3..add + 7].copy_from_slice(&[0x940, u32::MAX, 8, 8]);
    case.check(&[0, 1]);
    case.packet[add + 3] = 0x942; // an earlier terminator
    case.check(&[1]);
    case.packet[add + 3] = 0xd40; // FPU use
    case.check(&[1]);
    case.packet[11] |= 8;
    case.check(&[1]);
}

#[test]
fn rejects_mismatched_return_guard_or_terminal_instruction() {
    for guards in [0, 1, 2, 5, 6, 8, 12, 20, 36, 68] {
        let mut case = returning();
        case.packet[11] = guards;
        case.check(&[1]);
    }
    // Keep the source hash and packet words in sync so only the
    // terminal proof can reject a conditional, linked or different exit.
    for word in [0x4d82_0020, 0x4e80_0021, 0x4e80_0420, 0x4800_0004] {
        let mut case = returning();
        case.replace_first_block_word(4, word);
        case.check(&[1]);
    }
}

#[test]
fn rejects_corrupt_return_metadata_even_with_a_balanced_cycle_total() {
    for (field, bad) in [
        (2, 2),
        (3, 0x940),
        (3, 0x946),
        (3, 0x942 | 1),
        (3, 0x142),
        (4, 0x1014),
        (5, 1),
        (6, 1),
        (9, 1),
        (10, 1),
        (11, 0),
        (11, 0x101),
    ] {
        let mut case = returning();
        case.packet[LAST + field] = bad;
        if field == 2 {
            case.packet[10] += 1;
        }
        case.check(&[1]);
    }
    for (field, bad) in [(9, 0x1010), (10, 4), (16, 0x946)] {
        let mut case = returning();
        case.packet[field] = bad;
        case.check(&[1]);
    }
}

#[test]
fn emits_each_proven_prefix_in_order_and_preserves_advisory_hints() {
    let mut case = fixture();
    case.check(&[0, 1]);
    case.packet[16] = 0x804;
    case.packet[20] = u32::MAX;
    case.packet[21] = u32::MAX;
    case.packet[24] = 0xffff_0000;
    case.rows[3] = 3;
    case.rows[7] = 0;
    case.rows[14..16].fill(0);
    case.check(&[0, 1]);
    case.rows[1..16].fill(0);
    case.check(&[1]);
    case.rows[17..].fill(0);
    assert!(case.emit(&mut [0; 1024]).is_none());
}

#[test]
fn rejects_invalid_selected_metadata_without_reusing_another_blocks_flags() {
    for (index, value) in [
        (9, 0x1010),
        (10, 4),
        (11, 8),
        (15, 2),
        (16, 0x945),
        (16, 0x940),
        (16, 0x144),
        (16, 0x946),
        (17, 0x1000),
        (18, 0),
        (19, 8),
        (22, 1),
        (23, 1),
        (24, 1),
    ] {
        let mut case = fixture();
        case.packet[index] = value;
        case.check(&[1]);
    }
    for guard in [0, 1, 2, 4, 16, 32, 64] {
        let mut case = fixture();
        case.packet[76] = guard;
        case.check(&[0]);
    }
}

#[test]
fn rejects_malformed_rows_and_stale_source_before_publication() {
    for (index, value) in [
        (0, 0x1014),
        (1, 0),
        (2, 443),
        (3, 1),
        (3, 5),
        (5, 0),
        (8, 50),
        (9, 74),
        (10, 128),
        (15, u32::MAX),
        (16, 0x1000),
        (17, 490),
        (18, 262_144),
        (22, 4),
        (28, 5),
    ] {
        let mut case = fixture();
        case.rows[index] = value;
        assert!(case.emit(&mut [0; 1024]).is_none(), "row word {index}");
    }
    let mut case = fixture();
    let mut bytes = [0; 1024];
    assert!(
        case.job
            .compile_expression_loads(&case.packet, &case.rows[..31], &case.source, &mut bytes)
            .is_none()
    );
    case.rows[17..].fill(0);
    case.source[8] ^= 4;
    assert!(case.emit(&mut bytes).is_none());
}

#[test]
fn matched_words_still_need_a_nonupdating_load_and_stable_base() {
    for word in [0x8080_0000, 0x8063_0000, 0x8085_0000, 0x8483_0000] {
        let mut case = fixture();
        case.replace_first_block_word(1, word);
        case.rows[5] = word;
        case.check(&[1]);
    }
}
