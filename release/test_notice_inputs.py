# SPDX-License-Identifier: GPL-2.0-or-later
"""Synthetic offline checks for external draft inputs."""

from hashlib import sha256, sha512
from io import BytesIO
import json
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
import unittest

from notice_inputs import selected_lines, source_path, verify_external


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
            path = f'M {index} 17'.encode()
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
        self.assertEqual(report['iconReviewRequired'], [str(i) for i in range(1, 20)])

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
