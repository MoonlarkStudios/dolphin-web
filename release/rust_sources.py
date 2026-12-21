# SPDX-License-Identifier: GPL-2.0-or-later
"""Stage locked Naga and build-std sources without invoking Cargo or the network."""

from hashlib import sha256
import io
import json
import os
from pathlib import Path
import sys
import tarfile
from tempfile import TemporaryDirectory
import tomllib


BRIDGE = Path('tools/naga-spirv-wgsl')
REGISTRY = 'registry+https://github.com/rust-lang/crates.io-index'
HOST = 'x86_64-unknown-linux-gnu'
# The port pins the compiler binaries and Naga lock. Pin the corresponding
# rust-src lock as well so a local toolchain edit cannot add kit inputs.
TOOLCHAIN_SHA = '21d10251cdc9f417d1d3fe819b12eb9efde3133d6bfe1d7edacc2f4fce395962'
STD_SHA = 'ff07b4da87eff71b25eea239516d290cda784f5aad2dfdd3d9616e5670dcd75d'


def _verified(path, expected):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f'Missing regular Rust input {path.name}')
    data = path.read_bytes()
    if sha256(data).hexdigest() != expected:
        raise ValueError(f'Wrong checksum for {path.name}')
    return data


def _crates(locks):
    packages = {}
    for graph, lock in locks.items():
        for p in tomllib.loads(lock.decode())['package']:
            if 'source' not in p:  # Local paths are part of the port or rust-src.
                continue
            key = f"{p['name']}-{p['version']}.crate"
            if p['source'] != REGISTRY or Path(key).name != key:
                raise ValueError('Unexpected Cargo source')
            record = packages.setdefault(key, {
                'name': p['name'], 'version': p['version'], 'sha256': p['checksum'], 'graphs': [],
            })
            if record['sha256'] != p['checksum'] or graph in record['graphs']:
                raise ValueError(f'Conflicting Cargo locks for {key}')
            record['graphs'].append(graph)
    return dict(sorted(packages.items()))


def _inventory(port):
    lock = json.loads(_verified(port / 'provenance/wasm-toolchain.lock.json', TOOLCHAIN_SHA))
    rust = lock['posix']['rust']['toolchain']
    tools = lock['posix']['platforms']['linux-x64']
    target = lock['rust']['target']
    home = Path(os.environ.get('RUSTUP_HOME', Path.home() / '.rustup'))
    root = home / 'toolchains' / f'{rust}-{HOST}'
    lib = root / 'lib/rustlib'
    source = lib / 'src/rust/library'
    if (sys.platform != 'linux' or os.uname().machine != 'x86_64' or
            not (source / 'std/src/lib.rs').is_file() or
            not any((lib / target / 'lib').glob('libstd-*.rlib'))):
        raise ValueError(f'Require Linux x86-64, {rust}, rust-src and {target}')
    for tool in ('cargo', 'rustc'):
        _verified(root / 'bin' / tool, tools[tool + 'Sha256'])
    locks = {
        'naga': _verified(port / BRIDGE / 'Cargo.lock', lock['naga']['cargoLockSha256']),
        'std': _verified(source / 'Cargo.lock', STD_SHA),
    }
    crates = _crates(locks)
    if len(crates) != 62 or 'naga-26.0.0.crate' not in crates:
        raise ValueError('Unexpected locked Naga or build-std dependency graph')
    return {
        'toolchain': rust, 'host': HOST, 'target': target, 'toolchainLockSha256': TOOLCHAIN_SHA,
        'cargoLockSha256': {key: sha256(raw).hexdigest() for key, raw in locks.items()},
        'registry': REGISTRY, 'crates': crates,
    }


def _json(value):
    return (json.dumps(value, sort_keys=True, indent=2) + '\n').encode()


def _cached(cache, name, digest):
    # Mirrors may use a different registry directory. Only the bytes
    # authenticated by the pinned lock can be copied to the handoff.
    for path in sorted(cache.glob('*/' + name)):
        if not path.is_symlink() and path.is_file() and path.stat().st_size <= 2**20:
            data = path.read_bytes()
            if sha256(data).hexdigest() == digest:
                return data
    raise ValueError(f'Missing verified local Cargo archive {name}')


def prepare(port: Path, kit: Path):
    """Copy pristine .crate files. Never trust a preexisting vendor directory."""
    inventory = _inventory(port)
    cache = Path(os.environ.get('CARGO_HOME', Path.home() / '.cargo')) / 'registry/cache'
    destination = kit / 'rust'
    if os.path.lexists(destination):
        raise FileExistsError('Rust kit already exists')
    with TemporaryDirectory(dir=kit) as tmp:
        staged = Path(tmp) / 'rust'
        (staged / 'crates').mkdir(parents=True)
        for name, record in inventory['crates'].items():
            data = _cached(cache, name, record['sha256'])
            (staged / 'crates' / name).write_bytes(data)
        (staged / 'inventory.json').write_bytes(_json(inventory))
        staged.rename(destination)


def _unpack(raw, directory, record):
    # Recreate Cargo's --versioned-dirs layout for the port's offline
    # source replacement and compiler path remapping. No archive metadata
    # controls permissions, ownership, links or output paths.
    files = {}
    directory.mkdir()
    with tarfile.open(fileobj=io.BytesIO(raw), mode='r:gz') as archive:
        for member in archive:
            prefix, _, name = member.name.partition('/')
            if (not member.isfile() or member.issparse() or prefix != directory.name or
                    '\\' in name or set(name.split('/')) & {'', '.', '..'} or
                    name in files or name == '.cargo-checksum.json'):
                raise ValueError('Unexpected file in Cargo archive')
            path = directory / name
            path.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(member) as stream:
                data = stream.read()
            path.write_bytes(data)
            files[name] = sha256(data).hexdigest()
    package = tomllib.loads((directory / 'Cargo.toml').read_text(encoding='utf-8'))['package']
    if any(package[key] != record[key] for key in ('name', 'version')):
        raise ValueError('Cargo package identity differs from the lock')
    (directory / '.cargo-checksum.json').write_bytes(_json({'package': record['sha256'], 'files': files}))


def restore(port: Path, kit: Path):
    """Authenticate the kit against both local locks before publishing any vendor tree."""
    root = kit / 'rust'
    crates = root / 'crates'
    bridge = port / BRIDGE
    destination = bridge / 'vendor'
    if os.path.lexists(destination):
        raise FileExistsError('Refusing to replace a Cargo vendor directory')
    if (bridge.resolve() != bridge or root.is_symlink() or crates.is_symlink() or
            {p.name for p in root.iterdir()} != {'crates', 'inventory.json'}):
        raise ValueError('Unexpected Rust source layout')
    inventory = _inventory(port)
    _verified(root / 'inventory.json', sha256(_json(inventory)).hexdigest())
    if {p.name for p in crates.iterdir()} != inventory['crates'].keys():
        raise ValueError('Cargo archive set differs from the locked graph')
    with TemporaryDirectory(dir=bridge) as tmp:
        staged = Path(tmp) / 'vendor'
        staged.mkdir()
        for name, record in inventory['crates'].items():
            data = _verified(crates / name, record['sha256'])
            _unpack(data, staged / name.removesuffix('.crate'), record)
        staged.rename(destination)
