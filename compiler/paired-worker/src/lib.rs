// SPDX-License-Identifier: GPL-2.0-or-later
//! Wasm adapter for the single-entry paired-single compiler.
//!
//! The host binds the source, layout, entry ownership and cycle charge.
//! Each call operates on a private copy. The two import namespaces retain
//! their original units (fragment bytes and pairs, guest words and bytes).
//! Callbacks must copy synchronously, without retaining a pointer or
//! reentering the instance. Discard the instance on any trap or exception.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod exports;
#[cfg(any(test, target_arch = "wasm32"))]
mod packet;
