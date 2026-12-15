// SPDX-License-Identifier: GPL-2.0-or-later
// Only compiled into the profiling targets. Set at boot, before the guest
// CPU and RetroArch worker start. A trial uses a fresh browser process.
#pragma once
#include <atomic>
#include <emscripten/atomic.h>
#include <emscripten/threading.h>

namespace guest_controls {
constexpr int x64_locals = 4, early_resume = 8, wake_slot = 16;
inline int selected = 0;

// Retain the one millisecond bound for host jobs and Emscripten proxies.
// If the CPU just freed a slot, the atomic comparison skips the wait.
inline void wait_for_slot(std::atomic<unsigned>& fields) {
  static_assert(sizeof(fields) == sizeof(uint32_t));
  if (!(selected & wake_slot) || emscripten_is_main_runtime_thread()) {
    emscripten_thread_sleep(1);
    return;
  }
  emscripten_thread_sleep(0);
  emscripten_atomic_wait_u32(&fields, 2, 1000000);
  emscripten_thread_sleep(0);
}
}  // namespace guest_controls
