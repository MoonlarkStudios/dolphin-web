// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <algorithm>
#include <array>
#include <cstdint>
#include <vector>

namespace guest_join {
struct Path {
  std::array<unsigned, 4> handles{};
  unsigned length = 0;
};

// A prediction is never permission to execute. The caller observes only
// eligible warmup edges and must resolve each link again at execution time.
class Selector {
  struct Edge {
    unsigned target = 0;
    std::uint64_t hits = 0;
  };
  // A static descriptor has at most two exits. Cache replacement can
  // introduce additional handles during warmup. Count those separately.
  using Row = std::array<Edge, 2>;
  static constexpr unsigned pageSize = 256;
  std::vector<std::vector<Row>> pages;
  std::uint64_t invalid_count = 0, untracked_count = 0;

  const Edge& best(unsigned source) const {
    const auto& row = pages[source / pageSize][source % pageSize];
    return row[1].hits > row[0].hits ? row[1] : row[0]; // First observed wins ties.
  }

public:
  static constexpr unsigned limit = 1u << 20, budget = 1024;
  std::uint64_t invalid() const { return invalid_count; }
  std::uint64_t untracked() const { return untracked_count; }

  void observe(unsigned source, unsigned target) {
    if (!source || !target || source >= limit || target >= limit) {
      ++invalid_count;
      return;
    }
    // Table handles may start far above zero. Allocate only touched pages.
    const auto index = source / pageSize;
    if (index >= pages.size()) pages.resize(index + 1);
    auto& page = pages[index];
    if (page.empty()) page.resize(pageSize);
    for (auto& edge : page[source % pageSize]) {
      if (!edge.target || edge.target == target) {
        edge.target = target;
        ++edge.hits;
        return;
      }
    }
    ++untracked_count;
  }

  std::vector<Path> choose(unsigned max_paths) const {
    if (!max_paths) return {};
    std::vector<unsigned> sources;
    for (unsigned i = 0; i < pages.size(); ++i)
      for (unsigned j = 0; j < pages[i].size(); ++j)
        if (pages[i][j][0].hits) sources.push_back(i * pageSize + j);

    const auto hotter = [&](unsigned a, unsigned b) {
      const auto x = best(a).hits, y = best(b).hits;
      return x == y ? a < b : x > y;
    };
    if (sources.size() > budget) {
      std::nth_element(sources.begin(), sources.begin() + budget, sources.end(), hotter);
      sources.resize(budget);
    }
    std::sort(sources.begin(), sources.end());

    std::vector<Path> paths;
    for (unsigned source : sources) {
      Path path{{source}, 1};
      // Only the three interior sources need a prediction. A cycle is
      // valid and still terminates at the same four-block limit.
      while (path.length < path.handles.size() &&
             std::binary_search(sources.begin(), sources.end(), source)) {
        source = best(source).target;
        path.handles[path.length++] = source;
      }
      if (path.length == path.handles.size()) paths.push_back(path);
    }
    // Rank by the least frequent edge, then the entry edge and handle.
    // These are marginal counts, not observations of a whole path.
    const auto support = [&](const Path& path) {
      const auto& h = path.handles;
      return std::min({best(h[0]).hits, best(h[1]).hits, best(h[2]).hits});
    };
    std::sort(paths.begin(), paths.end(), [&](const Path& a, const Path& b) {
      const auto x = support(a), y = support(b);
      return x == y ? hotter(a.handles[0], b.handles[0]) : x > y;
    });
    if (paths.size() > max_paths) paths.resize(max_paths);
    return paths;
  }
};
}  // namespace guest_join
