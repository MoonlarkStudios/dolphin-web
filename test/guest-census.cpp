// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-census.h"
#include <cassert>
#include <thread>

int main() {
  using namespace guest_census;
  table.install(13, {8, 9, 2, 1});
  table.enter(13);
  table.begin();
  assert(table.summarize().entries == 0);
  table.enter(13);
  table.install(21, {9, 11, 3, 3});
  table.enter(21);
  table.enter(13);
  const auto c = table.summarize();
  assert(!c.errors && c.active == 2 && c.hottest == 2 && c.entries == 3);
  assert(c.short_blocks == 2 && c.locals == 29 && c.ops == 25);
  assert(c.skipped == 2 && c.present == 7 && c.loaded == 5);
  std::thread worker([] {
    assert(table.summarize().entries == 0);
    table.enter(13);
    assert(table.summarize().errors == 1);
  });
  worker.join();
  table.enter(12);
  table.enter(100);
  table.install(13, {1, 7, 0, 0});
  table.install(22, {1, 7, 1, 1});
  table.install(23, {2, 9, 1, 2});
  table.install(Table::limit, {1, 8, 1, 1});
  table.begin();
  assert(table.summarize().errors == 6);
  Table dense;
  dense.install(2, {34, 59, 32, 0});
  dense.enter(2);
  assert(dense.summarize().locals == 59);
  dense.install(3, {34, 60, 32, 32});
  assert(dense.summarize().errors == 1);
}
