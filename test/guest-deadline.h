// SPDX-License-Identifier: GPL-2.0-or-later
// Mode 29 only. Classify FIFO submission and retirement at the guest's
// VI interrupt and at an earlier opportunity. No new commands.
#pragma once
#include <algorithm>
#include "guest-handoff.h"
#include "guest-xfb.h"

namespace guest_deadline {
using guest_xfb::Word;
using guest_xfb::Chunk;
using guest_xfb::Trace;
constexpr Word lead = 8;  // VI half-lines

enum Edge : Word { NoEdge, Multiple, NoLead, Excluded, Candidate };
enum Target : Word { Opening, Current, Following, Unchanged, Tail };
enum Match : Word { NoTarget, NoCopy, ManyCopies, NoRequest, Shared, Unique };
enum Stage : Word { Unavailable, Retired, Queued, Uncertain, Later };

struct Bracket {
  // As at scanout, sample retirements on both sides of pending distance.
  // A chunk can be decoding or retired but not yet counted. Do not treat
  // that chunk as waiting to be decoded.
  Chunk first{}, last{}, pending{};
  bool valid() const { return last >= first; }
  Stage classify(Chunk chunk) const {
    if (chunk <= first) return Retired;
    if (chunk > last + pending + 1) return Later;
    if (chunk > last + 1 && chunk <= first + pending) return Queued;
    return Uncertain;
  }
};

struct Window {
  Edge edge{};
  Bracket pre{}, at{};
  bool paired{};
};

struct Forecast {
  Chunk due{};
  Word half{};
  Bracket pre{};
  bool eligible{}, observed{};
};

struct Request {
  Word through;  // one past the last observed copy at this interrupt request
  Chunk chunk;
};

struct Capture {
  // The video thread appends once per tagged batch. Only read the prefix
  // published with the existing release-store of the completed swap head.
  std::array<Request, Trace::capacity> requests{};
  std::array<Word, Trace::capacity> heads{};
  Word used{};

  void post(Word through, Chunk chunk) {
    if (used < requests.size()) requests[used++] = {through, chunk};
    else used = Trace::capacity + 1;
  }

  // CPU only. A pre-edge sample is valid for its predicted callback, with
  // less than one half-line of lateness. Never recycle an old prediction.
  Forecast forecast{};
  Window active{}, output{};
  std::array<Window, Trace::fields> windows{};
  using Row = std::array<Word, 8>;
  std::array<Row, Trace::fields> rows{};

  // Arm at the warmup boundary and disarm on the final measured
  // scanout. Preserve trials even if a later forecast replaces this one.
  Word next_trial = Trace::fields;
  guest_handoff::Trial trial{};
  std::array<guest_handoff::Trial::Row, Trace::fields> handoffs{};

  bool can_offer() const {
    return next_trial < Trace::fields && active.edge == NoEdge && trial.result == guest_handoff::NoTrial &&
           forecast.eligible && forecast.pre.valid() && forecast.pre.pending;
  }

  void interrupt(Chunk ticks, Bracket at) {
    const bool paired = ticks >= forecast.due && ticks - forecast.due < forecast.half;
    const Edge edge = active.edge != NoEdge ? Multiple : !paired ? NoLead :
                      forecast.eligible && forecast.pre.pending ? Candidate : Excluded;
    active = {edge, forecast.pre, at, edge == Candidate && forecast.observed};
    forecast = {};
  }

  void scanout(Word vi = 0) {
    if (next_trial < Trace::fields) {
      handoffs[next_trial++] = trial.row(vi, active.paired, active.at.first);
      trial = {};
    }
    output = active;
    active = {};
    forecast = {};
  }

  // The video thread can process a copy before the CPU's preceding swap
  // is presented. Search the same two-swap span as guest_xfb::Trace::next.
  // A held base uses the next change as a hypothesis, not proof of intent.
  bool finish(const Trace& xfb, const Word* counts, Word end) {
    if (end <= Trace::fields || end > Trace::capacity) return false;
    const Word first = end - Trace::fields, total = heads[end - 1];
    if (total > Trace::capacity) return false;
    const Word last = counts[end - 1] - xfb.origin;
    if (last > Trace::capacity) return false;
    for (Word i = 0; i < total; ++i) {
      const auto& r = requests[i];
      if (!r.through || r.through > last || r.chunk < xfb.copies[r.through - 1].chunk ||
          r.chunk > xfb.consumed[end - 1] ||
          (i && (r.through <= requests[i - 1].through || r.chunk < requests[i - 1].chunk)))
        return false;
    }
    for (Word i = 0; i < Trace::fields; ++i) {
      const auto& window = windows[i];
      if (!window.at.valid() || !window.pre.valid() ||
          (window.edge >= Excluded && (window.pre.last > window.at.first ||
           window.pre.first + window.pre.pending > window.at.last + window.at.pending + 1)))
        return false;
      const auto& current = xfb.scans[i + 1];
      auto& row = rows[i];
      row = {current.vi, window.edge, Opening, NoTarget};
      if (!i) continue;
      const bool held = current.base == xfb.scans[i].base;
      if (held && i + 1 == Trace::fields) { row[2] = Tail; continue; }
      const Word change = i + (held ? 1 : 0);
      const auto base = xfb.scans[change + 1].base;
      if (held && base == current.base) { row[2] = Unchanged; continue; }
      row[2] = held ? Following : Current;
      const Word start = counts[first + change - 2] - xfb.origin;
      const Word stop = counts[first + change] - xfb.origin;
      if (start > stop || stop > last) return false;
      Word index = stop;
      row[3] = NoCopy;
      for (Word j = start; j < stop; ++j) {
        if (xfb.copies[j].base != base) continue;
        if (index != stop) { row[3] = ManyCopies; break; }
        index = j;
      }
      if (index == stop || row[3] == ManyCopies) continue;
      const auto begin = requests.begin(), limit = begin + total;
      const auto tag = std::upper_bound(begin, limit, index,
          [](Word copy, const Request& r) { return copy < r.through; });
      row[3] = tag == limit ? NoRequest :
          tag->through - (tag == begin ? 0 : (tag - 1)->through) > 1 ? Shared : Unique;
      const auto classify = [&](const Bracket& b, unsigned offset) {
        row[offset] = b.classify(xfb.copies[index].chunk);
        if (row[3] == Unique) row[offset + 1] = b.classify(tag->chunk);
      };
      if (window.edge >= Excluded) classify(window.pre, 4);
      if (window.edge >= NoLead) classify(window.at, 6);
    }
    return true;
  }
};
}  // namespace guest_deadline
