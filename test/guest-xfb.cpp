// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-xfb.h"
#include <cassert>

using namespace guest_xfb;
static Trace trace;
static std::array<Word, Trace::fields + 2> counts{};

int main() {
  constexpr Word n = counts.size();
  const std::uint8_t a{}, b{}, c{};
  trace.origin = 41;
  counts[0] = counts[1] = trace.origin;
  // Slot 1 is the warmup baseline. The first swap completes two copies
  // to B while the VI still selects A. Next the VI selects B but receives
  // only a copy to C. A's next copy is two swaps after the first swap.
  trace.copy(41, &b, 5);
  trace.copy(42, &b, 5);
  trace.copy(43, &c, 7);
  trace.copy(44, &a, 8);
  counts[2] = 43;
  counts[3] = 44;
  trace.consumed[2] = 6;
  trace.consumed[3] = 7;
  for (Word i = 4; i < n; ++i) {
    counts[i] = 45;
    trace.consumed[i] = 8;
  }
  for (Word i = 1; i <= trace.fields; ++i) trace.scans[i] = {i + 200, &a, 8, 9};
  trace.scans[2] = {202, &b, 7, 8};
  trace.scans[4] = {204, &c, 8, 9};
  const auto finish = [] { return trace.finish(counts.data(), n); };
  assert(finish());
  assert((trace.rows[0] == Trace::Row{201, 0, Queued, BySwap}));
  assert((trace.rows[1] == Trace::Row{202, 0, Missing, Uncertain}));
  assert((trace.rows[2] == Trace::Row{203, 1, Missing, Missing}));
  assert((trace.rows[4] == Trace::Row{205, 0, Missing, Same}));
  assert((trace.rows.back() == Trace::Row{200 + trace.fields, 0, Missing, Tail}));
  trace.scans[1].upper = 7;
  trace.scans[1].lower = 6;
  trace.scans[2].lower = 8;
  assert(finish());
  assert(trace.rows[0][2] == Later && trace.rows[1][3] == Queued);
  // A dropped FIFO stamp, a missing scanout, a count outside the
  // completed prefix or a wrapped ring must fail closed.
  trace.copies[3].chunk = 7;
  assert(!finish());
  trace.copies[3].chunk = 9;
  assert(!finish());
  trace.copies[3].chunk = 8;
  trace.scans[2].base = nullptr;
  assert(!finish());
  trace.scans[2].base = &b;
  counts[3] = 46;
  assert(!finish());
  counts[3] = 44;
  assert(!trace.finish(counts.data(), trace.fields));
  assert(!trace.finish(counts.data(), trace.capacity + 1));
  counts.back() = trace.origin + trace.capacity + 1;
  assert(!finish());
}
