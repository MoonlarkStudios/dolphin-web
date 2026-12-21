// SPDX-License-Identifier: GPL-2.0-or-later
//! Emit a guarded paired-single prefix inside the pinned Dolphin frame.
#![no_std]
#![forbid(unsafe_code)]

mod body;
mod paired_body;
mod paired_guard;
mod paired_math;
mod paired_memory;
mod word_state;

pub use paired_body::{PairedCode, emit_paired_body};
