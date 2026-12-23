# SPDX-License-Identifier: GPL-2.0-or-later
"""Offline synthetic checks for the Rust source handoff."""

from hashlib import sha256
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import rust_sources as rust
else:
    import rust_sources as rust


MANIFEST = b'[package]\nname = "sample"\nversion = "1.2.3"\n'
PACKAGE = 'sample-1.2.3'


def crate(*extras):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode='w:gz') as archive:
        for name, body in [('Cargo.toml', MANIFEST), ('src/lib.rs', b'// fixture\n')]:
            entry = tarfile.TarInfo(PACKAGE + '/' + name)
            entry.size = len(body)
            archive.addfile(entry, io.BytesIO(body))
        for entry in extras:
            archive.addfile(entry)
    return data.getvalue()


class RustSourcesTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.port = root / 'port'
        self.vendor = self.port / rust.BRIDGE / 'vendor'
        self.vendor.parent.mkdir(parents=True)
        self.kit = root / 'kit'
        self.kit.mkdir()
        cargo = root / 'cargo'
        self.enterContext(patch.dict(os.environ, CARGO_HOME=str(cargo)))
        self.cache = cargo / 'registry/cache/mirror' / (PACKAGE + '.crate')
        self.cache.parent.mkdir(parents=True)
        self.cache.write_bytes(crate())
        self.digest = sha256(self.cache.read_bytes()).hexdigest()
        self.lock = f'''[[package]]
name = "local"
version = "0.1.0"
[[package]]
name = "sample"
version = "1.2.3"
source = "{rust.REGISTRY}"
checksum = "{self.digest}"
'''.encode()
        self.crates = rust._crates({'naga': self.lock, 'std': self.lock})
        self.enterContext(patch.object(rust, '_inventory', return_value={'crates': self.crates}))

    def test_shared_archive_and_vendored_checksums(self):
        rust.prepare(self.port, self.kit)
        self.cache.unlink()
        inventory = (self.kit / 'rust/inventory.json').read_text()
        self.assertNotIn(str(self.kit.parent), inventory)
        self.assertEqual(list(self.crates), [self.cache.name])
        self.assertEqual(self.crates[self.cache.name]['graphs'], ['naga', 'std'])
        rust.restore(self.port, self.kit)
        package = self.vendor / PACKAGE
        self.assertEqual((package / 'Cargo.toml').read_bytes(), MANIFEST)
        self.assertEqual(json.loads((package / '.cargo-checksum.json').read_text()), {
            'package': self.digest,
            'files': {'Cargo.toml': sha256(MANIFEST).hexdigest(),
                      'src/lib.rs': sha256(b'// fixture\n').hexdigest()},
        })
        with self.assertRaises(FileExistsError):
            rust.restore(self.port, self.kit)

    def test_conflicting_std_checksum(self):
        other = self.lock.replace(self.digest.encode(), b'0' * 64)
        with self.assertRaisesRegex(ValueError, 'Conflicting'):
            rust._crates({'naga': self.lock, 'std': other})

    def test_bad_local_cache_leaves_no_kit(self):
        self.cache.write_bytes(b'drift')
        with self.assertRaisesRegex(ValueError, 'Missing verified'):
            rust.prepare(self.port, self.kit)
        self.assertEqual(list(self.kit.iterdir()), [])

    def test_kit_has_no_authority_to_replace_locked_bytes(self):
        rust.prepare(self.port, self.kit)
        inventory = self.kit / 'rust/inventory.json'
        (self.kit / 'rust/crates' / self.cache.name).write_bytes(b'changed')
        original = inventory.read_bytes()
        inventory.write_bytes(original.replace(self.digest.encode(), sha256(b'changed').hexdigest().encode()))
        with self.assertRaisesRegex(ValueError, 'inventory.json'):
            rust.restore(self.port, self.kit)
        inventory.write_bytes(original)
        with self.assertRaisesRegex(ValueError, 'sample-1.2.3.crate'):
            rust.restore(self.port, self.kit)
        self.assertEqual(list(self.vendor.parent.iterdir()), [])

    def test_no_links_escapes_duplicates_or_generated_checksum_override(self):
        link = tarfile.TarInfo(PACKAGE + '/link')
        link.type = tarfile.SYMTYPE
        link.linkname = '../other'
        for entry in [link, tarfile.TarInfo('other/file'), tarfile.TarInfo(PACKAGE + '/../other'),
                      tarfile.TarInfo(PACKAGE + '/Cargo.toml'),
                      tarfile.TarInfo(PACKAGE + '/.cargo-checksum.json')]:
            with self.subTest(entry=entry.name), tempfile.TemporaryDirectory() as tmp:
                with self.assertRaisesRegex(ValueError, 'Unexpected file'):
                    rust._unpack(crate(entry), Path(tmp) / PACKAGE, self.crates[self.cache.name])
                self.assertFalse((Path(tmp) / 'other').exists())


if __name__ == '__main__':
    unittest.main()
