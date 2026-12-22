# SPDX-License-Identifier: GPL-2.0-or-later
"""Stage the private LAB1 translator without touching the regular interpreter."""
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory


def stage_analysis(root: Path, guest: Path, destination: Path) -> None:
    """Reuse the ANA1 serializer, publishing only the probe-free lab version."""
    name = 'CachedInterpreter.cpp'
    if destination.name != name or destination.resolve().parent == guest.resolve() or destination.is_symlink():
        raise SystemExit('Expected a separate qualification interpreter')
    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent) as directory:
        scratch = Path(directory).resolve()
        staged = scratch / name
        staged.write_bytes((guest / name).read_bytes())
        # As in stage_sources.py, isolate git from the enclosing checkout.
        env = {'PATH': os.environ['PATH'], 'GIT_CEILING_DIRECTORIES': str(scratch.parent),
               'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull}
        for folder in ['test/rust-regions', 'scripts/qualification']:
            patch = (root / folder / (name + '.patch')).read_bytes()
            headers = [line for line in patch.splitlines() if line.startswith((b'--- ', b'+++ ', b'diff '))]
            if headers != [f'--- a/{name}'.encode(), f'+++ b/{name}'.encode()]:
                raise SystemExit('Unexpected qualification patch target')
            subprocess.run(['git', 'apply', '--no-index', '--whitespace=error-all'],
                           cwd=scratch, env=env, input=patch, check=True)
        data = staged.read_bytes()
        if b'DolphinWeb_AotAnalysisForTest' in data or b't_aot_analysis' in data or data.count(b'0x3142414cu') != 1:
            raise SystemExit('Unexpected qualification translator interface')
        if not destination.is_file() or destination.read_bytes() != data:
            staged.replace(destination)
