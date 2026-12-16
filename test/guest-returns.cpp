// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-returns.h"
#include <cassert>

int main() {
  using namespace guest_returns;
  Counters c{};
  for (int i = -1; i <= 9; ++i) {
    assert(normalize(i) == (i >= 5 && i <= 8 ? 0 : i));
    c.add(i, false, 0, false);
  }
  assert(c.continued == 1 && c.not_entry == 1 && c.stops == 1 && c.guest_return == 1);
  assert(c.xer == 1 && c.msr == 1 && c.budget == 1 && c.static_exit == 1 && c.unknown == 3);
  c.add(Xer, true, 0, true);
  c.add(Xer, false, 1, false);
  c.add(Xer, false, 4, true);
  c.add(Xer, true, 5, true);
  c.add(Xer, true, 7, false);  // mixed interrupt and fault
  const auto& x = c.guard;
  assert(c.xer == 6 && x.invalid == 1 && x.so_only == 1 && x.pending_only == 2 && x.both == 2);
  assert(x.decrementer == 1 && x.external == 1 && x.both_interrupts == 1 && x.other_pending == 1);
  assert(x.pending_ee == 2);

  static_assert(restoredMsr(0, 0xffffffffu) == 0x87c0ffffu);
  static_assert(restoredMsr(0xffffffffu, 0) == 0x783b0000u);
  auto& r = c.rfi;
  r.add(0, 0, 0, false, false);
  r.add(0, 0x8000, 0, false, true);
  r.add(0x4000, 0x20, 3, true, false);
  assert(r.total == 3 && r.user_mode == 1 && r.pending == 1 && r.restored_ee == 1);
  assert(r.changes.same == 1 && r.changes.ee_only == 1 && r.translation_change == 1);
  assert(r.first_target == 1 && r.same_target == 1 && r.other_target == 1);
  assert(r.unaligned == 1 && r.mapped_target == 1);
  assert(r.changes.other == 1 && r.changes.changed_bits == 0xc020);
  MsrChanges changes{};
  changes.add(0, 0);
  changes.add(0, 2);
  changes.add(0, 0x8002);
  changes.add(0x8000, 2);
  changes.add(0x8002, 0);
  changes.add(2, 0);
  changes.add(0, 0x8000);
  changes.add(2, 0x2000);
  assert(changes.same == 1 && changes.ee_only == 1 && changes.ri_set_only == 1);
  assert(changes.ri_set_with_ee == 2 && changes.ri_cleared == 2 && changes.other == 1);
  assert(changes.changed_bits == 0xa002);

  auto& e = c.executed_rfi;
  e.add(0x4000, 0, 4, 0x4000, 8, true);  // privilege trap, no restore expected
  e.add(0x40000, 0x8000, 4, 0x8000, 4, false);
  e.add(0, 0, 4, 0, 8, false);
  e.add(0, 0, 4, 1, 4, true);
  e.add(0, 0, 4, 1, 8, false);
  assert(e.total == 5 && e.user_mode == 1 && e.pending == 2 && e.matched == 1);
  assert(e.msr_mismatch == 2 && e.npc_mismatch == 2);
  assert(e.changes.same == 1 && e.changes.other == 3 && e.changes.changed_bits == 0x48001);

  c = {};
  assert(!c.xer && !x.invalid && !r.total && !r.last_target && !e.total);
  assert(!e.changes.changed_bits && !r.changes.other);
}
