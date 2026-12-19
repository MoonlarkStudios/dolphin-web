// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include "mixer-provenance.h"
#include <array>
#include <atomic>
#include <cstdint>

namespace audio_production {
// Shared Wasm32 ABI. Words 8 and 9 point to live FIFO counters, so a
// passive reader sees guest publications even when no mixer pull arrives.
using Counter = std::atomic<uint32_t>;
static_assert(Counter::is_always_lock_free && sizeof(Counter) == 4);
static_assert(mixer_provenance::metric_count == 6);
enum Word { version, epoch, pulls, requested, mixed, padded, handed_off, accepted, dma, stream, stamp, credits };
constexpr uint32_t resetting = 1u << 31;
inline uint32_t address(unsigned fifo) {
  return static_cast<uint32_t>(reinterpret_cast<uintptr_t>(mixer_provenance::fifos[fifo].counters()));
}
inline std::array<Counter, 12> words{2, 0, 0, 0, 0, 0, 0, 0, address(0), address(1), 0, 0};

// The engine owns this atomic for the lifetime of the worker. Bind before
// boot so the observer never needs an engine call or a field fence.
inline void observe_credits(const Counter& value) {
  words[credits].store(static_cast<uint32_t>(reinterpret_cast<uintptr_t>(&value)));
}

enum class Stage : uint32_t {
  outside, waitSlot, padsProxy, pads, sync, outputProxy, present, demand, mix, handoff, resume, serviceProxy
};
static_assert(static_cast<uint32_t>(Stage::serviceProxy) < 16);

// Synchronous proxy calls transfer the single writer to the callback and
// back. The serial distinguishes a return to the same stage from a stall.
inline Stage enter(Stage stage) {
  const uint32_t previous = words[stamp].load(std::memory_order_relaxed);
  const uint32_t serial = (previous >> 4) + 1;
  words[stamp].store((serial << 4) | static_cast<uint32_t>(stage), std::memory_order_release);
  return static_cast<Stage>(previous & 15);
}

struct ReturnTo {
  Stage stage;
  ~ReturnTo() { enter(stage); }
};

// Only after a successful load with guest and mixer drained. Readers
// discard snapshots spanning an epoch change or observing the high bit.
inline void restore() {
  const auto previous = words[epoch].fetch_or(resetting);
  mixer_provenance::begin_epoch();
  for (unsigned i = pulls; i <= accepted; ++i) words[i].store(0, std::memory_order_relaxed);
  words[stamp].store(0, std::memory_order_relaxed);
  words[epoch].store((previous + 1) & ~resetting);
}

// Stereo frames at Libretro's 48 kHz boundary. A pull can have zero
// demand. The frontend can accept fewer frames than it was offered.
inline void request(unsigned frames) {
  words[pulls].fetch_add(1, std::memory_order_relaxed);
  words[requested].fetch_add(frames, std::memory_order_relaxed);
  if (frames) enter(Stage::mix);
}
inline void handoff(unsigned frames, unsigned written) {
  words[mixed].fetch_add(written, std::memory_order_relaxed);
  words[padded].fetch_add(frames - written, std::memory_order_relaxed);
  words[handed_off].fetch_add(frames, std::memory_order_relaxed);
  enter(Stage::handoff);
}
inline void accept(std::size_t frames) {
  words[accepted].fetch_add(static_cast<uint32_t>(frames), std::memory_order_relaxed);
}
}  // namespace audio_production
