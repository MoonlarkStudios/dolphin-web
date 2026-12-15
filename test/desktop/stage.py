"""Apply the test-only NoGUI probe to a clean Dolphin e22551e source archive."""
import argparse
import hashlib
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
SOURCES = {
    'Core/State.cpp': 'abe755da3bc1e3e7a1bccede4c433215f05ec331af08ba0b4dfa27da9de0e93d',
    'Core/HW/GCPad.cpp': '4fde53bf33c8c24bae506dc560246df988e033022ddff45e13421eb1e947cf20',
    'VideoCommon/Fifo.cpp': 'a672431ac9707d4475c623807b43b4c5f282344efd81d7a74c593fe4ba5b294f',
}
HEADERS = [HERE / 'DesktopReplay.h', HERE / 'BrowserFifo.h', HERE.parent / 'guest-replay.h']


def stage(archive):
    if (archive / '.git').exists():
        raise SystemExit('Use a disposable git archive, never a working checkout.')
    root = archive / 'Source/Core'
    with TemporaryDirectory() as tmp:
        scratch = Path(tmp).resolve()
        for name, digest in SOURCES.items():
            data = (root / name).read_bytes()
            if hashlib.sha256(data).hexdigest() != digest:
                raise SystemExit(f'Expected a clean e22551e source file for {name}')
            (scratch / name).parent.mkdir(exist_ok=True, parents=True)
            (scratch / name).write_bytes(data)
        env = {'PATH': os.environ['PATH'], 'GIT_CEILING_DIRECTORIES': str(scratch.parent),
               'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull}
        args = ['git', 'apply', '--whitespace=error-all', '--numstat', '--apply']
        result = subprocess.run(args, input=(HERE / 'probe.patch').read_bytes(), env=env,
                                cwd=scratch, stdout=subprocess.PIPE, check=True)
        if [line.split('\t')[-1] for line in result.stdout.decode().splitlines()] != list(SOURCES):
            raise SystemExit('Unexpected desktop probe patch targets')
        for header in HEADERS:
            if (root / 'Core' / header.name).exists():
                raise SystemExit(f'Unexpected header {header.name} in source archive')
        for header in HEADERS:
            (root / 'Core' / header.name).write_bytes(header.read_bytes())
        for name in SOURCES:
            (root / name).write_bytes((scratch / name).read_bytes())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    stage(parser.parse_args().archive.resolve())
