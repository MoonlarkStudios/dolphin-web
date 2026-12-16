// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <algorithm>
#include <cstdint>
#include <vector>
#include "guest-pairs.h"

// The port appends every installed block to its WASM table. No guest code,
// address or table index leaves the worker. Only the census build counts hits.
namespace guest_census {
struct Shape {
  unsigned ops = 0, locals = 0, present = 0, loaded = 0;
  unsigned calls = 0;  // 0 none, 1 integer memory or fma, 2 other, 3 both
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

public:
  static constexpr unsigned limit = 1 << 20;

  void install(unsigned handle, Shape shape) {
    if (!handle || handle >= limit || !shape.ops || shape.loaded > shape.present ||
        shape.present > 32 || shape.locals < 7 + shape.present || shape.locals > 27 + shape.present ||
        shape.calls > 3) {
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
    pairs.freeze();
  }

  void link(Chain& chain, unsigned source, unsigned target) {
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
    pairs.observe(chain, source, target, slots[source].shape.calls);
  }

  PairCounts links() const { return pairs.summarize(); }

  Totals summarize() const {
    Totals total;
    total.errors = errors;
    for (const auto& [shape, hits] : slots) {
      if (!hits) continue;
      ++total.active;
      total.entries += hits;
      total.ops += hits * shape.ops;
      total.locals += hits * shape.locals;
      total.present += hits * shape.present;
      total.loaded += hits * shape.loaded;
      if (shape.loaded < shape.present) total.skipped += hits;
      if (shape.ops <= 8) total.short_blocks += hits;
      total.hottest = std::max(total.hottest, hits);
    }
    return total;
  }
};

inline thread_local Table table;
}  // namespace guest_census
