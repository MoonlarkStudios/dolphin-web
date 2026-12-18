// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <cstdlib>

namespace guest_join {
// A synchronous invocation owns the callback used by the generated
// module's path_next import. Nested invocations get their own frame.
struct Run {
  static inline thread_local Run* active = nullptr;
  enum class Phase { Running, Charging, Stopped };

  Run* const parent = active;
  const int state;
  bool (*const step)(Run&, unsigned);
  unsigned index = 0;
  Phase phase = Phase::Running;

  Run(int address, bool (*callback)(Run&, unsigned)) : state(address), step(callback) { active = this; }
  Run(const Run&) = delete;
  Run& operator=(const Run&) = delete;
  ~Run() { active = parent; }
};

inline int advance(int state) {
  Run* const frame = Run::active;
  if (!frame || frame->state != state || frame->phase != Run::Phase::Running || frame->index >= 3)
    std::abort();
  // Prevent a recursive import from charging the same block twice.
  frame->phase = Run::Phase::Charging;
  const bool proceed = frame->step(*frame, frame->index++);
  frame->phase = proceed ? Run::Phase::Running : Run::Phase::Stopped;
  return proceed;
}

template<typename Step>
unsigned run(Step& next, int (*fn)(int), int state) {
  struct Frame final : Run {
    Step& next;
  };
  Frame frame{{state, [](Run& base, unsigned i) -> bool {
    return static_cast<Frame&>(base).next(i);
  }}, next};
  if (!fn) std::abort();
  const int result = fn(state);
  // Only normal completion leaves the fourth charge to the scanner.
  // A fault owns its partial charge. A rejected transition already paid.
  if (frame.phase == Run::Phase::Running) {
    if (result == 0 && frame.index == 3) return 0;
    if (result == 1) return 1;
  } else if (frame.phase == Run::Phase::Stopped && result == 2) {
    return 2;
  }
  std::abort();
}
}  // namespace guest_join
