// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <atomic>
#include <cstdint>

namespace dolphin_engine {
// One clock per module. The CPU publishes each VI and the host publishes
// a restored checkpoint only while the CPU is stopped. The value carries
// no other data across threads.
class GuestClock {
public:
  void publish(std::uint64_t ticks) { ticks_.store(ticks, std::memory_order_relaxed); }
  std::uint64_t read() const { return ticks_.load(std::memory_order_relaxed); }

private:
  std::atomic<std::uint64_t> ticks_{0};
};

inline GuestClock guest_clock;
}  // namespace dolphin_engine
