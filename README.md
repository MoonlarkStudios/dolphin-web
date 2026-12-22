# Dolphin Web

Dolphin Web runs GameCube games from local disc images in a desktop
browser. Its primary target is a [threaded EmulatorJS player](emulatorjs/README.md#build-and-play).
RetroArch runs a Dolphin Libretro core compiled to WebAssembly. A WebGPU
worker presents frames directly to the browser.

This is an independent, experimental project built on a
[pinned wasm-dolphin port](https://github.com/Remenby31/wasm-dolphin/tree/aff2fd53b0a5d28c6615c83607978d6e80bcd54f).
Bring your own disc images. No games, saves or BIOS files are included.
You can run the demos locally without an account, ROMD server or remote
game service.

## What to expect

- **Browser support.** Start with desktop Chromium on Linux x86-64.
  The threaded player requires a cross-origin isolated page, WebAssembly
  JSPI, WebGL 2 and a hardware WebGPU adapter for direct presentation.
  The [local demo](emulatorjs/README.md#build-and-play) supplies the headers.
- **Playback.** Performance varies by scene and CPU availability.
  The first checkpoint restore may interrupt audio. Some longer replays
  have shown unchanged pictures while the guest kept running.
  See the [hardware measurements](BENCHMARK.md) for test conditions and limits.
- **Builds.** Build locally from source. The repository does not publish
  an npm package or ready-to-install emulator. The [versioned bundle](emulatorjs/README.md#stage-a-versioned-local-player-package)
  includes a manifest for checking the exact files a host loads.

## Choose a player

| Goal | Start here | Execution path |
| --- | --- | --- |
| Integrate with EmulatorJS | [Build the local package](emulatorjs/README.md#build-and-play) | RetroArch runs the Dolphin Libretro core. The WebGPU worker automatically prepares guarded regions from the mounted disc. |
| Embed the standalone TypeScript library | [Run the local player](#start-the-local-player) or [embed it](#embed) | The default library uses the pinned port’s own host. |
| Compare execution across frontends | [Build the direct host](browser/README.md) | The reference player shares the engine and compiler with the Libretro core and bypasses RetroArch. |

An embedding application owns the library, authorization and save identity.
ROMD uses the threaded WebGPU worker. A rising
[`chained` count](emulatorjs/README.md#automatic-compilation-on-the-webgpu-worker)
confirms execution entered compiled regions. Device support, scene complexity
and CPU contention affect playback. The local EmulatorJS demo also offers
other renderers for diagnosis. See [deployment targets](ARCHITECTURE.md#deployment-targets) for the boundaries between hosts.

## Develop and verify

- Start with the [contributor guide](CONTRIBUTING.md) for module ownership,
  toolchain selection and the checks for each change.
- Read the [engine and host boundaries](ARCHITECTURE.md#target-dependencies)
  and the [Libretro contract](libretro/README.md).
- Run the [source checks](#verify) and follow the [package checks](emulatorjs/README.md#qualify-a-local-player-package)
  before staging a worker.
- Compare [paced native and browser runs](test/desktop/README.md#pair-native-and-emulatorjs-worker-playback)
  separately from [continuous gameplay](test/endurance.md).
- Compare the same slot in the [ROMD qualification workflow](test/qualification/README.md)
  with the approved release, local C++ control or replaceable Rust worker.
- Review [measurements and limitations](BENCHMARK.md) and the [experiment history](HISTORY.md).

## Start the local player

This quick start runs the standalone TypeScript demo. To run the
RetroArch worker, follow [Build and play in EmulatorJS](emulatorjs/README.md#build-and-play).

Use Node 22 or later, npm and Git. From the root of this checkout, run the following once to fetch the pinned fork and build against its verified JS and WASM pair.

```sh
npm ci --ignore-scripts
git init vendor/wasm-dolphin
git -C vendor/wasm-dolphin fetch --depth=1 https://github.com/Remenby31/wasm-dolphin.git aff2fd53b0a5d28c6615c83607978d6e80bcd54f
git -C vendor/wasm-dolphin checkout --detach FETCH_HEAD
npm run build
npm run demo
```

Open [the local player](http://127.0.0.1:8080/). Choose a renderer and a save location, then select **Open disc**. The browser reads the selected file locally. Click **Enable sound** to start audio. Browser saves share one origin and need write access. Session saves are temporary and are the default. **Export state** downloads a raw Dolphin snapshot for the same game and build in either mode. The fork skips the IPL for this boot path.

To use the [reproducible source build](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/docs/repro-build.md) instead, build the pinned fork, then point the staging script at the result. On Linux x86-64, for example, use the following commands.

```sh
(cd vendor/wasm-dolphin && npm run build:core:repro)
DOLPHIN_BUILD=vendor/wasm-dolphin/build/repro/linux-x64/core npm run build
```

Set `DOLPHIN_SOURCE` to use a different checkout of the same revision. The stage script reads tracked host modules directly from that commit and verifies both artifact hashes against [the pin](scripts/runtime.json). The runtime, fork checkout, discs, memory cards and save states stay out of Git.

## Embed

Serve the entire built `dist/` tree unchanged at a same-origin path such as `/player/`. Serve the host page and runtime over HTTPS or loopback with the following response headers. The app needs a cross-origin isolated context, SharedArrayBuffer, module workers, WASM, HEAD requests for runtime assets, and the correct JavaScript, JSON and WebAssembly MIME types. See [the local server](scripts/serve.mjs) for a working example.

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Give the mount point a size. Import the browser entry as a native ES module, preserving its URL. The frame and worker modules resolve relative to that URL. The example expects an input named `disc`, a container named `screen`, and buttons named `sound` and `stop`.

```js
import { openGameCube } from '/player/index.js';

const input = document.querySelector('#disc');
const screen = document.querySelector('#screen');
input.onchange = async () => {
  const [file] = input.files;
  if (!file) return;
  input.disabled = true;
  try {
    const game = await openGameCube(screen, file, {
      renderer: 'webgpu',
      storage: 'session',
      onError: error => console.error(error.message)
    });
    document.querySelector('#sound').onclick = () => game.setMuted(false);
    document.querySelector('#stop').onclick = async () => {
      try { await game.close(); }
      finally { input.value = ''; input.disabled = false; }
    };
  } catch (error) {
    input.disabled = false;
    throw error;
  }
};
```

The [interactive demo](demo/demo.js) also implements keyboard and gamepad input. The parent controls the UI and chooses when to save. Each session owns a same-origin frame, canvas, audio context and workers. The frame isolates page-scoped runtime settings and listeners. It shares browser storage with the embedding origin.

| API | Behavior |
| --- | --- |
| `openGameCube(container, file, options)` | Checks ISO, GCM or RVZ headers and waits for guest execution. Rejects Wii, invalid discs, a renderer fallback or an occupied container. Pass an AbortSignal as `signal` to cancel startup. |
| `game.renderer`, `game.gameId`, `game.storage`, `game.state` | Inspect the current session. Choose `software` explicitly for a compatibility check. |
| `game.metrics()` | Reads speed, guest ticks, game images, new displayed frames when available, presentation rate and audio status. Repeated presentations can hide a low game image rate. |
| `game.setPad(0, { buttons: ['A', 'STICK_RIGHT'] })` | Supplies the complete state for port 0–3. Pass a standard browser Gamepad as `gamepad`, an empty object for neutral, or null to unplug. |
| `game.pause()`, `game.resume()`, `game.setMuted(value)` | Asynchronous controls. Start muted and unmute from a user gesture. |
| `game.save(1)`, `game.load(1)`, `game.flush()` | Slots 1–9. Save and flush resolve true only for confirmed browser storage. Request `storage: 'browser'` for the fork's origin-private file system and memory cards. |
| `game.exportState()`, `game.importState(buffer)` | Raw ArrayBuffer snapshots for the same build and game. Keep game identity and build metadata alongside the bytes. Only load trusted states. |
| `await game.close()` | Drains pending commands and stops the worker. Await before removing the container. Save errors propagate. A stalled command tears down the frame after 75 seconds and can lose pending writes. |

## Verify

```sh
npm test
npm run inspect:emulatorjs
npx playwright install chromium
npm run test:browser
GAMECUBE_DISC=/absolute/path/to/disc.rvz npm run test:browser
GAMECUBE_DISC=/absolute/path/to/disc.rvz RENDERER=software npm run test:browser
```

Build before the inspection and browser checks. Without a disc, the browser test covers module loading, cross-origin isolation and failure paths. With a disc, it also exercises input, sound, guest clock pause/resume, slot persistence across two sessions, state transfer, cancellation, duplicate mounts and teardown. The test uses a fresh Chromium profile and only permits local demo requests. Use `DOLPHIN_LINUX_GPU=1` for the explicit headless ANGLE/Vulkan test settings on a compatible Linux host. These test flags are not enabled by the library. See [the test driver](test/browser.mjs).

## License and credits

Moonlark Studios’ original code in this repository is licensed under the
[GNU General Public License, version 2](LICENSE) or, at your option, any
later version (`GPL-2.0-or-later`). Third-party code and adapted upstream
files retain their respective notices and terms.

This work builds on Dolphin, wasm-dolphin, Libretro, RetroArch, EmulatorJS
and their contributors. See [third-party notices](THIRD_PARTY.md) for
pinned sources, component licenses and the limits of the local package.
