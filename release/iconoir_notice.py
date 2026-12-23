# SPDX-License-Identifier: GPL-2.0-or-later
"""Credit the Iconoir save and load icons in a recipient archive drafted from an older one."""

from hashlib import sha256
import json
from pathlib import Path


LICENSE = 'iconoir/iconoir@6.1.0-LICENSE.txt'
PACKAGE = 'iconoir@6.1.0'
ARCHIVE_SHA256 = '72ed85471968f7e4aa33bca129c59683b499f4a44a4ad9ec1084daa08252061d'
ARCHIVE_SHA512 = ('2bc26baa4a79d4c75c0c1cdf892636bedf601ecba3c049a83879562365a4fbe7'
                  '2056f4756cff9f30b166c014cf1ddb99dda38af79b2713aad49a52cf1fb6219f')
MEMBERS = {
    'saveSavFiles': ('package/icons/load-action-floppy.svg',
                     'cf21a1e715c8b7fc1cbe7029871a70da04e8921156fabe61366a1f093205a389'),
    'loadSavFiles': ('package/icons/save-action-floppy.svg',
                     '174f6f1c4e006f85ae11ad79259b92c7b2a6f3f852fd37b006b52df63b4dfd61'),
}
OPEN_BEFORE = b'''The other four controls remain inline in the unmodified SVG elements of
EmulatorJS's GPLv3 frontend. See the upstream commits introducing
[save and load](https://github.com/EmulatorJS/EmulatorJS/commit/0f96beabf49fba238bc90a25d4d39da37c92b8f5),
[exit]('''
OPEN_AFTER = b'''The saveSavFiles and loadSavFiles paths match [Iconoir](https://iconoir.com/)
6.1.0 by Luca Burgio exactly, under the [MIT license](iconoir/iconoir@6.1.0-LICENSE.txt).
Upstream added them in the [save files commit](https://github.com/EmulatorJS/EmulatorJS/commit/0f96beabf49fba238bc90a25d4d39da37c92b8f5).

The other two controls remain inline in the unmodified SVG elements of
EmulatorJS's GPLv3 frontend. See the upstream commits introducing
[exit]('''
CREDITS_BEFORE = b'The Font Awesome credits above cover the identified designs.'
CREDITS_AFTER = b'The Font Awesome and Iconoir credits above cover the identified designs.'


def add_iconoir_notice(files):
    """Later drafts start from an archive that already carries the notice."""
    notices = json.loads(files['notices/NOTICE-MAP.json'])
    if LICENSE in notices['notices']:
        return
    inventory = json.loads(files['notices/font-awesome/icons.json'])
    for control, (member, member_digest) in MEMBERS.items():
        matches = [icon for icon in inventory['icons'] if icon['control'] == control]
        if len(matches) != 1 or 'exactPathReference' in matches[0]:
            raise ValueError(f'Review the icon inventory for {control}')
        matches[0].pop('review', None)
        matches[0]['exactPathReference'] = {
            'archiveSha512': ARCHIVE_SHA512, 'license': LICENSE, 'member': member,
            'memberSha256': member_digest, 'package': PACKAGE}
    readme = files['notices/README.md']
    for before, after in [(OPEN_BEFORE, OPEN_AFTER), (CREDITS_BEFORE, CREDITS_AFTER)]:
        if readme.count(before) != 1:
            raise ValueError('Review the icon credits in notices/README.md')
        readme = readme.replace(before, after)
    body = Path(__file__).with_name('iconoir-LICENSE.txt').read_bytes()
    notices['notices'][LICENSE] = {
        'selection': 'package/LICENSE', 'sha256': sha256(body).hexdigest(),
        'source': PACKAGE + ' npm archive', 'sourceSha256': ARCHIVE_SHA256}
    files['notices/' + LICENSE] = body
    files['notices/README.md'] = readme
    for name, value in [('notices/NOTICE-MAP.json', notices), ('notices/font-awesome/icons.json', inventory)]:
        files[name] = (json.dumps(value, indent=2, sort_keys=True) + '\n').encode()
