// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <algorithm>
#include <array>
#include <cstdint>
#include <initializer_list>
#include <string_view>
#include <vector>

namespace guest_join {
using Bytes = std::vector<std::uint8_t>;

// Captured at emission boundaries in BuildWasmCachedInterpreterBlock. Only
// ordinary fixed-frame blocks with eager GPR caching can supply this contract.
struct Body {
  Bytes types;
  Bytes imports;
  Bytes locals;
  std::array<Bytes, 32> loads;
  Bytes ops; // Includes all side exits, dirty flushes and NPC, excludes normal return.
};

struct Module {
  Bytes bytes;
  unsigned skipped = 0;
};

namespace emit_detail {
inline void append(Bytes& out, const Bytes& bytes) {
  out.insert(out.end(), bytes.begin(), bytes.end());
}

inline void leb(Bytes& out, std::uint32_t value) {
  while (value >= 128) {
    out.push_back((value & 127) | 128);
    value >>= 7;
  }
  out.push_back(value);
}

// Require exactly one canonical unsigned LEB in [start, end).
inline bool read_leb(const Bytes& bytes, unsigned start, unsigned end, std::uint32_t& value) {
  if (end > bytes.size() || end <= start || end - start > 5 ||
      (bytes[end - 1] == 0 && end - start > 1))
    return false;
  value = 0;
  for (unsigned i = start; i < end; ++i) {
    const std::uint32_t byte = bytes[i];
    if ((byte >= 128) != (i + 1 < end) || (i - start == 4 && byte > 15)) return false;
    value |= (byte & 127) << (7 * (i - start));
  }
  return true;
}

inline void env_import(Bytes& imports, std::string_view name, std::uint8_t type) {
  imports.insert(imports.end(), {3, 'e', 'n', 'v'});
  leb(imports, name.size());
  imports.insert(imports.end(), name.begin(), name.end());
  imports.insert(imports.end(), {0, type});
}

// Fail closed if the pinned block ABI changes. In particular, function import
// indices exclude the shared memory and local.get 0 is the state pointer.
inline const Bytes types = {
    5,
    0x60, 1, 0x7f, 1, 0x7f,
    0x60, 2, 0x7f, 0x7f, 1, 0x7f,
    0x60, 3, 0x7f, 0x7f, 0x7f, 0,
    0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f,
    0x60, 4, 0x7c, 0x7c, 0x7c, 0x7f, 1, 0x7c};
inline const Bytes locals = {8, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c,
                             3, 0x7f, 4, 0x7b};
inline const Bytes imports_prefix = [] {
  Bytes imports{17};
  env_import(imports, "read_u32", 1);
  env_import(imports, "write_u32", 2);
  env_import(imports, "read_u8", 1);
  env_import(imports, "write_u8", 2);
  env_import(imports, "read_u16", 1);
  env_import(imports, "write_u16", 2);
  for (const auto name : {"lfs", "stfs", "lfd", "fmr", "system", "fp", "fctiwz", "interpret"})
    env_import(imports, name, 3);
  env_import(imports, "fastcheck_gpfifo", 2);
  env_import(imports, "fma", 4);
  imports.insert(imports.end(), {3, 'e', 'n', 'v', 6, 'm', 'e', 'm', 'o', 'r', 'y', 2, 3, 1});
  return imports;
}();

inline bool valid_imports(const Bytes& imports) {
  std::uint32_t pages;
  return imports.size() > imports_prefix.size() && imports.size() <= imports_prefix.size() + 3 &&
         std::equal(imports_prefix.begin(), imports_prefix.end(), imports.begin()) &&
         read_leb(imports, imports_prefix.size(), imports.size(), pages) && pages && pages <= 65536;
}

inline bool valid_load(const Bytes& load, unsigned reg, std::uint32_t& base) {
  // local.get 0; i32.load align=2 offset=(base+4*reg); local.set (8+reg)
  std::uint32_t offset;
  if (load.size() < 7 || load.size() > 11 || load[0] != 0x20 || load[1] != 0 || load[2] != 0x28 ||
      load[3] != 2 || load[load.size() - 2] != 0x21 || load.back() != 8 + reg ||
      !read_leb(load, 4, load.size() - 2, offset) || offset < 4 * reg || offset % 4)
    return false;
  if (base == UINT32_MAX) base = offset - 4 * reg;
  return base <= UINT32_MAX - 127 && offset - 4 * reg == base;
}

// Each block used to start in a fresh function. Restore zero initialization
// for every non-GPR local, including FP and SIMD scratch, after a taken edge.
inline void reset_scratch(Bytes& code) {
  auto clear = [&](unsigned first, unsigned last, std::initializer_list<std::uint8_t> zero) {
    code.insert(code.end(), zero);
    for (unsigned i = first; i <= last; ++i) {
      code.push_back(i == last ? 0x21 : 0x22); // local.set / local.tee
      code.push_back(i);
    }
  };
  clear(1, 3, {0x41, 0});
  clear(4, 5, {0x42, 0});
  clear(6, 6, {0x41, 0, 0xb7}); // f64.convert_i32_s
  clear(7, 7, {0x41, 0});
  clear(40, 55, {0x41, 0, 0xb7});
  clear(56, 58, {0x41, 0});
  clear(59, 62, {0x41, 0, 0xfd, 0x11}); // i32x4.splat
}

inline void section(Bytes& module, std::uint8_t id, const Bytes& payload) {
  module.push_back(id);
  leb(module, payload.size());
  append(module, payload);
}
} // namespace emit_detail

// path_next(state) charges the completed block. It may only return true if
// state still matches the flushed locals. False returns 2 (already charged).
// The last block and ordinary halt exits use their original return convention.
inline Module emit(const std::array<const Body*, 4>& bodies, unsigned n) {
  using namespace emit_detail;
  if (n < 2 || n > bodies.size() || !bodies[0] || bodies[0]->types != types ||
      !valid_imports(bodies[0]->imports))
    return {};

  unsigned capacity = locals.size() + 3;
  for (unsigned b = 0; b < n; ++b) {
    const auto* body = bodies[b];
    if (!body || body->types != types || body->imports != bodies[0]->imports ||
        body->locals != locals || body->ops.empty() || body->ops.size() > 1024 * 1024)
      return {};

    // At most 11 bytes per load and 128 bytes for the guard and scratch.
    capacity += body->ops.size() + 32 * 11 + 128;
  }

  Module result;
  Bytes code;
  code.reserve(capacity);
  append(code, locals);
  std::uint32_t base = UINT32_MAX;
  for (unsigned b = 0; b < n; ++b) {
    const auto* body = bodies[b];
    if (b) {
      // if (!path_next(state)) return 2;
      code.insert(code.end(), {0x20, 0, 0x10, 16, 0x45, 0x04, 0x40, 0x41, 2, 0x0f, 0x0b});
      reset_scratch(code);
    }
    for (unsigned reg = 0; reg < body->loads.size(); ++reg) {
      const auto& load = body->loads[reg];
      if (load.empty()) continue;
      if (!valid_load(load, reg, base)) return {};
      // Only a directly preceding initializer proves this slot is live.
      if (b && bodies[b - 1]->loads[reg] == load)
        ++result.skipped;
      else
        append(code, load);
    }
    append(code, body->ops);
  }
  code.insert(code.end(), {0x41, 0, 0x0b});

  Bytes imports = bodies[0]->imports;
  ++imports[0];
  env_import(imports, "path_next", 0);
  auto& bytes = result.bytes;
  bytes.reserve(code.size() + imports.size() + types.size() + 64);
  bytes = {0, 'a', 's', 'm', 1, 0, 0, 0};
  section(bytes, 1, types);
  section(bytes, 2, imports);
  section(bytes, 3, {1, 0});
  section(bytes, 7, {1, 1, 'f', 0, 17});
  // Write the code section directly to avoid another full copy.
  Bytes length;
  leb(length, code.size());
  bytes.push_back(10);
  leb(bytes, 1 + length.size() + code.size());
  bytes.push_back(1);
  append(bytes, length);
  append(bytes, code);
  return result;
}
} // namespace guest_join
