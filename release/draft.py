# SPDX-License-Identifier: GPL-2.0-or-later
"""Draft a recipient archive for a compiler or assembler update of a pinned player."""

import argparse
import gzip
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path, PurePosixPath
import re
import tarfile

from git_packs import git
from iconoir_notice import add_iconoir_notice
from notice_inputs import verify_external
from source_kit import digest, verify_player


# The existing source subset includes the exact upstream assembler. Only
# these reviewed staging changes can reuse its inventory without a new pin.
ASSEMBLER = 'vendor/wasm-dolphin/src/aot-region-module.js'
UPSTREAM_ASSEMBLER_SHA256 = 'd94db9653c81c2dff73d5fa715118c21a5c5f0c00a39c2b1ade0095db8a5e340'
ASSEMBLY_SOURCES = {
    'emulatorjs/patches/aot-region-module.js.patch': '42a91b028e607d0e815323d60c1038bad1805f80cea2c4aa382d978058b94002',
    'scripts/region-assets.mjs': 'd4cfd12ea27580feb02232ffe12cf9a14fd79ba487009d818700238f13baffd3',
    'scripts/stage_sources.py': '2d2e7893e66aa4b9aceee61210f592a68472280cadb988ba0656122ef92524a7',
}


def player(pin):
    value = {key: pin[key] for key in ('version', 'sourceCommit', 'manifestSha256', 'archiveSha256')}
    for key, pattern in [('version', r'[0-9]+\.[0-9]+\.[0-9]+-[0-9]+'),
                         ('sourceCommit', '[a-f0-9]{40}'), ('manifestSha256', '[a-f0-9]{64}'),
                         ('archiveSha256', '[a-f0-9]{64}')]:
        if not re.fullmatch(pattern, value[key]):
            raise ValueError(f'Invalid {key}')
    return value


def relative(name):
    path = PurePosixPath(name)
    if (path.is_absolute() or not path.parts or '..' in path.parts or path.as_posix() != name
            or '\\' in name or not name.isprintable()):
        raise ValueError('Expected a canonical relative source path')
    return name


def read_template(path, pin):
    """Read exactly the prior published bytes. Never unpack or run the template."""
    data = path.read_bytes()
    if len(data) != pin['sourceBytes'] or sha256(data).hexdigest() != pin['sourceSha256']:
        raise ValueError('Prior source archive differs from its pin')
    prefix = 'dolphin-web-' + player(pin)['version'] + '-source/'
    files = {}
    with tarfile.open(fileobj=BytesIO(data), mode='r:gz') as archive:
        for item in archive:
            if item.isdir():
                continue
            if not item.isfile() or not item.name.startswith(prefix):
                raise ValueError('Unexpected source archive member')
            name = relative(item.name[len(prefix):])
            if name in files:
                raise ValueError('Duplicate source archive member')
            files[name] = archive.extractfile(item).read()
    if json.loads(files['pin.json'])['dolphin'] != player(pin):
        raise ValueError('Prior embedded pin mismatch')
    return files


def committed_files(root, revision):
    """Use the pinned blobs, including dotfiles, without a working-tree export."""
    entries = {}
    for record in git(root, 'ls-tree', '-rz', revision).split(b'\0')[:-1]:
        header, path = record.split(b'\t', 1)
        mode, kind, oid = header.split()
        if mode != b'100644' or kind != b'blob' or path.startswith(b'vendor/'):
            raise ValueError('Review integration source layout and file modes')
        entries[relative(path.decode())] = oid
    request = b''.join(oid + b'\n' for oid in entries.values())
    stream = BytesIO(git(root, 'cat-file', '--batch', input=request))
    for name, oid in entries.items():
        actual, kind, size = stream.readline().split()
        body = stream.read(int(size))
        if actual != oid or kind != b'blob' or stream.read(1) != b'\n':
            raise ValueError('Incomplete Git blob inventory')
        yield name, body


def encoded(data):
    return (json.dumps(data, indent=2, sort_keys=True) + '\n').encode()


