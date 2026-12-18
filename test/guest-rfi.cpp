// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-rfi.h"
#include <cassert>

int main() {
  using namespace guest_rfi;
  const auto exercise = [] {
    record(Completed);  // inline
    helper(false);
    record(Completed);
    helper(true);       // privilege or synchronous exception
    record(2);
    interpreted();      // separate cached callback
    for (int code = 0; code < Completed; ++code) record(code);
  };
  const auto empty = [] {
    assert(!counts.completed && !counts.slow && !counts.trapped && !counts.interpreted);
  };
  exercise();
  empty();
  begin(true);
  exercise();
  assert(counts.completed == 2 && counts.slow == 2 && counts.trapped == 1);
  assert(counts.completed - (counts.slow - counts.trapped) == 1 && counts.interpreted == 1);
  begin(true);
  empty();
  counts.completed = 0xffffffffu;
  record(Completed);
  assert(counts.completed == 0x100000000ull);
  begin(false);
  exercise();
  empty();
}
