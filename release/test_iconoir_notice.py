# SPDX-License-Identifier: GPL-2.0-or-later
"""Synthetic, offline tests for the Iconoir credit."""
from hashlib import sha256
import json
import unittest

from iconoir_notice import CREDITS_BEFORE, LICENSE, MEMBERS, OPEN_BEFORE, add_iconoir_notice


class IconoirNoticeTest(unittest.TestCase):
    def setUp(self):
        icons = [{'control': name, 'review': 'open'} for name in [*MEMBERS, 'exitEmulation']]
        self.files = {'notices/NOTICE-MAP.json': json.dumps({'notices': {}}).encode(),
                      'notices/font-awesome/icons.json': json.dumps({'icons': icons}).encode(),
                      'notices/README.md': OPEN_BEFORE + b'link)\n' + CREDITS_BEFORE}

    def test_credits_only_the_matched_icons(self):
        add_iconoir_notice(self.files)
        icons = {i['control']: i for i in json.loads(self.files['notices/font-awesome/icons.json'])['icons']}
        for control, (member, digest) in MEMBERS.items():
            self.assertNotIn('review', icons[control])
            self.assertEqual((icons[control]['exactPathReference']['member'],
                              icons[control]['exactPathReference']['memberSha256']), (member, digest))
        self.assertEqual(icons['exitEmulation'], {'control': 'exitEmulation', 'review': 'open'})
        body = self.files['notices/' + LICENSE]
        self.assertIn(b'Copyright (c) 2021 Luca Burgio', body)
        record = json.loads(self.files['notices/NOTICE-MAP.json'])['notices'][LICENSE]
        self.assertEqual(record['sha256'], sha256(body).hexdigest())

    def test_an_archive_with_the_notice_is_unchanged(self):
        add_iconoir_notice(self.files)
        before = dict(self.files)
        add_iconoir_notice(self.files)
        self.assertEqual(self.files, before)

    def test_unexpected_inventory_or_credits_require_review(self):
        for name, body in [('notices/README.md', b'rewritten'),
                           ('notices/font-awesome/icons.json', b'{"icons": []}')]:
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, 'Review the icon'):
                add_iconoir_notice({**self.files, name: body})
