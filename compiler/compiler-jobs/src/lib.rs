// SPDX-License-Identifier: GPL-2.0-or-later
//! Compile copied instruction values with caller-owned, bounded storage.
#![no_std]
#![forbid(unsafe_code)]

mod analysis;
mod fragment;
mod request;

pub use analysis::{AnalysisRequest, ExpressionSlot};
pub use fragment::FragmentRequest;
pub use request::{CompileError, Request};
pub use wasm_emitter::Instrumentation;
