# Third-party sources and notices

Dolphin Web builds on the Dolphin Emulator Project and its contributors.
Douglas Whittingham created the [original browser port](https://github.com/dougchansan/wasm-dolphin),
including the PowerPC-to-WebAssembly JIT, first WebGPU backend and Naga
bridge. The [Remenby31 fork][credits] added region compilation and WebGPU
replay optimizations. Dolphin Web uses that fork for both the direct
browser host and the Libretro core.

## Source map

The [runtime pins](scripts/runtime.json) and [EmulatorJS pins](emulatorjs/revisions.json)
identify the upstream revisions. The last column lists files under
`licenses/` in the [local player package](emulatorjs/README.md#stage-a-versioned-local-player-package).
Consult the linked source files for the terms that apply to each component.

| Component | Upstream notices and scope | Packaged notice |
| --- | --- | --- |
| wasm-dolphin | [License declaration][port-terms] and [GPLv2 text][port-license]. The port declares GPL-2.0-or-later and identifies its harness separately as MIT. | `wasm-dolphin.txt` |
| Dolphin | [COPYING][dolphin] describes GPL-2.0-or-later for most original code. Check individual SPDX tags and [license texts][dolphin-licenses]. | `dolphin.txt` |
| Dolphin dependencies | Selected notices from [Externals][externals], including submodules. Each library has its own terms. | `dolphin-libraries.txt` |
| Shader translation | The port's [locked Rust dependencies][crates] include [Naga 26.0.0](https://crates.io/crates/naga/26.0.0) (MIT or Apache-2.0). The package records each registry crate's version, checksum, source and license in `sources.json`. | `naga-dependencies.txt` |
| Emscripten 5.0.7 | [MIT or University of Illinois/NCSA][emscripten]. The [toolchain lock][sdk] identifies the SDK revision and compiler version. | `emscripten.txt` |
| Libretro API | The [header notice][libretro] from The RetroArch team applies specifically to `include/libretro.h`. | `libretro-common.txt` |
| RetroArch | EmulatorJS's [RetroArch fork][retroarch] includes the GPLv3 text. See individual source headers for file-specific terms. | `ejs-retroarch.txt` |
| yxml | Yoran Heling’s [MIT notice][yxml] from the RetroArch XML parser header. | `yxml.txt` |
| IBXM | Martin Cameron’s [BSD-3-Clause notice][ibxm] for the RetroArch module player. | `ibxm.txt` |
| EmulatorJS | [Frontend license][emulatorjs] (GPLv3 text). | `emulatorjs.txt` |
| Touch controls | [nipplejs 0.10.2](https://github.com/yoannmoinet/nipplejs/tree/9fca6e72bb99318d69092075015140179f4e32bf) from the verified npm distribution. | `nipplejs.txt` |
| EmulatorJS build metadata | [Build repository license][build] (GPLv3 text). | `ejs-build.txt` |

The port's [source lock][source-lock] records its Dolphin patches.
Dolphin Web's [staging script](scripts/stage_sources.py) applies further
[local patches](emulatorjs/patches/) to build inputs. The [native benchmark
patch](test/desktop/probe.patch) is for desktop comparisons. Development
tools such as TypeScript and Playwright appear in [package-lock.json](package-lock.json).

## What the local package covers

The [release frontend](scripts/release-frontend.mjs) omits the standalone
demo's 7-Zip decoder, Socket.IO netplay client and optional shader presets.
The browser uses native gzip decompression for a fixed set of verified
core members. The [loader](emulatorjs/release-core.mjs) treats game discs
as raw files. The build still uses 7-Zip to inspect local link outputs.

`npm run bundle:emulatorjs` uses the [notice collector](scripts/emulatorjs-sources.py)
and [bundler](scripts/bundle-emulatorjs.mjs) to produce `sources.json`,
`licenses/` and a file integrity manifest, `manifest.json`. The Dolphin Web
revision in `sources.json` is a digest of selected Git tree entries. See
`components.dolphin-web.verification` for the exact calculation.

Before distributing a build, review the actual files and preserve the
matching source and build instructions. The [private rebuild procedure](release/README.md)
reconstructs the sources for a pinned ROMD player from single-commit
Git packs, the checked header and locked Rust archives. It is a check
on the source inputs. It does not decide redistribution rights.

- Record the Dolphin Web commit alongside the digest. Include the local
  integration, patches, pinned upstream sources and build scripts needed
  to reproduce the shipped core and frontend. The port's [source archive
  instructions][archive] cover its upstream core only.
- Review the [frontend data][data] against the released manifest. The
  development frontend, upstream repositories and release package have
  different inventories. Verify the source, notices and redistribution
  terms for the actual libraries, icons and other assets in each proposed
  distribution. The table indexes collected notices and does not enumerate
  every linked library or asset.
- The `4.2.3-18` player contains 20 inline SVG elements in
  `data/src/emulator.js`, including the touch menu. The context-menu SVG
  retains its Font Awesome Free 6.5.1 credit to Fonticons, Inc. That
  credit alone cannot establish the provenance of the other paths.
  Review the original assets and attribution before distribution, including
  any icons hidden by the embedding application's own controls.
- Keep the full package notices with the player. The [core archive](scripts/package-emulatorjs.mjs)
  carries the port's license as `license.txt`. The [standalone](scripts/stage.mjs)
  and [direct host](scripts/stage-direct.mjs) stages use `DOLPHIN-LICENSE`.
  Those individual files cover only part of the player.

[credits]: https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/README.md#origin-and-credits
[port-terms]: https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/README.md#license
[port-license]: https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/LICENSE
[source-lock]: https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/provenance/dolphin-source.lock.json
[dolphin]: https://github.com/dolphin-emu/dolphin/blob/e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1/COPYING
[dolphin-licenses]: https://github.com/dolphin-emu/dolphin/tree/e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1/LICENSES
[externals]: https://github.com/dolphin-emu/dolphin/tree/e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1/Externals
[crates]: https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/tools/naga-spirv-wgsl/Cargo.lock
[sdk]: https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/provenance/wasm-toolchain.lock.json
[emscripten]: https://github.com/emscripten-core/emscripten/blob/5.0.7/LICENSE
[libretro]: https://github.com/libretro/libretro-common/blob/ae22debd425c33fe355ac2e51d9a140d7e8b3fa6/include/libretro.h
[retroarch]: https://github.com/EmulatorJS/RetroArch/blob/6dd4353937ef48b6ec0bfbdbb15d1c5992d86927/COPYING
[yxml]: https://github.com/EmulatorJS/RetroArch/blob/6dd4353937ef48b6ec0bfbdbb15d1c5992d86927/deps/yxml/yxml.h#L1-L21
[ibxm]: https://github.com/EmulatorJS/RetroArch/blob/6dd4353937ef48b6ec0bfbdbb15d1c5992d86927/deps/ibxm/licence.txt
[emulatorjs]: https://github.com/EmulatorJS/EmulatorJS/blob/e150dc0491ae747028919fb82d6598954976ede6/LICENSE
[build]: https://github.com/EmulatorJS/build/blob/b24e5b535034dc7c3428d76f236d4793881969b6/LICENSE
[archive]: https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/docs/repro-build.md#gpl-corresponding-source
[data]: https://github.com/EmulatorJS/EmulatorJS/tree/e150dc0491ae747028919fb82d6598954976ede6/data
