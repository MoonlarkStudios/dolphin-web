// SPDX-License-Identifier: GPL-2.0-or-later
// Guest worker only. Never persist these modules or publish them to the
// ordinary block cache. Their last import depends on the active scanner.
EM_JS(int, DolphinWeb_InstallGuestJoin,
      (const unsigned char* ptr, int length, const int* functions), {
  try {
    const mod = new WebAssembly.Module(HEAPU8.slice(ptr, ptr + length));
    const env = {memory: wasmMemory};
    let i = 0;
    for (const entry of WebAssembly.Module.imports(mod)) {
      if (entry.kind !== "function") continue;
      if (i >= 17) return 0;
      env[entry.name] = wasmTable.get(HEAPU32[(functions >>> 2) + i++]);
    }
    if (i !== 17) return 0;
    const fn = new WebAssembly.Instance(mod, {env}).exports.f;
    const handle = wasmTable.grow(1);
    wasmTable.set(handle, fn);
    return handle;
  } catch {
    return 0;
  }
});

extern "C" void DolphinGuestJoinCompile() {
  const auto start = emscripten_get_now();
  auto& joins = guest_join::session;
  joins.freeze([&](const guest_join::Bytes& bytes) {
    return DolphinWeb_InstallGuestJoin(bytes.data(), bytes.size(), joins.functions.data());
  });
  joins.compileMs = emscripten_get_now() - start;
}
