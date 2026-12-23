# SPDX-License-Identifier: GPL-2.0-or-later
"""Synthetic offline checks for external draft inputs."""

from hashlib import sha256, sha512
from io import BytesIO
import json
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
import unittest

from notice_inputs import database_segments, selected_lines, source_path, verify_external


# Four closed subpaths and 54 commands. The first curve's reflected
# control point must also translate, including its half-unit coordinate.
REFERENCE = 'M0 0q1.5 0 2 1t-2-1' + 'm0 2v1-1' * 3 + 'v1-1' * 21
PLAYER = 'M128 0Q129.5 0 130 1 130.5 2 128 0z' + 'm0 2v1-1z' * 2 + 'm0 2v1-1' + 'v1-1' * 21 + 'z'


def digest(data):
    return sha256(data).hexdigest()


class NoticeInputsTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.package = self.work / 'example-1.2.3.tgz'
        self.license = 'test-LICENSE.txt'
        self.source = self.work / 'vendor/source'
        self.source.parent.mkdir()
        self.source.write_bytes(b'copyright\r\ncode\nlicense\nends')
        self.js = self.work / 'vendor/emulatorjs/data/src/emulator.js'
        self.staged = self.work / 'data/src/emulator.js'
        self.staged.parent.mkdir(parents=True)
        self.js.parent.mkdir(parents=True)
        icons = []
        tags = []
        for index in range(20):
            path = (PLAYER if index == 1 else f'M {index} 17').encode()
            tag = b'<svg><path d="' + path + b'"/></svg>'
            tags.append(tag)
            icons.append({'control': str(index), 'line': index+1,
                          'pathSha256': [digest(path)], 'svgSha256': digest(tag)})
        self.js.write_bytes(b'\n'.join(tags))
        self.staged.write_bytes(b'// different wrapper\n' + self.js.read_bytes())
        self.inventory = {'file': str(self.js.relative_to(self.work)), 'icons': icons,
                          'sha256': digest(self.js.read_bytes())}
        self.notices = {'excerpt': {'source': 'vendor/source', 'selection': 'lines 1-1, 3-4',
                                    'sourceSha256': digest(self.source.read_bytes())}}
        self.files = {'notices/excerpt': b'copyright\r\nlicense\nends',
                      'source/vendor/emulatorjs/data/src/emulator.js': self.js.read_bytes(),
                      'notices/' + self.license: b'license'}
        self.make_archive()
        self.geometry = self.work / 'fa-1.2.0.tgz'
        self.make_geometry()

    def make_geometry(self, path=REFERENCE):
        member = 'package/icons.json'
        data = json.dumps({'icons': {'database': {'body': f'<path fill="currentColor" d="{path}"/>'}}}).encode()
        with tarfile.open(self.geometry, 'w:gz') as output:
            entry = tarfile.TarInfo(member)
            entry.size = len(data)
            output.addfile(entry, BytesIO(data))
        self.inventory['icons'][1].update(control='cacheManager', translatedGeometryReference={
            'package': '@iconify-json/fa@1.2.0', 'member': member, 'icon': 'database',
            'archiveSha512': sha512(self.geometry.read_bytes()).hexdigest(),
            'referencePathSha256': digest(path.encode()), 'translatedBy': [128, 0],
            'normalizedCommands': 54})

    def make_archive(self, duplicate=False, code=b'var path = "M 0 17"'):
        member = 'package/example.js'
        with tarfile.open(self.package, 'w:gz') as output:
            for name, data in [('package/LICENSE.txt', b'license'), (member, code)]:
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                output.addfile(entry, BytesIO(data))
                if duplicate:
                    output.addfile(entry, BytesIO(data))
        data = self.package.read_bytes()
        package = '@fortawesome/example@1.2.3'
        self.notices[self.license] = {'selection': 'package/LICENSE.txt',
                                      'source': package + ' npm archive', 'sourceSha256': digest(data)}
        self.inventory['icons'][0]['exactPathReference'] = {
            'license': self.license, 'package': package, 'member': member, 'memberSha256': digest(code),
            'archiveSha512': sha512(data).hexdigest()}

    def verify(self):
        self.files['notices/NOTICE-MAP.json'] = json.dumps({'notices': self.notices}).encode()
        self.files['notices/font-awesome/icons.json'] = json.dumps(self.inventory).encode()
        return verify_external(self.files, list(self.notices), self.work, self.work, self.work,
                               self.work, self.work / 'LGPL')

    def test_full_sources_and_staged_paths(self):
        report = self.verify()
        self.assertEqual((report['externalVerified'], report['npmArchives'],
                          report['exactIconReferences']), (2, 1, 1))
        self.assertEqual((report['geometryArchives'], report['translatedIconReferences']), (1, 1))
        self.assertEqual(report['iconReviewRequired'], ['cacheManager', *map(str, range(2, 20))])

    def test_unscoped_package_uses_its_own_license_name(self):
        code = b'<path d="M 2 17"/>'
        archive = self.work / 'plain-2.0.0.tgz'
        with tarfile.open(archive, 'w:gz') as output:
            for name, data in [('package/LICENSE', b'terms'), ('package/icon.svg', code)]:
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                output.addfile(entry, BytesIO(data))
        data = archive.read_bytes()
        self.files['notices/plain'] = b'terms'
        self.notices['plain'] = {'selection': 'package/LICENSE', 'source': 'plain@2.0.0 npm archive',
                                 'sourceSha256': digest(data)}
        self.inventory['icons'][2]['exactPathReference'] = {
            'license': 'plain', 'package': 'plain@2.0.0', 'member': 'package/icon.svg',
            'memberSha256': digest(code), 'archiveSha512': sha512(data).hexdigest()}
        report = self.verify()
        self.assertEqual((report['npmArchives'], report['exactIconReferences']), (2, 2))
        self.assertNotIn('2', report['iconReviewRequired'])
        self.notices['plain']['selection'] = 'package/LICENSE.txt'
        with self.assertRaisesRegex(ValueError, 'package label'):
            self.verify()

    def test_geometry_requires_archive_and_inventory(self):
        self.geometry.unlink()
        with self.assertRaises(FileNotFoundError):
            self.verify()
        self.geometry.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'geometry archive digest'):
            self.verify()
        del self.inventory['icons'][1]['translatedGeometryReference']
        with self.assertRaisesRegex(ValueError, 'geometry inventory'):
            self.verify()

    def test_geometry_checks_reference_and_translated_control_points(self):
        ref = self.inventory['icons'][1]['translatedGeometryReference']
        for field in ['package', 'member', 'icon', 'referencePathSha256', 'translatedBy', 'normalizedCommands']:
            with self.subTest(field=field):
                saved = ref[field]
                ref[field] = 'changed'
                with self.assertRaisesRegex(ValueError, 'geometry'):
                    self.verify()
                ref[field] = saved
        # Recompute both digests to isolate the geometry check.
        self.make_geometry(REFERENCE.replace('1.5', '2.5'))
        with self.assertRaisesRegex(ValueError, 'translated geometry'):
            self.verify()

    def test_geometry_requires_closed_subpaths_and_rejects_unreviewed_syntax(self):
        self.assertEqual(database_segments('M1 4V8V4z', 128), database_segments('M129 4v4-4', 0))
        for path in ['M0 0v1z', 'M0 0v1', 'M0 0v1M1 2', 'M0 0zv1-1', 'M0 0zz',
                     'M0 0L0 0', 'M0 0t0 0', 'M0 0q1 2 3', 'M0 0Q1.25 0 0 0', 'v1-1']:
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, 'geometry'):
                database_segments(path, 0)

    def test_changed_omitted_lines_and_excerpt(self):
        saved = self.source.read_bytes()
        self.source.write_bytes(saved.replace(b'code', b'drift'))
        with self.assertRaisesRegex(ValueError, 'source digest'):
            self.verify()
        self.source.write_bytes(saved)
        self.files['notices/excerpt'] += b'\n'
        with self.assertRaisesRegex(ValueError, 'selected bytes'):
            self.verify()

    def test_changed_archive_wrong_path_and_duplicate_member(self):
        self.package.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'package digest'):
            self.verify()
        self.make_archive(code=b'var path = "M 0 170"')
        with self.assertRaisesRegex(ValueError, 'icon path bytes'):
            self.verify()
        self.make_archive(duplicate=True)
        with self.assertRaisesRegex(ValueError, 'package member'):
            self.verify()

    def test_staged_inventory_and_reference_digests(self):
        frontend = 'source/vendor/emulatorjs/data/src/emulator.js'
        self.files[frontend] += b'edited'
        with self.assertRaisesRegex(ValueError, 'frontend'):
            self.verify()
        self.files[frontend] = self.js.read_bytes()
        original = self.staged.read_bytes()
        self.staged.write_bytes(original + b'\n<svg></svg>')
        with self.assertRaisesRegex(ValueError, 'staged SVG inventory'):
            self.verify()
        self.staged.write_bytes(original)
        ref = self.inventory['icons'][0]['exactPathReference']
        for key in ['archiveSha512', 'memberSha256', 'package']:
            saved = ref[key]
            ref[key] = 'changed'
            with self.assertRaisesRegex(ValueError, 'icon reference'):
                self.verify()
            ref[key] = saved

    def test_paths_and_ranges(self):
        for path in ['vendor/../../file', 'rust-../file', '/tmp/notice', 'vendor//file']:
            with self.assertRaises(ValueError):
                source_path(path, self.work, self.work, self.work)
        for selection in ['lines 1-3', 'lines 2-1', 'lines 1-2, 1-1', 'lines 1', 'other']:
            with self.assertRaises(ValueError):
                selected_lines(b'a\nb\n', selection)
