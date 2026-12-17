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

#ifdef DOLPHIN_BROWSER_CLOCK
// Configured before boot. Turn numbers live on the direct host worker only.
inline bool recovery = false;
inline bool trace_turns = false;
inline unsigned turn = 0;
inline void admit(double scheduled, double requested) {
  if (!trace_turns) return;
  EM_ASM({
    const timing = $1 < 0 ? 'reset' :
      Math.round((performance.now() - $1) * 1000) + '.' + Math.round($2 * 1000);
    performance.mark('dolphin.admit.' + $0 + '.' + timing);
  }, ++turn, scheduled, requested);
}
#endif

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
  if (index < 0) return;
// RetroArch does not run the direct worker's admission timer.
#if defined(DOLPHIN_BROWSER_CLOCK) && !defined(DOLPHIN_GUEST_RETROARCH)
  EM_ASM({ performance.mark('dolphin.resume.' + $0 + '.' + $1); }, index, turn);
#else
  EM_ASM({ performance.mark('dolphin.resume.' + $0); }, index);
#endif
}

// First entry into the cached interpreter after a measured VI stop. The
// host may have queued another field by the time the guest gets CPU time.
inline void entered() {
  if (next_entry < 0) return;
  EM_ASM({ performance.mark('dolphin.enter.' + $0); }, next_entry);
  next_entry = -1;
}
}  // namespace guest_trace
