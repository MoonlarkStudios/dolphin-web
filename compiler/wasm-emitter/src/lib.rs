// SPDX-License-Identifier: GPL-2.0-or-later
//! Encode PowerPC programs and individual blocks for two isolated test hosts.
//!
//! The standalone probe uses its own private Wasm memory. A fragment
//! instead requires the pinned Dolphin assembler and state layout.
#![no_std]
#![forbid(unsafe_code)]

mod body;
mod call_region;
mod expression;
mod fragment;
mod load_group;
mod paired_body;
mod paired_guard;
mod paired_math;
mod paired_memory;
#[cfg(feature = "research")]
mod private_return;
mod probe;
#[cfg(feature = "research")]
mod register_restore;
mod register_run;
mod register_save;
mod scalar_prefix;
#[cfg(feature = "research")]
mod scalar_run;
mod word_load;
mod word_return;
mod word_state;

pub use call_region::{
    CallMode, CallRegionCode, ParentRegionCode, ParentSite, emit_call_region, emit_parent_frame,
    emit_parent_region,
};
pub use expression::{emit_expression, emit_expression_path, expression_overlap};
pub use fragment::{Fragment, emit_fragment};
pub use load_group::emit_load_group;
pub use paired_body::{
    PairedCode, PairedInlineCode, PairedInlineSite, PairedSplit, emit_paired_body,
    emit_paired_inline, emit_paired_split,
};
pub use paired_guard::emit_paired_guard;
#[cfg(feature = "research")]
pub use private_return::emit_private_return;
pub use probe::{Instrumentation, emit_probe};
#[cfg(feature = "research")]
pub use register_restore::{RegisterRestoreCode, emit_register_restore};
pub use register_run::{RegisterRunCode, emit_register_run, emit_register_run_lanes};
pub use register_save::{RegisterSaveCode, emit_register_save};
pub use scalar_prefix::{ScalarChecks, ScalarCode, emit_scalar_prefix};
#[cfg(feature = "research")]
pub use scalar_run::emit_scalar_run;
pub use word_return::{WordReturnCode, emit_word_return};
