// SPDX-License-Identifier: GPL-2.0-or-later
//! Test-only consumer of copied analysis, isolated from the regular worker.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod wasm {
    use compiler_jobs::{AnalysisRequest, ExpressionSlot, FragmentRequest};

    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    #[link(wasm_import_module = "analysis")]
    unsafe extern "C" {
        fn read(words: *mut u32, count: usize);
        fn publish(bytes: *const u8, length: usize);
    }

    /// Accept a bounded snapshot and a separately supplied job identity.
    // SAFETY: This standalone test module defines the symbol exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn analysis_v1(
        entry: u32,
        version: u32,
        mask: u32,
        layout: u32,
        hash: u64,
        count: usize,
        flags: u32,
    ) -> u32 {
        if count != AnalysisRequest::WORDS || flags > 1 {
            return 0;
        }
        let mut words = [0; AnalysisRequest::WORDS];
        // SAFETY: The host copies exactly this many words into this private
        // buffer synchronously and cannot retain it or reenter the module.
        unsafe { read(words.as_mut_ptr(), words.len()) };
        let request = AnalysisRequest {
            entry,
            version,
            mask,
            layout,
            hash,
            optimize: flags == 1,
        };
        let mut storage = [0; FragmentRequest::MAX_BYTES];
        let Some(bytes) = request.compile(&words, &mut storage) else {
            return 0;
        };
        // SAFETY: The host copies the initialized output before returning.
        unsafe { publish(bytes.as_ptr(), bytes.len()) };
        1
    }

    /// Compile one expression from the same private snapshot. Keep this
    /// scratch separate from the whole-fragment path and its smaller bound.
    // SAFETY: This standalone test module defines the symbol exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn expression_v1(
        entry: u32,
        version: u32,
        mask: u32,
        layout: u32,
        hash: u64,
        count: usize,
        index: usize,
        start: u32,
        cycles: u32,
        taken: u32,
        next: u32,
    ) -> u32 {
        if !(8..=AnalysisRequest::MAX_PACKET_WORDS).contains(&count) {
            return 0;
        }
        let mut storage = [0; AnalysisRequest::MAX_PACKET_WORDS];
        let packet = &mut storage[..count];
        // SAFETY: Only this private writable slice is exposed. The host
        // copies synchronously without retaining the pointer or reentering.
        unsafe { read(packet.as_mut_ptr(), count) };
        let request = expression_request(entry, version, mask, layout, hash);
        let slot = ExpressionSlot {
            index,
            start,
            cycles,
            taken,
            fallthrough: (next != u32::MAX).then_some(next),
        };
        let mut bytes = [0; AnalysisRequest::MAX_EXPRESSION_BYTES];
        let Some(length) = request.compile_expression(packet, slot, &mut bytes) else {
            return 0;
        };
        // SAFETY: The host copies the initialized prefix before returning.
        unsafe { publish(bytes.as_ptr(), length) };
        1
    }

    /// Read ANA1 and all scanner rows in one call. Publish at most one
    /// complete expression packet, never a partial set on failure.
    // SAFETY: This standalone test module defines the symbol exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn expression_batch_v1(
        entry: u32,
        version: u32,
        mask: u32,
        layout: u32,
        hash: u64,
        packet_count: usize,
        slot_count: usize,
    ) -> u32 {
        expressions(
            expression_request(entry, version, mask, layout, hash),
            packet_count,
            slot_count,
            Input::Analyzed,
        )
    }

    /// Read ANA1, scanner rows and the complete planned guest range.
    // SAFETY: This standalone test module defines the symbol exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn expression_source_v1(
        entry: u32,
        version: u32,
        mask: u32,
        layout: u32,
        hash: u64,
        packet_count: usize,
        slot_count: usize,
        source_count: usize,
    ) -> u32 {
        expressions(
            expression_request(entry, version, mask, layout, hash),
            packet_count,
            slot_count,
            Input::Source {
                source_count,
                index: None,
            },
        )
    }

    /// Emit EXB2 using the same snapshot and intervals as expression_source_v1.
    // SAFETY: This standalone test module defines the symbol exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn expression_paths_v1(
        entry: u32,
        version: u32,
        mask: u32,
        layout: u32,
        hash: u64,
        packet_count: usize,
        slot_count: usize,
        source_count: usize,
    ) -> u32 {
        expressions(
            expression_request(entry, version, mask, layout, hash),
            packet_count,
            slot_count,
            Input::Paths { source_count },
        )
    }

    /// Read the synthetic sixteen-word load rows and publish one EXL1 packet.
    // SAFETY: This standalone test module defines the symbol exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn expression_loads_v1(
        entry: u32,
        version: u32,
        mask: u32,
        layout: u32,
        hash: u64,
        packet_count: usize,
        slot_count: usize,
        source_count: usize,
    ) -> u32 {
        let mut storage = [0; capacity(AnalysisRequest::LOAD_SLOT_WORDS)];
        transfer(
            expression_request(entry, version, mask, layout, hash),
            packet_count,
            slot_count,
            Input::Loads { source_count },
            &mut storage,
        )
    }

    /// Return one raw expression for comparison with the source-backed batch.
    // SAFETY: This standalone test module defines the symbol exactly once.
    #[unsafe(no_mangle)]
    pub extern "C" fn expression_source_single_v1(
        entry: u32,
        version: u32,
        mask: u32,
        layout: u32,
        hash: u64,
        packet_count: usize,
        slot_count: usize,
        source_count: usize,
        index: usize,
    ) -> u32 {
        expressions(
            expression_request(entry, version, mask, layout, hash),
            packet_count,
            slot_count,
            Input::Source {
                source_count,
                index: Some(index),
            },
        )
    }

    fn expression_request(
        entry: u32,
        version: u32,
        mask: u32,
        layout: u32,
        hash: u64,
    ) -> AnalysisRequest {
        AnalysisRequest {
            entry,
            version,
            mask,
            layout,
            hash,
            optimize: true,
        }
    }

    enum Input {
        Analyzed,
        Loads {
            source_count: usize,
        },
        Paths {
            source_count: usize,
        },
        Source {
            source_count: usize,
            index: Option<usize>,
        },
    }

    const fn capacity(width: usize) -> usize {
        AnalysisRequest::MAX_PACKET_WORDS
            + AnalysisRequest::MAX_SLOTS * width
            + AnalysisRequest::MAX_SOURCE_WORDS
    }

    fn expressions(
        request: AnalysisRequest,
        packet_count: usize,
        slot_count: usize,
        input: Input,
    ) -> u32 {
        let mut storage = [0; capacity(AnalysisRequest::SLOT_WORDS)];
        transfer(request, packet_count, slot_count, input, &mut storage)
    }

    fn transfer(
        request: AnalysisRequest,
        packet_count: usize,
        slot_count: usize,
        input: Input,
        storage: &mut [u32],
    ) -> u32 {
        if !(8..=AnalysisRequest::MAX_PACKET_WORDS).contains(&packet_count)
            || !(1..=AnalysisRequest::MAX_SLOTS).contains(&slot_count)
        {
            return 0;
        }
        let source_count = match input {
            Input::Analyzed => 0,
            Input::Source { source_count, .. }
            | Input::Paths { source_count }
            | Input::Loads { source_count } => {
                if !(1..=AnalysisRequest::MAX_SOURCE_WORDS).contains(&source_count) {
                    return 0;
                }
                source_count
            }
        };
        let width = match input {
            Input::Loads { .. } => AnalysisRequest::LOAD_SLOT_WORDS,
            _ => AnalysisRequest::SLOT_WORDS,
        };
        let row_words = slot_count * width;
        let Some(words) = storage.get_mut(..packet_count + row_words + source_count) else {
            return 0;
        };
        // SAFETY: The host fills exactly this private writable slice
        // synchronously without retaining it or reentering the module.
        unsafe { read(words.as_mut_ptr(), words.len()) };
        let (packet, rest) = words.split_at(packet_count);
        let (rows, source) = rest.split_at(row_words);
        let mut bytes = [0; AnalysisRequest::MAX_BATCH_BYTES];
        let result = match input {
            Input::Analyzed => request.compile_expressions(packet, rows, &mut bytes),
            Input::Loads { .. } => {
                request.compile_expression_loads(packet, rows, source, &mut bytes)
            }
            Input::Paths { .. } => {
                request.compile_expression_paths(packet, rows, source, &mut bytes)
            }
            Input::Source { index: None, .. } => {
                request.compile_source_expressions(packet, rows, source, &mut bytes)
            }
            Input::Source {
                index: Some(index), ..
            } => request.compile_source_expression(
                packet,
                rows,
                source,
                index,
                &mut bytes[..AnalysisRequest::MAX_EXPRESSION_BYTES],
            ),
        };
        let Some(length) = result else {
            return 0;
        };
        // SAFETY: The host copies the initialized prefix before returning.
        unsafe { publish(bytes.as_ptr(), length) };
        1
    }
}
