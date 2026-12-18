// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-dispatch.h"
#include <cassert>
#include <thread>

int main() {
  using namespace guest_dispatch;
  counts.linked = UINT32_MAX;
  counts.transition(true, true, true);
  counts.transition(false, true, false);
  counts.transition(false, false, false);
  compiledExit = true;
  std::thread worker([] {
    assert(!compiledExit && counts.linked == 0);
    counts.transition(false, true, true);
    assert(counts.pairs == 1);
  });
  worker.join();
  assert(counts.linked == std::uint64_t{UINT32_MAX} + 1);
  assert(counts.pairs == 1 && counts.misses == 1 && counts.fallback == 1);
}
