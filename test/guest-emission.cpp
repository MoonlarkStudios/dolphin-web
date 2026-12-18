// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-emission.h"
#include <cassert>
#include <thread>

int main() {
  using namespace guest_emission;
  bool present[32]{};
  present[0] = present[31] = true;
  record(7, 400, 100, present);
  const Counts first = counts;
  assert(first.modules == 1 && first.ops == 7 && first.gprs == 2);
  assert(first.bytes == 400 && first.body == 100);

  // A translator on another pthread must not inflate guest CPU totals.
  std::thread worker([&] {
    assert(counts.modules == 0);
    record(3, 350, 50, present);
    assert(counts.modules == 1 && counts.gprs == 2);
  });
  worker.join();
  assert(counts.modules == first.modules && counts.bytes == first.bytes);

  // Long profiles can exceed the 32-bit counters used for block executions.
  counts.bytes = UINT32_MAX;
  present[0] = present[31] = false;
  record(5, 380, 80, present);
  assert(counts.modules == 2 && counts.ops == 12 && counts.gprs == 2);
  assert(counts.bytes == std::uint64_t{UINT32_MAX} + 380 && counts.body == 180);
}
