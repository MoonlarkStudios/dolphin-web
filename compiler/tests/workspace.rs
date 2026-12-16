// SPDX-License-Identifier: GPL-2.0-or-later
use dolphin_web_compiler::{CapacityError, Job};

#[test]
fn exact_fit_owns_an_independent_snapshot() {
    let mut memory = [0xaa; 10];
    let mut input = [0, 97];
    let mut job = Job::start(&mut memory, &input, 4, 4).unwrap();
    input.fill(9);
    let (snapshot, scratch, mut output) = job.parts();
    assert_eq!(scratch, [0; 4]);
    scratch[..2].copy_from_slice(b"sm");
    output.emit(snapshot).unwrap();
    output.emit(&scratch[..2]).unwrap();
    assert_eq!(job.finish().unwrap(), b"\0asm");
}

#[test]
fn impossible_layouts_leave_the_workspace_untouched() {
    for (input, scratch, output) in [
        (9, 0, 0),
        (1, 8, 0),
        (1, 4, 4),
        (1, usize::MAX, 1),
        (1, 1, usize::MAX),
    ] {
        let mut memory = [0xaa; 8];
        assert!(matches!(
            Job::start(&mut memory, &[1; 9][..input], scratch, output),
            Err(CapacityError::Workspace)
        ));
        assert_eq!(memory, [0xaa; 8]);
    }
}

#[test]
fn failed_emission_cannot_publish_a_prefix_or_retry() {
    let mut memory = [0; 6];
    let mut job = Job::start(&mut memory, &[1], 1, 3).unwrap();
    let (_, _, mut output) = job.parts();
    output.emit(&[42, 43]).unwrap();
    assert_eq!(output.emit(&[44, 45]), Err(CapacityError::Output));
    assert_eq!(job.parts().2.emit(&[44]), Err(CapacityError::Output));
    assert_eq!(job.finish(), Err(CapacityError::Output));
    assert_eq!(&memory[4..], [0, 0]);
}

#[test]
fn cancellation_and_reuse_do_not_expose_the_previous_job() {
    let mut memory = [0; 16];
    {
        let mut old = Job::start(&mut memory, &[1, 2], 6, 8).unwrap();
        let (_, scratch, mut output) = old.parts();
        scratch.fill(9);
        output.emit(&[7; 8]).unwrap();
    }
    let mut job = Job::start(&mut memory, &[3], 9, 6).unwrap();
    let (_, scratch, mut output) = job.parts();
    assert_eq!(scratch, [0; 9]);
    output.emit(&[5]).unwrap();
    assert_eq!(job.finish().unwrap(), [5]);
}

#[test]
fn empty_output_accepts_only_empty_writes() {
    let mut job = Job::start(&mut [], &[], 0, 0).unwrap();
    let (_, _, mut output) = job.parts();
    output.emit(&[]).unwrap();
    assert_eq!(output.emit(&[1]), Err(CapacityError::Output));
    assert_eq!(job.finish(), Err(CapacityError::Output));
}
