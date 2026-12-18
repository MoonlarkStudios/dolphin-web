# Contributing to Dolphin Web

Start with a small, observable behavior. Reproduce it with a synthetic
test when possible. Keep private dumps, states, screenshots, credentials,
raw measurements and generated runtime binaries out of Git. Build and test the
player locally. Check the [project license](README.md#license-and-credits)
and [upstream notices](THIRD_PARTY.md) before adapting third-party code.

## Report a problem

Include the commit or player manifest digest, browser version, operating
system, renderer, CPU and GPU. Describe the smallest sequence that shows
the problem. For a restore issue, say whether it happens on a fresh page
or after loading the same state again. If reporting playback speed, include
the measurement interval and whether instrumentation was enabled.

Use synthetic fixtures and aggregate timings. Review excerpts for personal
paths, disc IDs and tokens before posting. Do not upload game images, BIOS
files, save states, memory dumps or private traces to issues or pull requests.

## Choose where the change belongs

| Question | Owner | First check |
| --- | --- | --- |
| Who can start or retire a session? | [TypeScript session](src/session.ts) | `npm test` |
| Can a field run, drain or stop? | [Engine contract](engine/engine.h) | `node --test test/native.mjs` |
| How do callbacks, controller state and serialized state translate? | [Libretro](libretro/README.md) | `node --test test/native.mjs` |
| How does a worker present a frame or schedule audio? | [Browser platform](emulatorjs/README.md#ownership-and-extension-points) | `npm test`, then a [release session](test/endurance.md) |
| Will a translation fit the transfer budget? | [Rust policy](compiler/README.md#module-boundaries) | `npm run check:compiler` |
| What bytes can ship together? | [Package layout](scripts/player-package.mjs) and [build record](scripts/player-build.mjs) | `node --test test/emulatorjs-bundle.test.mjs` |

Keep guest execution and invalidation shared between hosts. Prefer a
testable policy over additional branching inside adapters. Keep browser
objects out of the engine. The embedding application owns authorization,
profile selection and durable save identity.

## Verify a change

1. Run `npm ci --ignore-scripts` with Node 22 or later, then `npm test`.
   Use a C++ compiler for the native tests and rustup for the
   [pinned compiler workspace](compiler/rust-toolchain.toml).
2. For a player or upstream change, follow the [source build](libretro/README.md#build-on-linux-x86-64)
   and [release checks](emulatorjs/README.md#qualify-a-local-player-package).
   Keep the normal player free of comparison-only entry points.
   Only the probe build commands enable [diagnostic targets](test/targets.cmake).
3. For compiler changes, compare the affected probes on identical guest
   inputs. Record both flag settings and any divergent state. For audio
   and presentation changes, keep traced runs separate from ordinary
   playback. Preserve failed windows and distinguish guest progress
   from visible motion and scheduled samples from speaker output.
4. Describe the changed contract, checks performed and remaining limits.
   Include enough environment detail to reproduce the result without
   exposing local paths or private media.
