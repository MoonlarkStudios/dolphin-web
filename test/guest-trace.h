// SPDX-License-Identifier: GPL-2.0-or-later
// Test targets only. Chromium supplies a common wall clock for these marks
// and a separate CPU clock for each thread. Never compare CPU clocks across
// threads or report the interval before a resume request as pure idle time.
#pragma once
#include <atomic>
#include <emscripten/emscripten.h>

namespace guest_trace {
// The adapter's VI listener runs before the profiler's on the guest CPU.
// The host cannot resume until the CPU has left both callbacks.
inline bool did_stop = false;  // guest CPU only
inline std::atomic<int> pending{-1};
inline int next_entry = -1;  // guest CPU only

inline void stopped() {
  did_stop = true;
}

inline void field(unsigned index, unsigned last) {
  EM_ASM({
    performance.mark(($1 ? 'dolphin.break.' : 'dolphin.field.') + $0);
  }, index, int(did_stop));
  if (did_stop && index < last) {
    next_entry = int(index);
    pending.store(next_entry);
  }
  did_stop = false;
}

inline void resuming() {
  const int index = pending.exchange(-1);
  if (index >= 0)
    EM_ASM({ performance.mark('dolphin.resume.' + $0); }, index);
}

// First entry into the cached interpreter after a measured VI stop. The
// host may have queued another field by the time the guest gets CPU time.
inline void entered() {
  if (next_entry < 0) return;
  EM_ASM({ performance.mark('dolphin.enter.' + $0); }, next_entry);
  next_entry = -1;
}
}  // namespace guest_trace
