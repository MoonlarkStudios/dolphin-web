# Run Dolphin in EmulatorJS

Dolphin Web builds a threaded EmulatorJS package from the [Dolphin Libretro adapter](../libretro/core.cpp) and the [EmulatorJS RetroArch fork](https://github.com/EmulatorJS/RetroArch/tree/6dd4353937ef48b6ec0bfbdbb15d1c5992d86927). EmulatorJS 4.2.3 loads the package using its standard core loader and GameManager.

## Build and play

Use Linux x86-64, Node 22 or newer, npm, Git, GNU Make, Python 3.11 or newer, rustup and 7-Zip (`7z`). Start with the [Libretro source build prerequisites](../libretro/README.md#build-on-linux-x86-64). Complete the pinned Dolphin checkout, upstream reproducible source build, npm setup and header download. Keep `DOLPHIN_SOURCE` set if using a checkout outside `vendor/wasm-dolphin`. The build uses the fork's Emscripten 5.0.7 toolchain and the [workspace Rust pin](../compiler/rust-toolchain.toml).

From the project root, run the following commands.

```sh
npm run check:compiler
npm run fetch:emulatorjs
npm run check:upstream
npm run build:emulatorjs
npm run demo:emulatorjs
```

Open [the local player](http://127.0.0.1:8082/) in Chromium. Choose a renderer before **Open disc**, then select a GameCube RVZ, ISO or GCM. A missing hardware adapter or a lost device stops the WebGPU session. Choose **Close** to reload the document and select another renderer. This also releases the emulation threads and session filesystem.

| Renderer | Test setting | Output |
| --- | --- | --- |
| Software (default) | `RENDERER=software` | Dolphin CPU framebuffer to RetroArch |
| WebGPU · Direct (worker) | `RENDERER=webgpu-worker` | Dedicated RetroArch worker and separate GPU presenter |
| WebGPU · Direct | `RENDERER=webgpu` | GPU worker presents to the EmulatorJS canvas |
| WebGPU · Readback | `RENDERER=webgpu-readback` | Phase 3F GPU output copied back to RetroArch |

The EmulatorJS toolbar provides controller settings, pause, restart and state controls. Restart taps the emulated reset button for half a second.

The default save location is **Download**. **Keep in Browser** writes to IndexedDB for the current origin. Each key uses the game ID, disc number, revision and file extension. Renaming a file keeps its key. Modified images that share all four values share a key too. The old demo used one key per extension, so export any old browser save with the old player before switching. The new player leaves those ambiguous entries untouched. Keep a downloaded backup since the stock toolbar can announce success before the write or load completes.

The fetch command stages missing [pinned checkouts](revisions.json) in temporary directories under ignored `vendor/` and moves them into place after checkout. Retry the same command after an interrupted fetch. It refuses mismatched revisions and tracked edits. The build regenerates the standalone Libretro pair, builds RetroArch separately, checks both interfaces in the staged archive and creates the following files under ignored `emulatorjs-build/`.

| Local output | EmulatorJS location |
| --- | --- |
| `dolphin-thread-wasm.data` | `data/cores/dolphin-thread-wasm.data` |
| `report.json` | `data/cores/reports/dolphin.json` |
| `dolphin-webgpu/` | `data/cores/dolphin-webgpu/` for WebGPU |
| `emulator.js` | `data/src/emulator.js` |
| `GameManager.js` | `data/src/GameManager.js` |
| `extract7z.js` | `data/compression/extract7z.js` |

The archive contains the classic-script runtime, linked WASM, core and build metadata, and license text. The [demo configuration](player.js) selects `dolphin`, threads and WebGL 2, disables cue generation and uses a local blob URL. The [server](../scripts/serve-emulatorjs.mjs) binds to loopback, enables cross-origin isolation and allows the loader's blob script. The [staging script](../scripts/stage-emulatorjs.mjs) skips the CDN update ping, calls the 7z extractor with Emscripten's `ccall`, attaches the canvas before boot, awaits startup and forwards failures to the player. Use the staged frontend with the package. Set `EJS_DEBUG_XX = true` to select the staged sources. Dolphin declines CDN core fallback and uses worker retirement on exit. The vendor checkout stays unchanged.

### Automatic compilation on the WebGPU worker

After a successful worker boot, [the frontend](startup.js) starts
[disc discovery](region-planner.js) in a dedicated module worker. The
engine already opened a separate metadata volume for this game. Its
logical reads handle RVZ, ISO and GCM without downloading a second copy
or sharing a seek position with the emulated DVD drive. Reads use up to
256 KiB of Wasm scratch space. Retirement cancels the planner and any
pending translation work. The embedding player supplies its usual local
data path and worker configuration. It needs no extra file handle,
checkpoint or browser automation.

Both browser hosts use the [same translation and installation path](../browser/regions.js)
and the [Rust admission policy](../compiler/region-policy). The regular
worker shares the guarded PowerPC compiler and bounded continuation with
the mode 30 differential build. Only the CPU can install translated code.
Loading a state clears verification and requires checking guest code again.
The [GameManager patch](patches/GameManager.js.patch) cancels the
preceding load's temporary file cleanup before reusing its path.
RetroArch queues the path and opens the file on a later task turn.
An earlier timer could remove a newer input in that interval. The
current load retains the normal five-second cleanup. Callers still
serialize loads and wait for the core and display acknowledgements.
A missing planner, unavailable Wasm tail
calls, an unsupported image or a rejected region leaves ordinary block
execution available.

The [mounted player](mounted-regions.js) sends translated fragments to
a separate worker for module assembly so the page can schedule audio
during preparation. Installation remains ordered and rechecks the live
heap and layout. If the helper fails or takes over two seconds to reply,
the session retries inline and reports `assemblyFallback`. An assembly
error still goes to the optimizer. Retirement discards pending work.

#### Saved modules

After a complete preparation the player [saves the accepted modules](region-store.js)
in its origin's private file system. The next launch of that disc queues
them again and skips planning, translation, lowering and assembly. The CPU
still installs each module itself and checks the guest code by hash.

A save matches only the same disc header, executable and file table, engine
layout, heap addresses and compiler choice, plus the same build. Packaging
stamps the [store](region-store.js) with a digest of the linked core and all
region assets, so a player update never runs older modules. A pass that
fell back from the Rust compiler is not saved.

A [worker](region-store-worker.js) handles files and compression. Each disc
has one gzip file with a SHA-256 checked before any module is queued. The
browser replaces the file only when a write completes. The oldest saves are
removed above 256 MiB. Compression starts after preparation and uses about
a quarter of one core. Leaving the game before it finishes saves nothing. Storage that is missing, blocked, full or damaged
reads as a miss and preparation runs normally. If the engine refuses a
saved module the session uses ordinary blocks, removes the save and
prepares again at the next launch. The digest detects damage. It does not
authenticate code against another script on the same origin.
`metrics().reused` reports a launch that used saved modules. The files hold
code derived from the user's own disc and never leave the browser. Clearing
site data removes them.

The regular player keeps translating during restore. In an
[opt-in endurance experiment](../test/audio-restore.md#translation-pacing),
the [scheduler](translation-pacing.js) checks the contiguous Web Audio
queue at existing translation yields during preparation. With
less than 17 ms scheduled it waits in short steps for 30 ms of lead. One
yield can request up to 96 ms of waiting. The first acknowledged restore opens a
five-second window with a shared 3.5-second wait budget. Later restores
cannot extend it. Browser timers can wake late. The player reports wait
count and elapsed time under `translationPacing`. Paused playback and a missing or suspended
audio context skip pacing. No native calls or extra audio pulls are needed.

During translation a [temporary worker](../browser/region-warmup.js)
calls generated functions with scratch imports. On browsers that reuse
compiled code between workers this reduces lazy compilation during the
first fields of a restored game. Only regions admitted to the CPU queue
are offered. The worker receives a private copy of the code, no live
memory or callbacks. Up to 16 jobs and 16 MiB of code can be in flight.
A full queue skips work. An early restore stops this extra work for the
session so it does not compete with playback. Translation and CPU
validation continue. The worker also stops on completion, cancellation,
failure or two seconds without a reply while busy. No restore or readiness
acknowledgement waits for it.

Read `window.EJS_emulator.Module.dolphinRegions()` on this worker for
aggregate progress. `preparing` means discovery or translation is underway.
`ready` means the CPU has received at least one module. A rising `chained`
count confirms successful transfers, including after a restore.
`warmed` counts completed scratch passes. It cannot establish how many
functions the browser reused.
`fallback` or `failed` leaves region dispatch disabled. Use the [separate
comparison builds](../BENCHMARK.md) for detailed execution diagnostics.

### Play history and shutdown

The embedding application owns play history. The shared browser engine
turns off Dolphin’s desktop play-time tracker for each boot. On shutdown
the emulator joins that thread, which can itself be waiting for the
browser to finish syncing `TimePlayed.ini`. A synchronous stop can then
stall until the control timeout. This setting applies only to the current
run. Memory cards, checkpoints and the stop acknowledgement are unchanged.

### Graphics FIFO replacement

A game can stop GPU reads, replace the graphics FIFO and immediately
resume in the middle of a command. On the first read disable after FIFO
activity, the [shared Dolphin core](patches/CommandProcessor.cpp.patch)
gives the asynchronous GPU thread one chance to consume queued bursts.
An empty setup write preserves this opportunity. A completed handoff,
an interrupted wait, or a state load retires it until the next boot.

The [wait](../platform/fifo-read-disable.h) requests at most 16 ms in
50 µs slices. The first active handoff can occur late in a game.
Browser scheduling can delay a wake beyond that budget.
Work already in flight still uses Dolphin’s separate ownership barrier
after reads turn off, even if this optional wait expires.

Reset, single-core execution, deterministic GPU mode and synchronized GPU
timing retain their existing paths. A pause, breakpoint or pending
interrupt ends the wait. The [register test](../test/fifo-register.mjs)
runs the staged handlers with a synthetic GPU during
`npm run test:emulatorjs-build`.

### Verify shader preparation

The regular WebGPU worker and direct browser host share one glslang build.
The [staged bridge](patches/SpvTools.cpp.patch) uses a
[bounded scan](../platform/spirv-debug.h) to remove source and name
instructions from the pinned builder's GLSL output before Naga translation.
Only the release SPIR-V 1.0 layout with the expected generator and standard
import qualifies. Other shapes and raw SPIR-V intrinsics keep the original
optimizer. The shader compiler, validation settings and WebGPU pipeline
creation stay in place.

After linking, run `node --test test/spirv-debug.mjs` to compare generated
vertex, fragment and compute modules word for word against SPIRV-Tools.
The fixture links the build's Wasm libraries and checks that rejected
inputs remain unchanged. It also runs in `npm run test:emulatorjs-build`.
Recheck the generator revision, instruction layout and ID bound when
updating glslang.

### Stage a versioned local player package

After the normal build, run `npm run bundle:emulatorjs` in the project root.
This verifies the non-profiled archive and creates a versioned directory
under `emulatorjs-build/` using the version in `scripts/player-package.mjs`.
Pass `-- /path/to/new-directory` to select another empty destination path.
The output directory must not exist. The embedding player owns the HTML,
input, save identity and startup hooks. Serve the contents under one path
on the isolated player origin and configure the loader to use its `data/`.

The demo and differential tools still read the linked 7z archive. For
distribution the [release frontend](../scripts/release-frontend.mjs)
verifies the five members, repacks them as gzip and supplies a loader
with a pinned digest and a fixed decompression bound. The client needs
Web Crypto and `DecompressionStream`. Supply a verified disc directly.
There is no browser archive extractor, netplay client or preset shader
bundle in this package. Test the packaged frontend separately from the demo.

The [release module selector](../scripts/release-modules.mjs) checks the
entire staged GPU inventory and the region planner inputs before following
the player entry points. It includes their static imports and reviewed
worker, dynamic import and Wasm dependencies. The development stage keeps
the upstream standalone tools. When upgrading the port, inspect the
renderer dependencies and dynamic paths before updating the selector.
The patched replay module still links upstream harness helpers. The
player adapter replaces the command listener, leaves deep diagnostics
off and allocates no pipeline trace on startup.

`manifest.json` records the package version and per-file SHA-256
digests for local consistency checks. Use a trusted local build. These hashes
do not authenticate a third-party download. Keep packages and game data
outside Git. To create a reproducible archive in an existing output
directory, run `npm run archive:emulatorjs -- "$FIRST" "$OUTPUT"` with the
new package directory as `FIRST`. Retain the printed archive and manifest
digests together with the exact commit. Make the matching source,
instructions and notices available before distributing binaries.

The [build driver](../scripts/player-build.mjs) records the committed
integration revision and hashes of all runtime files after a successful
build. A development build with uncommitted inputs can run locally. To
package it, commit the inputs and rerun `npm run build:emulatorjs`.
Packaging rejects a changed revision or changed output bytes. Keep the
local build record out of the package.

Bundle from committed build inputs with the pinned upstream build and its
Cargo registry sources or vendored crates still available. The package
includes `sources.json` with component revisions, build instructions and
locked crate checksums, plus legal notices in `licenses/`. See the pinned
port’s `docs/repro-build.md` for its complete corresponding-source workflow.
No private paths, disc identifiers or save data belong in the manifest.

The build sets RetroArch's embedded date from the pinned commit in UTC
and its display revision from the first eight digits of that pin. Git's
automatic abbreviation varies with repository contents and local settings.
The full revision remains in the build cache key and source index.
The archive excludes local timestamps and uses uniform file permissions.
The loader’s numeric cache key derives from the archive digest. Verify
the SHA-256 of the generated `manifest.json` when pinning an integration.
Compiler, platform or toolchain differences can still change binary output.

### Qualify a local player package

The [review workflow](../.github/workflows/review.yml) builds in two
different paths on separate Linux runners with different Git abbreviation
settings. Each [linked build](../.github/workflows/linked-player.yml)
compares upstream JS and Wasm with the pin, links the regular worker,
checks the exports and reads back every file named by its manifest.
The jobs compare both the manifest and archive digests. One runner also
links the interrupt-return and continuation probes after packaging.
These checks require no user media and upload no player artifacts.

For local qualification, record the tool versions used for both builds.
The reference environment uses Node 24.22.0, Rust 1.93.0 and 7-Zip 26.06.
Keep vendor checkouts and build outputs separate. A pair of matching
builds on one runner image does not establish parity across toolchains.

1. Follow [Build and play](#build-and-play) in a clean checkout. Run
   `npm run test:emulatorjs-build` and stage the normal worker with
   `npm run bundle:emulatorjs -- "$FIRST"`. Use an absolute, new directory.
2. Repeat from a second clean checkout of the same revision and identical
   toolchains, targeting `"$SECOND"`. Compare both directories with
   `diff -qr "$FIRST" "$SECOND"`. Investigate any difference before
   treating the builds as interchangeable. Repacking the same linked
   files tests the archiver alone.
3. Run the [compiler comparisons](../test/desktop/README.md) using the
   matching direct and worker probes. Include the bounded continuation,
   unmatched return and interrupt-return differential tests. Run
   `npm run check:upgrade` with the required linked targets available.
4. Run [continuous gameplay](../test/endurance.md) against the exact
   normal package, then check save, quit and resume in the
   [packaged ROMD player](../test/romd/README.md). Record both digests.

## Verify with a local game

```sh
npx playwright install chromium
npm test
npm run test:emulatorjs-build
GAMECUBE_DISC=/absolute/path/to/disc.rvz npm run test:emulatorjs
GAMECUBE_DISC=/absolute/path/to/disc.rvz RENDERER=webgpu npm run test:emulatorjs
GAMECUBE_DISC=/absolute/path/to/disc.rvz RENDERER=webgpu-worker npm run test:emulatorjs
GAMECUBE_DISC=/absolute/path/to/disc.rvz RENDERER=webgpu-readback npm run test:emulatorjs
```

Set `DOLPHIN_LINUX_GPU=1` for the headless ANGLE/Vulkan configuration used in the [benchmark](../BENCHMARK.md). The hardware test checks for an accelerated browser, exercises startup with a missing GPU, and requires fresh draws and frames after loading a state. Direct mode also checks the visible canvas, both screenshot sources while paused, the ratio of guest video fields to frontend iterations and the absence of frame readbacks and repeated WebGL texture uploads.

The inspector extracts the JavaScript and WASM from the archive, checks them against the current link outputs and resolves all 29 GameManager functions, 25 Libretro entry points and the required Dolphin, volume and region hooks. It rejects test-only compiler bindings in the regular package. [Build tests](../test/emulatorjs-build.mjs) cover stale packages and retries using a temporary local Git fixture.

The [browser test](../test/emulatorjs-browser.mjs) uses a temporary Chromium profile restricted to the local server. It checks rejected content, the threaded archive request, PowerPC JIT execution, changing screenshots and nonzero Web Audio buffers. It verifies the GameCube controller bits for keyboard and GameManager input, the reset switch, pause, resume and the applied checkpoint. It checks a toolbar save against another key, reopens the game and induces a core shutdown by removing a required callback. The browser profile and its IndexedDB saves are discarded after the test.

By default the opening must show two distinct nonuniform images before
the first Start press. For a disc that waits for input, move that press
to just after the sample at field 480. Both modes check the same six
screenshots through field 1,020 and verify the press and release in Dolphin.
Direct modes independently require two distinct nonuniform samples of
the visible canvas. The two sources can sample different frames. The
test also reports whether Dolphin logged an unknown graphics FIFO opcode
before the first close. Investigate warnings even if motion passes.
The early press falls inside the profiling window. Use this mode for
functional checks only.

```sh
GAMECUBE_DISC=/absolute/path/to/disc.rvz RENDERER=webgpu-worker npm run test:emulatorjs -- --early-start
```

## Check a directory of discs

After the build and Chromium setup above, set `GAMECUBE_DIR` to a local folder of uncompressed ISO, GCM or RVZ files. Set `DOLPHIN_LINUX_GPU=1` if your headless Linux setup needs the ANGLE/Vulkan flags.

```sh
export GAMECUBE_DIR=/absolute/path/to/discs
npm run test:compatibility
OBSERVE_SECONDS=30 npm run test:compatibility -- 1 4
```

The [survey](../test/compatibility.mjs) checks regular files in that directory, ignores subdirectories and archives, and numbers supported files from one in JavaScript's default filename sort order. Each disc has its own number, including second discs. The optional indices in the second command select two entries. Adding or renaming a file can change the numbering.

Each disc boots in a new sandboxed Chromium process with a temporary profile and network access limited to the local player. The default eight-second observation starts at the player's Running signal. The survey checks direct WebGPU, the shared disc write, guest time, frontend progress, draws, visible canvas samples and non-silent Web Audio buffers. It sends no input. The JSON lines omit names, paths, game IDs, images and save data. Keep these results private.

| Result | Interpretation |
| --- | --- |
| `changing` | At least two distinct nonuniform images appeared. Logos count. |
| `static` | One nonuniform image appeared. Check for a prompt or a long intro. |
| Other | Startup, observation or rendering needs investigation. The command returns a failure after the remaining discs. |

A silent opening alone does not establish an audio failure. Booting a second disc independently cannot verify disc swaps. Check actual gameplay, controls, audio and saves separately. Use the [same-save benchmark](../BENCHMARK.md#reproduce-locally) for timed gameplay.

## Ownership and extension points

| Owner | Contract |
| --- | --- |
| [Dolphin engine](../engine/engine.h) | Owns disc lifecycle, field execution, mixer access and raw state transfers. The [port](../engine/dolphin.cpp) binds these operations to Dolphin. |
| [Libretro adapter](../libretro/core.cpp) | Maps controllers, validates state headers, budgets audio and delivers frontend callbacks. A plain Libretro host gets the standard callbacks on its calling thread. |
| [Linked frontend](dolphin.c) | Connects the [optional host callbacks](../libretro/frontend.h) to browser dispatch, variable audio, reset, restore and unload. It supplies the worker eligibility predicate. |
| [Browser platform](platform/browser.h) | Owns the RetroArch pthread, proxy queue, bounded scheduler, browser exit and OpenAL output. It reads field and source audio rates from Libretro after load. |
| [Presentation session](gpu.js) | Owns GPU initialization, restore epochs, timing subscriptions and shutdown. The browser observes only accepted submissions. The replay worker owns the direct canvas. |

The host copies its callbacks before initialization. Dispatch must finish before the caller returns because callback state lives on its stack. A core must explicitly allow worker execution, deliver browser-owned callbacks on the browser thread, and provide a way to drain outstanding guest work. Only opt into variable audio when the core can safely pull different sample counts. A successful restore discards old audio and pictures. A GameCube reset button tap clears audio alone. Readiness is independent of save support.

Another core can reuse the scheduler and OpenAL integration with its own bridge. Dolphin still supplies the guest control protocol, WebGPU command decoder, player startup and disc handling. The pinned RetroArch option patch assumes a core without configurable options. Revisit that patch before enabling a core with options.

## Qualify an upstream change

1. Update the relevant [frontend pins](revisions.json) or [browser port pin](../scripts/runtime.json) in an isolated build tree. Use the matching upstream toolchain and locked Dolphin patches. Keep generated Python bytecode outside the source checkout by setting `PYTHONDONTWRITEBYTECODE=1` before upstream builds.
2. Run `npm run check:upstream` after fetching and configuring. Review each affected [patch](patches/) against its original file, then update its SHA-256 and context together. The minified extractor uses a byte prefix recorded in its patch. Source checks validate the whole file. The staging tool applies each [group](../scripts/stage_sources.py) to temporary copies. The regular worker and profile targets share staged source files with separate compile definitions. For the [interpreter patch](patches/CachedInterpreter.cpp.patch), verify that the guest resumes through `CachedInterpreter::Run`, that only the ordinary block builder requests emission failure reporting, and that the linked profiler still uses the same compiler settings as the core archive.
3. Run `npm run build`, `npm run build:emulatorjs`, `npm run build:guest-profile`, then `npm run check:upgrade`. The last command checks the pins, unit and native tests, archive exports, staged sources, replay modules and profile isolation. It also uses `cc` and the port's Clang to [compare native and WASM pacing decisions](../test/pacing-wasm.mjs) and the port's `em++` to [test block dispatch](../test/desktop/README.md#compare-direct-dispatch-and-block-exits). It requires no game data.
4. Run the [four renderer checks](#verify-with-a-local-game) and [Libretro probe](../libretro/README.md). Compare [guest replay](../BENCHMARK.md#profiling-by-emulated-field) and [audio continuity](../BENCHMARK.md#measuring-audio-and-presentation) with the prior build using the same local checkpoints. Run one timing trial at a time with all builds stopped.

### Phase 3T dependency review

Keep the [current frontend set](revisions.json) for this performance comparison. Evaluate the next EmulatorJS release, its RetroArch fork and its core metadata together in a separate build. The following checks used immutable revisions and the existing patches in scratch copies. They cover source compatibility and the current binary’s exports. The proposed stack has not been built or benchmarked.

| Component | Evidence | Decision |
| --- | --- | --- |
| Browser Dolphin | The [pinned port](https://github.com/Remenby31/wasm-dolphin/commit/aff2fd53b0a5d28c6615c83607978d6e80bcd54f) was the head of `main` at review time. Its verified snapshot includes a patched Dolphin tree, toolchain configuration, JavaScript and WebAssembly. | Keep the port intact. A separate change to the nested Dolphin revision would require rebasing the port’s patches and revalidating its snapshot. |
| EmulatorJS | [4.2.3](https://github.com/EmulatorJS/EmulatorJS/releases/tag/v4.2.3) was the latest stable release. The [4.3.0 prerelease](https://github.com/EmulatorJS/EmulatorJS/releases/tag/v4.3.0-pre) warns about core incompatibility. Its [GameManager](https://github.com/EmulatorJS/EmulatorJS/blob/5628818822054610a2f06e61a6dc802fd1a3681f/data/src/GameManager.js) references 31 distinct C bindings. The current archive provides 29 and lacks `ejs_get_controller_port_info` and `ejs_set_controller_port_device`. | Keep 4.2.3. The startup patch failed to apply to the prerelease and [later main revision](https://github.com/EmulatorJS/EmulatorJS/commit/2f5a156222ea6d2bbd4b49f4305ee8396a28d65e). Recheck state restore, controller ports, save persistence and startup when upgrading. |
| EmulatorJS RetroArch | [1.22.2](https://github.com/EmulatorJS/RetroArch/commit/97f2cfa65d01d57406e4ce9459242c8ada7c7e3b) changed all five files patched against 1.21.0. The run loop and OpenAL patches failed to apply even apart from the digest checks. The [makefile](https://github.com/EmulatorJS/RetroArch/blob/97f2cfa65d01d57406e4ce9459242c8ada7c7e3b/Makefile.emulatorjs) exports both controller bindings, changes audio defaults and links an additional JavaScript library. | Reconcile worker ownership and audio scheduling before rebasing those patches. Review the JS libraries and exported functions used by our custom link. |
| Core metadata | [Build 2.0.3](https://github.com/EmulatorJS/build/blob/677b1334ab1721a1e31b918f211b68f4e54f67a8/build.json) sets the minimum EmulatorJS version to 4.3.0. The pinned 2.0.2 accepts 4.2.2 and later. | Keep 2.0.2 with the current player. |

## How it works

- [The build script](../scripts/build-emulatorjs.py) uses the pinned `Makefile.emulatorjs` and [Make overlay](dolphin.mk) for RetroArch objects and exports. A [separate CMake target](target.cmake) reuses Dolphin's libraries, compiler settings, embedded system files, JIT helpers and pthread configuration. RetroArch objects are keyed by its revision, compiler version, path and build settings. The frontend and core share one module and zlib implementation. Updating the toolchain or moving the checkout requires a fresh build tree.
- RetroArch registers its animation loop before loading content. [The package startup adapter](startup.js) holds the first resume until the JSPI main entry point finishes and Dolphin reports a loaded game at the first video field. The staged frontend waits for the same promise before enabling game controls. WebAssembly-native long jumps let this entry point suspend through RetroArch initialization. The core supplies no configurable variables, so the generated copy of the RetroArch run loop guards the missing option manager and returns an empty option string with static lifetime.
- RetroArch owns timing, input and OpenAL audio. Software mode waits for Dolphin's CPU framebuffer every field. WebGPU readback allows one field in flight. Direct presentation can queue one more behind it so a long field need not block a browser callback. Each `retro_run` still authorizes only one field. Save, restore, reset and shutdown wait for the last field and the CPU's stop acknowledgement. The dedicated-worker Libretro player keeps its software renderer and asynchronous lifecycle.

### RetroArch worker

**WebGPU · Direct (worker)** starts [a dedicated Emscripten pthread](platform/loop.c) after a successful disc boot. It shares the existing module, thread pool and virtual filesystem. The browser's animation callback gives the worker at most one pending tick behind the current iteration. The worker runs RetroArch's original `emscripten_mainloop`, including input handling, `runloop_iterate` and queued tasks. Waiting for space in Dolphin's two-field queue now happens on that worker. The GPU replay worker continues presenting independently.

At normal speed the browser [budgets fields](../platform/field-clock.h) from elapsed time at 60,000/1,001 Hz for NTSC or 50 Hz for PAL. A callback can issue zero, one or two ticks. Near one field per refresh, the clock tolerates up to three quarters of a field of accumulated error before skipping or doubling a tick. This prevents a small change in callback timing from triggering alternating skips and doubles. The clock preserves fractional time, discards excess work when the queue fills and starts fresh on pause, visibility changes and gaps over 100 ms. Fast-forward and slow motion retain the frontend's original timing.

The browser owns the DOM input queue, hidden WebGL surface and OpenAL context. The platform owns a dedicated Emscripten proxy queue. Input polling happens before guest scheduling. The adapter then dispatches video and audio together, in that order. GameManager publishes controller values atomically. Other calls wait for outstanding iterations while the browser services both proxy queues. Pausing also drains the remaining guest fields. Synchronous pause, reset and save operations can briefly block the UI.

Only the normal-speed worker adjusts how much audio it pulls from Dolphin's 48 kHz mixer. The [OpenAL adapter](platform/openal.h) reads the playback position before reclaiming processed packets. It counts partial packets toward the next write. Only complete packets can cover a delay before that write.

The target starts at 38 ms. When less than one field of scheduled sound remains at mix time, the adapter adds up to 6 ms of reserve per pull, up to a 56 ms total target. It releases 1 ms per emulated second with adequate coverage. Driver capacity still limits the target. Scheduled lead varies within each batch and excludes hardware latency.

Normal corrections allow a 128-source-frame tolerance and change the request by at most one third of a field. After the first pull, less than half a field of scheduled audio allows a larger refill, up to two fields total. The adapter then caps demand by reclaimed OpenAL slots and accounts for the incomplete packet. It can defer mixing entirely when the queue is full. This protects against back-to-back callbacks after a delay. A long stall can still exhaust the scheduled sound.

Dolphin's mixer can repeat sound when guest audio runs short. The driver discards writes while suspended and allows short writes when full. Pause, reset and successful state loads clear the reserve and queued and partial packets. Rejected loads leave them intact.

The worker checks for shutdown before and after each iteration. The browser owns driver cleanup. An exit requested by RetroArch on the worker is consumed once at the next browser tick or pause fence. A late save, load or stop can still complete until the outer 65-second deadline. If the control thread cannot confirm a stop, the browser retires the pthread pool and leaves the core's live callbacks and scratch file alone. Close the demo to discard the entire instance.

If WebGPU fails during play, the demo disables controls and reports the failure before retiring the instance. It stops the animation loop, pthreads and audio without waiting for a field that could depend on the lost GPU. Reopen the disc to start a fresh instance.

The [browser test](../test/emulatorjs-browser.mjs) verifies the native thread of every profiled call in both direct modes. Worker checks include suspended audio, immediate guest pause, accepted and rejected loads, cardinal and diagonal input, browser-side failure between ticks and simulated GPU loss. The adapter fixtures in `npm run test:emulatorjs-build` need a C11 compiler with pthread support and a C++17 compiler (`cc` and `c++`). See [measuring audio and presentation](../BENCHMARK.md#measuring-audio-and-presentation) for timing methods.

### WebGPU rendering

The [demo](player.js) installs `EJS_dolphinWebGPU` only for WebGPU. The staged frontend uses its `direct` flag to choose the RetroArch surface, then awaits its `start` hook before `callMain`. The [host](gpu.js) starts a module worker, passes the shared WASM memory, and forwards the Dolphin pthread's command ring descriptor. The native core selects `WebGPU-Real` with the device feature mask before initialization. The [replay worker](gpu-worker.js) uses the fork's pinned command consumer and shader code. It can keep draining commands while the browser thread waits for a state operation. Only one Dolphin instance runs.

**Direct** transfers the visible EmulatorJS canvas to the worker as an `OffscreenCanvas`. The fork's display scheduler copies completed GPU textures to its WebGPU swap chain. Ordinary playback sends no per-swap messages and allocates no presentation readback buffers. Tests enable diagnostics before boot to receive counters, frame tags and timestamps. Loading a state discards queued pictures and advances the generation used to filter delayed messages. The visible canvas retains the EmulatorJS event handlers and recording target. GameManager encodes a PNG from that canvas only when a screenshot is requested.

RetroArch keeps a separate hidden WebGL 2 canvas for initialization and its resize observer. The core checks Libretro duplicate-frame support, sends a single placeholder, then sends a null frame on each video callback. RetroArch shaders, rotation and overlays on this private surface cannot affect direct output. Use readback if those features are needed.

Both direct modes use the fork's game pacer to hold early pictures when the display refreshes substantially faster than frames arrive. At matching rates the presenter retains its usual order. A state restore discards the previous cadence estimate. Presentation timing never changes the guest clock.

**Readback** keeps RetroArch on the visible canvas. The worker asynchronously copies a new 640 × 480 image into one of two readback buffers, converts to XRGB8888 when needed and transfers it to the host. The host writes complete frames into Libretro pixel storage and returns each buffer for reuse. If both slots are occupied, replay continues and skips a display update. After a state load, the host rejects delayed frames from the old timeline. This path costs a GPU readback, a CPU copy and a WebGL upload.

## Limits

The readback browser test intermittently reported `Core control timed out` during forced shutdown after reopening the disc in Phases 3I and 3J. Playback and save checks had completed. The unchanged test passed in isolation both times. Keep the shutdown assertion and record any recurrence separately from direct-mode measurements.

The staged frontend lets MEMFS retain the complete local disc buffer when the response is uncompressed and caching is disabled. Extracted files and cached downloads keep the normal copy behavior. The [gameplay benchmark](../BENCHMARK.md) describes how to check memory use and visible frame changes against the standalone player.

The startup survey has been exercised with NTSC GameCube RVZs on Linux Chromium. JSPI is experimental in this compiler. The browser requires WebGL 2, cross-origin isolation, SharedArrayBuffer and JSPI. The module reserves 1.5 GiB of linear memory. EmulatorJS buffers the disc in its virtual filesystem and a state needs about 64 MiB. Large images, suspended audio and synchronous operations can put pressure on memory or responsiveness. Test them before deploying.

WebGPU currently requires a hardware adapter in a dedicated worker and a 640 × 480 backbuffer. A frame counter includes duplicates. Use independently measured game images and audio pacing for performance comparisons.

The [ROMD consumer test](../ARCHITECTURE.md#first-romd-integration-checkpoint) exercised an authorized RVZ launch, simulated controller input, save, close and resume in Linux Chromium. Compiled transfers advanced before and after restore. A separate upgrade check restored a state from `4.2.3-1` on `4.2.3-3`. These checks measured scheduled audio. Physical controllers, speaker output, other browser engines, Wii, multiplayer and durable memory cards remain unverified. Keep builds private and see the [upstream license and source references](../README.md#verify).
