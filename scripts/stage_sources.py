"""Apply the browser integration patches to pinned copies of upstream files."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory


# These are all the files the patches may change. The regular worker
# shares the staged entrypoint and interpreter without enabling profiling.
GROUPS = {
    'guest': (
        'wasm-dolphin/vendor/dolphin/Externals/glslang/glslang/SPIRV/SpvTools.cpp',
        'wasm-dolphin/core/upstream/dolphin_web_core.cpp',
        'wasm-dolphin/core/upstream/dolphin_web_discio.cpp',
        'wasm-dolphin/vendor/dolphin/Source/Core/AudioCommon/Mixer.cpp',
        'wasm-dolphin/vendor/dolphin/Source/Core/AudioCommon/Mixer.h',
        'wasm-dolphin/vendor/dolphin/Source/Core/Core/HW/VideoInterface.cpp',
        'wasm-dolphin/vendor/dolphin/Source/Core/VideoCommon/CommandProcessor.cpp',
        'wasm-dolphin/vendor/dolphin/Source/Core/VideoCommon/Fifo.cpp',
        'wasm-dolphin/vendor/dolphin/Source/Core/VideoCommon/Fifo.h',
        'wasm-dolphin/vendor/dolphin/Source/Core/VideoCommon/PixelEngine.cpp',
        'wasm-dolphin/vendor/dolphin/Source/Core/VideoBackends/WebGPU/WebGPUCommandStream.cpp',
        'wasm-dolphin/vendor/dolphin/Source/Core/Core/PowerPC/CachedInterpreter/CachedInterpreter.cpp',
    ),
    'native': (
        'ejs-retroarch/runloop.c',
        'ejs-retroarch/retroarch.c',
        'ejs-retroarch/frontend/drivers/platform_emulatorjs.c',
        'ejs-retroarch/input/drivers/emulatorjs_input.c',
        'ejs-retroarch/audio/drivers/openal.c',
    ),
    'browser': (
        'emulatorjs/data/src/emulator.js',
        'emulatorjs/data/src/GameManager.js',
        'emulatorjs/data/compression/extract7z.js',
    ),
    'replay': (
        'wasm-dolphin/src/upstream-discio-worker.js',
        'wasm-dolphin/src/wgpu-stale-present.js',
        'wasm-dolphin/src/aot-region-module.js',
    ),
}


def _stage(root, source, scratch, group):
    patches = []
    prefixes = {}
    for path in GROUPS[group]:
        repo, relative = path.split('/', 1)
        checkout = source if repo == 'wasm-dolphin' else root / 'vendor' / repo
        name = Path(relative).name
        data = (checkout / relative).read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        patch = (root / 'emulatorjs/patches' / (name + '.patch')).read_bytes()
        if not patch.startswith(f'# {path}\n# SHA256 {digest}\n'.encode()):
            raise SystemExit(f'Unexpected source for {path}. Review the patch against the new revision.')
        headers = [line for line in patch.splitlines() if line.startswith((b'--- ', b'+++ ', b'diff '))]
        if headers != [f'--- a/{name}'.encode(), f'+++ b/{name}'.encode()]:
            raise SystemExit(f'Unexpected patch target for {path}')
        patches.append(patch)
        # extract7z is a single minified line. Pin the entire file above but
        # keep only its final expression in the diff to avoid vendoring 280 KB.
        prefix = re.search(rb'^# Prefix bytes ([0-9]+)$', patch, re.MULTILINE)
        offset = int(prefix[1]) if prefix else 0
        prefixes[name] = data[:offset]
        (scratch / name).write_bytes(data[offset:])

    # A temporary directory can be inside another checkout. Never resolve
    # patch paths against that repository or inherit its whitespace settings.
    env = {'PATH': os.environ['PATH'], 'GIT_CEILING_DIRECTORIES': str(scratch.parent),
           'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull}
    result = subprocess.run(
        ['git', 'apply', '--numstat', '--check', '--apply', '--whitespace=error-all'],
        cwd=scratch, env=env, input=b''.join(patches), stdout=subprocess.PIPE, check=True)
    changed = [line.split('\t')[-1] for line in result.stdout.decode().splitlines()]
    if changed != list(prefixes):
        raise SystemExit(f'Unexpected staged files for {group}: {changed}')
    for name, prefix in prefixes.items():
        if prefix:
            path = scratch / name
            path.write_bytes(prefix + path.read_bytes())


def stage_sources(root, source, out, group):
    """Validate the whole group before publishing any outputs. None means check only."""
    with TemporaryDirectory() as temp:
        scratch = Path(temp).resolve()
        _stage(root, source, scratch, group)
        if out is None:
            return
        if group == 'guest':
            out = out / 'guest'
        for path in GROUPS[group]:
            name = Path(path).name
            target = out / {
                'upstream-discio-worker.js': 'replay-base.js',
                'Mixer.h': 'headers/AudioCommon/Mixer.h',
                'Fifo.h': 'headers/VideoCommon/Fifo.h',
            }.get(name, name)
            target.parent.mkdir(parents=True, exist_ok=True)
            data = (scratch / name).read_bytes()
            if not target.is_file() or target.read_bytes() != data:
                target.write_bytes(data)


def check_sources(root, source):
    for group in GROUPS:
        stage_sources(root, source, None, group)


def verify_staged(root, source):
    """Recreate every patched input in scratch and compare with the local build."""
    with TemporaryDirectory() as temp:
        expected = Path(temp)
        for group in GROUPS:
            stage_sources(root, source, expected, group)
        for path in expected.rglob('*'):
            if not path.is_file():
                continue
            actual = root / 'emulatorjs-build' / path.relative_to(expected)
            if not actual.is_file() or actual.read_bytes() != path.read_bytes():
                raise SystemExit(f'Stale staged file {path.name}. Rebuild EmulatorJS.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('group', choices=[*GROUPS, 'check', 'verify'])
    parser.add_argument('--emit', help='Return one freshly patched group member without staging files')
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    source = Path(os.environ.get('DOLPHIN_SOURCE', root / 'vendor/wasm-dolphin')).resolve()
    if args.emit is not None:
        if args.emit not in {Path(path).name for path in GROUPS.get(args.group, ())}:
            parser.error('Expected a file in the selected patch group')
        with TemporaryDirectory() as temp:
            scratch = Path(temp).resolve()
            _stage(root, source, scratch, args.group)
            sys.stdout.buffer.write((scratch / args.emit).read_bytes())
    elif args.group == 'check':
        check_sources(root, source)
    elif args.group == 'verify':
        verify_staged(root, source)
    else:
        stage_sources(root, source, root / 'emulatorjs-build', args.group)
