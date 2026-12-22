// SPDX-License-Identifier: GPL-2.0-or-later
//! Publication, reuse and capacity checks for an offline compilation.

use compiler_jobs::{CompileError, Instrumentation, Request};
use dolphin_web_compiler::CapacityError;
use powerpc_ir::DecodeError;

const PROGRAM: [u8; 16] = [
    0x38, 0x63, 0x80, 0x00, // addi r3,r3,-32768
    0x41, 0x80, 0x00, 0x0c, // branch on CR bit 0
    0x38, 0x63, 0x7f, 0xff, // addi r3,r3,32767
    0x4b, 0xff, 0xff, 0xf0, // branch to entry - 4
];

fn request() -> Request<'static> {
    Request {
        entry: 0x8000_1000,
        code: &PROGRAM,
        optimize: true,
        instrumentation: Instrumentation::RegisterTraffic,
    }
}

#[test]
fn truncated_or_extra_words_cannot_reuse_a_prior_result() {
    let mut storage = [0; Request::WORKSPACE_BYTES];
    let mut job = request();
    let first = job.compile(&mut storage).unwrap().to_vec();
    assert!(first.starts_with(b"\0asm"));
    let bytes = [0xff; 17];
    for len in 0..=bytes.len() {
        if len == PROGRAM.len() {
            continue;
        }
        job.code = &bytes[..len];
        assert_eq!(job.compile(&mut storage), Err(CompileError::Length));
    }
    job.code = &[0; 16];
    assert_eq!(
        job.compile(&mut storage),
        Err(CompileError::Decode(DecodeError::UnsupportedInstruction))
    );
    assert_eq!(request().compile(&mut storage).unwrap(), first);
}

#[test]
fn no_partial_output_at_any_storage_boundary() {
    check_boundaries(request());
}

#[test]
fn longest_guarded_load_fits_even_with_counters_and_delayed_stores() {
    // Expensive combination: high registers, long signed immediates,
    // branch on clear, and three exits requiring r31 before a load into
    // r31. A distinct base means B must also load r29 on both entries.
    let words = [
        0x3bfe_8000_u32, // addi r31,r30,-32768
        0x4080_8000,     // branch on CR bit 0 clear
        0x83fd_7fff,     // lwz r31,32767(r29)
        0x4bff_fff0,     // branch to entry - 4
    ];
    let code = words.map(u32::to_be_bytes);
    assert_eq!(Request::WORKSPACE_BYTES, 1152);
    check_boundaries(Request {
        code: code.as_flattened(),
        ..request()
    });
}

fn check_boundaries(job: Request<'_>) {
    let mut storage = [0; Request::WORKSPACE_BYTES];
    let expected = job.compile(&mut storage).unwrap().to_vec();
    let mut saw_short_output = false;
    for size in 0..=storage.len() {
        match job.compile(&mut storage[..size]) {
            Err(CompileError::Capacity(CapacityError::Workspace)) => assert!(!saw_short_output),
            Err(CompileError::Capacity(CapacityError::Output)) => saw_short_output = true,
            Err(e) => panic!("unexpected rejection at {size} bytes: {e}"),
            Ok(bytes) => {
                assert!(saw_short_output);
                assert_eq!(bytes, expected);
                return;
            }
        }
    }
    panic!("fixture must fit the adapter's storage");
}
