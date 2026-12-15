"""Link the EmulatorJS fork of RetroArch against the Phase 3C build."""
import argparse
import json
import os
from pathlib import Path
import shlex
import subprocess
from tempfile import TemporaryDirectory

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--guest-profile', action='store_true', help='Build isolated guest-timed test binaries')
parser.add_argument('--fetch', action='store_true', help='Fetch missing pinned EmulatorJS sources and exit')
options = parser.parse_args()

root = Path(__file__).resolve().parents[1]
ra = root / 'vendor/ejs-retroarch'
out = root / 'emulatorjs-build'
cmake = root / 'libretro-build/cmake'
source = Path(os.environ.get('DOLPHIN_SOURCE', root / 'vendor/wasm-dolphin')).resolve()
tools = Path(os.environ.get('WASM_TOOLCHAIN_DIR', source / '.tools')).resolve()
em = tools / 'emsdk/upstream/emscripten'
os.environ['PATH'] = os.pathsep.join([str(em), str(tools / 'python/bin'), os.environ['PATH']])
os.environ['EMSCRIPTEN'] = str(em)
out.mkdir(exist_ok=True)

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

jobs = os.environ.get('JOBS', '6')
if not jobs.isdecimal() or int(jobs) == 0:
    raise SystemExit('Expected a positive job count.')
if not (cmake / 'build.ninja').is_file():
    raise SystemExit('Build the Libretro core first.')

# The pinned frontend dereferences an absent option manager and returns a
# stack pointer from get_core_options(). Use a lifetime-safe empty result for
# this core, which registers no options.
original = (ra / 'runloop.c').read_text()
start = original.index('char* get_core_options(void)')
end = original.index('void set_video_rotation(', start)
loop = original[:start] + 'char* get_core_options(void) { return ""; }\n\n' + original[end:]
loop = loop.replace('if (!core_option_manager_get_idx(runloop_st->core_options, key, &opt_idx)) {',
                    'if (!runloop_st->core_options) return;\n    if (!core_option_manager_get_idx(runloop_st->core_options, key, &opt_idx)) {')
(out / 'runloop.c').write_text(loop)

# The browser can update these fields while RetroArch is in runloop_iterate.
# Stage just the two pinned drivers, leaving upstream sources untouched.
def stage_driver(path, changes):
    text = (ra / path).read_text()
    for old, new in changes:
        if text.count(old) != 1:
            raise SystemExit(f'Unexpected {path} driver source at {old}')
        text = text.replace(old, new)
    (out / Path(path).name).write_text(text)

stage_driver('input/drivers/emulatorjs_input.c', [
    (f'int down_{port};', f'_Atomic int down_{port};') for port in range(1, 5)
])
# A suspended AudioContext cannot drain buffers while the browser thread is
# blocked in al_write. Use OpenAL's existing short-write path on backpressure.
stage_driver('audio/drivers/openal.c', [
    ('} al_t;', '} al_t;\nstatic al_t *dolphin_output;'),
    ('   alSourceStop(al->source);', '''   if (dolphin_output == al) dolphin_output = NULL;
   alSourceStop(al->source);'''),
    ('   return al;\n\nerror:', '   dolphin_output = al;\n   return al;\n\nerror:'),
    ('static bool al_get_buffer(', '#include "openal.h"\n\nstatic bool al_get_buffer('),
    ('   while (len)\n   {', '''   ALfloat offset = 0;
   if (!dolphin_accept_audio(len)) return 0;
   /* Do not replay processed buffers when restarting a starved source. */
   alGetSourcef(al->source, AL_SEC_OFFSET, &offset);
   al_unqueue_buffers(al);
   while (len)
   {'''),
    ('   return written;', '   audio_stats.rejected += len / 4;\n   return written;'),
    ('''      if (val != AL_PLAYING)
         alSourcePlay(al->source);''', '''      if (val != AL_PLAYING)
      {
         if (audio_stats.playing) ++audio_stats.restarts;
         audio_stats.playing = true;
         alSourcePlay(al->source);
      }'''),
    ('''if (al->nonblock)
            return false;

         /* Must sleep as there is no proper blocking method. */
         retro_sleep(1);''', 'return false;')
])
stage_driver('frontend/drivers/platform_emulatorjs.c', [
    ('void emscripten_mainloop(void);', 'void DolphinWeb_BrowserTick(void);\nint DolphinWeb_Loop(int);'),
    ('emscripten_set_main_loop(emscripten_mainloop,', 'emscripten_set_main_loop(DolphinWeb_BrowserTick,'),
    ('#ifdef PROXY_TO_PTHREAD\n#include <emscripten/wasm_worker.h>',
     '#ifdef __EMSCRIPTEN__\n#include <emscripten/wasm_worker.h>'),
    ('   bool gl_context_lost;', '   _Atomic bool gl_context_lost;'),
    ('   volatile bool window_hidden;', '   _Atomic bool window_hidden;'),
    ('   volatile bool power_state_charging;', '   _Atomic bool power_state_charging;'),
    ('   volatile bool power_state_supported;', '   _Atomic bool power_state_supported;'),
    ('   emscripten_platform_data->gl_context_lost = false;',
     '   if (!DolphinWeb_Loop(0)) return;\n   emscripten_platform_data->gl_context_lost = false;')
])

