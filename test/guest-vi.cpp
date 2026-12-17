// SPDX-License-Identifier: GPL-2.0-or-later
#include "guest-vi.h"
#include <cassert>

using namespace guest_vi;

int main() {
  constexpr Tick t = Tick{1} << 38;
  trace.record(XfbWrite, 7);  // No prior scanout.
  trace.scanout(41, t);
  trace.record(FinishInterrupt, t + 10);
  trace.scanout(42, t + 20);
  trace.record(FinishAck, t + 20);
  trace.begin();
  trace.record(ViInterrupt, t + 34);
  trace.record(XfbWrite, t + 34);
  trace.scanout(43, t + 40);
  trace.record(FinishInterrupt, t + 41);  // After the last output.
  assert(trace.start == 2 && trace.words() == 12);
  assert((trace.entries[2] == Trace::Entry{43, FinishAck, 0}));
  assert((trace.entries[3] == Trace::Entry{43, ViInterrupt, 14}));
  assert((trace.entries[4] == Trace::Entry{43, XfbWrite, 14}));
  assert((trace.entries[5] == Trace::Entry{43, Scan, 20}));

  // Never publish a partial trace on overflow or a clock reset.
  trace.used = Trace::capacity;
  trace.record(XfbWrite, t + 42);
  assert(!trace.words() && trace.failed);
  trace.restore();
  trace.scanout(1, t);
  trace.scanout(2, t + 1);
  assert(trace.words() == 3);
  trace.record(ViInterrupt, t);
  assert(!trace.words() && trace.failed);
  trace.restore();
  trace.scanout(1, t);
  trace.scanout(2, t + UINT32_MAX + 1);
  assert(!trace.words() && trace.failed);
}
