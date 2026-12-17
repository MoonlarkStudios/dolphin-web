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

  trace.restore();
  trace.scanout(1, t);
  // A burst may exceed the per-field average without losing any events.
  trace.deliver(false, false, t + 1);
  trace.deliver(true, true, t + 2);
  trace.record(TokenInterrupt, t + 2);
  trace.record(TokenAck, t + 3);
  for (unsigned i = 0; i < 200; ++i) trace.deliver(true, false, t + 4);
  trace.scanout(2, t + 5);
  assert(trace.words() == 406 * 3);
  assert((trace.entries[0] == Trace::Entry{2, FinishDelivery, 1}));
  assert((trace.entries[1] == Trace::Entry{2, FinishMasked, 1}));
  assert((trace.entries[2] == Trace::Entry{2, TokenDelivery, 2}));
  assert((trace.entries[3] == Trace::Entry{2, TokenInterrupt, 2}));
  assert((trace.entries[4] == Trace::Entry{2, TokenAck, 3}));
  assert((trace.entries[403] == Trace::Entry{2, TokenDelivery, 4}));
  assert((trace.entries[404] == Trace::Entry{2, TokenMasked, 4}));

  // A copy tags only the first interrupt request. Later requests may
  // coalesce into the same batch before delivery or acknowledgement.
  trace.restore();
  trace.scanout(1, t);
  CopyToken tag;
  assert(!tag.request());
  assert(!tag.take());
  tag.copied.store(true);
  assert(tag.request());
  assert(!tag.request());
  trace.interrupt(tag.queued.load(), t + 1);
  trace.deliver(true, false, t + 2, tag.take());
  trace.deliver(true, true, t + 2, tag.take());
  assert(trace.post_copy && !tag.queued.load());
  trace.interrupt(tag.queued.load(), t + 3);
  trace.token_read(true, t + 4);
  for (unsigned i = 0; i < Trace::capacity; ++i) trace.token_read(true, t + 5);
  tag.copied.store(true);
  tag.request();
  trace.interrupt(tag.queued.load(), t + 6);
  trace.token_ack(t + 7);
  assert(trace.acknowledged);
  trace.token_read(false, t + 8);
  trace.token_read(false, t + 9);
  trace.interrupt(tag.queued.load(), t + 10);
  trace.scanout(2, t + 11);
  assert(!trace.acknowledged);
  const Event observed[] = {ViQueued, TokenDelivery, TokenMasked, PostCopyDelivery,
                            TokenDelivery, ViLatched, TokenRead, PostCopyRead, TokenReread,
                            ViBoth, TokenAck, PostCopyAck, TokenPoll, TokenReread, ViQueued, Scan};
  assert(trace.words() == 3 * std::size(observed));
  for (unsigned i = 0; i < std::size(observed); ++i) assert(trace.entries[i][1] == observed[i]);
  assert(!trace.post_copy && tag.take() && !tag.take());
  tag.copied.store(true);
  tag.request();
  tag.copied.store(true);
  tag.restore();
  tag.request();
  assert(!tag.take());
  trace.deliver(true, true, t + 12, true);
  trace.restore();
  assert(!trace.post_copy);

  // Never publish a partial trace on overflow or a clock reset.
  trace.scanout(1, t);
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
