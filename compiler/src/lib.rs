// SPDX-License-Identifier: GPL-2.0-or-later
//! Memory limits for compiling PowerPC code to Wasm.
//!
//! Both hosts use [`regions`] to price module transfers. The separate
//! [`Job`] prototype models storage for compilation passes. Neither API
//! takes references to live guest memory or owns an allocator.
#![no_std]
#![forbid(unsafe_code)]

mod job;
pub mod regions;

pub use job::{CapacityError, Job, Output, PassBuffers};
