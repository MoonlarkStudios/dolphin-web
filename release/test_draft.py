# SPDX-License-Identifier: GPL-2.0-or-later
"""Synthetic, offline tests for the private recipient source draft."""
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from draft import (ASSEMBLER, ASSEMBLY_SOURCES, committed_files, encoded, player, read_template, relative,
                   update_metadata, update_sources, write_archive)
from git_packs import git


def pin(n):
    return {'version': f'4.2.3-{n}', 'sourceCommit': str(n) * 40,
            'manifestSha256': 'a' * 64, 'archiveSha256': 'b' * 64}


def receipt(path, metadata):
    return {**metadata, 'sourceBytes': path.stat().st_size, 'sourceSha256': sha256(path.read_bytes()).hexdigest()}


class DraftTest(unittest.TestCase):
    def setUp(self):
        work = TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        old = pin(1)
        source = {'compiler/Cargo.lock': b'locked', 'compiler/main.rs': b'first',
                  'scripts/player-package.mjs': b"export const version = '4.2.3-1';\nverify();",
                  'vendor/port/file': b'unchanged'}
        self.files = {'source/' + name: data for name, data in source.items()}
        revision = old['sourceCommit']
        self.files.update({
            'README.md': (old['version'] + ' ' + revision).encode(),
            'notices/README.md': old['version'].encode(),
            'checkout.sh': revision.encode(),
            'repositories.json': encoded({'.': revision}),
            'notices/NOTICE-MAP.json': encoded({'sourceRevisions': {'.': revision},
                                                'notices': {}, 'player': old}),
            'pin.json': encoded({'dolphin': old}),
            'source.json': encoded({k: sha256(v).hexdigest() for k, v in source.items()}),
        })
        self.next = {'compiler/Cargo.lock': b'locked', 'compiler/main.rs': b'second',
                     'scripts/player-package.mjs': b"export const version = '4.2.3-2';\nverify();",
                     'test/compiler.mjs': b'new'}

    def test_round_trip(self):
        old = write_archive(self.root, pin(1)['version'], self.files)
        files = read_template(old, receipt(old, pin(1)))
        self.assertEqual(update_sources(files, self.next, pin(2)['version']),
                         ['compiler/main.rs', 'scripts/player-package.mjs', 'test/compiler.mjs'])
        update_metadata(files, pin(1), pin(2))
        path = write_archive(self.root, pin(2)['version'], files)
        with self.assertRaises(FileExistsError):
            write_archive(self.root, pin(2)['version'], files)
        another = self.root / 'another'
        another.mkdir()
        self.assertEqual(path.read_bytes(), write_archive(another, pin(2)['version'], files).read_bytes())
        result = read_template(path, receipt(path, pin(2)))
        self.assertEqual(result['source/vendor/port/file'], b'unchanged')
        self.assertEqual(result['source/compiler/main.rs'], b'second')
        self.assertEqual(result['checkout.sh'], pin(2)['sourceCommit'].encode())
        self.assertEqual(json.loads(result['notices/NOTICE-MAP.json'])['player'], pin(2))
        self.assertEqual(json.loads(result['repositories.json'])['.'], pin(2)['sourceCommit'])
        checks = {line[68:]: line[:64] for line in result.pop('SHA256SUMS').decode().splitlines()}
        self.assertEqual(checks, {k: sha256(v).hexdigest() for k, v in result.items()})

    def test_invalid_inputs(self):
        archive = write_archive(self.root, pin(1)['version'], self.files)
        with self.assertRaisesRegex(ValueError, 'differs from'):
            read_template(archive, {**receipt(archive, pin(1)), 'sourceBytes': 0})
        with self.assertRaisesRegex(ValueError, 'embedded pin'):
            read_template(archive, receipt(archive, {**pin(1), 'sourceCommit': '0' * 40}))
        for name in ['../a', '/a', 'a//b', 'a\\b', 'a/./b', 'x\ny']:
            with self.subTest(name=name), self.assertRaises(ValueError):
                relative(name)
        with self.assertRaisesRegex(ValueError, 'version'):
            player({**pin(2), 'version': '../invalid'})
        with self.assertRaisesRegex(ValueError, 'notice provenance'):
            update_metadata(self.files, pin(2), pin(1))
        for name in ['compiler/Cargo.lock', 'LICENSE', 'vendor/port/file', 'compiler/test.wasm',
                     'release/rebuild.sh', 'release/source_kit.py', 'compiler/rust-toolchain.toml']:
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, 'Review source'):
                update_sources(dict(self.files), {**self.next, name: b'changed'}, pin(2)['version'])
        with self.assertRaisesRegex(ValueError, 'prior source inventory'):
            update_sources({**self.files, 'source/compiler/main.rs': b'changed'}, self.next, pin(2)['version'])

    def test_assembler_inputs_are_reviewed_together(self):
        root = Path(__file__).resolve().parents[1]
        files = dict(self.files)
        sources = {**self.next, **{name: (root / name).read_bytes() for name in ASSEMBLY_SOURCES}}
        with self.assertRaisesRegex(ValueError, 'assembler'):
            update_sources(dict(files), sources, pin(2)['version'])
        upstream = b'synthetic original'
        files['source/' + ASSEMBLER] = upstream
        expected = sha256(upstream).hexdigest()
        files['source.json'] = encoded({**json.loads(files['source.json']), ASSEMBLER: expected})
        with patch('draft.UPSTREAM_ASSEMBLER_SHA256', expected):
            updates = update_sources(dict(files), sources, pin(2)['version'])
            self.assertTrue(ASSEMBLY_SOURCES.keys() <= set(updates))
            for name in ASSEMBLY_SOURCES:
                with self.subTest(name=name), self.assertRaisesRegex(ValueError, 'assembler'):
                    update_sources(dict(files), {**sources, name: sources[name] + b' '}, pin(2)['version'])
            with self.assertRaisesRegex(ValueError, 'Review source'):
                update_sources(dict(files), {**sources, 'emulatorjs/patches/other.js.patch': b'new'},
                               pin(2)['version'])

    def test_packaging_change(self):
        name = 'scripts/player-package.mjs'
        for change in [self.next[name].replace(b'verify();', b''), self.next[name] + b'\nnewAsset();']:
            with self.assertRaisesRegex(ValueError, 'packaging contract'):
                update_sources(self.files, {**self.next, name: change}, pin(2)['version'])

    def test_maintainer_files(self):
        for name in ['release/draft.py', 'release/test_draft.py', 'release/notice_inputs.py',
                     'release/test_notice_inputs.py', 'release/README.md']:
            with self.subTest(name=name):
                self.assertIn(name, update_sources(dict(self.files), {**self.next, name: b'code'},
                                                   pin(2)['version']))

    def test_notice_drift(self):
        name = 'notices/NOTICE-MAP.json'
        notices = json.loads(self.files[name])
        notices['notices']['license'] = {
            'sha256': sha256(b'terms').hexdigest(), 'source': 'compiler/main.rs',
            'sourceSha256': sha256(b'first').hexdigest(),
        }
        self.files[name] = encoded(notices)
        self.files['notices/license'] = b'incomplete'
        with self.assertRaisesRegex(ValueError, 'Notice digest mismatch'):
            update_metadata(self.files, pin(1), pin(2))
        self.files['notices/license'] = b'terms'
        update_sources(self.files, self.next, pin(2)['version'])
        with self.assertRaisesRegex(ValueError, 'Notice source changed'):
            update_metadata(self.files, pin(1), pin(2))
        notices['notices']['license']['source'] = 'external/library'
        self.files[name] = encoded(notices)
        self.assertEqual(update_metadata(self.files, pin(1), pin(2)),
                         {'noticeFiles': 1, 'externalNoticeInputs': ['license']})

    def test_only_committed_files(self):
        git(self.root, 'init', '-q', '--template=', '--object-format=sha1')
        (self.root / 'tracked').write_bytes(b'original')
        git(self.root, 'add', 'tracked')
        git(self.root, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
            'commit', '-qm', 'synthetic')
        revision = git(self.root, 'rev-parse', 'HEAD').decode().strip()
        (self.root / 'tracked').write_bytes(b'modified')
        (self.root / 'untracked').write_bytes(b'private')
        self.assertEqual(dict(committed_files(self.root, revision)), {'tracked': b'original'})
