"""Instrument two existing Ninja builds without modifying either source tree."""
import json
from pathlib import Path
import shlex
import subprocess


def instrument(root, source, em, folder, linked_tree, linked_args):
    upstream = source / 'core/upstream'
    core = upstream / 'dolphin_web_core.cpp'
    discio = upstream / 'dolphin_web_discio.cpp'
    config = source / 'build/repro/linux-x64/dolphin-wasm/wasm-dolphin-configure.json'
    standalone = Path(json.loads(config.read_text())['buildDir'])
    if standalone.resolve() != config.parent.resolve():
        raise SystemExit('Reconfigure the pinned standalone source build in its current checkout')

    def stage(path, hooks):
        text = subprocess.check_output(['git', 'show', 'HEAD:' + str(path.relative_to(source))],
                                       cwd=source, text=True)
        if path.read_text() != text:
            raise SystemExit(f'Expected a clean pinned source at {path.name}')
        for anchor, replacement in hooks:
            if text.count(anchor) != 1:
                raise SystemExit(f'Unexpected guest profiling source at {anchor}')
            text = text.replace(anchor, replacement)
        (folder / path.name).write_text(text)

    boot = 'int BootDisc(const char* path)\n{'
    start = 'extern "C"\n{\nint DolphinWeb_XfbFastPaths()'
    restore = 'void DolphinWeb_HarnessOnStateLoaded()\n{'
    poll = 'return ReadPadForPoll(pad_num, ticks); });'
    stage(core, [(boot, boot + '\n  guest_profile::boot();')])
    stage(discio, [(start, '#include "guest-profile.h"\n' + start),
                   (restore, restore + '\n  guest_profile::restore();'),
                   (poll, poll + '\n    guest_profile::apply(pad_num, poll);')])

    for tree, name in [(standalone, 'dolphin-core-upstream'), (linked_tree, 'dolphin_libretro')]:
        lines = subprocess.check_output(['ninja', '-t', 'commands', 'dolphin_web_core'],
                                        cwd=tree, text=True).splitlines()
        compile_args, = [shlex.split(line) for line in lines if line.endswith('/' + core.name)]
        link = shlex.split(lines[-1])
        if (link[:2] != [':', '&&'] or link[-2:] != ['&&', ':'] or
                Path(link[2]).resolve() != (em / 'em++').resolve() or
                compile_args[0] != link[2] or Path(compile_args[-1]) != core):
            raise SystemExit('Unexpected profiling toolchain or core source')
        args = linked_args if tree == linked_tree else link[3:-2]
        obj = compile_args[compile_args.index('-o') + 1]
        if args.count(obj) != 1:
            raise SystemExit('Expected one Dolphin web core object')
        target = str(folder / (name + '.o'))
        args[args.index(obj)] = target
        args[args.index('-o') + 1] = str(folder / (name + '.js'))
        for option in ('-MT', '-MF', '-o'):
            compile_args[compile_args.index(option) + 1] = target + ('.d' if option == '-MF' else '')
        compile_args[-1:] = ['-iquote', str(upstream), '-iquote', str(root / 'test'),
                             str(folder / core.name)]
        print('Building guest profile for', name, flush=True)
        subprocess.run(compile_args, cwd=tree, check=True)
        subprocess.run([em / 'em++', *args], cwd=tree, check=True)
