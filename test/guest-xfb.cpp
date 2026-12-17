// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-deadline.h"
#include <cassert>

using namespace guest_xfb;
static Trace trace;
static std::array<Word, Trace::fields + 2> counts{};

static void handoff() {
  using namespace guest_handoff;
  Chunk retired = 10;
  double clock = 0;
  bool can_run = true;
  const auto read = [&] { return retired; };
  const auto ready = [&] { return can_run; };
  const auto now = [&] { return clock; };
  const auto never = [](unsigned) { assert(false); };

  // Control, a target the GPU already caught and a stalled CP never wait.
  Trial control, drained, blocked;
  assert(control.offer(0, 12, read, ready, now, never));
  assert((control.row(3, true, 11) == Trial::Row{3, 1, Control, 2, 0, 1}));
  assert(drained.offer(250, 10, read, ready, now, never));
  assert(drained.result == Drained);
  can_run = false;
  assert(blocked.offer(250, 12, read, ready, now, never));
  assert(blocked.result == Blocked);
  can_run = true;
  assert(!blocked.offer(250, 12, read, ready, now, never));

  // Charge a late wake before requesting the next slice. Expose the
  // last overshoot even if it crossed the target on the same wake.
  Trial late;
  assert(late.offer(250, 20, read, ready, now, [&](unsigned us) {
    assert(us == (clock ? 30 : 50));
    clock += clock ? 55 : 220;
    retired += 4;
  }));
  assert((late.row(4, true, 25) == Trial::Row{4, 1, Timeout, 10, 8, 10, 2, 80, 275}));
  Trial success;
  assert(success.offer(250, 20, read, ready, now,
      [&](unsigned us) { clock += us + 250; retired += 3; }));
  assert((success.row(5, true, 21) == Trial::Row{5, 1, Reached, 2, 2, 2, 1, 50, 300}));

  Trial stalled, coarse, invalid;
  assert(stalled.offer(250, 30, read, ready, now,
      [&](unsigned us) { clock += us; can_run = false; }));
  assert(stalled.result == Interrupted && stalled.counts.pauses == 1);
  can_run = true;
  assert(coarse.offer(125, 30, read, ready, now, [](unsigned) {}));
  assert(coarse.result == Timeout && coarse.counts.pauses == 3 && coarse.counts.requested_us == 125);
  assert(invalid.offer(250, 30, read, ready, now, [&](unsigned) { --clock; }));
  assert(invalid.result == Invalid && invalid.counts.pauses == 1);

  static guest_deadline::Capture d;
  d.forecast = {100, 5, {21, 21, 3}, true};
  assert(!d.can_offer()); // Warmup.
  d.next_trial = 0;
  assert(d.can_offer());
  d.forecast.observed = d.trial.offer(0, 24, read, ready, now, never);
  assert(!d.can_offer());
  d.interrupt(101, {23, 23, 1});
  d.scanout(6);
  assert((d.handoffs[0] == Trial::Row{6, 1, Control, 3, 0, 2}));
  d.next_trial = Trace::fields - 1;
  d.forecast = {200, 5, {21, 21, 3}, true};
  d.forecast.observed = d.trial.offer(50, 24, read, ready, now, [&](unsigned us) { clock += us; });
  d.forecast = {220, 5, {21, 21, 3}, true}; // Reprogrammed prediction.
  assert(!d.can_offer());
  d.interrupt(220, {23, 23, 1});
  d.scanout(7);
  assert((d.handoffs.back() == Trial::Row{7, 0, Timeout, 3, 0, 0, 1, 50, 50}));
  d.forecast = {300, 5, {21, 21, 3}, true};
  assert(!d.can_offer()); // Last measured scanout has passed.
}

static void deadlines() {
  using namespace guest_deadline;
  constexpr Word n = Trace::fields + 2;
  static Capture d;
  static Trace x;
  static Word totals[n]{};
  const std::uint8_t a{}, b{}, c{};
  x.copy(0, &a, 5);
  x.copy(1, &b, 40);
  x.copy(2, &c, 60);
  d.post(1, 6);
  d.post(2, 42);
  d.post(3, 61);
  d.post(4, 100);  // After the final published swap. Never read this slot.
  for (Word slot = 2; slot < n; ++slot) {
    totals[slot] = slot < 4 ? 1 : slot == 4 ? 2 : 3;
    x.consumed[slot] = slot < 4 ? 8 : slot == 4 ? 49 : 80;
    x.scans[slot - 1] = {slot, slot < 4 ? &a : slot == 4 ? &b : &c, 50, 51};
  }
  d.heads[n - 1] = 3;
  const auto finish = [&] { return x.finish(totals, n) && d.finish(x, totals, n); };
  d.forecast = {100, 5, {10,10,33}, true};
  d.interrupt(104, {40,40,4});
  d.scanout();
  d.windows[1] = d.output;
  d.forecast = {200, 5, {42,42,0}, true};
  d.interrupt(200, {45,45,1});
  d.scanout();
  d.windows[2] = d.output;
  d.forecast = {300, 5, {50,50,10}, false};
  d.interrupt(301, {55,55,5});
  d.scanout();
  d.windows[3] = d.output;
  assert(finish());
  assert((d.rows[0] == Capture::Row{2, NoEdge, Opening, NoTarget}));
  // First interrupt after copy B was submitted before VI. Its chunk
  // has still not begun decoding at VI. The next output selects B.
  assert((d.rows[1] == Capture::Row{3, Candidate, Following, Unique,
      guest_deadline::Queued, guest_deadline::Queued, Retired, guest_deadline::Queued}));
  assert((d.rows[2] == Capture::Row{4, Excluded, Current, Unique, Retired, Retired, Retired, Retired}));
  assert((d.rows[3] == Capture::Row{5, Excluded, Current, Unique, guest_deadline::Queued,
      guest_deadline::Uncertain, guest_deadline::Queued, guest_deadline::Uncertain}));
  d.windows[3].at.pending = 1;
  assert(!finish());  // Submission cannot go backwards.
  d.windows[3].at.pending = 5;
  d.requests[2].chunk = 62;
  assert(finish() && d.rows[3][5] == guest_deadline::Later && d.rows[3][7] == guest_deadline::Later);
  assert(d.rows[4][2] == Unchanged && d.rows.back()[2] == guest_deadline::Tail);

  x.copies[1].base = &c;
  assert(finish() && d.rows[1][3] == NoCopy && d.rows[3][3] == ManyCopies);
  x.copies[1].base = &b;

  // Missing, shared, unpaired and invalid metadata must stay distinct.
  d.forecast = {300, 5, {10,10,33}, true};
  d.interrupt(305, {40,40,4});
  assert(d.active.edge == NoLead);
  d.interrupt(306, {42,42,1});
  assert(d.active.edge == Multiple);
  d.scanout();
  d.windows[1] = d.output;
  d.heads[n - 1] = 2;
  assert(finish() && d.rows[1][4] == Unavailable && d.rows[3][3] == NoRequest);
  d.requests[1] = {3,61};
  assert(finish() && d.rows[2][3] == Shared && d.rows[3][3] == Shared);
  d.requests[1].chunk = 59;
  assert(!finish());
  d.requests[1] = {1,61};
  assert(!finish());
  d.heads[n - 1] = Trace::capacity + 1;
  assert(!finish());
}

int main() {
  handoff();
  deadlines();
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
