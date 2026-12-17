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
        crates.append({'name': name, 'version': version, 'license': meta['license'],
                       'sha256': package['checksum'], 'source': f'https://crates.io/crates/{name}/{version}'})
        files = [p.name for p in folder.iterdir() if p.is_file() and
                 re.fullmatch(r'(?:LICENSE|NOTICES?|COPYRIGHT)(?:[.-][\w.-]+)?', p.name, re.I)]
        licenses.append(f'{name} {version} ({meta["license"]})\n\n' + texts(folder, files))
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
