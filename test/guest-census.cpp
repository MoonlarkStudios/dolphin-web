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

  Table t;
  Chain chain;
  t.install(1, {1, 7, 0, 0, 2});
  t.install(2, {1, 7, 0, 0, 0});
  t.install(3, {1, 7, 0, 0, 1});
  t.link(chain, 1, 1);  // Boot must not train.
  t.restore();
  t.link(chain, 1, 3);
  t.link(chain, 1, 2);
  t.link(chain, 1, 2);
  t.link(chain, 1, 1);  // Third distinct target.
  t.link(chain, 2, 1);
  t.link(chain, 3, 3);
  t.begin();
  t.link(chain, 1, 2);
  t.link(chain, 2, 1);  // Restricted predictors can still consume the return.
  t.link(chain, 1, 2);
  t.link(chain, 2, 0);
  t.link(chain, 2, 1);  // New chain.
  t.link(chain, 0, 3);
  t.link(chain, 3, 3);
  t.link(chain, 3, 3);
  t.link(chain, 3, 2);
  t.link(chain, 2, 2);
  const auto p = t.links();
  assert(p.trained == 3 && p.untracked == 1 && p.linked == 8);
  assert(p.self == 3 && p.returns == 2 && p.selfNoCalls == 1);
  assert(p.predicted == 6 && p.disjoint == 4 && p.simple == 6 && p.noCalls == 3);
  assert(p.disjointNoCalls == 2 && p.disjointSimple == 3);
  t.link(chain, 1, 4);
  assert(t.summarize().errors == 1);
  t.restore();
  t.begin();
  assert(!t.links().linked && !t.links().trained);

  Pairs ranked;
  ranked.restore();
  for (unsigned i = 1; i <= Pairs::budget + 1; ++i) ranked.observe(chain, i, i, 0);
  ranked.observe(chain, Pairs::budget + 1, 1, 0);
  ranked.observe(chain, Pairs::budget + 1, 1, 0);
  ranked.freeze();
  ranked.observe(chain, Pairs::budget, Pairs::budget, 0);
  assert(ranked.summarize().trained == Pairs::budget && !ranked.summarize().predicted);
  ranked.observe(chain, Pairs::budget + 1, 1, 0);
  assert(ranked.summarize().predicted == 1);
}
