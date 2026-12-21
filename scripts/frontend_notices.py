# SPDX-License-Identifier: GPL-2.0-or-later
"""Verify the prebuilt touch controller and its npm notice offline."""
import hashlib
import json
import os
from pathlib import Path


# The script and notice are from the same npm tarball. The registry's
# versions["0.10.2"] entry also supplies dist.integrity and gitHead.
VERSION = '0.10.2'
DIST_SHA256 = 'b6a612a11381a67a0f0c16166448183e1c160609d370713a1aa5625d1c087253'
LICENSE_SHA256 = 'c2b08e655eae157edbeced89a20f684ff83b588f05813332440f7ccde09a3e33'


def _read(path):
    if path.resolve(strict=True) != Path(os.path.abspath(path)) or not path.is_file():
        raise ValueError(f'Invalid nipplejs input {path.name}')
    return path.read_bytes()


def nipplejs_notice(frontend):
    """Return a component record and the exact UTF-8 license shipped by npm."""
    manifest = json.loads(_read(frontend / 'package.json'))
    if manifest['dependencies'].get('nipplejs') != '^' + VERSION:
        raise ValueError('Unexpected EmulatorJS nipplejs dependency')

    # The pinned EmulatorJS file appends a single LF. Do not strip other
    # whitespace or change the bytes that the browser already loads.
    asset = 'data/src/nipplejs.js'
    body = _read(frontend / asset)
    if not body.endswith(b'\n') or hashlib.sha256(body[:-1]).hexdigest() != DIST_SHA256:
        raise ValueError('Unexpected EmulatorJS nipplejs script')

    # Restore the npm file's final blank line before checking and packaging.
    notice = _read(Path(__file__).parent / 'notices/nipplejs-LICENSE') + b'\n'
    if hashlib.sha256(notice).hexdigest() != LICENSE_SHA256:
        raise ValueError('Mismatched nipplejs license')

    return {
        'source': 'https://github.com/yoannmoinet/nipplejs',
        'revision': '9fca6e72bb99318d69092075015140179f4e32bf',
        'version': VERSION,
        'license': 'MIT',
        'archive': {
            'source': f'https://registry.npmjs.org/nipplejs/-/nipplejs-{VERSION}.tgz',
            'integrity': 'sha512-XGxFY8C2DOtobf1fK+MXINTzkkXJLjZDDpfQhOUZf4TSytbc9s4bmA0lB9eKKM8i'
                         'Divdr9NQkO7DpIQfsST+9g==',
            'distribution': {'file': 'package/dist/nipplejs.js', 'sha256': DIST_SHA256},
            'notice': {'file': 'package/LICENSE', 'sha256': LICENSE_SHA256},
        },
        'runtime': {'file': asset, 'sha256': hashlib.sha256(body).hexdigest(),
                    'change': 'EmulatorJS appends one LF byte to the distribution.'},
    }, notice.decode('utf-8')
