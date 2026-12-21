"""Build a deterministic source index and notices for the local player."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tomllib


def git(folder, *args):
    return subprocess.check_output(['git', '--no-optional-locks', '-C', folder, *args], text=True).strip()


# Use committed paths and blob IDs, independent of branch, clone depth or
# packaging date. The only exclusions inside the inputs are Markdown files.
INPUTS = ['browser', 'compiler', 'emulatorjs', 'engine', 'libretro', 'platform', 'scripts',
          'src', 'package.json', 'package-lock.json', 'tsconfig.json']


def integration_identity(folder, *, allow_dirty=False):
    if git(folder, 'status', '--porcelain', '--untracked-files=all', '--', *INPUTS, ':(exclude)**/*.md'):
        if allow_dirty:
            return None
        raise ValueError('Commit the integration inputs before generating source metadata')
    tree = subprocess.check_output(['git', '-C', folder, 'ls-tree', '-r', '-z', 'HEAD', '--', *INPUTS])
    records = [row for row in tree.split(b'\0') if row and not row.endswith(b'.md')]
    if not records or any(not row.startswith((b'100644 blob ', b'100755 blob ')) for row in records):
        raise ValueError('Expected regular integration source files')
    digest = hashlib.sha256(b'\0'.join(records) + b'\0').hexdigest()
    return {'revision': 'sha256:' + digest,
            'verification': {'command': ['git', 'ls-tree', '-r', '-z', 'HEAD', '--', *INPUTS],
                             'filter': 'Omit records ending in .md. Hash the remaining NUL-terminated records in order.'}}


def check_pin(path, commit):
    if (git(path, 'rev-parse', 'HEAD') != commit or
            git(path, 'status', '--porcelain', '--untracked-files=all')):
        raise ValueError(f'Unexpected source checkout {path.name}')


def regular(path):
    if path.resolve(strict=True) != Path(os.path.abspath(path)) or not path.is_file():
        raise ValueError(f'Invalid release input {path.name}')
    return path


def notice(path):
    return regular(path).read_text(encoding='utf-8', errors='replace').strip() + '\n'


def texts(folder, files):
    return '\n'.join(f'{name}\n\n{notice(folder / name)}' for name in sorted(files))


# Link inputs from the pinned RetroArch checkout. Verify the complete
# source files before extracting the embedded notice from the yxml header.
RETROARCH_NOTICES = {
    'yxml': {
        'path': 'deps/yxml/yxml.h', 'license': 'MIT',
        'sha256': 'dc50e89ef449df62726d671ffc4629d136cd1818dcbb0b4c43da2b83da467f45',
    },
    'ibxm': {
        'path': 'deps/ibxm/licence.txt', 'license': 'BSD-3-Clause',
        'sha256': '64534ac3cabcb39c1386a1c98876b0fa25a8fc61ac9120e017dfe54d2969df1d',
    },
}


def retroarch_notices(folder, component):
    records, bodies = [], {}
    for name, pin in RETROARCH_NOTICES.items():
        data = regular(folder / pin['path']).read_bytes()
        if hashlib.sha256(data).hexdigest() != pin['sha256']:
            raise ValueError(f'Mismatched RetroArch notice source for {name}')
        text = data.decode('utf-8')
        if name == 'yxml':
            header, end, _ = text.partition('*/')
            if not header.startswith('/* Copyright') or not end:
                raise ValueError('Missing yxml copyright block')
            text = header + end + '\n'
        bodies[name] = text
        url = f"{component['source']}/blob/{component['revision']}/{pin['path']}"
        records.append({'name': name, 'source': url, 'sha256': pin['sha256'],
                        'license': pin['license'], 'notice': f'licenses/{name}.txt'})
    return records, bodies


# These two crates omit the workspace license files from their archives.
# Pin each exception to the Cargo checksum and .cargo_vcs_info.json source.
# The copies under scripts/notices are byte-for-byte repository root files.
WORKSPACE_NOTICES = {
    'naga': {
        'version': '26.0.0',
        'checksum': '916cbc7cb27db60be930a4e2da243cf4bc39569195f22fd8ee419cd31d5b662c',
        'repository': 'https://github.com/gfx-rs/wgpu',
        'commit': '03f1b535ca2356d4d490540e76480b0116cf7d7f',
        'license': 'MIT OR Apache-2.0',
        'files': {
            'LICENSE.APACHE': 'a6cba85bc92e0cff7a450b1d873c0eaa2e9fc96bf472df0247a26bec77bf3ff9',
            'LICENSE.MIT': 'c7fea58d1cfe49634cd92e54fc10a9d871f4b275321a4cd8c09e449122caaeb4',
        },
    },
    'spirv': {
        'version': '0.3.0+sdk-1.3.268.0',
        'checksum': 'eda41003dc44290527a59b13432d4a0379379fa074b70174882adfbdfd917844',
        'repository': 'https://github.com/gfx-rs/rspirv',
        'commit': 'e91a5debc10c395b36db7721dfff6326d697a1e2',
        'license': 'Apache-2.0',
        'files': {
            'LICENSE': 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30',
        },
    },
}


def workspace_notices(folder, package, meta):
    name = package['name']
    pin = WORKSPACE_NOTICES[name]
    vcs = json.loads(regular(folder / '.cargo_vcs_info.json').read_text())
    if (package['version'] != pin['version'] or package['checksum'] != pin['checksum'] or
            meta.get('repository') != pin['repository'] or meta.get('license') != pin['license'] or
            vcs.get('path_in_vcs') != name or vcs['git'].get('dirty') or vcs['git'].get('sha1') != pin['commit']):
        raise ValueError(f'Mismatched notice source for {name}')
    records, parts = [], []
    for filename, digest in pin['files'].items():
        body = regular(Path(__file__).parent / 'notices' / f'{name}-{filename}').read_bytes()
        if hashlib.sha256(body).hexdigest() != digest:
            raise ValueError(f'Mismatched {name} notice {filename}')
        url = f"{pin['repository']}/blob/{pin['commit']}/{filename}"
        records.append({'source': url, 'sha256': digest})
        parts.append(f'{url}\n\n' + body.decode('utf-8'))
    return records, '\n'.join(parts)


def crate_notices(source, config):
    # Only the locked crate names and legal notices may leave the build
    # directory. Toolchain flags, registry paths and local config stay private.
    bridge = source / 'tools/naga-spirv-wgsl'
    vendor = bridge / 'vendor'
    if not config['useVendoredCrates']:
        registry = next(x for x in config['rustRemapFlags'] if x.endswith('=/cargo/registry/src/crates.io'))
        vendor = Path(registry.removeprefix('--remap-path-prefix=').removesuffix('=/cargo/registry/src/crates.io'))
    packages = tomllib.loads(regular(bridge / 'Cargo.lock').read_text())['package']
    crates, licenses = [], []
    for package in packages:
        if 'checksum' not in package:
            continue
        name, version = package['name'], package['version']
        folder = vendor / (name + '-' + version)
        if not folder.exists() and config['useVendoredCrates']:
            folder = vendor / name
        meta = tomllib.loads(regular(folder / 'Cargo.toml').read_text())['package']
        if meta['name'] != name or meta['version'] != version:
            raise ValueError(f'Mismatched crate {name}')
        entry = {'name': name, 'version': version, 'license': meta['license'],
                 'sha256': package['checksum'], 'source': f'https://crates.io/crates/{name}/{version}'}
        files = [p.name for p in folder.iterdir() if p.is_file() and
                 re.fullmatch(r'(?:LICENSE|NOTICES?|COPYRIGHT)(?:[.-][\w.-]+)?', p.name, re.I)]
        body = texts(folder, files)
        if name in WORKSPACE_NOTICES:
            entry['notices'], extra = workspace_notices(folder, package, meta)
            body += extra
        if not body:
            raise ValueError(f'Missing notice for {name} {version}')
        crates.append(entry)
        licenses.append(f'{name} {version} ({meta["license"]})\n\n' + body)
    return crates, '\n'.join(licenses)


def main():
    source = Path(os.environ.get('DOLPHIN_SOURCE', 'vendor/wasm-dolphin'))
    tools = Path(os.environ.get('WASM_TOOLCHAIN_DIR', source / '.tools'))
    dolphin = source / 'vendor/dolphin'
    integration = integration_identity('.')
    runtime = json.loads(regular(Path('scripts/runtime.json')).read_text())
    frontend = json.loads(regular(Path('emulatorjs/revisions.json')).read_text())
    check_pin(source, runtime['revision'])
    for name, (_, commit) in frontend.items():
        check_pin(Path('vendor', name), commit)
    config = json.loads(regular(source / 'build/repro/linux-x64/dolphin-wasm/wasm-dolphin-configure.json').read_text())
    sdk = json.loads(regular(source / 'provenance/wasm-toolchain.lock.json').read_text())['emscripten']
    licenses = {'wasm-dolphin': notice(source / 'LICENSE'),
                'emscripten': notice(tools / 'emsdk/upstream/emscripten/LICENSE')}
    notices = git(dolphin, 'ls-files', '--recurse-submodules', 'Externals').splitlines()
    # miniupnp subprojects link to their parent's already listed LICENSE.
    external = [p for p in notices if not (dolphin / p).is_symlink() and re.fullmatch(
        r'(?:LICENSE|COPYING|NOTICE|COPYRIGHT)(?:[.-][\w.-]+)?', Path(p).name, re.I)]
    licenses['dolphin'] = texts(dolphin, ['COPYING', *git(dolphin, 'ls-files', 'LICENSES').splitlines()])
    licenses['dolphin-libraries'] = texts(dolphin, external)
    header = notice(Path('vendor/libretro-common/include/libretro.h'))
    licenses['libretro-common'] = header.split('*/', 1)[0] + '*/\n'
    crates, licenses['naga-dependencies'] = crate_notices(source, config)
    compiler = tomllib.loads(regular(Path('compiler/rust-toolchain.toml')).read_text())['toolchain']
    components = {
        'dolphin-web': {'source': 'https://github.com/MoonlarkStudios/dolphin-web', **integration,
                        'commit': git('.', 'rev-parse', 'HEAD'),
                        'includes': ['Libretro adapter', 'browser platform', 'region compiler and Rust policy']},
        'wasm-dolphin': {'source': runtime['upstream'], 'revision': runtime['revision'],
                         'sourceGuide': 'docs/repro-build.md', 'sourceLock': 'provenance/dolphin-source.lock.json',
                         'toolchainLock': 'provenance/wasm-toolchain.lock.json'},
        'dolphin': {'source': 'https://github.com/dolphin-emu/dolphin', 'revision': runtime['dolphinRevision']},
        'libretro-common': {'source': 'https://github.com/libretro/libretro-common',
                            'revision': 'ae22debd425c33fe355ac2e51d9a140d7e8b3fa6', 'file': 'include/libretro.h'},
        'emscripten': {'source': 'https://github.com/emscripten-core/emsdk',
                       'revision': sdk['emsdkCommit'], 'version': sdk['version']},
        'naga-spirv-wgsl': {'source': 'wasm-dolphin/tools/naga-spirv-wgsl', 'crates': crates},
    }
    for name, (repo, commit) in frontend.items():
        path = Path('vendor', name)
        components[name] = {'source': 'https://github.com/' + repo, 'revision': commit}
        licenses[name] = notice(path / ('COPYING' if name == 'ejs-retroarch' else 'LICENSE'))
    retroarch = components['ejs-retroarch']
    retroarch['notices'], linked_notices = retroarch_notices(Path('vendor/ejs-retroarch'), retroarch)
    licenses.update(linked_notices)
    from frontend_notices import nipplejs_notice
    components['nipplejs'], licenses['nipplejs'] = nipplejs_notice(Path('vendor/emulatorjs'))
    index = {'components': components, 'licenses': sorted('licenses/' + name + '.txt' for name in licenses),
             'build': {'instructions': ['libretro/README.md', 'emulatorjs/README.md'],
                       'requires': ['Linux x86-64', 'Node.js >=22', 'npm', 'Git', 'GNU Make', 'Python >=3.11',
                                    '7-Zip', f"Rust {compiler['channel']} with wasm32-unknown-unknown",
                                    'pinned upstream build'],
                       'commands': ['npm ci', 'npm run fetch:emulatorjs', 'npm run check:upstream',
                                    'npm run build:emulatorjs', 'npm run bundle:emulatorjs']}}
    print(json.dumps({'index': index, 'licenses': licenses}, sort_keys=True))


if __name__ == '__main__':
    if sys.argv[1:] == ['--build-revision']:
        # A local development build may be dirty. It cannot be packaged.
        identity = integration_identity('.', allow_dirty=True)
        print(identity['revision'] if identity else '')
    elif len(sys.argv) == 1:
        main()
    else:
        raise SystemExit('Expected no arguments or --build-revision')
