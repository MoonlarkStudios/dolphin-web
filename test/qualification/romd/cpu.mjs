// SPDX-License-Identifier: GPL-2.0-or-later
// Identify the emulation pthread before qualification. Neither production
// package emits the test core's per-field thread-clock marks. Use Linux's
// task clock for the actual window, never wall samples or renderer totals.
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {closeSync,openSync,readSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {core,digest,readAsset} from '../../../scripts/player-package.mjs';
import {parseGuestSymbols} from '../../guest-cpu.mjs';
import {guestTask} from '../../guest-scheduler.mjs';

function check(ok) {
  if (!ok) throw Error('Unverified guest CPU clock');
}

// The release and development links have different function indices.
// Match the document's immutable selection, its archive, and the linked
// Wasm next to the Emscripten symbol map. Never use probe-build symbols.
function linked(variant) {
  const release = variant === 'release';
  const {ROMD_ROOT:root,ROMD_DOLPHIN_LAB:lab} = process.env;
  const tools = join(root,'web/tools/emulatorjs');
  const selection = lab && JSON.parse(readAsset(join(lab,'active.json')));
  check(selection ? selection.variant === variant : release);
  check(release || variant === 'baseline' || variant === 'rust');
  const pin = JSON.parse(readAsset(join(tools,'pin.json'))).dolphin;
  const member = selection?.pair?.[variant];
  const identity = release ? pin.manifestSha256 : member.manifestSha256;
  check(/^[0-9a-f]{64}$/.test(identity) && (release || member.directory === identity));
  const folder = release ? join(tools,'dolphin',pin.version) : join(lab,identity);
  const record = readAsset(join(folder,'manifest.json'));
  check(digest(record) === identity);
  const {version,files} = JSON.parse(record);
  check(version === (release ? '4.2.3-5' : '4.2.3-12'));
  const archive = join(folder,core);
  check(digest(readAsset(archive)) === files[core] && (release || files[core] === selection.pair.coreSha256));
  const direct = !release && selection.pair.direct;
  const build = fileURLToPath(new URL(release ? '../../../../dolphin-web-libretro/emulatorjs-build/' :
    direct ? '../../../emulatorjs-build/direct/' : '../../../emulatorjs-build/',import.meta.url));
  const bytes = execFileSync('7z',['x','-so',archive,'dolphin_libretro.wasm'],{
    maxBuffer:64<<20,timeout:10000,stdio:['ignore','pipe','ignore']
  });
  check(bytes.equals(readAsset(join(build,'dolphin_libretro.wasm'))));
  const map = readAsset(join(build,'dolphin_libretro.js.symbols'));
  if (direct) {
    const receipt = JSON.parse(readAsset(join(build,'link.json')));
    check(receipt.trailer === 'LAB1' && receipt.files['dolphin_libretro.wasm'] === digest(bytes) &&
      receipt.files['dolphin_libretro.js.symbols'] === digest(map) && files[direct.file] === direct.sha256);
  }
  const symbols = parseGuestSymbols(map.toString());
  return {symbols,path:release ? '/dolphin/'+version+'/data/' : '/dolphin/lab/'+identity+'/data/'};
}

// ProfileChunk events can be emitted by a sampling helper. Only the
// associated Profile header supplies the sampled thread's identity.
// Retain just the two known loop frames. Discard URLs and guest names.
export function discovery(symbols, marker) {
  const loops = new Map();
  for (const [index,symbol] of symbols) {
    if (symbol === 'CachedInterpreter::Run()') loops.set('wasm-function['+index+']','run');
    if (symbol === 'CachedInterpreter::ExecuteOneBlock(bool)') loops.set('wasm-function['+index+']','execute');
  }
  check(loops.size === 2);
  const anchors = [], profiles = new Map();
  function add({name,cat,ph,pid,tid,id,id2,args}) {
    if (name === marker && cat === 'blink.user_timing' && ph === 'I') anchors.push({pid,tid});
    if (!['Profile','ProfileChunk'].includes(name) || !cat?.includes('v8.cpu_profiler')) return;
    const serial = id ?? id2?.local ?? id2?.global;
    if (serial === undefined) return;
    const key = pid+':'+serial;
    if (!profiles.has(key)) profiles.set(key,{pid,threads:[],runs:new Map(),calls:[]});
    const profile = profiles.get(key);
    if (name === 'Profile') profile.threads.push(tid);
    for (const node of args?.data?.cpuProfile?.nodes ?? []) {
      const kind = loops.get(node.callFrame?.functionName);
      const script = node.callFrame?.scriptId;
      if (!kind || !script || !Number.isSafeInteger(node.id)) continue;
      if (kind === 'run') profile.runs.set(node.id,script);
      else profile.calls.push({parent:node.parent,script});
    }
  }
  function match() {
    check(anchors.length === 1);
    const [{pid,tid:main}] = anchors;
    const matches = [...profiles.values()].filter(p => p.pid === pid &&
      p.calls.some(call => p.runs.get(call.parent) === call.script));
    check(matches.length === 1 && matches[0].threads.length === 1);
    const [{runs,calls}] = matches;
    check(new Set(calls.filter(call => runs.get(call.parent) === call.script).map(c => c.script)).size === 1);
    const [tid] = matches[0].threads;
    check([pid,tid,main].every(n => Number.isSafeInteger(n) && n > 0) && tid !== main);
    return {pid,tid};
  }
  return {add,match};
}

// This short profile ends before the first user measurement. A mark in
// the actual player iframe selects its renderer even under site isolation.
async function identify(cdp,frame,{path,symbols}) {
  const marker = 'dolphin.qualification.'+randomUUID();
  const profile = discovery(symbols,marker);
  cdp.on('Tracing.dataCollected',({value}) => value.forEach(profile.add));
  await cdp.send('Tracing.start',{categories:'-*,blink.user_timing,disabled-by-default-v8.cpu_profiler',
    transferMode:'ReportEvents'});
  try {
    check(await frame.evaluate(({path,marker}) => {
      const e = window.EJS_emulator;
      if (!e?.started || e.paused || !e.Module.presentation?.stats?.active ||
          new URL(window.EJS_pathtodata,location.origin).href !== location.origin+path) return false;
      performance.mark(marker);
      performance.clearMarks(marker);
      return true;
    },{path,marker}));
    await new Promise(resolve => setTimeout(resolve,650));
  } finally {
    let timeout;
    const done = new Promise(resolve => {
      cdp.once('Tracing.tracingComplete',resolve);
      timeout = setTimeout(() => resolve({dataLossOccurred:true}),10000);
    });
    try {
      await cdp.send('Tracing.end');
      check(!(await done).dataLossOccurred);
    } finally {
      clearTimeout(timeout);
    }
  }
  return profile.match();
}

function field(fd) {
  const buffer = Buffer.alloc(8192);
  return buffer.toString('utf8',0,readSync(fd,buffer,0,buffer.length,0));
}

// Hold task descriptors across discovery and the entire measured window.
// A newly created thread reusing a numeric TID cannot replace one that exits.
function openTasks(processInfo,tasks) {
  for (const {type,id:pid} of processInfo) {
    if (type !== 'renderer' || !Number.isSafeInteger(pid) || pid <= 0) continue;
    const root = '/proc/'+pid+'/task';
    for (const tid of readdirSync(root)) {
      const dir = join(root,tid);
      let status,fd;
      try {
        status = openSync(join(dir,'status'),'r');
        const text = field(status);
        if (!/^Name:\s*DedicatedWorker/m.test(text)) continue;
        const ids = /^NSpid:[ \t]+(\d+(?:[ \t]+\d+)*)$/m.exec(text)?.[1].split(/\s+/).map(Number);
        check(ids?.[0] === Number(tid));
        fd = openSync(join(dir,'schedstat'),'r');
        check(field(status).length);
        tasks.push({pid,tids:[ids[0],ids.at(-1)],fd});
        fd = undefined;
      } catch (error) {
        if (!['ESRCH','ENOENT'].includes(error.code)) throw error;
      } finally {
        if (status !== undefined) closeSync(status);
        if (fd !== undefined) closeSync(fd);
      }
    }
  }
  check(tasks.length);
}

// schedstat's first field is cumulative execution time in nanoseconds.
// Read adjacent to the drained tick boundaries. The thread can be
// scheduled between messages, so this is not a per-VI CPU clock.
export function taskClock(sample) {
  let previous = 0;
  function read() {
    if (read.reason) return null;
    try {
      const ns = Number(/^(\d+) \d+ \d+\n?$/.exec(sample())?.[1]);
      check(Number.isSafeInteger(ns) && ns > 0 && ns >= previous);
      previous = ns;
      return ns/1e6;
    } catch {
      read.reason = 'task-lost';
      return null;
    }
  }
  return read;
}

export async function withGuestCpu(browser,page,frame,variant,run) {
  const tasks = [];
  let reason = 'unsupported', read, selected, symbols, identity;
  function close(task) {
    closeSync(task.fd);
    task.fd = undefined;
  }
  try {
    try {
      check(process.platform === 'linux' && frame.page() === page && frame !== page.mainFrame());
      reason = 'unverified-link';
      const link = linked(variant);
      reason = 'renderer-tasks';
      const cdp = await browser.newBrowserCDPSession();
      try {
        openTasks((await cdp.send('SystemInfo.getProcessInfo')).processInfo,tasks);
        reason = 'guest-profile';
        const mark = await identify(cdp,frame,link);
        reason = 'guest-task';
        const task = guestTask(tasks,mark,mark);
        selected = task;
        read = taskClock(() => {
          check(task.fd !== undefined && !frame.isDetached());
          return field(task.fd);
        });
        check(read() !== null);
        symbols = link.symbols;
        identity = mark;
      } finally {
        await cdp.detach();
      }
    } catch {
      selected = undefined;
      read = Object.assign(() => null,{reason});
    }
    for (const task of tasks) if (task !== selected) close(task);
    return await run(read,symbols,identity);
  } finally {
    for (const task of tasks) if (task.fd !== undefined) close(task);
  }
}
