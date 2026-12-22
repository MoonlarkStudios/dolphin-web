"""Build a separate profiling-only JIT64 player, leaving the timing player intact."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import build as desktop

OUT = Path('test-results/jit64-profile').resolve()


def inputs():
    return desktop.source_digests() | {
        name: sha256((HERE / name).read_bytes()).hexdigest()
        for name in ['build_native.py', 'prepare.py', 'NativeProfile.h']
    }


def verify():
    receipt = json.loads((OUT / 'profile-build.json').read_bytes())
    if receipt != dict(desktop.fingerprint(OUT / 'runtime'), inputs=inputs()):
        raise SystemExit('Stale JIT64 diagnostic build')


def configure(root):
    repo = Path(os.environ.get('DOLPHIN_SOURCE', 'vendor/wasm-dolphin')) / 'vendor/dolphin'
    src = root / 'src'
    desktop.export_tree(repo, desktop.REVISION, src)
    desktop.stage(src)
    # Use the desktop Release configuration. The only additional instrumentation
    # lives in this disposable archive and never enters the regular build.
    subprocess.run([
        'cmake', '-S', src, '-B', root / 'obj', '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release',
        '-DCMAKE_DISABLE_FIND_PACKAGE_Git=ON', '-DCMAKE_POLICY_VERSION_MINIMUM=3.5',
        '-DLINUX_LOCAL_DEV=ON', '-DENABLE_NOGUI=ON', '-DENABLE_X11=ON', '-DENABLE_VULKAN=ON',
        '-DENABLE_QT=OFF', '-DENABLE_CLI_TOOL=OFF', '-DENABLE_LLVM=OFF', '-DENABLE_TESTS=OFF',
        '-DENABLE_EVDEV=OFF', '-DENABLE_SDL=OFF', '-DUSE_DISCORD_PRESENCE=OFF',
        '-DUSE_RETRO_ACHIEVEMENTS=OFF', '-DENABLE_ANALYTICS=OFF', '-DENABLE_AUTOUPDATE=OFF',
        '-DENCODE_FRAMEDUMPS=OFF', '-DUSE_MGBA=OFF', '-DUSE_UPNP=OFF',
    ], env=dict(os.environ, GIT_CEILING_DIRECTORIES=str(root)), check=True)


def compile_player(root):
    subprocess.run(['cmake', '--build', root / 'obj', '--target', 'dolphin-nogui',
                    '--parallel', os.environ.get('JOBS', '6')], check=True)


def publish(root, expected):
    candidate = root / 'obj/Binaries'
    shutil.copytree(root / 'src/Data/Sys', candidate / 'Sys')
    result = dict(desktop.fingerprint(candidate), inputs=expected)
    if inputs() != expected:
        raise SystemExit('JIT64 diagnostic changed during build')
    runtime = OUT / 'runtime'
    if runtime.exists():
        runtime.rename(root / 'previous')
    candidate.rename(runtime)
    (OUT / 'profile-build.json').write_text(json.dumps(result))


def build():
    from prepare import instrument
    expected = inputs()
    OUT.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(dir=OUT) as tmp:
        root = Path(tmp)
        configure(root)
        instrument(root / 'src')
        compile_player(root)
        publish(root, expected)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--verify', action='store_true')
    if not parser.parse_args().verify:
        build()
    verify()
