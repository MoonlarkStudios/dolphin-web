# SPDX-License-Identifier: GPL-2.0-or-later
"""Synthetic Git object and independent ROMD pin checks."""
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from git_packs import Sources, git
from source_kit import inventory, verify_player


def commit(repo):
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
        'commit', '-qm', 'synthetic')
    return git(repo, 'rev-parse', 'HEAD').decode().strip()


class KitTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.kit = self.root / 'inputs'
        self.kit.mkdir()
        self.source = self.root / 'builder'
        self.source.mkdir()
        self.output = self.root / 'recipient'

    def repository(self):
        git(self.source, 'init', '--quiet', '--template=', '--object-format=sha1')
        file = self.source / 'input'
        file.write_text('old')
        commit(self.source)
        file.write_text('current')
        revision = commit(self.source)
        git(self.source, 'remote', 'add', 'origin', 'https://example.invalid/private')
        file.write_text('uncommitted')
        (self.source / 'local').write_text('private')
        return revision

    def test_one_commit_and_no_ambient_files(self):
        revision = self.repository()
        Sources(self.kit, restoring=False).visit(self.source, revision)
        kit = Sources(self.kit, restoring=True)
        kit.visit(self.output, revision)
        self.assertEqual(kit.check(), 1)
        self.assertEqual(git(self.output, 'rev-list', '--all', 'HEAD').decode().strip(), revision)
        self.assertEqual(git(self.output, 'remote'), b'')
        self.assertEqual((self.output / 'input').read_text(), 'current')
        self.assertFalse((self.output / 'local').exists())
        with self.assertRaisesRegex(ValueError, 'existing source'):
            kit.visit(self.output, revision)

    def test_wrong_commit_and_unrelated_pack(self):
        revision = self.repository()
        kit = Sources(self.kit, restoring=False)
        with self.assertRaisesRegex(ValueError, 'Unexpected source'):
            kit.visit(self.source, '0' * 40)
        kit.visit(self.source, revision)
        expected = inventory(self.kit)
        (self.kit / 'git/extra.pack').write_bytes(b'')
        self.assertNotEqual(inventory(self.kit), expected)
        with self.assertRaisesRegex(ValueError, 'inventory'):
            kit.check()

    def test_source_pack_must_exclude_previous_commit(self):
        revision = self.repository()
        Sources(self.kit, restoring=False).visit(self.source, revision)
        # A normal pack of HEAD includes its parent. fsck alone permits
        # the extra objects behind a shallow boundary.
        pack = self.kit / 'git' / (revision + '.pack')
        with pack.open('wb') as stream:
            git(self.source, 'pack-objects', '--stdout', '--revs', input=b'HEAD\n', stdout=stream)
        with self.assertRaisesRegex(ValueError, 'unrelated objects'):
            Sources(self.kit, restoring=True).visit(self.output, revision)

    def test_nested_gitlinks_and_pinned_external_origin(self):
        origin = 'https://example.invalid/reference.git'
        folder = self.source
        for part in ('first', 'second', 'external'):
            git(folder, 'init', '--quiet', '--template=', '--object-format=sha1')
            (folder / 'content').write_text(part)
            if part == 'external':
                (folder / '.gitignore').write_text('/external/\n')
            else:
                (folder / '.gitmodules').write_text(
                    f'[submodule "{part}"]\n\tpath = {part}\n\turl = {origin}\n')
            folder = folder / part
            folder.mkdir()
        git(folder, 'init', '--quiet', '--template=', '--object-format=sha1')
        (folder / 'content').write_text('locked')
        external = commit(folder)
        for part in ('external', 'second', 'first'):
            folder = folder.parent
            if part != 'external':
                git(folder, 'update-index', '--add', '--cacheinfo', f'160000,{revision},{part}')
            revision = commit(folder)
        for restoring, root in [(False, self.source), (True, self.output)]:
            sources = Sources(self.kit, restoring=restoring)
            sources.visit(root, revision)
            child = root / 'first/second/external'
            sources.visit(child, external, origin=origin)
            self.assertEqual(sources.check(), 4)
        self.assertEqual(git(child, 'remote', 'get-url', 'origin').decode().strip(), origin)
        self.assertEqual((child / 'content').read_text(), 'locked')
        self.assertEqual(git(self.output, 'status', '--porcelain'), b'')

    def test_kit_rejects_local_links(self):
        (self.kit / 'link').symlink_to(self.source)
        with self.assertRaisesRegex(ValueError, 'regular file'):
            inventory(self.kit)

    def test_rebuild_must_match_both_pins_and_source(self):
        player = self.output / 'player'
        player.mkdir(parents=True)
        source = json.dumps({'components': {'dolphin-web': {'commit': 'a' * 40}}}).encode()
        (player / 'sources.json').write_bytes(source)
        manifest = json.dumps({'version': '1', 'files': {
            'sources.json': sha256(source).hexdigest()}}).encode()
        (player / 'manifest.json').write_bytes(manifest)
        (self.output / 'dolphin-web-1.tar.gz').write_bytes(b'archive')
        pin = {'version': '1', 'sourceCommit': 'a' * 40,
               'manifestSha256': sha256(manifest).hexdigest(),
               'archiveSha256': sha256(b'archive').hexdigest()}
        verify_player(self.output, pin)
        for key in ('manifestSha256', 'archiveSha256', 'sourceCommit'):
            with self.subTest(key=key), self.assertRaises(ValueError):
                verify_player(self.output, {**pin, key: 'b' * len(pin[key])})
        (player / 'sources.json').write_bytes(b'drift')
        with self.assertRaisesRegex(ValueError, 'Player file'):
            verify_player(self.output, pin)
        (player / 'sources.json').write_bytes(source)
        (player / 'unlisted').write_bytes(b'local')
        with self.assertRaisesRegex(ValueError, 'inventory'):
            verify_player(self.output, pin)
