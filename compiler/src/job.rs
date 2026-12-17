// SPDX-License-Identifier: GPL-2.0-or-later
//! Caller-owned storage for one compiler job.

use core::error::Error;
use core::fmt::{self, Display, Formatter};

/// A single job borrows the worker's storage until its output is consumed.
/// Transport buffers and installed code require separate host limits.
///
/// ```
/// use dolphin_web_compiler::Job;
///
/// let mut storage = [0; 10];
/// let mut job = Job::start(&mut storage, &[0, 97], 4, 4)?;
/// let mut pass = job.parts();
/// pass.output.emit(pass.snapshot)?;
/// pass.output.emit(b"sm")?;
/// assert_eq!(job.finish()?, b"\0asm");
/// # Ok::<(), dolphin_web_compiler::CapacityError>(())
/// ```
///
/// Reusing the storage while a result is still borrowed is a compile error.
/// ```compile_fail,E0499
/// use dolphin_web_compiler::Job;
/// let mut storage = [0; 8];
/// let first = Job::start(&mut storage, &[1], 2, 4).expect("seven bytes fit");
/// let result = first.finish().expect("empty output always fits");
/// let next = Job::start(&mut storage, &[2], 2, 4).expect("seven bytes fit");
/// assert!(result.is_empty());
/// ```
pub struct Job<'a> {
    input: &'a [u8],
    scratch: &'a mut [u8],
    output: &'a mut [u8],
    // None means a previous pass ran out of space.
    written: Option<usize>,
}

/// Disjoint storage borrowed from the job for one compiler pass.
pub struct PassBuffers<'a> {
    /// Stable copy of the decoded input.
    pub snapshot: &'a [u8],
    /// Cleared at job creation and retained between passes.
    pub scratch: &'a mut [u8],
    /// Appends to bytes emitted in earlier passes.
    pub output: Output<'a>,
}

/// Bounded byte sink for one module.
pub struct Output<'a> {
    buffer: &'a mut [u8],
    written: &'a mut Option<usize>,
}

/// Capacity failures prevent publishing a partially compiled module.
#[derive(Debug, PartialEq, Eq)]
pub enum CapacityError {
    /// The caller's storage cannot hold all three buffers.
    Workspace,
    /// The module exceeded its reserved output space.
    Output,
}

impl Display for CapacityError {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Workspace => "compiler workspace too small",
            Self::Output => "compiled module exceeds output capacity",
        })
    }
}

impl Error for CapacityError {}

impl<'a> Job<'a> {
    /// Reserve all three regions before touching storage. Copy the decoded
    /// snapshot so the job cannot observe later changes to its source.
    ///
    /// # Errors
    ///
    /// Returns [`CapacityError::Workspace`] without modifying `storage` if
    /// the snapshot, scratch and output do not fit together.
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
    pub fn parts(&mut self) -> PassBuffers<'_> {
        PassBuffers {
            snapshot: self.input,
            scratch: self.scratch,
            output: Output {
                buffer: self.output,
                written: &mut self.written,
            },
        }
    }

    /// Expose only written bytes. The caller still validates the module
    /// and the request's identity before installing anything.
    ///
    /// # Errors
    ///
    /// Returns [`CapacityError::Output`] if any pass failed to emit bytes.
    pub fn finish(self) -> Result<&'a [u8], CapacityError> {
        let len = self.written.ok_or(CapacityError::Output)?;
        Ok(&self.output[..len])
    }
}

impl Output<'_> {
    /// Appends all the bytes or leaves the destination untouched.
    ///
    /// # Errors
    ///
    /// Returns [`CapacityError::Output`] if this write is too large or if
    /// a previous write failed. The job can no longer publish a result.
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
