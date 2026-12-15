"""Build a native NoGUI replay harness from the unpatched Git objects."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory

from stage import HEADERS, HERE, stage

REVISION = json.loads((HERE.parents[1] / 'scripts/runtime.json').read_bytes())['dolphinRevision']
OUT = Path('emulatorjs-build/desktop').resolve()
EXE = 'dolphin-emu-nogui'


def source_digests():
    inputs = [HERE / f for f in ('build.py', 'stage.py', 'probe.patch')] + HEADERS
    return {path.name: sha256(path.read_bytes()).hexdigest() for path in inputs}


def fingerprint(runtime):
    """Bind the binary and exact Sys contents to the probe and build recipe."""
    digest = sha256()
    for path in sorted((runtime / 'Sys').rglob('*')):
        if path.is_file():
            digest.update(path.relative_to(runtime).as_posix().encode() + b'\0')
            digest.update(sha256(path.read_bytes()).digest())
    return {
        'revision': REVISION, 'sys': digest.hexdigest(),
        'inputs': source_digests(),
        'binary': sha256((runtime / EXE).read_bytes()).hexdigest()
    }


def verify(out):
    receipt = out / 'digests.json'
    try:
        if json.loads(receipt.read_bytes()) == fingerprint(out / 'runtime'):
            return
    except (OSError, ValueError):
        pass
    raise SystemExit('Missing or stale desktop build. Run npm run build:desktop.')


def export_tree(repo, revision, dest):
    """Read gitlinks at the requested revision, ignoring the port's working files."""
    dest.mkdir(parents=True, exist_ok=True)
    git = ['git', '-C', repo]
    with subprocess.Popen([*git, 'archive', revision], stdout=subprocess.PIPE) as archive:
        subprocess.run(['tar', '-x', '-C', dest], stdin=archive.stdout, check=True)
        if archive.wait():
            raise SystemExit('Could not export pinned Dolphin sources')
    for entry in subprocess.check_output([*git, 'ls-tree', '-rz', revision]).split(b'\0'):
        if entry.startswith(b'160000 '):
            info, name = entry.decode().split('\t', 1)
            export_tree(repo / name, info.split()[-1], dest / name)


def build():
    repo = Path(os.environ.get('DOLPHIN_SOURCE', 'vendor/wasm-dolphin')) / 'vendor/dolphin'
    OUT.mkdir(parents=True, exist_ok=True)
    receipt = OUT / 'digests.json'
    receipt.unlink(missing_ok=True)
    expected = source_digests()
    # Keep the build on disk. Do not expose an incomplete binary to the runner.
    with TemporaryDirectory(dir=OUT) as work:
        src, obj = Path(work) / 'src', Path(work) / 'build'
        export_tree(repo, REVISION, src)
        stage(src)
        # The archive has no SCM metadata. Do not inherit the parent repository's revision.
        env = dict(os.environ, GIT_CEILING_DIRECTORIES=work)
        subprocess.run([
            'cmake', '-S', src, '-B', obj, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release',
            '-DCMAKE_DISABLE_FIND_PACKAGE_Git=ON', '-DCMAKE_POLICY_VERSION_MINIMUM=3.5',
            '-DLINUX_LOCAL_DEV=ON', '-DENABLE_NOGUI=ON', '-DENABLE_X11=ON', '-DENABLE_VULKAN=ON',
            '-DENABLE_QT=OFF', '-DENABLE_CLI_TOOL=OFF', '-DENABLE_LLVM=OFF', '-DENABLE_TESTS=OFF',
            '-DENABLE_EVDEV=OFF', '-DENABLE_SDL=OFF', '-DUSE_DISCORD_PRESENCE=OFF',
            '-DUSE_RETRO_ACHIEVEMENTS=OFF', '-DENABLE_ANALYTICS=OFF', '-DENABLE_AUTOUPDATE=OFF',
            '-DENCODE_FRAMEDUMPS=OFF', '-DUSE_MGBA=OFF', '-DUSE_UPNP=OFF',
        ], env=env, check=True)
        subprocess.run(['cmake', '--build', obj, '--target', 'dolphin-nogui', '--parallel',
                        os.environ.get('JOBS', '6')], env=env, check=True)
        candidate = obj / 'Binaries'
        shutil.copytree(src / 'Data/Sys', candidate / 'Sys')
        result = fingerprint(candidate)
        if result['inputs'] != expected:
            raise SystemExit('Desktop probe changed during build')
        runtime = OUT / 'runtime'
        if runtime.exists():
            runtime.rename(Path(work) / 'previous')
        candidate.rename(runtime)
        receipt.write_text(json.dumps(result))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--verify', action='store_true')
    if not parser.parse_args().verify:
        build()
    verify(OUT)