run('make', '-f', 'Makefile.emulatorjs', '-f', root / 'emulatorjs/dolphin.mk',
    '-j' + jobs, 'frontend', 'CC=emcc', 'CXX=em++', 'LD=em++',
    'HAVE_THREADS=1', 'HAVE_7ZIP=0', 'HAVE_CHD=0', 'HAVE_OPENGLES3=1', 'HAVE_NETWORKING=0',
    'HAVE_AL=1', 'ASYNC=0', 'PTHREAD_POOL_SIZE=16', 'TARGET=dolphin_libretro.js',
    f'OBJDIR={out}/wasm-obj', f'OUT={out}', f'DOLPHIN_BUILD={cmake}', cwd=ra)

# The Ninja link plan captures the exact core archives, compiler flags, pre-JS,
# embedded system files and WebGPU port. Parse it as arguments, never as shell.
link = shlex.split(read('ninja', '-t', 'commands', 'dolphin_web_core', cwd=cmake).splitlines()[-1])
if link[:2] != [':', '&&'] or link[-2:] != ['&&', ':'] or Path(link[2]).resolve() != (em / 'em++').resolve():
    raise SystemExit('Unexpected Dolphin CMake link plan or toolchain.')
args = [x for x in link[3:-2] if not x.startswith(('-sEXPORT_NAME=', '-sEXPORT_ES6=', '-sENVIRONMENT=',
    '-sEXPORTED_FUNCTIONS=', '-sEXPORTED_RUNTIME_METHODS=', '-sJSPI_EXPORTS='))]
args[args.index('-o') + 1] = str(out / 'dolphin_libretro.js')
# The classic-script Emscripten shell ends its thread check without a
# semicolon immediately before Dolphin's pre-JS IIFE.
pre = args.index('--pre-js') + 1
(out / 'jit.js').write_text(';\n' + Path(args[pre]).read_text())
args[pre] = str(out / 'jit.js')
if not any(arg.endswith('/libretro/core.cpp.o') for arg in args):
    raise SystemExit('Missing Libretro adapter in link plan.')
run(em / 'emcc', '-O3', '-pthread', '-c', root / 'emulatorjs/loop.c', '-o', out / 'loop.o')
args.append(str(out / 'loop.o'))
functions = [x.strip() for x in (out / 'exports.txt').read_text().split(',') if x.strip().startswith('_')]
# The JIT calls these C functions by name from EM_JS. Without them the
# browser silently falls back to the PowerPC interpreter after warm-up.
functions += ['_DolphinWeb_RecordModuleUs', '_DolphinWeb_RecordInstanceUs',
              '_DolphinWeb_RecordCacheHit', '_DolphinWeb_RecordCacheMiss']
functions += ['_GetVideoStats', '_GetCoreStatus', '_DolphinWeb_ResetPressed', '_DolphinWeb_EnableWebGPU',
              '_DolphinWeb_SyncField', '_DolphinWeb_Profile', '_DolphinWeb_Loop',
              '_GetFrame', '_GetCoreTicksHigh', '_GetCoreTicksLow', '_GetLastLoadedCheckpointGeneration',
              '_GetLastLoadedCoreTicksHigh', '_GetLastLoadedCoreTicksLow', '_GetPpcWasmBlockRunCount']
methods = (out / 'runtime.txt').read_text().strip().split(',')
methods += ['HEAP32', 'HEAPF32', 'HEAPU32', 'ccall', 'PThread']
args += ['@' + str(out / 'frontend.rsp'), '-sEXPORT_NAME=EJS_Runtime', '-sENVIRONMENT=web,worker',
         '-lidbfs.js', '-lopenal', '-sEXPORTED_FUNCTIONS=' + ','.join(functions),
         '-sEXPORTED_RUNTIME_METHODS=' + ','.join(dict.fromkeys(methods)),
         '--emit-symbol-map', '-sSUPPORT_LONGJMP=wasm', '-sJSPI_EXPORTS=main',
         '--extern-pre-js', str(ra / 'emscripten/pre.js'),
         '--extern-post-js', str(root / 'emulatorjs/startup.js')]
for name in ['library_rwebcam.js', 'library_platform_emscripten.js']:
    args += ['--js-library', str(ra / 'emscripten' / name)]
if options.guest_profile:
    from guest_profile import instrument
    folder = out / 'guest'
    folder.mkdir(exist_ok=True)
    (folder / 'digests.json').unlink(missing_ok=True)
    instrument(root, source, em, folder, cmake, args)
else:
    run(em / 'em++', *args, cwd=cmake)
