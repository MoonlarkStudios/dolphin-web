// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <atomic>
#include <cstdint>

// A single passive read describes the guest CPU, independently of retro_run.
// The low four bits are the current phase. The serial advances at each timing
// slice and on phase changes. It measures activity, not blocks or guest time.
namespace audio_guest {
enum class Stage : uint32_t {
  outside, timing, dispatch, region, block, compile, install, idle, gpuWait, throttle
};
static_assert(static_cast<uint32_t>(Stage::throttle) < 16);
alignas(64) inline std::atomic<uint32_t> stamp{0};
static_assert(decltype(stamp)::is_always_lock_free && sizeof(stamp) == 4);

// Only CachedInterpreter::Run owns the stamp. FIFO and timing helpers
// reached by a different thread see outside and cannot publish.
inline thread_local uint32_t current = 0;
inline Stage stage() { return static_cast<Stage>(current & 15); }

inline void publish(Stage next) {
  current = ((current & ~15u) + 16u) | static_cast<uint32_t>(next);
  stamp.store(current, std::memory_order_relaxed);
}

struct Run {
  Run() { current = stamp.load(std::memory_order_relaxed); }
  Run(const Run&) = delete;
  ~Run() { publish(Stage::outside); }
  void slice() const { publish(Stage::timing); }
};

// One label per chain entry. Mixed chains keep the first entry's label
// across linked redispatches. No per-instruction or per-linked-block stores.
inline void select(Stage next) {
  if (stage() != Stage::outside && stage() != next) publish(next);
}

class Scope {
  const Stage previous = stage();
public:
  explicit Scope(Stage next) { select(next); }
  Scope(const Scope&) = delete;
  ~Scope() { select(previous); }
};
}  // namespace audio_guest
