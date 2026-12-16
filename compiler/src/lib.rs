// SPDX-License-Identifier: GPL-2.0-or-later
//! Memory contract for an isolated PowerPC-to-Wasm compiler worker.
//! No guest memory, runtime handles or allocator enter this crate.
#![no_std]
#![forbid(unsafe_code)]

pub mod regions;

/// A single job borrows the worker's storage until its output is consumed.
/// Transport buffers and installed code require separate host limits.
///
/// Reusing the storage while a result is still borrowed is a compile error.
/// ```compile_fail,E0499
/// use dolphin_web_compiler::Job;
/// let mut storage = [0; 8];
/// let result = Job::start(&mut storage, &[1], 2, 4).unwrap().finish().unwrap();
/// let next = Job::start(&mut storage, &[2], 2, 4).unwrap();
/// assert!(result.is_empty());
/// ```
pub struct Job<'a> {
    input: &'a [u8],
    scratch: &'a mut [u8],
    output: &'a mut [u8],
    // None means a previous pass ran out of space.
    written: Option<usize>,
}

/// Bounded byte sink for one module.
pub struct Output<'a> {
    buffer: &'a mut [u8],
    written: &'a mut Option<usize>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CapacityError {
    Workspace,
    Output,
}

impl<'a> Job<'a> {
    /// Reserve all three regions before touching storage. Copy the decoded
    /// snapshot so the job cannot observe later changes to its source.
    pub fn start(
        storage: &'a mut [u8],
        snapshot: &[u8],
        scratch_bytes: usize,
        output_bytes: usize,
    ) -> Result<Self, CapacityError> {
        let (input, rest) = storage
            .split_at_mut_checked(snapshot.len())
            .ok_or(CapacityError::Workspace)?;
        let (scratch, rest) = rest
            .split_at_mut_checked(scratch_bytes)
            .ok_or(CapacityError::Workspace)?;
        let output = rest
            .get_mut(..output_bytes)
            .ok_or(CapacityError::Workspace)?;
        input.copy_from_slice(snapshot);
        scratch.fill(0);
        Ok(Self {
            input,
            scratch,
            output,
            written: Some(0),
        })
    }

    /// Borrow all three disjoint regions for the duration of a compiler pass.
    pub fn parts(&mut self) -> (&[u8], &mut [u8], Output<'_>) {
        let sink = Output {
            buffer: self.output,
            written: &mut self.written,
        };
        (self.input, self.scratch, sink)
    }

    /// Expose only written bytes. The caller still validates the module
    /// and the request's identity before installing anything.
    pub fn finish(self) -> Result<&'a [u8], CapacityError> {
        let len = self.written.ok_or(CapacityError::Output)?;
        Ok(&self.output[..len])
    }
}

impl Output<'_> {
    /// A failed write poisons this job, even if a later write would fit.
    pub fn emit(&mut self, bytes: &[u8]) -> Result<(), CapacityError> {
        let start = self.written.take().ok_or(CapacityError::Output)?;
        let dst = self.buffer[start..]
            .get_mut(..bytes.len())
            .ok_or(CapacityError::Output)?;
        dst.copy_from_slice(bytes);
        *self.written = Some(start + bytes.len());
        Ok(())
    }
}
