// SPDX-License-Identifier: GPL-2.0-or-later
// Test-only pipe for the block sections captured by oracle.mjs.
#include "emit.h"
#include <cstdio>

using namespace guest_join;

static bool read_part(Bytes& bytes, unsigned limit) {
  std::uint8_t size[4];
  if (std::fread(size, 1, 4, stdin) != 4) return false;
  const auto length = size[0] | size[1] << 8 | size[2] << 16 | std::uint32_t{size[3]} << 24;
  if (length > limit) return false;
  bytes.resize(length);
  return !length || std::fread(bytes.data(), 1, length, stdin) == length;
}

int main() {
  const int count = std::getchar();
  if (count < 2 || count > 4) return 1;

  std::array<Body, 4> storage;
  std::array<const Body*, 4> path{};
  for (int i = 0; i < count; ++i) {
    auto& b = storage[i];
    if (!read_part(b.types, 256) || !read_part(b.imports, 1024) || !read_part(b.locals, 256))
      return 1;
    for (auto& load : b.loads)
      if (!read_part(load, 11)) return 1;
    if (!read_part(b.ops, 1024 * 1024)) return 1;
    path[i] = &b;
  }
  if (std::getchar() != EOF || std::ferror(stdin)) return 1;

  const auto module = emit(path, count);
  if (module.bytes.empty() || std::putchar(module.skipped) == EOF) return 1;
  return std::fwrite(module.bytes.data(), 1, module.bytes.size(), stdout) == module.bytes.size() ? 0 : 1;
}
