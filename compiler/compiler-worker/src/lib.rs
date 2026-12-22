// SPDX-License-Identifier: GPL-2.0-or-later
//! Wasm exports for the two CPU test hosts. The host callback must copy
//! the publication synchronously and may neither reenter the worker nor
//! retain a view into its memory.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod exports;
