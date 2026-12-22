// SPDX-License-Identifier: GPL-2.0-or-later
#include <array>
#include <cassert>
#include <cstdint>

using Row = std::array<double, 8>;
static std::array<Row, 2> rows{};
static unsigned next;

static void capture(int memory, const Row& row) {
  assert(unsigned(memory) == next && next < rows.size());
  rows[next++] = row;
}

#define EM_ASM(code, memory, ...) capture(memory, Row{__VA_ARGS__})
#include "counters.h"

int main() {
  using guest_gpr::edge;
  using guest_gpr::entry;
  auto& hot = entry(false, 7, 4, 2);
  hot = 123;  // warmup
  edge(true, 32, 32, 0) = 456;
  guest_gpr::begin();
  assert(hot == 0 && edge(true, 32, 32, 0) == 0);

  constexpr std::uint64_t hits = (std::uint64_t{1} << 32) + 1;
  hot = hits;
  entry(false, 7, 4, 1) = 3;
  entry(false, 0, 0, 0) = 5;
  entry(true, 32, 32, 32) = 2;
  edge(false, 7, 4, 2) = 4;
  edge(true, 32, 32, 0) = 11;
  edge(true, 32, 0, 32) = 13;
  guest_gpr::report();
  assert(next == 2);
  assert((rows[0] == Row{hits + 8, 7 * hits + 21, 4 * hits + 12, 2 * hits + 3, 4, 28, 16, 8}));
  assert((rows[1] == Row{2, 64, 64, 64, 24, 768, 352, 416}));

  next = 0;
  guest_gpr::begin();
  guest_gpr::report();
  assert(next == 2 && rows[0] == Row{} && rows[1] == Row{});
}
