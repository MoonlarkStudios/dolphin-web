// SPDX-License-Identifier: GPL-2.0-or-later
#include "select.h"
#include <cassert>

using guest_join::Path;
using guest_join::Selector;

static void check(const Path& path, std::array<unsigned, 4> expected) {
  assert(path.length == 4 && path.handles == expected);
}

int main() {
  Selector s;
  assert(s.choose(1).empty());
  s.observe(0, 1);
  s.observe(1, 0);
  s.observe(Selector::limit, 1);
  s.observe(1, Selector::limit);
  assert(s.invalid() == 4 && !s.untracked() && s.choose(4).empty());

  const unsigned high = Selector::limit - 1;
  s.observe(high, 255);
  s.observe(255, 256);
  assert(s.choose(4).empty()); // No short paths.
  s.observe(256, 17);
  assert(s.choose(0).empty() && s.choose(4).size() == 1);
  check(s.choose(4).front(), {high, 255, 256, 17});

  // First target wins ties, later observations can break a tie. The
  // third target is never admitted even when it would be most popular.
  s.observe(256, 12);
  check(s.choose(1).front(), {high, 255, 256, 17});
  s.observe(256, 12);
  for (int i = 0; i < 5; ++i) s.observe(256, 13);
  assert(s.untracked() == 5);
  check(s.choose(1).front(), {high, 255, 256, 12});

  // Prefer a consistently warm path over a hot entry with a cold tail.
  s = {};
  for (int i = 0; i < 100; ++i) s.observe(7, 8);
  s.observe(8, 9);
  s.observe(9, 10);
  s.observe(1, 1);
  for (int i = 0; i < 2; ++i) {
    s.observe(21, 20);
    s.observe(20, 21);
  }
  assert(!s.invalid() && !s.untracked());
  const auto all = s.choose(Selector::budget + 1);
  assert(all.size() == 4);
  check(all[0], {20, 21, 20, 21});
  check(all[1], {21, 20, 21, 20});
  check(all[2], {7, 8, 9, 10});
  check(all[3], {1, 1, 1, 1});
  assert(s.choose(2).size() == 2);
  check(s.choose(1).front(), {20, 21, 20, 21});

  // A source outside the retained set cannot supply an interior edge.
  s = {};
  const unsigned last = Selector::budget + 1;
  s.observe(1, last);
  for (unsigned i = last; i >= 2; --i) s.observe(i, i);
  const auto tied = s.choose(last);
  assert(tied.size() == Selector::budget - 1);
  for (unsigned i = 0; i < tied.size(); ++i)
    assert(tied[i].handles[0] == i + 2);
  s.observe(last, last);
  const auto promoted = s.choose(last);
  assert(promoted.size() == Selector::budget);
  check(promoted.front(), {last, last, last, last});
  check(promoted[1], {1, last, last, last});
}
