// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <algorithm>
#include <cstddef>
#include <cstring>
#include <vector>

#define SPV_ENABLE_UTILITY_CODE
#include "spirv.hpp11"
#undef SPV_ENABLE_UTILITY_CODE

namespace dolphin_web {
// Only for the pinned glslang builder's own release GLSL output. This is
// not a SPIR-V reader for arbitrary modules. The builder writes one block
// of source and name instructions, none of which defines a result ID.
// Validate the shape before changing anything so the optimizer can always
// take over, including for extensions and source-level debugging.
inline bool strip_glsl_names(std::vector<unsigned>& words) {
  using Op = spv::Op;
  constexpr size_t header = 5;
  constexpr unsigned spirv10 = 0x10000;
  constexpr unsigned glslang = (8u << 16) | 11u;  // Tool ID and generator revision.
  if (words.size() <= header || words[0] != spv::MagicNumber || words[1] != spirv10 ||
      words[2] != glslang || words[3] < 2 || words[4] != 0)
    return false;

  size_t begin = 0, end = 0;
  unsigned bound = 1;
  bool imported = false;
  for (size_t i = header; i < words.size();) {
    const size_t count = words[i] >> spv::WordCountShift;
    if (count == 0 || count > words.size() - i) return false;
    const auto op = static_cast<Op>(words[i] & spv::OpCodeMask);
    if (op > Op::OpImageSparseRead) return false;
    switch (op) {
    case Op::OpExtInstImport:
      if (imported || count != 6 ||
          std::memcmp(&words[i + 2], "GLSL.std.450", sizeof("GLSL.std.450")) != 0)
        return false;
      imported = true;
      break;
    case Op::OpSource:
      if (!imported || begin || count != 3 ||
          words[i + 1] != static_cast<unsigned>(spv::SourceLanguage::GLSL))
        return false;
      begin = i;
      end = i + count;
      break;
    case Op::OpSourceExtension:
    case Op::OpName:
    case Op::OpMemberName:
      if (end != i || count < 2 || (op == Op::OpName && count < 3) ||
          (op == Op::OpMemberName && count < 4))
        return false;
      end = i + count;
      break;
    case Op::OpNop:
    case Op::OpSourceContinued:
    case Op::OpString:
    case Op::OpLine:
    case Op::OpNoLine:
    case Op::OpTypeForwardPointer:
    case Op::OpExtension:
      return false;
    default:
      break;
    }
    // SPIRV-Tools recomputes the bound. An unreachable final label
    // can reserve IDs in the builder that never reach the module.
    bool result, typed;
    spv::HasResultAndType(op, &result, &typed);
    if (result) {
      const size_t index = typed ? 2 : 1;
      if (index >= count || !words[i + index] || words[i + index] >= words[3]) return false;
      bound = std::max(bound, words[i + index] + 1);
    }
    i += count;
  }
  if (!begin || end == words.size() || bound == 1) return false;
  words[3] = bound;
  words.erase(words.begin() + begin, words.begin() + end);
  return true;
}
}  // namespace dolphin_web
