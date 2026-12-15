// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <atomic>
#include <cstdint>

class PointerWrap;

namespace desktop_replay {
// The GPU can deserialize this on a separate thread. Restrict the special
// format to the exact reader used for a requested browser checkpoint. Native
// saves, undo buffers and ordinary desktop loads retain their native format.
inline std::atomic<const PointerWrap*> browser_reader{nullptr};

// PointerWrap::DoPointer stores ptrdiff_t. The WASM build writes two signed
// 32-bit offsets, while the native x86-64 reader normally consumes 16 bytes.
template <typename Reader>
void read_fifo(Reader& p, std::uint8_t* base, std::uint32_t size,
               std::uint8_t*& write, std::uint8_t*& read) {
  std::int32_t w = 0, r = 0;
  p.Do(w);
  p.Do(r);
  if (!p.IsReadMode() || r < 0 || w < r || static_cast<std::uint32_t>(w) > size) {
    p.SetMeasureMode();
    return;
  }
  write = base + w;
  read = base + r;
}
}  // namespace desktop_replay
