// SPDX-License-Identifier: GPL-2.0-or-later
// Mode 29, guest CPU only. The prediction and its outcome stay together
// even if the guest changes the interrupt registers before the edge.
#pragma once
#include <array>
#include "guest-sync.h"

namespace guest_handoff {
constexpr unsigned max_budget_us = 500;
enum Result : unsigned { NoTrial, Drained, Blocked, Control, Reached, Timeout, Interrupted, Invalid };

struct Trial {
  using Chunk = std::uint64_t;
  using Row = std::array<double, 9>;
  Result result{};
  Chunk start{}, target{}, progress{};
  guest_sync::Counts counts{};

  // A field has at most one trial, including a rejected or unpaired
  // prediction. Never move the target to encompass newer submissions.
  template <class Read, class Ready, class Clock, class Pause>
  bool offer(unsigned budget_us, Chunk submitted, Read read, Ready ready, Clock now, Pause pause) {
    if (result != NoTrial) return false;
    target = submitted;
    if (!budget_us) {
      start = read();
      result = start >= target ? Drained : ready() ? Control : Blocked;
      return true;
    }
    if (budget_us > max_budget_us) {
      result = Invalid;
      return true;
    }
    guest_sync::Policy policy;
    policy.reset(budget_us);
    Chunk last{};
    bool first = true;
    policy.wait(target, [&] {
      last = read();
      if (first) start = last;
      first = false;
      return last;
    }, ready, now, pause);
    counts = policy.counts();
    if (counts.clock_errors || last < start) result = Invalid;
    else if (start >= target) result = Drained;
    else if (!counts.waits) result = Blocked;
    else {
      progress = std::min(last, target) - start;
      result = counts.reached ? Reached : counts.interrupted ? Interrupted : Timeout;
    }
    return true;
  }

  // Export only bounded deltas for the initial target. The first
  // retirement sample at VI is a lower bound. No absolute chunk IDs.
  Row row(unsigned vi, bool paired, Chunk at_vi) const {
    const auto needed = target > start ? target - start : 0;
    const auto by_vi = paired && needed && at_vi >= start ? std::min(at_vi, target) - start : 0;
    return {double(vi), double(paired), double(result), double(needed), double(progress),
            double(by_vi), double(counts.pauses), double(counts.requested_us), counts.elapsed_us};
  }
};
}  // namespace guest_handoff
