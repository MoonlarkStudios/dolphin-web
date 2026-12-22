"""Link the EmulatorJS fork of RetroArch against the Phase 3C build."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
from tempfile import TemporaryDirectory

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--guest-profile', action='store_true', help='Build isolated guest-timed test binaries')
parser.add_argument('--direct-lab', action='store_true', help='Link the isolated direct compiler player')
parser.add_argument('--hosts', action='store_true', help='Compare region builds in the RetroArch worker')
parser.add_argument('--service', action='store_true', help='Also build the worker admission audio diagnostic')
parser.add_argument('--gpr', action='store_true', help='Also build the continuation worker GPR traffic diagnostic')
parser.add_argument('--analysis', action='store_true', help='Also build the continuation worker instruction analysis diagnostic')
parser.add_argument('--dispatch', action='store_true', help='Include the guest dispatch experiments')
parser.add_argument('--fast', action='store_true', help='Include the standalone block exit experiment')
parser.add_argument('--codegen', action='store_true', help='Include the byte swap and FP helper experiments')
parser.add_argument('--guard', action='store_true', help='Compare eager and fallback-only single-precision guards')
parser.add_argument('--regions', action='store_true', help='Instrument the standalone region compiler')
parser.add_argument('--fetch', action='store_true', help='Fetch missing pinned EmulatorJS sources and exit')
parser.add_argument('--check', action='store_true', help='Verify the pinned checkouts and integration patches')
options = parser.parse_args()
if options.direct_lab and (options.guest_profile or options.check or options.fetch):
    parser.error('--direct-lab requires a separate build')
for probe in ['service', 'gpr', 'analysis']:
    if getattr(options, probe) and not (options.guest_profile and options.hosts):
        parser.error(f'--{probe} requires --guest-profile --hosts')
for group in ['hosts', 'dispatch', 'fast', 'codegen', 'guard', 'regions']:
    if getattr(options, group) and not options.guest_profile:
        parser.error(f'--{group} requires --guest-profile')

root = Path(__file__).resolve().parents[1]
ra = root / 'vendor/ejs-retroarch'
out = root / 'emulatorjs-build'
cmake = root / 'libretro-build/cmake'
source = Path(os.environ.get('DOLPHIN_SOURCE', root / 'vendor/wasm-dolphin')).resolve()
tools = Path(os.environ.get('WASM_TOOLCHAIN_DIR', source / '.tools')).resolve()
em = tools / 'emsdk/upstream/emscripten'
os.environ['PATH'] = os.pathsep.join([str(em), str(tools / 'python/bin'), os.environ['PATH']])
os.environ['EMSCRIPTEN'] = str(em)
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'
if options.direct_lab:
    folder = out / 'direct'
    folder.mkdir(exist_ok=True)
    (folder / 'link.json').unlink(missing_ok=True)
elif options.guest_profile:
    folder = out / 'guest'
    (folder / 'digests.json').unlink(missing_ok=True)

def run(*cmd, cwd=root):
    result = subprocess.run(cmd, cwd=cwd)
    if result.returncode:
        raise SystemExit(f'{cmd[0]} exited with status {result.returncode}')

def read(*cmd, cwd=root):
    return subprocess.check_output(cmd, cwd=cwd, text=True).strip()

for directory, (repo, revision) in json.loads((root / 'emulatorjs/revisions.json').read_text()).items():
    checkout = root / 'vendor' / directory
    if options.fetch and not checkout.exists():
        checkout.parent.mkdir(parents=True, exist_ok=True)
        # Never leave an empty repository at the pinned path after a failed fetch.
        with TemporaryDirectory(dir=checkout.parent, prefix=f'.{directory}-') as temp:
            staged = Path(temp) / 'source'
            run('git', 'init', '-q', staged)
            run('git', 'fetch', '--depth=1', f'https://github.com/{repo}.git', revision, cwd=staged)
            run('git', 'checkout', '-q', '--detach', revision, cwd=staged)
            staged.rename(checkout)
    if not (checkout / '.git').exists() or read('git', 'rev-parse', 'HEAD', cwd=checkout) != revision:
        raise SystemExit(f'Expected {repo} at {revision} in {checkout}. See emulatorjs/README.md.')
    if read('git', 'status', '--porcelain', '--untracked-files=no', cwd=checkout):
        raise SystemExit(f'Unexpected local edits to {repo}. Use a clean pinned checkout.')

if options.fetch:
    raise SystemExit(0)

from stage_sources import check_sources, stage_sources
if options.check:
    run('node', 'scripts/check-dolphin.mjs')
    check_sources(root, source)
    print('Verified Dolphin snapshot, frontend pins and integration patches')
    raise SystemExit(0)

jobs = os.environ.get('JOBS', '6')
if not jobs.isdecimal() or int(jobs) == 0:
    raise SystemExit('Expected a positive job count.')
if options.guest_profile or options.direct_lab:
    # Recheck the pinned source, stage the guest and enable test targets
    # even if the last configure built only the regular player.
    run('node', 'scripts/build-libretro.mjs', '--configure-probes')
if not (cmake / 'build.ninja').is_file():
    raise SystemExit('Build the Libretro core first.')

stage_sources(root, source, out, 'native')
# RetroArch embeds __DATE__ and the result of git rev-parse --short.
# Git chooses a varying width from its object database and user config.
# Pass a fixed prefix to Make and keep the full pin in the cache key.
revision = read('git', 'rev-parse', 'HEAD', cwd=ra)
epoch = read('git', 'show', '-s', '--format=%ct', 'HEAD', cwd=ra)
os.environ['SOURCE_DATE_EPOCH'] = epoch
os.environ['TZ'] = 'UTC'
settings = [f'GIT_VERSION={revision[:8]}', 'HAVE_THREADS=1', 'HAVE_7ZIP=0', 'HAVE_CHD=0',
            'HAVE_OPENGLES3=1', 'HAVE_NETWORKING=0',
            'HAVE_AL=1', 'ASYNC=0', 'PTHREAD_POOL_SIZE=16', 'TARGET=dolphin_libretro.js']
# Upstream make rules omit header and flag dependencies. Never mix objects
# across pinned source, toolchain or frontend configuration changes.
key = hashlib.sha256(json.dumps([revision, read(em / 'emcc', '--version'),
    str(em), settings, epoch]).encode()).hexdigest()[:16]
objects = out / 'wasm-obj' / key
frontend = ['make', '-f', 'Makefile.emulatorjs', '-f', root / 'emulatorjs/dolphin.mk',
            '-j' + jobs, 'CXX=em++', 'LD=em++', *settings,
            f'OUT={out}', f'DOLPHIN_BUILD={cmake}']
run(*frontend, 'frontend', 'CC=emcc', f'OBJDIR={objects}', cwd=ra)

args = (out / 'frontend.rsp').read_text().split()
for path in ['platform/loop.c', 'dolphin.c']:
    obj = (folder if options.direct_lab else out) / (Path(path).stem + '.o')
    run(em / 'emcc', '-O3', '-pthread', '-Ivendor/libretro-common/include',
        '-c', root / 'emulatorjs' / path, '-o', obj)
    args.append(str(obj))
functions = [x.strip() for x in (out / 'exports.txt').read_text().split(',') if x.strip().startswith('_')]
# The JIT calls these C functions by name from EM_JS. Without them the
# browser silently falls back to the PowerPC interpreter after warm-up.
functions += ['_DolphinWeb_RecordModuleUs', '_DolphinWeb_RecordInstanceUs',
              '_DolphinWeb_RecordCacheHit', '_DolphinWeb_RecordCacheMiss']
functions += ['_GetVideoStats', '_GetCoreStatus', '_DolphinWeb_ResetPressed', '_DolphinWeb_EnableWebGPU',
              '_DolphinWeb_Ready', '_DolphinWeb_SyncField', '_DolphinWeb_Profile', '_DolphinWeb_Loop',
              '_GetFrame', '_GetCoreTicksHigh', '_GetCoreTicksLow', '_GetLastLoadedCheckpointGeneration',
              '_GetLastLoadedCoreTicksHigh', '_GetLastLoadedCoreTicksLow', '_GetPpcWasmBlockRunCount']
if not options.guest_profile:
    # Read only through the separate metadata volume mounted by the engine.
    functions += ['_GetDataSize', '_ReadDisc']
methods = (out / 'runtime.txt').read_text().strip().split(',')
methods += ['HEAP32', 'HEAPF32', 'HEAPU32', 'ccall', 'PThread']
args += ['-sEXPORT_NAME=EJS_Runtime', '-sENVIRONMENT=web,worker',
         '-lidbfs.js', '-lopenal', '-sEXPORTED_FUNCTIONS=' + ','.join(functions),
         '-sEXPORTED_RUNTIME_METHODS=' + ','.join(dict.fromkeys(methods)),
         '--emit-symbol-map', '-sSUPPORT_LONGJMP=wasm', '-sJSPI_EXPORTS=main',
         '--extern-pre-js', str(ra / 'emscripten/pre.js'),
         '--extern-post-js', str(root / 'emulatorjs/startup.js')]
for name in ['library_rwebcam.js', 'library_platform_emscripten.js']:
    args += ['--js-library', str(ra / 'emscripten' / name)]
# CMake owns the actual executable and upstream link dependencies. The
# response file is also the relink stamp for the rebuilt frontend objects.
# Probes have a smaller export surface. An incremental production relink must
# never read the last diagnostic build's response file.
response = folder / 'frontend.rsp' if options.guest_profile or options.direct_lab else out / 'emulatorjs.rsp'
response.write_text(shlex.join(args) + '\n')
if options.hosts:
    # Only guest worker probes link the refill switch. Compile just that
    # driver again with the same pinned rules and an independent object.
    audio = 'audio/drivers/openal.o'
    probes = objects / 'refill'
    if args.count(str(objects / audio)) != 1:
        raise SystemExit('Expected one OpenAL object in the RetroArch link.')
    run(*frontend, probes / audio, 'CC=emcc -DDOLPHIN_GUEST_REFILL', f'OBJDIR={probes}', cwd=ra)
    args[args.index(str(objects / audio))] = str(probes / audio)
    folder.mkdir(exist_ok=True)
    (folder / 'worker.rsp').write_text(shlex.join(args) + '\n')
    if options.service:
        # No service symbol or extra mixer instrumentation in the timed workers.
        service = objects / 'service'
        run(*frontend, service / audio, 'CC=emcc -DDOLPHIN_GUEST_REFILL -DDOLPHIN_GUEST_SERVICE',
            f'OBJDIR={service}', cwd=ra)
        args[args.index(str(probes / audio))] = str(service / audio)
        (folder / 'service.rsp').write_text(shlex.join(args) + '\n')
if options.direct_lab:
    from qualification.analysis import stage_analysis
    stage_analysis(root, out / 'guest', folder / 'CachedInterpreter.cpp')
    run('ninja', '-j' + jobs, 'dolphin_lab_direct', cwd=cmake)
    linked = ['dolphin_libretro.js', 'dolphin_libretro.wasm', 'dolphin_libretro.js.symbols',
              'CachedInterpreter.cpp']
    files = {name: hashlib.sha256((folder / name).read_bytes()).hexdigest() for name in linked}
    (folder / 'link.json').write_text(json.dumps({'trailer': 'LAB1', 'files': files}))
elif options.guest_profile:
    # Separate links keep peak LTO memory bounded on smaller build hosts.
    targets = ['dolphin_guest_standalone', 'dolphin_guest_linked']
    if options.fast:
        targets.append('dolphin_guest_fast')
    if options.codegen:
        targets.extend(['dolphin_guest_swap', 'dolphin_guest_fp'])
    if options.guard:
        targets.extend(['dolphin_guest_guard', 'dolphin_guest_fallback'])
    if options.regions:
        targets.append('dolphin_guest_regions')
    if options.hosts:
        targets.extend(['dolphin_guest_region-rfi', 'dolphin_guest_region-continue'])
    if options.service:
        targets.append('dolphin_guest_region-service')
    if options.gpr:
        targets.extend(['dolphin_guest_region-gpr', 'dolphin_browser_region-gpr'])
    if options.analysis:
        targets.extend(['dolphin_guest_region-analysis', 'dolphin_browser_region-analysis'])
    if options.dispatch:
        targets.extend(['dolphin_guest_direct', 'dolphin_guest_transitions'])
    for target in targets:
        run('ninja', '-j' + jobs, target, cwd=cmake)
else:
    stage_sources(root, source, out, 'guest')
    run('ninja', '-j' + jobs, 'dolphin_emulatorjs', cwd=cmake)
