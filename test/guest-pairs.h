// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <algorithm>
#include <array>
#include <cstdint>
#include <vector>
#include "guest-paths.h"

namespace guest_census {
// Estimate coverage only. Never follow an observed handle or keep a link
// pointer. A chain belongs to one invocation of the callback scanner.
struct Chain {
  unsigned previous = 0;
  bool consumed = false, consumedNoCalls = false, consumedSimple = false;
  Cursor cursor{};
};

struct PairCounts {
  std::uint64_t linked = 0, self = 0, returns = 0, predicted = 0, disjoint = 0;
  std::uint64_t noCalls = 0, simple = 0, selfNoCalls = 0;
  std::uint64_t disjointNoCalls = 0, disjointSimple = 0;
  std::uint64_t untracked = 0;
  unsigned trained = 0, trainedWide = 0;
};

class Pairs {
  struct Edge {
    unsigned target = 0;
    std::uint64_t hits = 0;
  };
  // The pinned link descriptor has two exits. A replacement during
  // warmup can introduce a third handle. Count that loss explicitly.
  std::vector<std::array<Edge, 2>> training;
  struct Selected {
    unsigned target = 0;
    Prediction tier = Prediction::Miss;
  };
  std::vector<Selected> predictions;
  PairCounts counts;
  enum class Phase { Boot, Warmup, Measure } phase = Phase::Boot;

public:
  static constexpr unsigned budget = 256, wideBudget = 1024;

  void restore() {
    *this = {};
    phase = Phase::Warmup;
  }

  void freeze() {
    std::vector<unsigned> sources;
    predictions.resize(training.size());
    for (unsigned i = 0; i < training.size(); ++i) {
      auto& edges = training[i];
      if (edges[1].hits > edges[0].hits) std::swap(edges[0], edges[1]);
      if (edges[0].hits) sources.push_back(i);
    }
    const unsigned n = std::min<std::size_t>(sources.size(), wideBudget);
    std::partial_sort(sources.begin(), sources.begin() + n, sources.end(), [&](unsigned a, unsigned b) {
      const auto x = training[a][0].hits, y = training[b][0].hits;
      return x == y ? a < b : x > y;
    });
    for (unsigned i = 0; i < n; ++i) {
      const auto source = sources[i];
      predictions[source] = {training[source][0].target, i < budget ? Prediction::Hot : Prediction::Wide};
    }
    counts.trained = std::min(n, budget);
    counts.trainedWide = n;
    phase = Phase::Measure;
  }

  bool measuring() const { return phase == Phase::Measure; }

  // The caller bounds both handles by the installation table. Zero breaks
  // adjacency, including fallback dispatches that find a compiled target.
  Prediction observe(Chain& chain, unsigned source, unsigned target, unsigned calls) {
    if (!source || !target || phase == Phase::Boot) {
      chain = {};
      return Prediction::Miss;
    }
    if (phase == Phase::Warmup) {
      if (source >= training.size()) training.resize(source + 1);
      for (auto& edge : training[source]) {
        if (!edge.target || edge.target == target) {
          edge.target = target;
          ++edge.hits;
          return Prediction::Miss;
        }
      }
      ++counts.untracked;
      return Prediction::Miss;
    }
    ++counts.linked;
    if (source == target) ++counts.self;
    else if (chain.previous == target) ++counts.returns;
    if (!calls) {
      ++counts.noCalls;
      if (source == target) ++counts.selfNoCalls;
    }
    if (calls <= 1) ++counts.simple;
    const auto selected = source < predictions.size() ? predictions[source] : Selected{};
    const auto prediction = selected.target == target ? selected.tier : Prediction::Miss;
    const bool hit = prediction == Prediction::Hot;
    if (hit) ++counts.predicted;
    // For A -> B -> C, consuming A/B forbids consuming B/C as well.
    // Score each admission rule independently. A rejected A/B can free B/C.
    chain.previous = source;
    chain.consumed = hit && !chain.consumed;
    chain.consumedNoCalls = hit && !calls && !chain.consumedNoCalls;
    chain.consumedSimple = hit && calls <= 1 && !chain.consumedSimple;
    if (chain.consumed) ++counts.disjoint;
    if (chain.consumedNoCalls) ++counts.disjointNoCalls;
    if (chain.consumedSimple) ++counts.disjointSimple;
    return prediction;
  }

  PairCounts summarize() const { return counts; }
};
}  // namespace guest_census
