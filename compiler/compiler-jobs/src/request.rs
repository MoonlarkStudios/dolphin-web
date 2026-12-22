// SPDX-License-Identifier: GPL-2.0-or-later
use core::error::Error;
use core::fmt::{self, Display, Formatter};

use dolphin_web_compiler::{CapacityError, Job};
use powerpc_ir::{DecodeError, Region};
use region_optimizer::Plan;
use wasm_emitter::Instrumentation;

/// One isolated compilation. The two modes use the same decoder and emitter.
pub struct Request<'a> {
    /// Byte address of the first guest instruction.
    pub entry: u32,
    /// Four consecutive big-endian PowerPC instruction words.
    pub code: &'a [u8],
    /// Allow register forwarding and delayed stores on fallthrough.
    pub optimize: bool,
    /// Whether to count register accesses in the resulting module.
    pub instrumentation: Instrumentation,
}

/// Refusing a job produces no executable bytes.
#[derive(Debug, Eq, PartialEq)]
pub enum CompileError {
    /// The snapshot did not contain exactly four instructions.
    Length,
    /// These instructions are outside the supported region shape.
    Decode(DecodeError),
    /// Insufficient room for the private snapshot, staging or finished module.
    Capacity(CapacityError),
}

impl Display for CompileError {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        match self {
            Self::Length => f.write_str("expected four guest instructions"),
            Self::Decode(e) => Display::fmt(e, f),
            Self::Capacity(e) => Display::fmt(e, f),
        }
    }
}

impl Error for CompileError {}

impl Request<'_> {
    const SNAPSHOT_BYTES: usize = 4 * size_of::<u32>();
    // Reserve the remaining 592 bytes for the module, including its
    // preamble and variable-width size prefixes. The largest traced
    // fixture exercises both limits in the integration tests.
    const BODY_BYTES: usize = 544;

    /// Total fixed storage reserved by the Wasm worker for one compilation.
    pub const WORKSPACE_BYTES: usize = 1152;

    /// Compile into a single reusable buffer, returning only the completed module.
    ///
    /// # Errors
    ///
    /// Returns an error for invalid instructions or insufficient capacity.
    /// The returned slice keeps the workspace borrowed until consumed.
    pub fn compile<'a>(&self, storage: &'a mut [u8]) -> Result<&'a [u8], CompileError> {
        if self.code.len() != Self::SNAPSHOT_BYTES {
            return Err(CompileError::Length);
        }
        let capacity = storage
            .len()
            .checked_sub(Self::SNAPSHOT_BYTES + Self::BODY_BYTES)
            .ok_or(CompileError::Capacity(CapacityError::Workspace))?;
        let mut job = Job::start(storage, self.code, Self::BODY_BYTES, capacity)
            .map_err(CompileError::Capacity)?;
        let mut pass = job.parts();
        let (chunks, _) = pass.snapshot.as_chunks::<4>();
        let words: &[[u8; 4]; 4] = chunks.try_into().map_err(|_| CompileError::Length)?;
        let region = Region::decode(self.entry, words.map(u32::from_be_bytes))
            .map_err(CompileError::Decode)?;
        let plan = if self.optimize {
            Plan::optimized(region)
        } else {
            Plan::baseline(region)
        };
        wasm_emitter::emit_probe(plan, self.instrumentation, pass.scratch, &mut pass.output)
            .map_err(CompileError::Capacity)?;
        job.finish().map_err(CompileError::Capacity)
    }
}
