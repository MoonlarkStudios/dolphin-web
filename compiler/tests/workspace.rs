// SPDX-License-Identifier: GPL-2.0-or-later
//! Ownership and capacity checks for the compiler job prototype.
use dolphin_web_compiler::{CapacityError, Job};

#[test]
fn exact_fit_owns_an_independent_snapshot() -> Result<(), CapacityError> {
    let mut memory = [0xaa; 10];
    let mut input = [0, 97];
    let mut job = Job::start(&mut memory, &input, 4, 4)?;
    input.fill(9);
    let mut pass = job.parts();
    assert_eq!(pass.scratch, [0; 4]);
    pass.scratch[..2].copy_from_slice(b"sm");
    pass.output.emit(pass.snapshot)?;
    pass.output.emit(&pass.scratch[..2])?;
    assert_eq!(job.finish()?, b"\0asm");
    Ok(())
}

#[test]
fn later_passes_reuse_scratch_and_append_to_the_same_output() -> Result<(), CapacityError> {
    let mut memory = [0; 8];
    let mut job = Job::start(&mut memory, b"ab", 2, 4)?;
    let mut first = job.parts();
    first.scratch.copy_from_slice(b"cd");
    first.output.emit(first.snapshot)?;

    let mut second = job.parts();
    assert_eq!(second.snapshot, b"ab");
    second.output.emit(second.scratch)?;
    assert_eq!(job.finish()?, b"abcd");
    Ok(())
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
fn failed_emission_cannot_publish_a_prefix_or_retry() -> Result<(), CapacityError> {
    let mut memory = [0; 6];
    let mut job = Job::start(&mut memory, &[1], 1, 3)?;
    let mut output = job.parts().output;
    output.emit(&[42, 43])?;
    assert_eq!(output.emit(&[44, 45]), Err(CapacityError::Output));
    assert_eq!(job.parts().output.emit(&[44]), Err(CapacityError::Output));
    assert_eq!(job.finish(), Err(CapacityError::Output));
    assert_eq!(&memory[4..], [0, 0]);
    Ok(())
}

#[test]
fn cancellation_and_reuse_do_not_expose_the_previous_job() -> Result<(), CapacityError> {
    let mut memory = [0; 16];
    {
        let mut old = Job::start(&mut memory, &[1, 2], 6, 8)?;
        let mut pass = old.parts();
        pass.scratch.fill(9);
        pass.output.emit(&[7; 8])?;
    }
    let mut job = Job::start(&mut memory, &[3], 9, 6)?;
    let mut pass = job.parts();
    assert_eq!(pass.scratch, [0; 9]);
    pass.output.emit(&[5])?;
    assert_eq!(job.finish()?, [5]);
    Ok(())
}

#[test]
fn empty_output_accepts_only_empty_writes() -> Result<(), CapacityError> {
    let mut job = Job::start(&mut [], &[], 0, 0)?;
    let mut output = job.parts().output;
    output.emit(&[])?;
    assert_eq!(output.emit(&[1]), Err(CapacityError::Output));
    assert_eq!(job.finish(), Err(CapacityError::Output));
    Ok(())
}
