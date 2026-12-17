// SPDX-License-Identifier: GPL-2.0-or-later
#include "../platform/webgpu-command-slot.h"

#include <array>
#include <cassert>
#include <cstdint>
#include <initializer_list>
#include <set>

namespace
{
enum class Op : std::uint32_t { Upload = 4, BindGroup = 11, Shader = 12 };
struct Record
{
  std::uint32_t op;
  struct
  {
    std::uintptr_t u[2];
  } arg;
};

Record Make(Op op, std::uintptr_t payload)
{
  return {static_cast<std::uint32_t>(op), {{0, payload}}};
}
}  // namespace

int main()
{
  // Model the producer's single capacity check before either publication
  // path. A reader may still hold every byte up to that boundary.
  std::array<Record, 4> ring{};
  std::uint32_t write = UINT32_MAX - 1;
  std::uint32_t read = write;
  std::set<std::uintptr_t> live;
  auto release = [&](void* ptr) {
    assert(live.erase(reinterpret_cast<std::uintptr_t>(ptr)) == 1);
  };
  auto push = [&](std::initializer_list<Record> records) {
    if (records.size() > ring.size() || write - read > ring.size() - records.size())
      return false;
    for (const auto& rec : records)
    {
      if (rec.op == static_cast<std::uint32_t>(Op::BindGroup))
        assert(live.insert(rec.arg.u[1]).second);
      dolphin_web::ReplaceCommand(ring[write++ % ring.size()], rec, Op::BindGroup, release);
    }
    assert(live.size() <= ring.size());
    return true;
  };
  const Record upload = Make(Op::Upload, 100);
  const Record shader = Make(Op::Shader, 101);
  assert(push({Make(Op::BindGroup, 1), Make(Op::BindGroup, 2), upload, shader}));
  assert(write == 2);
  ++read;
  assert(!push({upload, shader}));
  assert((live == std::set<std::uintptr_t>{1, 2}));
  assert(push({upload}));
  assert((live == std::set<std::uintptr_t>{2}));
  assert(!push({Make(Op::BindGroup, 3)}));
  read = write;
  assert(push({upload, upload, upload}));
  assert(live.empty());
  for (std::uintptr_t id = 10; id < 10010; ++id)
  {
    read = write;
    assert(push({Make(Op::BindGroup, id)}));
  }
  read = write;
  assert(push({upload, shader, upload, shader}));
  assert(live.empty());

  // The real release policy receives the original pointer, never the
  // opaque resource id. Exercise it under the native memory sanitizer too.
  auto slot = Make(Op::BindGroup, reinterpret_cast<std::uintptr_t>(std::malloc(332)));
  assert(slot.arg.u[1]);
  dolphin_web::ReplaceCommand(slot, shader, Op::BindGroup);
  assert(slot.arg.u[1] == 101);
}
