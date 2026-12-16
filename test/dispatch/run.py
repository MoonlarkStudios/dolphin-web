"""Exercise the staged callback scanner in wasm32 with deterministic block bodies."""
from pathlib import Path
import os
from shutil import copytree
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from stage_sources import stage_sources

SOURCE = Path(os.getenv('DOLPHIN_SOURCE', ROOT / 'vendor/wasm-dolphin')).resolve()
HEADERS = SOURCE / 'vendor/dolphin/Source/Core/Core/PowerPC/CachedInterpreter'
TOOLS = Path(os.getenv('WASM_TOOLCHAIN_DIR', SOURCE / '.tools')).resolve()


def extract(text, start, end):
    if text.count(start) != 1:
        raise ValueError('Review pinned dispatch fixture boundary: ' + start)
    offset = text.index(start)
    return text[offset:text.index(end, offset)]


def prepare(tmp):
    stage_sources(ROOT, SOURCE, tmp, 'guest')
    cpp = (tmp / 'guest/CachedInterpreter.cpp').read_text()
    header = (HEADERS / 'CachedInterpreter.h').read_text()
    emitter = (HEADERS / 'CachedInterpreterEmitter.h').read_text()
    (tmp / 'callbacks.inc').write_text(extract(emitter, '  template <class Operands>\n  using Callback =',
                                               '  // Disassemble callbacks'))
    operands = extract(header, 'template <>\nstruct CachedInterpreter::EndBlockOperands<false>',
                       'struct CachedInterpreter::FastInstructionOperands')
    operands += extract(header, 'struct CachedInterpreter::WasmBlockOperands', '\n};') + '\n};\n'
    methods = extract(cpp, 'template <bool profiled>\ns32 CachedInterpreter::EndBlock(PowerPC::',
                      '\ns32 CachedInterpreter::HLEFunction(PowerPC::')
    methods += extract(cpp, 'DOLPHIN_WEB_DIRECT_WASM_BLOCK_INLINE s32 CachedInterpreter::RunWasmBlock(',
                       '\nbool CachedInterpreter::TryWriteWasmBlock')
    scan = extract(cpp, 'void CachedInterpreter::ExecuteOneBlock(', '\nvoid CachedInterpreter::Run()')
    # Count generic calls in the fixture only. This catches inactive shortcuts
    # even if their end state would (correctly) match the reference.
    call = 'if (const auto distance = callback(ppc_state, payload))'
    if scan.count(call) != 1:
        raise ValueError('Review generic callback dispatch')
    scan = scan.replace(call, '++indirect;\n      ' + call)
    chain = 'RunWasmBlock(ppc_state, block);'
    if scan.count(chain) != 1:
        raise ValueError('Review compiled continuation dispatch')
    scan = scan.replace(chain, '++continuations;\n        ' + chain)
    (tmp / 'dispatch.inc').write_text(operands + methods + scan)
    # Count misses too. Observing successful joins alone cannot tell whether
    # interpreted callbacks and prefixes still consult the plan table.
    copytree(ROOT / 'test/join', tmp / 'join')
    session = tmp / 'join/session.h'
    text = session.read_text()
    lookup = 'const Plan* lookup(unsigned handle) const {'
    if text.count(lookup) != 1:
        raise ValueError('Review joined plan lookup instrumentation')
    session.write_text(text.replace(lookup, lookup + '\n    ++::plan_lookups;'))
    # Exercise the actual Emscripten handoff. Native totals alone cannot
    # detect JavaScript arguments lost during linking.
    profile = (ROOT / 'test/guest-profile.h').read_text()
    (tmp / 'census.inc').write_text(extract(profile,
        '  const auto c = guest_census::table.summarize();', '\n#endif'))


def replay(tmp, block, fast, lookup=0, diagnostics=0, chain=0, census=0, join=0, entry=0):
    js = tmp / 'scan.js'
    subprocess.run([TOOLS / 'emsdk/upstream/emscripten/em++', '-std=c++23', '-O3', '-fno-strict-aliasing',
                    '-Wall', '-Wextra', '-Werror', '-I', HEADERS, '-I', tmp, '-I', ROOT / 'test',
                    f'-DDOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH={block}',
                    f'-DDOLPHIN_GUEST_FAST_EXIT={fast}', f'-DDOLPHIN_GUEST_FAST_LOOKUP={lookup}',
                    f'-DDOLPHIN_GUEST_CHAIN={chain}',
                    *(['-DDOLPHIN_GUEST_CENSUS'] if census else []),
                    *(['-DDOLPHIN_GUEST_JOIN=1'] if join else []),
                    *(['-DDOLPHIN_GUEST_JOIN_ENTRY=1'] if entry else []),
                    f'-DDOLPHIN_WEB_FALLBACK_MAP_DIAGNOSTICS={diagnostics}', '-sENVIRONMENT=node',
                    HERE / 'scan.cpp', '-o', js], check=True)
    return subprocess.check_output(['node', js], timeout=30).splitlines()


with TemporaryDirectory() as directory:
    tmp = Path(directory)
    prepare(tmp)
    reference = replay(tmp, 0, 0)
    if len(reference) != 252:
        raise ValueError(f'Incomplete dispatch matrix ({len(reference)} cases)')
    for options in [
            dict(block=1, fast=0), dict(block=0, fast=1), dict(block=1, fast=1),
            dict(block=1, fast=1, lookup=1), dict(block=1, fast=1, lookup=1, diagnostics=1),
            dict(block=1, fast=1, chain=1), dict(block=1, fast=1, census=1),
            dict(block=1, fast=1, join=1), dict(block=1, fast=1, join=1, entry=1)]:
        mode = ' '.join(f'{name}={value}' for name, value in options.items())
        actual = replay(tmp, **options)
        for i, (expected, observed) in enumerate(zip(reference, actual, strict=True)):
            if expected != observed:
                raise ValueError(f'{mode} case {i}: {observed} != {expected}')
        print(f'{mode}: {len(actual)} matching replays')
