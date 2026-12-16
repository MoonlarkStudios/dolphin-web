// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <algorithm>
#include <cstdint>
#include <vector>
#include "guest-pairs.h"
#include "guest-fallthrough.h"

// The port appends every installed block to its WASM table. No guest code,
// address or table index leaves the worker. Only the census build counts hits.
namespace guest_census {
struct Shape {
  unsigned ops = 0, locals = 0;
  Registers gpr{};
  // Bit 0 integer memory, bit 1 other stateful helpers, bit 2 pure FMA.
  unsigned calls = 0;
  BranchShape branch{};
};

struct Totals {
  std::uint64_t entries = 0, ops = 0, locals = 0, present = 0, loaded = 0;
  std::uint64_t skipped = 0, short_blocks = 0, hottest = 0;
  unsigned active = 0, errors = 0;
};

class Table {
  struct Slot {
    Shape shape;
    std::uint64_t hits = 0;
  };
  std::vector<Slot> slots;
  unsigned errors = 0;
  Pairs pairs;
  Paths paths;
  Fallthrough fallthrough;

public:
  static constexpr unsigned limit = 1 << 20;

  void install(unsigned handle, Shape shape) {
    const unsigned present = size(shape.gpr.present);
    if (!handle || handle >= limit || !shape.ops || !shape.gpr.valid() ||
        shape.locals < 7 + present || shape.locals > 27 + present || shape.calls > 7) {
      ++errors;
      return;
    }
    if (handle >= slots.size()) slots.resize(handle + 1);
    if (slots[handle].shape.ops) {
      ++errors;
      return;
    }
    slots[handle].shape = shape;
  }

  void enter(unsigned handle) {
    if (handle < slots.size() && slots[handle].shape.ops)
      ++slots[handle].hits;
    else
      ++errors;
  }

  // Blocks installed before restore and during warmup can still execute.
  void restore() { pairs.restore(); }
  void begin() {
    for (auto& slot : slots) slot.hits = 0;
    paths = {};
    fallthrough = {};
    pairs.freeze();
  }

  void link(Chain& chain, unsigned source, unsigned target, Boundary edge = {}) {
    if (!source || !target) {
      chain = {};
      return;
    }
    if (source >= slots.size() || target >= slots.size() ||
        !slots[source].shape.ops || !slots[target].shape.ops) {
      ++errors;
      chain = {};
      return;
    }
    // Only the interior block would have to admit a continuation.
    const auto& a = slots[source].shape;
    const auto& b = slots[target].shape;
    const unsigned kind = (a.calls & 2) ? 2 : static_cast<unsigned>(a.calls != 0);
    if (edge.executed() & ~a.calls) {
      ++errors;
      chain = {};
      return;
    }
    const auto prediction = pairs.observe(chain, source, target, kind);
    if (pairs.measuring())
      paths.observe(chain.cursor, edge, a.calls, prediction, a.gpr, b.gpr);
  }

  PairCounts links() const { return pairs.summarize(); }
  Paths coverage() const { return paths; }
  Fallthrough branches() const { return fallthrough; }

  // Called once after a dispatch, even when the CPU must return to timing.
  // Only the live static resolver can supply a usable compiled target.
  void finish(bool& consumed, unsigned source, std::uint32_t pc, Flow flow, unsigned target = 0) {
    const bool previous = consumed;
    consumed = false;
    if (!source || !pairs.measuring()) return;
    if (source >= slots.size() || !slots[source].shape.ops) {
      ++errors;
      return;
    }
    const auto& a = slots[source].shape;
    auto& f = fallthrough;
    ++f.complete;
    if (!a.branch.bc) return;
    ++f.branches;
    switch (a.branch.kind) {
    case BodyKind::Control: ++f.control; return;
    case BodyKind::Memory: ++f.memory; return;
    case BodyKind::Floating: ++f.fp; return;
    case BodyKind::Other: ++f.other; return;
    case BodyKind::Integer: break;
    }
    ++f.eligible;
    if (pc == a.branch.taken) { ++f.taken; return; }
    if (pc != a.branch.fall) { ++errors; return; }
    ++f.fall;
    switch (flow) {
    case Flow::Budget: ++f.budget; return;
    case Flow::Stopped: ++f.stopped; return;
    case Flow::Unsafe: ++f.unsafe; return;
    case Flow::Unlinked: ++f.unlinked; return;
    case Flow::Linked: break;
    }
    if (!target) { ++f.partial; return; }
    if (target >= slots.size() || !slots[target].shape.ops) { ++errors; return; }
    const auto& b = slots[target].shape;
    if (b.branch.kind != BodyKind::Integer) { ++f.complex; return; }
    ++f.continued;
    consumed = !previous;
    f.disjoint += consumed;
    // Count all eligible edges, including overlaps. The census emitter
    // suppresses entry loads only for proven overwrites before any read.
    f.writes += size(a.gpr.dirty);
    f.forwarded += size(a.gpr.dirty & b.gpr.loaded);
    f.overwritten += size(a.gpr.dirty & b.gpr.dirty & ~b.gpr.loaded);
  }

  Totals summarize() const {
    Totals total;
    total.errors = errors;
    for (const auto& [shape, hits] : slots) {
      if (!hits) continue;
      ++total.active;
      total.entries += hits;
      total.ops += hits * shape.ops;
      total.locals += hits * shape.locals;
      total.present += hits * size(shape.gpr.present);
      total.loaded += hits * size(shape.gpr.loaded);
      if (shape.gpr.loaded != shape.gpr.present) total.skipped += hits;
      if (shape.ops <= 8) total.short_blocks += hits;
      total.hottest = std::max(total.hottest, hits);
    }
    return total;
  }
};

inline thread_local Table table;
}  // namespace guest_census
