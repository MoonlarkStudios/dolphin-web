# SPDX-License-Identifier: GPL-2.0-or-later
"""Compare a pinned draft's external notice inputs without installing packages."""

from fractions import Fraction
from hashlib import sha256, sha512
from io import BytesIO
import json
from pathlib import PurePosixPath
import re
import tarfile


def check(condition, what):
    if not condition:
        raise ValueError(f'Notice comparison failed for {what}')


def selected_lines(data, selection):
    if selection == 'verbatim':
        return data
    check(re.fullmatch(r'lines [1-9]\d*-[1-9]\d*(, [1-9]\d*-[1-9]\d*)*', selection),
          'excerpt format')
    result = []
    lines = data.splitlines(keepends=True)
    previous = 0
    for interval in selection[6:].split(', '):
        start, end = map(int, interval.split('-'))
        check(previous < start <= end <= len(lines), 'excerpt bounds')
        result.extend(lines[start-1:end])
        previous = end
    return b''.join(result)


def source_path(name, checkout, toolchains, lgpl):
    path = PurePosixPath(name)
    check(str(path) == name and '..' not in path.parts and '\\' not in name, 'source path')
    if name.startswith('vendor/'):
        return checkout / path
    if name.startswith('rust-') and len(path.parts) > 1:
        toolchain = path.parts[0][5:]
        check(re.fullmatch(r'(?:\d+\.\d+\.\d+|nightly-\d{4}-\d{2}-\d{2})-x86_64-unknown-linux-gnu',
                           toolchain), 'Rust toolchain')
        return toolchains / toolchain / PurePosixPath(*path.parts[1:])
    check(name == 'GNU Lesser General Public License 2.1, February 1999, system copy cxl-libs/LGPL-2.1',
          'source label')
    return lgpl


def package_members(archive, members):
    content = {}
    with tarfile.open(fileobj=BytesIO(archive), mode='r:gz') as tar:
        for entry in tar:
            if entry.name in members:
                check(entry.isfile() and entry.name not in content, 'package member')
                content[entry.name] = tar.extractfile(entry).read()
    check(content.keys() == members, 'package inventory')
    return content


# Icon packages name their license file differently.
PACKAGE_LICENSES = {'@fortawesome/': 'package/LICENSE.txt', '': 'package/LICENSE'}


def package_inputs(archives, name, record, icons):
    match = re.fullmatch(r'(@fortawesome/|)([a-z-]+)@(\d+\.\d+\.\d+) npm archive', record['source'])
    check(match and record['selection'] == PACKAGE_LICENSES[match[1]], 'package label')
    archive = (archives / f'{match[2]}-{match[3]}.tgz').read_bytes()
    check(sha256(archive).hexdigest() == record['sourceSha256'], 'package digest')
    refs = [(ref, paths) for ref, paths in icons if ref['license'] == name]
    check(refs, 'unused package')
    content = package_members(archive, {record['selection'], *(ref['member'] for ref, _ in refs)})
    fingerprint = sha512(archive).hexdigest()
    for ref, paths in refs:
        code = content[ref['member']]
        check(ref['package'] + ' npm archive' == record['source'] and
              ref['archiveSha512'] == fingerprint and sha256(code).hexdigest() == ref['memberSha256'],
              'icon reference')
        check(all(any(quote + path + quote in code for quote in (b'"', b"'")) for path in paths),
              'icon path bytes')
    return content[record['selection']]


def database_segments(path, shift):
    """Normalize the two pinned database paths, restricted to their SVG subset."""
    chunks = re.split(r'([MmVvQqTtZz])', path)
    check(not chunks[0], 'geometry start')
    segments = []
    x = y = 0
    start = control = None
    for command, args in zip(chunks[1::2], chunks[2::2]):
        op = command.upper()
        # A close command may be omitted only when the last segment
        # already ends at the subpath's start. Never invent a closing line.
        if op == 'Z':
            check(not args and start == (x, y), 'geometry closure')
            start = control = None
            continue
        fields = args.replace('-', ' -').split()
        size = {'M': 2, 'V': 1, 'Q': 4, 'T': 2}[op]
        check(fields and len(fields) % size == 0 and
              all(re.fullmatch(r'-?[0-9]+(?:\.5)?', s) for s in fields), 'geometry coordinates')
        if op == 'M':
            check(len(fields) == 2 and start in (None, (x, y)), 'geometry move or closure')
        else:
            check(start is not None, 'geometry subpath')
        for i in range(0, len(fields), size):
            values = list(map(Fraction, fields[i:i+size]))
            dx, dy = (x, y) if command.islower() else (0, 0)
            if op in ('M', 'V'):
                if op == 'M':
                    x = dx + values[0]
                y = dy + values[-1]
                if op == 'M':
                    start = (x, y)
                control = None
                segments.append((op, x + shift, y))
            else:
                if op == 'Q':
                    control = (dx + values[0], dy + values[1])
                else:
                    check(control is not None, 'geometry reflection')
                    control = (2*x - control[0], 2*y - control[1])
                x, y = dx + values[-2], dy + values[-1]
                segments.append(('Q', control[0] + shift, control[1], x + shift, y))
    check(start in (None, (x, y)), 'geometry closure')
    return segments


