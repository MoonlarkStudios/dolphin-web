// SPDX-License-Identifier: GPL-2.0-or-later
#include "emit.h"
#include <cassert>
#include <cstdio>
#include <cstdlib>

using namespace guest_join;

static Body block(std::uint8_t index) {
  using namespace emit_detail;
  Body body{types, imports_prefix, locals, {}, {}};
  leb(body.imports, 24576);
  body.loads[31] = {0x20, 0, 0x28, 2, 0xfc, 1, 0x21, 39};
  // Halt before committing if the caller selected this block.
  body.ops = {0x20, 0, 0x28, 2, 0, 0x41, index, 0x46, 0x04, 0x40, 0x41, 1, 0x0f, 0x0b};
  // Check each kind of scratch, then dirty it for the next block.
  for (std::uint8_t slot = 1; slot <= 62; ++slot) {
    if (slot >= 8 && slot <= 39) continue;
    append(body.ops, {0x20, slot});
    Bytes one{0x41, 1};
    if (slot == 4 || slot == 5) {
      append(body.ops, {0xa7}); // i32.wrap_i64
      one = {0x42, 1};
    } else if (slot == 6 || (slot >= 40 && slot <= 55)) {
      append(body.ops, {0xaa}); // i32.trunc_f64_s
      one = {0x41, 1, 0xb7};
    } else if (slot >= 59) {
      append(body.ops, {0xfd, 0x53}); // v128.any_true
      one = {0x41, 1, 0xfd, 0x11};
    }
    append(body.ops, {0x04, 0x40, 0x00, 0x0b}); // trap on stale scratch
    append(body.ops, one);
    append(body.ops, {0x21, slot});
  }
  if (index == 1 || index == 3) {
    body.loads[0] = {0x20, 0, 0x28, 2, 0x80, 1, 0x21, 8};
    append(body.ops, {0x20, 0, 0x20, 8, 0x41, 1, 0x6a, 0x22, 8, 0x36, 2, 0x80, 1});
  } else if (index == 2) {
    // A gap in the prologues must force a reload even after an uncached write.
    append(body.ops, {0x20, 0, 0x41, 42, 0x36, 2, 0x80, 1});
  }
  // Increment and flush r31, commit the synthetic NPC.
  append(body.ops, {0x20, 0,    0x20, 39,   0x41, 1,    0x6a,  0x22, 39, 0x36,
                    2,    0xfc, 1,    0x20, 0,    0x41, index, 0x36, 2,  4});
  return body;
}

int main(int argc, char** argv) {
  assert(argc == 2);
  const unsigned count = std::atoi(argv[1]);
  const auto a = block(1), b = block(2), c = block(3), d = block(4);
  std::array<const Body*, 4> path{&a, &b, &c, &d};
  auto module = emit(path, count);
  assert(module.skipped == count - 1 && !module.bytes.empty());
  auto reject = [&](unsigned n) {
    const auto failed = emit(path, n);
    assert(failed.bytes.empty() && !failed.skipped);
  };
  reject(0);
  reject(1);
  reject(5);
  path[3] = nullptr;
  reject(4);
  Body bad;
  path[3] = &bad;
  auto invalid = [&](auto modify) {
    bad = d;
    modify(bad);
    reject(4);
  };
  invalid([](Body& x) { x.types[1] ^= 1; });
  invalid([](Body& x) { x.imports[0]++; });
  invalid([](Body& x) { x.locals[9]--; });
  invalid([](Body& x) { x.ops.clear(); });
  invalid([](Body& x) { x.ops.resize(1024 * 1024 + 1); });
  invalid([](Body& x) { x.loads[31].back()--; });
  invalid([](Body& x) { x.loads[31][4] -= 4; });
  invalid([](Body& x) { x.loads[31][5] = 0; });
  invalid([](Body& x) { x.loads[31].pop_back(); });
  path.fill(&bad);
  invalid([](Body& x) { x.imports.pop_back(); });  // All agree on a truncated max.
  invalid([](Body& x) { x.imports[8] ^= 1; });     // Unknown helper.
  invalid([](Body& x) { x.types[1] ^= 1; });
  invalid([](Body& x) { x.locals[9]--; });

  Body full = d;
  for (unsigned reg = 0; reg < 32; ++reg) {
    full.loads[reg] = {0x20, 0, 0x28, 2, static_cast<std::uint8_t>(4 * reg), 0x21,
                       static_cast<std::uint8_t>(8 + reg)};
  }
  path.fill(&full);
  assert(emit(path, 4).skipped == 96);
  return std::fwrite(module.bytes.data(), 1, module.bytes.size(), stdout) == module.bytes.size()
             ? 0
             : 1;
}
