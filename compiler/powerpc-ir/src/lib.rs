// SPDX-License-Identifier: GPL-2.0-or-later
//! Checked operations and symbolic addresses for paired-single blocks.
#![no_std]
#![forbid(unsafe_code)]

mod paired_region;
mod register;

pub use paired_region::{PairedAccess, PairedAccessKind, PairedRange, PairedRegion};
pub use register::Register;