def update_sources(files, sources, version):
    """Reuse vendor sources only when all dependency and toolchain pins stay fixed."""
    previous = {name[7:]: body for name, body in files.items() if name.startswith('source/')}
    hashes = {name: sha256(body).hexdigest() for name, body in previous.items()}
    if hashes != json.loads(files['source.json']):
        raise ValueError('Incomplete prior source inventory')
    package = 'scripts/player-package.mjs'
    old = json.loads(files['pin.json'])['dolphin']['version']
    before = f"export const version = '{old}';".encode()
    after = f"export const version = '{version}';".encode()
    if (previous[package].count(before) != 1 or
            previous[package].replace(before, after) != sources.get(package)):
        raise ValueError('Review changes to the player packaging contract')
    changed = []
    if any(sources.get(path) != previous.get(path) for path in ASSEMBLY_SOURCES):
        if (hashes.get(ASSEMBLER) != UPSTREAM_ASSEMBLER_SHA256
                or any(sha256(sources.get(path, b'')).hexdigest() != expected
                       for path, expected in ASSEMBLY_SOURCES.items())):
            raise ValueError('Review assembler source and staging inputs')
    for name in sorted(sources.keys() | {k for k in previous if not k.startswith('vendor/')}):
        if sources.get(name) == previous.get(name):
            continue
        # A new build recipe, dependency, notice or file type needs a fresh review.
        permitted = name in ASSEMBLY_SOURCES or re.fullmatch(
            r'browser/compiler/.+\.js|compiler/.+\.rs|compiler/README\.md|'
            r'release/(?:(?:test_)?(?:draft|notice_inputs)\.py|README\.md)|'
            r'emulatorjs/patches/.+\.cpp\.patch|scripts/player-package\.mjs|'
            r'test/.+\.(?:md|mjs)', name)
        if not permitted or name not in sources:
            raise ValueError(f'Review source and notice inventory for {name}')
        body = sources[name]
        if '\0' in body.decode():
            raise ValueError('Expected a text source')
        changed.append(name)
        files['source/' + name] = body
        hashes[name] = sha256(body).hexdigest()
    files['source.json'] = encoded(hashes)
    return changed


def update_metadata(files, old, new):
    embedded = json.loads(files['pin.json'])
    repos = json.loads(files['repositories.json'])
    notices = json.loads(files['notices/NOTICE-MAP.json'])
    if (repos['.'] != old['sourceCommit'] or notices['player'] != old
            or notices['sourceRevisions']['.'] != old['sourceCommit']):
        raise ValueError('Mismatched source or notice provenance')
    external = []
    for name, item in notices['notices'].items():
        if sha256(files['notices/' + name]).hexdigest() != item['sha256']:
            raise ValueError(f'Notice digest mismatch for {name}')
        supplied = files.get('source/' + item['source'])
        if supplied is None:
            external.append(name)
        elif sha256(supplied).hexdigest() != item['sourceSha256']:
            raise ValueError(f'Notice source changed for {name}')
    embedded['dolphin'] = notices['player'] = new
    repos['.'] = notices['sourceRevisions']['.'] = new['sourceCommit']
    files['pin.json'] = encoded(embedded)
    files['repositories.json'] = encoded(repos)
    files['notices/NOTICE-MAP.json'] = encoded(notices)
    for name, key in [('README.md', 'version'), ('README.md', 'sourceCommit'),
                      ('notices/README.md', 'version'), ('checkout.sh', 'sourceCommit')]:
        before = old[key].encode()
        if files[name].count(before) != 1:
            raise ValueError(f'Review {name} before changing {key}')
        files[name] = files[name].replace(before, new[key].encode())
    return {'noticeFiles': len(notices['notices']), 'externalNoticeInputs': sorted(external)}


def write_archive(output, version, files):
    files['SHA256SUMS'] = b''.join(
        f'{sha256(files[name]).hexdigest()}  ./{name}\n'.encode()
        for name in sorted(files) if name != 'SHA256SUMS')
    prefix = f'dolphin-web-{version}-source'
    path = output / (prefix + '.tar.gz')
    with path.open('xb') as stream, gzip.GzipFile(filename='', fileobj=stream, mode='wb', mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode='w|') as archive:
            for name, body in sorted(files.items()):
                entry = tarfile.TarInfo(prefix + '/' + relative(name))
                entry.size = len(body)
                entry.mode = 0o644
                archive.addfile(entry, BytesIO(body))
    return path


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--previous-pin', type=Path, required=True)
    parser.add_argument('--previous-archive', type=Path, required=True)
    parser.add_argument('--pin', type=Path, required=True)
    parser.add_argument('--build', type=Path, required=True, help='Verified independent player build')
    parser.add_argument('--output', type=Path, required=True, help='Existing private directory')
    parser.add_argument('--notice-inputs', type=Path, nargs=4,
                        metavar=('CHECKOUT', 'TOOLCHAINS', 'ARCHIVES', 'LGPL'),
                        help='Compare external notices and staged SVGs before writing the draft')
    args = parser.parse_args()
    previous = json.loads(args.previous_pin.read_bytes())['dolphin']
    new = player(json.loads(args.pin.read_bytes())['dolphin'])
    verify_player(args.build.resolve(), new)
    files = read_template(args.previous_archive, previous)
    root = Path(__file__).resolve().parents[1]
    sources = dict(committed_files(root, new['sourceCommit']))
    changed = update_sources(files, sources, new['version'])
    add_iconoir_notice(files)
    coverage = update_metadata(files, player(previous), new)
    if args.notice_inputs:
        coverage.update(verify_external(files, coverage['externalNoticeInputs'],
                                        args.build / 'player', *args.notice_inputs))
    path = write_archive(args.output.resolve(), new['version'], files)
    print(json.dumps({'reviewRequired': changed, **coverage, 'sourceSha256': digest(path),
                      'sourceBytes': path.stat().st_size}, indent=2))


if __name__ == '__main__':
    main()
