# Rebuild a pinned ROMD player from a private source kit

Use these maintainer tools with an independently reviewed copy of
ROMD's `web/tools/emulatorjs/pin.json`. They work separately from the
packaged player. The tool revision can advance while the integration
commit and two player digests stay fixed. Leave the original checkout
and all existing saves alone.

## Before starting

Use Linux x86-64, Python 3.11 or newer, Git with SHA-1 repositories and
the [linked player's tool versions](../.github/workflows/linked-player.yml).
Install Node 24.22.0, GNU tar, Make, 7-Zip 26.06, the
[compiler toolchain](../compiler/rust-toolchain.toml) and the browser
port's nightly-2026-05-15 with rust-src and wasm32-unknown-emscripten.
Make the rustup shims available on PATH. Use the same pinned Emscripten
toolchain as the [upstream build](../libretro/README.md#build-on-linux-x86-64).
The port can bootstrap it, or use an absolute `WASM_TOOLCHAIN_DIR`
containing the verified SDK. The toolchain and npm install can need
network access. Only the source restoration step runs without Git
transports or a Cargo registry.

Run commands at the root of the trusted checkout containing these tools.
Use a separate, fully populated checkout at the exact ROMD source pin
for `checkout`. Follow the linked workflow through the successful
package build, including all nested submodules, external SPIR-V sources
and libretro.h. Use the port's `npm run dist:source` to review the
upstream source archive and populate the local Cargo archive cache.
Keep the source kit, build output and digest outside the runtime, player
image context and any shared server. All destinations must be new.

## Create and check

```sh
set -eo pipefail
umask 077
pin="$romd/web/tools/emulatorjs/pin.json"
work=$(mktemp -d)
python3 -B -m unittest discover -s release
python3 -B release/source_kit.py --pin "$pin" prepare "$checkout" "$work/kit" |
  tee "$work/receipt"
digest=$(tail -n 1 "$work/receipt")
```

Each Git pack holds one pinned commit, its trees and their blobs. The
exporter reads Git objects, skipping local refs, parents, remotes,
working files and configuration. It includes the committed patches
instead of exporting changes from a working tree. The only loose
non-Git inputs are the checked Libretro header, the original registry
archives and a generated Rust inventory. The nightly standard library
and bridge locks distinguish Naga dependencies from those needed for
building the standard library. The Rust workers themselves use local
workspace crates. Updating a lock or nightly requires reviewing and
testing the new dependency set.

Transfer the kit directory as a unit. Independently authenticate the
kit digest and ROMD pin before restoring. A checksum that arrived with
an untrusted directory cannot establish its origin. The digest covers
the relative file names and SHA-256 values. Two exports made with
different Git or compression versions can have different kit digests.
The player archive and manifest must still exactly match the ROMD pin.

## Reconstruct and rebuild

```sh
bash release/rebuild.sh "$pin" "$work/kit" "$digest" "$work/rebuild"
```

The rebuild creates detached checkouts, walks gitlinks from the
verified parents, checks every pack's object set and replays the
upstream patch sequence. Only the upstream Dolphin and external
repository origins needed for provenance checks are explicitly set.
It uses an empty Cargo home and restored registry sources. It compares
the upstream JS and Wasm, runs the linked checks, checks the production
build graph, packages the release and verifies both digests and all
listed files. Keep failures for investigation and use a fresh output
directory when repeating. To verify a finished rebuild separately, run

```sh
python3 -B release/source_kit.py --pin "$pin" verify "$work/rebuild"
```

## Check the candidate on a hosted runner

[candidate.json](candidate.json) records the exact commit and digests of
the player being qualified. The [Candidate workflow](../.github/workflows/candidate.yml)
builds that commit on a GitHub runner and requires the same manifest
and archive. Ordinary pull request builds use a merge commit. The
player embeds its commit, so their digests always differ from the pin.
Keep the recorded commit reachable from a branch or tag. The workflow
uploads no binaries. A match does not replace the distribution review.

## Run the upgrade suite after verifying the player

Preserve the verified archive, manifest and link map before building
test targets. The production rebuild omits the standalone upstream
pair under `dist/` and the guest profile used by the dispatch tests.
Stage them in the reconstructed checkout after the production graph
and player have passed verification. Use absolute paths for `work`
and the same SDK directory as the rebuild.

```sh
(
  set -eo pipefail
  cd "$work/rebuild/integration"
  export DOLPHIN_SOURCE="$PWD/vendor/wasm-dolphin"
  export CARGO_HOME="$work/rebuild/cargo-home" CARGO_NET_OFFLINE=true
  DOLPHIN_BUILD="$DOLPHIN_SOURCE/build/repro/linux-x64/core" npm run build
  npm run build:guest-profile
  npm run check:upgrade
)
```

Keep the profile binaries private. To repeat the production build,
start with a fresh destination and the original source kit.

## Draft corresponding source after a compiler update

Start with the previously published source archive and its trusted ROMD
pin. Supply a second ROMD pin for the new, independently rebuilt player.
Keep the two files distinct. The local repository must contain the
new integration commit. Run from the Dolphin Web root.

```sh
umask 077
mkdir "$work/draft"
python3 -B release/draft.py --previous-pin "$previous_pin" \
  --previous-archive "$previous_source" --pin "$pin" \
  --build "$work/rebuild" --output "$work/draft"
```

The tool checks the old source archive and the complete new player against
their pins. It reads tracked files from the new Git commit and uses the
prior archive's upstream sources, notices and recipient build scripts.
It regenerates the source digests, checkout revision, embedded pin and
notice references. The archive contains no private Git packs. Its internal
pin omits the digest of the enclosing source archive.

Review the printed file list and the actual diff. By default the tool
checks each notice file and the original inputs in the supplied source
subset. To check the remaining inputs, include the following arguments
in the draft invocation, using independently obtained, trusted copies.

```sh
--notice-inputs "$checkout" "$HOME/.rustup/toolchains" "$npm_archives" "$lgpl_copy"
```

The [comparison](notice_inputs.py) needs the matching vendor trees
and Emscripten SDK in the checkout, Rust documentation for both
toolchains, the matching LGPL 2.1 text and the five Font Awesome and one
Iconoir npm archives named in the icon inventory. Include the reference
package `@iconify-json/fa@1.2.0` as `fa-1.2.0.tgz` in the same
directory for the cache manager comparison. Store each scoped npm package as
`<unscoped-name>-<version>.tgz`. Nothing is installed. The comparison
checks the complete original files, including lines outside the
distributed excerpts. For each exact icon reference it checks the package
digest, license text, member digest and path bytes. It compares all
20 inline SVGs in order against the independently rebuilt player.
For the translated database shape it verifies the reference archive
and path digests, then compares all 54 moves and segments after the
128-unit horizontal shift. Both paths must close every subpath.
The geometry package is counted separately from the notice archives.
Keep the resulting counts and `iconReviewRequired` list. Byte matches
do not establish authorship or redistribution rights. A translated
geometry reference still requires separate review. Missing inputs or
unexpected differences stop this check before the archive is written.
The option leaves the recipient archive unchanged.

Only the version may change
in the player packaging script. Updating dependencies,
source selection, toolchains, notice inputs, recipient scripts or the
package layout requires a new inventory review. This procedure allows
only a narrow set of compiler, harness and maintainer source changes.
The region assembler patch requires the original source from the previous
archive and the exact reviewed patch and two staging scripts listed in
`draft.py`. A change to any of those bytes requires a fresh review.
Even within that set, verify any new credits, linked code and generated
assets. Reproduce the archive in a second directory and compare the bytes.
Verify the checksums and follow the enclosed README from a fresh environment
when the pinned commit is available. A local draft cannot establish that
recipients can fetch it or that the release has distribution approval.

## Distribution review

This is private build material. It includes Git commit metadata such as
author addresses and messages. Upstream source trees can also contain
test programs, binaries, icons and dependencies unused on the browser
target. Review these separately before any distribution. The inventory
of locked crates describes build inputs. It cannot establish which code
was linked. Audit those inputs, the toolchain libraries, notices and
[frontend assets](../THIRD_PARTY.md) against the actual player files.
Retain the exact tool revision and build instructions with the proposed
source materials. Review a recipient rebuild on another machine before
approving the delivery channel.