def verify_database(archives, ref, paths):
    check(len(paths) == 1 and ref['package'] == '@iconify-json/fa@1.2.0' and
          ref['member'] == 'package/icons.json' and ref['icon'] == 'database' and
          ref['translatedBy'] == [128, 0] and ref['normalizedCommands'] == 54, 'geometry reference')
    archive = (archives / 'fa-1.2.0.tgz').read_bytes()
    check(sha512(archive).hexdigest() == ref['archiveSha512'], 'geometry archive digest')
    content = package_members(archive, {ref['member']})
    body = json.loads(content[ref['member']])['icons'][ref['icon']]['body']
    match = re.fullmatch(r'<path fill="currentColor" d="([^"]+)"/>', body)
    check(match and sha256(match[1].encode()).hexdigest() == ref['referencePathSha256'],
          'geometry path digest')
    expected = database_segments(match[1], 128)
    check(len(expected) == ref['normalizedCommands'] and
          database_segments(paths[0].decode('ascii'), 0) == expected, 'translated geometry')


def icon_inputs(inventory, source, staged, archives):
    check(inventory['file'] == 'vendor/emulatorjs/data/src/emulator.js' and
          sha256(source).hexdigest() == inventory['sha256'], 'frontend')
    svg = re.compile(rb'<svg\b.*?</svg>', re.DOTALL)
    originals = svg.findall(source)
    check(originals == svg.findall(staged) and len(originals) == len(inventory['icons']) == 20,
          'staged SVG inventory')
    lines = source.splitlines()
    refs, review, translated = [], [], []
    seen = set()
    for icon in inventory['icons']:
        line = icon['line']
        check(type(line) is int and 0 < line <= len(lines) and line not in seen, 'SVG line')
        seen.add(line)
        tags = svg.findall(lines[line-1])
        check(len(tags) == 1 and sha256(tags[0]).hexdigest() == icon['svgSha256'], 'SVG bytes')
        paths = re.findall(rb'<path\b[^>]*?\bd="([^"]+)"', tags[0])
        check(paths and [sha256(p).hexdigest() for p in paths] == icon['pathSha256'], 'SVG paths')
        if 'translatedGeometryReference' in icon:
            check(icon['control'] == 'cacheManager' and 'exactPathReference' not in icon,
                  'geometry control')
            verify_database(archives, icon['translatedGeometryReference'], paths)
            translated.append(icon['control'])
        if 'exactPathReference' in icon:
            refs.append((icon['exactPathReference'], paths))
        else:
            # A geometry comparison or an unmatched item still requires review.
            review.append(icon['control'])
    check(translated == ['cacheManager'], 'geometry inventory')
    return refs, review, translated


def verify_external(files, external, player, checkout, toolchains, archives, lgpl):
    notices = json.loads(files['notices/NOTICE-MAP.json'])['notices']
    check(sorted(external) == sorted(name for name, item in notices.items()
                                    if 'source/' + item['source'] not in files), 'external list')
    icons, review, translated = icon_inputs(json.loads(files['notices/font-awesome/icons.json']),
                                            files['source/vendor/emulatorjs/data/src/emulator.js'],
                                            (player / 'data/src/emulator.js').read_bytes(), archives)
    packages = set()
    for name in external:
        record = notices[name]
        if record['selection'] in PACKAGE_LICENSES.values():
            selected = package_inputs(archives, name, record, icons)
            packages.add(name)
        else:
            original = source_path(record['source'], checkout, toolchains, lgpl).read_bytes()
            check(sha256(original).hexdigest() == record['sourceSha256'], 'source digest')
            selected = selected_lines(original, record['selection'])
        check(selected == files['notices/' + name], 'selected bytes')
    check({ref['license'] for ref, _ in icons} == packages, 'icon package coverage')
    return {'externalVerified': len(external), 'npmArchives': len(packages),
            'exactIconReferences': len(icons), 'geometryArchives': len(translated),
            'translatedIconReferences': len(translated), 'iconReviewRequired': review}
