// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>

namespace guest_sync {
struct Counts {
  std::uint64_t waits = 0, reached = 0, timeouts = 0, interrupted = 0, pauses = 0;
  std::uint64_t requested_us = 0, clock_errors = 0;
  double elapsed_us = 0, overshoot_us = 0, max_field_us = 0;
};

// Owned by the guest CPU. Each idle observes one fixed FIFO target. All
// idle calls in the same VI share the time and attempt limits.
class Policy {
public:
  static constexpr unsigned slice_us = 50, max_pauses = 32;

  void reset(unsigned budget_us) {
    counts_ = {};
    budget_us_ = budget_us;
    begin_field();
  }

  void begin_field() {
    field_us_ = 0;
    remaining_us_ = budget_us_;
    attempts_ = max_pauses;
  }

  bool available() const { return remaining_us_ >= 1 && attempts_ != 0; }
  const Counts& counts() const { return counts_; }

  template <class Consumed, class Ready, class Clock, class Pause>
  void wait(std::uint64_t target, Consumed&& consumed, Ready&& ready, Clock&& now_us, Pause&& pause_us) {
    if (!available() || consumed() >= target || !ready()) return;
    double previous = now_us();
    if (!valid(previous, 0)) return;
    ++counts_.waits;
    do {
      const auto request = static_cast<unsigned>(std::min<double>(slice_us, remaining_us_));
      --attempts_;
      ++counts_.pauses;
      counts_.requested_us += request;
      pause_us(request);
      const bool reached = consumed() >= target;
      const double now = now_us();
      if (valid(now, previous)) {
        const double elapsed = now - previous;
        counts_.elapsed_us += elapsed;
        field_us_ += elapsed;
        counts_.max_field_us = std::max(counts_.max_field_us, field_us_);
        if (field_us_ > budget_us_) counts_.overshoot_us += field_us_ - budget_us_;
        // Charge the request even if a coarse clock did not advance.
        // A late wake consumes this field's remaining credit first.
        remaining_us_ -= std::max<double>(request, elapsed);
        previous = now;
      }
      if (reached) {
        ++counts_.reached;
        return;
      }
      if (!ready()) {
        ++counts_.interrupted;
        return;
      }
    } while (available());
    ++counts_.timeouts;
  }

private:
  bool valid(double now, double previous) {
    if (std::isfinite(now) && now >= previous) return true;
    ++counts_.clock_errors;
    remaining_us_ = 0;
    return false;
  }

  Counts counts_;
  unsigned budget_us_ = 0, attempts_ = 0;
  double remaining_us_ = 0, field_us_ = 0;
};
}  // namespace guest_sync
