// SPDX-License-Identifier: GPL-2.0-or-later
use super::fixture;
use crate::{AnalysisRequest, ExpressionSlot, FragmentRequest};

#[test]
fn validates_header_lengths_and_both_block_contracts() {
    let (job, packet) = fixture();
    let mut out = [0; FragmentRequest::MAX_BYTES];
    assert!(job.compile(&packet, &mut out).is_some());
    for end in 0..packet.len() {
        assert!(job.compile(&packet[..end], &mut out).is_none());
    }
    let mut extra = [0; AnalysisRequest::WORDS + 1];
    extra[..packet.len()].copy_from_slice(&packet);
    assert!(job.compile(&extra, &mut out).is_none());
    for i in (0..13).chain(37..42) {
        let mut wrong = packet;
        wrong[i] ^= 1;
        assert!(job.compile(&wrong, &mut out).is_none(), "word {i}");
    }
    for op in [13, 25, 42, 54] {
        for field in [0, 1, 2, 3, 4, 9, 10] {
            let mut wrong = packet;
            wrong[op + field] ^= 1;
            assert!(
                job.compile(&wrong, &mut out).is_none(),
                "{op} field {field}"
            );
        }
    }
}

#[test]
fn expression_rechecks_the_source_and_the_original_wasm_suffix() {
    let (job, packet) = fixture();
    let slot = ExpressionSlot {
        index: 0,
        start: job.entry,
        cycles: 2,
        taken: job.entry + 20,
        fallthrough: Some(job.entry + 8),
    };
    let mut out = [0; 128];
    let length = job.compile_expression(&packet, slot, &mut out).unwrap();
    assert_eq!(&out[length - 2..length], &[0x21, 57]);
    assert!(
        job.compile_expression(&packet, slot, &mut out[..length - 1])
            .is_none()
    );
    for wrong in [
        ExpressionSlot { index: 1, ..slot },
        ExpressionSlot { index: 2, ..slot },
        ExpressionSlot {
            start: slot.start + 4,
            ..slot
        },
        ExpressionSlot { cycles: 1, ..slot },
        ExpressionSlot {
            taken: slot.taken + 4,
            ..slot
        },
        ExpressionSlot {
            fallthrough: None,
            ..slot
        },
        ExpressionSlot {
            fallthrough: Some(slot.taken),
            ..slot
        },
    ] {
        assert!(job.compile_expression(&packet, wrong, &mut out).is_none());
    }
    for i in [
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 24, 29, 36, 37, 41, 42, 43,
    ] {
        let mut wrong = packet;
        wrong[i] ^= 1;
        assert!(
            job.compile_expression(&wrong, slot, &mut out).is_none(),
            "word {i}"
        );
    }
    for end in 0..packet.len() {
        let mut wrong = packet;
        wrong[1] = end as u32;
        assert!(
            job.compile_expression(&wrong[..end], slot, &mut out)
                .is_none()
        );
    }
    let jump = ExpressionSlot {
        index: 1,
        start: job.entry + 8,
        cycles: 2,
        taken: job.entry + 28,
        fallthrough: None,
    };
    assert!(job.compile_expression(&packet, jump, &mut out).is_some());
}

#[test]
fn compare_requires_the_decoded_fields_but_ignores_liveness_hints() {
    let (mut job, mut packet) = fixture();
    packet[14] = 0x2b83_0001; // cmplwi cr7, r3, 1
    packet[24] = 1 << 15;
    packet[26] = 0x419e_0010; // beq cr7, +16
    packet[36] = 1 << 7;
    job.hash = crate::analysis::source_hash(&[packet[14], packet[26], packet[43], packet[55]]);
    packet[5] = job.hash as u32;
    packet[6] = (job.hash >> 32) as u32;
    let slot = ExpressionSlot {
        index: 0,
        start: job.entry,
        cycles: 2,
        taken: job.entry + 20,
        fallthrough: Some(job.entry + 8),
    };
    let mut original = [0; 256];
    let length = job
        .compile_expression(&packet, slot, &mut original)
        .unwrap();
    for i in [24, 36] {
        let mut wrong = packet;
        wrong[i] >>= 1;
        let mut out = [0; 256];
        assert!(job.compile_expression(&wrong, slot, &mut out).is_none());
        let mut hints = packet;
        hints[i] ^= 0xffff_0000;
        assert_eq!(job.compile_expression(&hints, slot, &mut out), Some(length));
        assert_eq!(out[..length], original[..length]);
    }
}

#[test]
fn refuses_unbound_or_unrecognized_jobs_even_with_matching_headers() {
    let (mut job, mut packet) = fixture();
    let mut out = [0; FragmentRequest::MAX_BYTES];
    for (version, mask, layout, hash) in [
        (37, job.mask, job.layout, job.hash),
        (0x7280_0025, job.mask, job.layout, job.hash),
        (job.version, job.mask, 0x9ad4_b883, job.hash),
        (job.version, job.mask, job.layout, 0),
    ] {
        job = AnalysisRequest {
            version,
            mask,
            layout,
            hash,
            ..fixture().0
        };
        packet[3..7].copy_from_slice(&[mask, layout, hash as u32, (hash >> 32) as u32]);
        assert!(job.compile(&packet, &mut out).is_none());
    }
}
