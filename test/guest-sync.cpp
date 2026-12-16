// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-sync.h"

#include <cassert>
#include <limits>

using guest_sync::Policy;

static auto unexpected = [] { assert(false); return 0u; };
static auto no_pause = [](unsigned) { assert(false); };
static auto ready = [] { return true; };

static void shared_budget() {
  Policy policy;
  policy.wait(1, unexpected, unexpected, unexpected, no_pause);
  policy.reset(125);
  policy.wait(10, [] { return 10u; }, unexpected, unexpected, no_pause);
  policy.wait(10, [] { return 11u; }, unexpected, unexpected, no_pause);
  const auto& c = policy.counts();
  assert(c.waits == 0 && policy.available());

  double time = 10;
  std::uint64_t chunks = UINT32_MAX;
  auto now = [&] { return time; };
  auto consumed = [&] { return chunks; };
  policy.wait(chunks + 1, consumed, ready, now, [&](unsigned us) {
    assert(us == 50);
    ++chunks;
    time += 65.5;
  });
  assert(c.waits == 1 && c.reached == 1 && policy.available());
  time += 500;  // guest work between idle calls is outside the wait
  policy.wait(chunks + 1, consumed, ready, now, [&](unsigned us) {
    assert(us == (c.pauses == 2 ? 50 : 9));
    time += us;
  });
  assert(c.waits == 2 && c.timeouts == 1 && c.pauses == 3);
  assert(c.requested_us == 109 && c.elapsed_us == 124.5 && c.overshoot_us == 0);
  assert(c.max_field_us == 124.5);
  assert(!policy.available());
  policy.wait(chunks + 1, unexpected, unexpected, unexpected, no_pause);

  policy.begin_field();
  policy.wait(chunks + 1, consumed, ready, now, [&](unsigned us) {
    assert(us == 50);
    ++chunks;
    time += 150;
  });
  assert(!policy.available() && c.waits == 3 && c.reached == 2 && c.timeouts == 1);
  assert(c.elapsed_us == 274.5 && c.overshoot_us == 25 && c.max_field_us == 150);
  policy.reset(0);
  assert(!policy.available() && c.waits == 0 && c.elapsed_us == 0 && c.pauses == 0);
  assert(c.overshoot_us == 0 && c.max_field_us == 0);
}

static void frozen_clock() {
  Policy policy;
  auto zero = [] { return 0u; };
  policy.reset(51);
  policy.wait(1, zero, ready, zero, [](unsigned us) { assert(us > 0 && us <= 50); });
  const auto& c = policy.counts();
  assert(c.requested_us == 51 && c.pauses == 2 && c.elapsed_us == 0);
  assert(!policy.available() && c.timeouts == 1);
  policy.reset(UINT32_MAX);
  for (unsigned i = 0; i != Policy::max_pauses; ++i) {
    unsigned chunks = 0;
    policy.wait(1, [&] { return chunks; }, ready, zero, [&](unsigned) { ++chunks; });
  }
  assert(c.reached == Policy::max_pauses && !policy.available());
  policy.begin_field();
  policy.wait(1, zero, ready, zero, [](unsigned us) { assert(us == 50); });
  assert(c.pauses == 2 * Policy::max_pauses && c.timeouts == 1 && !policy.available());
}

static void invalid_clocks() {
  Policy policy;
  for (double value : {-1.0, std::numeric_limits<double>::quiet_NaN(),
                        std::numeric_limits<double>::infinity()}) {
    policy.reset(100);
    const auto& c = policy.counts();
    auto pending = [] { return 0u; };
    policy.wait(1, pending, ready, [&] { return value; }, no_pause);
    assert(c.clock_errors == 1 && c.waits == 0 && !policy.available());
    policy.begin_field();
    double time = 10;
    policy.wait(1, pending, ready, [&] { return time; }, [&](unsigned) { time += value; });
    assert(c.clock_errors == 2 && c.pauses == 1 && c.timeouts == 1);
    assert(c.elapsed_us == 0 && !policy.available());
  }
}

static void needs_cpu() {
  Policy policy;
  policy.reset(75);
  bool blocked = true;
  auto pending = [] { return 0u; };
  auto can_run = [&] { return !blocked; };
  policy.wait(1, pending, can_run, unexpected, no_pause);
  const auto& c = policy.counts();
  assert(!c.waits);
  blocked = false;
  policy.wait(1, pending, can_run, pending, [&](unsigned) { blocked = true; });
  assert(c.interrupted == 1 && c.pauses == 1 && c.timeouts == 0 && policy.available());
  blocked = false;
  policy.wait(1, pending, can_run, pending, [](unsigned us) { assert(us == 25); });
  assert(c.waits == 2 && c.timeouts == 1 && c.requested_us == 75 && !policy.available());
}

int main() {
  needs_cpu();
  shared_budget();
  frozen_clock();
  invalid_clocks();
}
