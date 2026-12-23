# SPDX-License-Identifier: GPL-2.0-or-later
"""Prepare or restore the inputs of ROMD's pinned GameCube player on Linux."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess

from git_packs import Sources, git, offline_env
import rust_sources


# Same libretro-common header required by the pinned check-dolphin.mjs.
HEADER = '469b0fbe2919ca9f5372b48a94ff8af51f70ee00c364798ec70670ecf6b7f9da'


def digest(file):
    if file.resolve() != file or not file.is_file():
        raise ValueError(f'Expected a regular file for {file.name}')
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def files_in(kit):
    result = {}
    for path in sorted(kit.rglob('*')):
        if path.is_symlink() or not path.is_dir():
            result[path.relative_to(kit).as_posix()] = digest(path)
    return result


def inventory(kit):
    """Bind names and bytes without host paths, timestamps or user IDs."""
    return hashlib.sha256(json.dumps(files_in(kit), sort_keys=True).encode()).hexdigest()


def transfer(checkout, kit, pin, *, restoring):
    sources = Sources(kit, restoring=restoring)
    sources.visit(checkout, pin['sourceCommit'])
    # Derive the graph from the pinned objects, never a mutable manifest
    # supplied inside the kit or a developer's working copy.
    commit = pin['sourceCommit']
    runtime = json.loads(git(checkout, 'show', commit + ':scripts/runtime.json'))
    frontend = json.loads(git(checkout, 'show', commit + ':emulatorjs/revisions.json'))
    vendor = checkout / 'vendor'
    port = vendor / 'wasm-dolphin'
    sources.visit(port, runtime['revision'])
    for name, (_, rev) in frontend.items():
        sources.visit(vendor / name, rev)
    lock = json.loads(git(port, 'show', runtime['revision'] + ':provenance/dolphin-source.lock.json'))
    upstream = lock['upstream']
    if upstream['commit'] != runtime['dolphinRevision']:
        raise ValueError('Inconsistent Dolphin pins')
    dolphin = port / 'vendor/dolphin'
    sources.visit(dolphin, upstream['commit'], origin=upstream['repository'])
    # SPIRV-Tools and its headers are ignored directories, not gitlinks.
    for name, entry in sorted(lock['externalRepositories'].items()):
        sources.visit(dolphin / name, entry['commit'], origin=entry['repository'])
    total = sources.check()

    header = vendor / 'libretro-common/include/libretro.h'
    a, b = (kit / 'libretro.h', header) if restoring else (header, kit / 'libretro.h')
    if digest(a) != HEADER:
        raise ValueError('Unexpected libretro header')
    b.parent.mkdir(parents=True, exist_ok=True)
    with b.open('xb') as output:
        output.write(a.read_bytes())
    if restoring:
        rust_sources.restore(port, kit)
        # Keep the original checkout, origin, patch and virtual-tree checks.
        # Forbid all Git transports, including file:// and lazy fetches.
        for script in ('fetch-dolphin', 'patch-upstream-wasm', 'verify-dolphin-provenance'):
            subprocess.run(['node', f'tools/{script}.mjs'], cwd=port, env=offline_env(),
                           check=True, stdout=subprocess.DEVNULL)
    else:
        rust_sources.prepare(port, kit)
    return total


def verify_player(directory, pin):
    archive = directory / f'dolphin-web-{pin["version"]}.tar.gz'
    player = directory / 'player'
    if (digest(archive) != pin['archiveSha256'] or
            digest(player / 'manifest.json') != pin['manifestSha256']):
        raise ValueError('Rebuilt player differs from ROMD')
    manifest = json.loads((player / 'manifest.json').read_bytes())
    if manifest['version'] != pin['version']:
        raise ValueError('Unexpected player version')
    expected = {**manifest['files'], 'manifest.json': pin['manifestSha256']}
    if files_in(player) != expected:
        raise ValueError('Player file inventory or digest differs')
    if ('sources.json' not in manifest['files'] or
            json.loads((player / 'sources.json').read_bytes())['components']['dolphin-web']['commit']
            != pin['sourceCommit']):
        raise ValueError('Player and ROMD source pins differ')


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pin', required=True, type=Path, help='Trusted ROMD pin.json')
    commands = parser.add_subparsers(dest='action', required=True)
    prepare = commands.add_parser('prepare')
    prepare.add_argument('checkout', type=Path)
    prepare.add_argument('kit', type=Path)
    restore = commands.add_parser('restore')
    restore.add_argument('kit', type=Path)
    restore.add_argument('checkout', type=Path)
    restore.add_argument('--digest', required=True, help='Independent kit digest from prepare')
    verify = commands.add_parser('verify')
    verify.add_argument('directory', type=Path, help='Contains player/ and the finished tar.gz')
    args = parser.parse_args()
    pin = json.loads(args.pin.read_bytes())['dolphin']
    if args.action == 'verify':
        verify_player(args.directory.resolve(), pin)
        print('Verified player archive, manifest, source commit and assets')
        return
    restoring = args.action == 'restore'
    if restoring and inventory(args.kit.resolve()) != args.digest:
        raise ValueError('Source kit digest differs')
    destination = args.checkout if restoring else args.kit
    destination.mkdir()
    count = transfer(args.checkout.resolve(), args.kit.resolve(), pin, restoring=restoring)
    print(f'Checked {count} pinned repositories for Dolphin Web {pin["version"]}')
    if not restoring:
        print(inventory(args.kit.resolve()))


if __name__ == '__main__':
    main()
