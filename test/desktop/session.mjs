// SPDX-License-Identifier: GPL-2.0-or-later
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const dir = 'emulatorjs-build/desktop';
export const executable = join(dir, 'runtime/dolphin-emu-nogui');

// One private, disposable user directory per native launch.
export function desktopSession(env, unlimited, syncOnIdle = unlimited) {
  const user = mkdtempSync(join(dir, 'session-'));
  const close = () => rmSync(user, {recursive:true, force:true});
  try {
    const config = join(user, 'Config');
    mkdirSync(config);
    writeFileSync(join(config, 'Dolphin.ini'), `[Core]
CPUCore = 1
CPUThread = True
SyncOnSkipIdle = ${syncOnIdle ? 'True' : 'False'}
FastDiscSpeed = True
AccurateFmadds = False
PrecisionFrameTiming = False
OverclockEnable = True
Overclock = 1
SIDevice0 = 6
SIDevice1 = 6
SIDevice2 = 6
SIDevice3 = 6
EmulationSpeed = ${unlimited ? 0 : 1}
DSPHLE = True
SkipIPL = True
[DSP]
DSPThread = False
Backend = Cubeb
Volume = 0
[Display]
RenderWindowWidth = 640
RenderWindowHeight = 480
`);
    writeFileSync(join(config, 'GFX.ini'), `[Hardware]
VSync = False
[Settings]
InternalResolution = 1
AspectRatio = 3
ShaderCompilationMode = 0
ShaderCompilerThreads = 0
ShaderPrecompilerThreads = 0
[Hacks]
SkipDuplicateXFBs = False
`);
    const args = ['--user', realpathSync(user), '--platform', 'x11', '-v', 'Vulkan',
      '-e', env.GAMECUBE_DISC, '-s', env.GAMECUBE_STATE];
    return {args, close};
  } catch (error) {
    close();
    throw error;
  }
}
