// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <cstdint>
#include <cstdlib>

namespace dolphin_web
{
// The producer calls this only after acquiring room for the entire write.
// The zero-initialized slot owns its bind-group description until the
// consumer advances read past it. Replay decodes the bytes synchronously
// and retains GPU objects separately. Other opcodes use different storage.
template <typename Record, typename Op, typename Release = decltype(&std::free)>
inline void ReplaceCommand(Record& slot, const Record& next, Op bind_group, Release release = std::free)
{
  static_assert(sizeof(slot.arg.u[1]) >= sizeof(std::uintptr_t),
                "Bind-group descriptions require a complete pointer in one command word");
  if (slot.op == static_cast<std::uint32_t>(bind_group))
    release(reinterpret_cast<void*>(static_cast<std::uintptr_t>(slot.arg.u[1])));
  slot = next;
}
}  // namespace dolphin_web
