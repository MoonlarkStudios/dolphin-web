# SPDX-License-Identifier: GPL-2.0-or-later
"""Instrument a disposable, already staged Linux x86-64 NoGUI replay tree."""
from hashlib import sha256
from pathlib import Path

HERE = Path(__file__).resolve().parent
CACHE = "9c687c11d1c1738ff39340fd98768b5c4a098de9b32d7ad3b67d16475ca248ca"
REPLAY = "e2130149a994aa5021c587e3838e4beac946eded185d7c7dc03b5befc94f660b"


def read_pinned(path, digest):
    data = path.read_bytes()
    if sha256(data).hexdigest() != digest:
        raise SystemExit(f"Unexpected machine probe source: {path.name}")
    return data.decode()


def once(text, original, replacement):
    if text.count(original) != 1:
        raise SystemExit("Ambiguous machine probe insertion point")
    return text.replace(original, replacement)


def instrument(src: Path):
    """Run after test/desktop/stage.py. Leave the regular build untouched."""
    if (src / ".git").exists():
        raise SystemExit("Expected a disposable source archive")
    core = src / "Source/Core/Core"
    replay = core / "DesktopReplay.h"
    cache = core / "PowerPC/JitCommon/JitCache.cpp"
    profile = core / "NativeProfile.h"
    if profile.exists():
        raise SystemExit("Native profile already present")
    include = '#include "Core/NativeProfile.h"\n'
    hooks = read_pinned(replay, REPLAY)
    hooks = once(hooks, '#include "guest-replay.h"', include + '#include "guest-replay.h"')
    hooks = once(hooks, "  if (i == fields) {",
                 "  if (i == 0) native_profile::begin();\n"
                 "  if (i == fields) {\n    native_profile::finish(system);")
    blocks = read_pinned(cache, CACHE)
    blocks = once(blocks, '#include "Core/Host.h"', include + '#include "Core/Host.h"')
    blocks = once(blocks, "if (m_jit.IsDebuggingEnabled())",
                  "if (m_jit.IsDebuggingEnabled() || native_profile::requested())")
    blocks = once(blocks, "  const Common::Symbol* symbol = nullptr;",
                  "  native_profile::publish(block);\n  const Common::Symbol* symbol = nullptr;")
    destroy = "void JitBaseBlockCache::DestroyBlock(JitBlock& block)\n{"
    blocks = once(blocks, destroy, destroy + "\n  native_profile::retire(block);")
    profile.write_bytes((HERE / profile.name).read_bytes())
    replay.write_text(hooks)
    cache.write_text(blocks)
