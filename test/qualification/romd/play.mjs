// SPDX-License-Identifier: GPL-2.0-or-later
// A new browser for each arm. A single private on-disk profile carries a
// slot created through ROMD into the next process. No state serialization
// or grant handling here.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {chromium} from 'playwright';
import {chromiumOptions,requireHardware} from '../../chromium.mjs';
import {withHardware} from '../hardware/index.mjs';
import {installObserver} from '../observe/index.mjs';
import {validateClient} from '../observe/devtools.mjs';
import {smokeEntries,verifyAssembly} from './verify.mjs';
import {activate,dispatchForPlayer,mountedPlacement,startDispatch} from './placement-input.mjs';
import {directInterval,observeDirect,readDirect} from './direct-input.mjs';
import {openRomd} from './session.mjs';
import {startup} from './startup.mjs';
import {coverage,loadedCheckpoint} from './window.mjs';
import {withGuestCpu} from './cpu.mjs';
import {armSteering,driveSteering,installSteering} from './steering.mjs';
import {installInputProbe,verifyInput} from './input.mjs';
import {armRings} from './rings.mjs';
import {armCopies} from './copies.mjs';
import {pictureInterval,readTimeline,taskTrace} from '../pipeline.mjs';
import {startPictureProfile} from './picture-profile.mjs';
import {pictureStacks} from './picture-stacks.mjs';
import {startPictureCompiler} from './picture-compiler.mjs';
import {routeWarmup} from './warmup.mjs';

// Project a fixed stage only. Browser exceptions can contain player URLs.
async function pictureHook(frame,fn) {
  try {
    return await frame.evaluate(fn);
  } catch (error) {
    const stage = error.message?.match(/Picture (rings|copies) failed at ([A-Za-z ]+)(?:\n|$)/);
    const stages = ['activation','address','busy','capacity','capture','clock','count','disabled',
      'enable','exports','flags','head','layout changed','layout','limit','order','player','release',
      'reset','restore','sampling','sequence','stop','stopped','swap stop','torn entry','DVD scratch',
      'EFB recording','EFB layout','EFB reset'];
    throw Error('Qualification failed at picture '+(stages.includes(stage?.[2]) ? stage[1]+' '+stage[2] : 'hook'));
  }
}

const now = () => performance.now();
function check(ok,stage) {
  if (!ok) throw Error('Qualification failed at '+stage);
}

async function prepared(frame,{placement,...identity}) {
  await frame.waitForFunction(() => {
    const regions = window.EJS_emulator.Module.dolphinRegions?.();
    return regions && regions.state !== 'preparing' && (regions.state !== 'ready' || regions.chained > 0);
  },null,{polling:100,timeout:120000});
  const result = await frame.evaluate(async ({variant,version,identity,diagnostics,worker,assembly,direct,mark}) => {
    const c = window.EJS_emulator.Module;
    const meta = document.querySelector('meta[name="romd-dolphin"]');
    const path = variant === 'release' ? '/dolphin/'+version+'/' : '/dolphin/lab/'+identity+'/';
    const stats = c.dolphinRegions();
    const rust = c.dolphinQualification?.();
    const receipt = c.dolphinDirect?.();
    const abi = receipt && (Object.hasOwn(receipt,'abi') ? receipt.abi : 'paired_v1');
    const save = abi === 'register_save_v1';
    const pass = !direct ? 'batch' : save ? 'registerSave' : 'paired';
    if (direct ? !receipt || receipt.sha256 !== direct.sha256 || receipt.apply !== direct.apply ||
        abi !== direct.abi || (!save && abi !== 'paired_v1') ||
        ['hot','cold','fallback','interpreted'].some(k => Object.hasOwn(receipt,k) !==
          (!!mark && (!save || k === 'hot' || k === 'fallback'))) ||
        receipt.mark !== !!mark || receipt.matched !== 1 || receipt.changed !== Number(direct.apply) ||
        receipt.groups !== stats.modules || stats.invalid || stats.declined || stats.stale :
        receipt !== undefined) return null;
    if (!window.crossOriginIsolated || meta?.content !== [variant,version,identity,+diagnostics].join(':') ||
        new URL(window.EJS_pathtodata,location.origin).href !== location.origin+path+'data/' ||
        stats?.state !== 'ready' || !(stats.modules > 0 && stats.chained > 0) ||
        (variant === 'rust' ? rust?.sha256 !== worker || rust.state !== 'ready' ||
          rust.pass !== pass || !(rust.changed > 0) || (rust.assembly ?? 'inline') !== assembly :
          rust !== undefined)) return null;
    function fields(source,names) {
      return Object.fromEntries(names.split(' ').filter(k => Number.isFinite(source[k])).map(k => [k,source[k]]));
    }
    return {...(direct && {direct:{...direct,mark:receipt.mark,ownerDigest:await c.dolphinDirectProof(),
        ...fields(receipt,'captured packets candidates groups fragments matched changed inputBytes outputBytes')}}),
      regions:fields(stats,'modules entries bytes codeBytes declined invalid warmed stale total compiled refused deferred ms chained'),
      compiler:rust ? fields(rust,'compilerVersion codegenMask layout fragments changed refused inputBytes outputBytes compiled') : null};
  },identity);
  check(result,'runtime validation');
  if (placement) result.placement = await mountedPlacement(frame,placement,result.regions);
  if (identity.level === 'smoke' && identity.assembly === 'worker') {
    const comparison = await frame.evaluate(() => window.finishDolphinComparison());
    check(comparison.matched && comparison.compared === result.regions.compiled &&
      comparison.compared === result.compiler.compiled,'mounted assembly comparison');
    result.comparison = comparison;
  }
  return result;
}

// No observation hooks in performance arms. The two explicit fences are
// outside the input loop. Reads never cross a pause or reset.
function boundary() {
  const e = window.EJS_emulator, c = e.Module, p = c.presentation.stats;
  if (document.hidden || !e.started || e.paused || !p.active || p.epoch !== p.appliedEpoch ||
      !c._DolphinWeb_SyncField()) return null;
  const r = c.dolphinRegions();
  return {at:performance.now(),generation:c._GetLastLoadedCheckpointGeneration() >>> 0,
    ticks:(c._GetCoreTicksHigh() >>> 0)*2**32+(c._GetCoreTicksLow() >>> 0),
    frames:c._GetFrame() >>> 0,epoch:p.epoch,regions:{ready:r.state === 'ready',chained:r.chained,modules:r.modules}};
}

export function counters(start,end) {
  check(start && end && start.epoch === end.epoch && end.at > start.at && end.ticks > start.ticks &&
    end.regions.ready && start.regions.ready && end.regions.chained > start.regions.chained,'guest counters');
  const elapsedMs = end.at-start.at;
  const guestSeconds = (end.ticks-start.ticks)/486000000;
  return {elapsedMs,started:true,active:true,paused:false,visible:true,regions:end.regions,
    guest:{elapsedMs,guestSeconds,speedPercent:guestSeconds*100000/elapsedMs,xfbOutputs:(end.frames-start.frames)>>>0}};
}

async function begin(frame,capture = false) {
  return frame.evaluate(capture => {
    const observer = window.dolphinQualification;
    observer.reset();
    return observer.fence(capture === 'pictures' ? at => { window.dolphinRings.start = at; } : capture);
  },capture);
}
const finish = (frame,capture = false) => frame.evaluate(capture =>
  window.dolphinQualification.fence(capture),capture);

async function focus(frame) {
  const owner = await frame.frameElement();
  try { await owner.focus(); } finally { await owner.dispose(); }
}

// Use physical keyboard events and ROMD's default map. This is a motion
// probe. Games with different menu sequences need their own fixture.
async function checkpoint(session,page) {
  await focus(session.frame);
  for (const key of ['Enter','z','z','z','z','z']) {
    await page.keyboard.press(key,{delay:160});
    await wait(900);
  }
  await session.save('1');
  await session.resume();
}

async function drive(page,ms) {
  const until = now()+ms;
  await page.keyboard.down('z');
  try {
    for (let i = 0; now()<until; ++i) {
      const direction = i%2 ? 'f' : 'h';
      await page.keyboard.down(direction);
      try { await wait(Math.min(2000,Math.max(0,until-now()))); }
      finally { await page.keyboard.up(direction); }
    }
  } finally { await page.keyboard.up('z'); }
}

async function measure(config,browser,page,session) {
  const {diagnostics,seconds,level,variant,seed} = config;
  const frame = session.frame;
  const verify = config.placement?.exit?.mode === 'verify';
  async function observe(read,symbols,task) {
    // Prime shader and tiering work once in each performance arm. Only
    // compare the repeated restore with one continuous held input.
    if (!diagnostics && !seed) {
      await session.restore();
      await focus(frame);
      await page.keyboard.down('z');
      try { await wait(seconds*1000); } finally { await page.keyboard.up('z'); }
    }
    const track = !!config.steering;
    const before = diagnostics && !track ? null : await frame.evaluate(loadedCheckpoint);
    const startRestore = now();
    const ack = await session.restore();
    const restoreMs = now()-startRestore;
    const loaded = diagnostics && !track ? null : await frame.evaluate(loadedCheckpoint);
    await focus(frame);
    if (config.pictures) {
      check(diagnostics && !seed && !track && !config.motion && variant === 'release' &&
        level === 'compatibility' && seconds === 30 && config.profile === 'reference','picture mode');
      await pictureHook(frame,armRings);
      await pictureHook(frame,armCopies);
    }
    if (diagnostics) await begin(frame);
    await wait(2500);
    const firstRestore = diagnostics ? await finish(frame) : null;
    const listenerActive = await frame.evaluate(() => {
      const ctx = window.EJS_emulator.Module.AL?.currentCtx;
      return ctx?.gain?.gain?.value > 0 && ctx.audioCtx?.state === 'running';
    });
    const windows = [];
    let steering, report, chainedDelta, cpuMs = 0, startTicks, endTicks, bounds, directHits, pipeline, exitHits;
    for (let left = seconds; left > 0;) {
      const interval = Math.min(left,level === 'endurance' ? 60 : seconds);
      if (!diagnostics) {
        await page.keyboard.down('z');
        await wait(150);
      }
      let start, end, cpuTrace, sampler, compiler, dispatch;
      try {
        if (config.pictures === 'profile') {
          check(symbols && task,'picture symbols');
          sampler = await startPictureProfile(browser,frame,symbols);
          compiler = await startPictureCompiler(browser,frame,task);
        }
        const first = config.mark ? await frame.evaluate(readDirect) : undefined;
        if (verify) {
          check(!exitHits && interval === seconds,'dispatch window');
          dispatch = await frame.evaluateHandle(startDispatch,{
            sources:config.placement.exit.recipe.map(([source]) => source),epoch:ack.epoch
          });
        }
        const outer = diagnostics ? null : read();
        const lower = sampler && await sampler.clock();
        const resetBefore = config.pictures && now();
        start = diagnostics ? await begin(frame,config.pictures ? 'pictures' : track) : await frame.evaluate(boundary);
        if (config.pictures) cpuTrace = taskTrace(read,resetBefore,now());
        const upper = sampler && await sampler.clock();
        const startCpu = read();
        if (track) {
          const alignment = await armSteering(frame);
          let timing, events;
          try { timing = await driveSteering(page,interval*1000,config.steering,alignment); }
          finally { events = await frame.evaluate(() => window.dolphinSteering.finish()); }
          steering = {timing,events};
        } else if (diagnostics) await drive(page,interval*1000);
        else await wait(interval*1000);
        const inner = diagnostics ? null : read();
        end = diagnostics ? await finish(frame,track) : await frame.evaluate(boundary);
        const endCpu = read();
        if (dispatch) exitHits = await dispatch.evaluate(finish => finish());
        if (config.pictures) {
          // The CPU fence cannot publish an in-flight video swap. Allow
          // both writers to bracket the window, then verify coverage.
          await wait(250);
          pipeline = pictureInterval(await pictureHook(frame,readTimeline),end,cpuTrace.finish());
          if (compiler) {
            check(startCpu !== null && endCpu > startCpu && read() >= endCpu && !read.reason,
              'picture task clock');
            pipeline.compiler = await compiler.finish(lower,upper,pipeline);
            if (config.compilation) pipeline.compilation = config.compilation;
          }
          if (sampler) pipeline.stacks = pictureStacks(await sampler.finish(),lower,upper,pipeline);
        }
        if (config.mark) directHits = directInterval(first,await frame.evaluate(readDirect),config.direct.abi);
        if (track) {
          const {boundary,...view} = end;
          const proof = coverage(before,loaded,ack,start.boundary,boundary,null,null);
          Object.assign(steering,{proof,start:start.boundary,end:boundary});
          end = view;
        }
        if (!diagnostics) bounds = coverage(before,loaded,ack,start,end,
          outer === null || startCpu === null ? null : startCpu-outer,
          inner === null || endCpu === null ? null : endCpu-inner);
        cpuMs = cpuMs !== null && startCpu !== null && endCpu > startCpu ? cpuMs+(endCpu-startCpu) : null;
      } finally {
        cpuTrace?.stop();
        if (dispatch) await dispatch.dispose();
        if (compiler) await compiler.stop();
        if (sampler) await sampler.stop();
        if (!diagnostics) await page.keyboard.up('z');
      }
      if (!diagnostics) {
        startTicks = start?.ticks;
        endTicks = end?.ticks;
      }
      report = diagnostics ? end : counters(start,end);
      check(report.guest?.guestSeconds > 0 && !report.resets && !report.hidden &&
        report.active && !report.paused && report.visible && report.regions?.ready,'live window');
      chainedDelta = (chainedDelta ?? 0) + report.regions.chained-start.regions.chained;
      if (level === 'endurance' && !seed) {
        windows.push(report);
        process.send?.({progress:windows.length,speed:report.guest.speedPercent,
          changes:report.motion?.changes,fresh:report.worker?.fresh.hz,gap:report.audio?.uncoveredMs});
      }
      left -= interval;
    }
    const guest = windows.length ? windows.reduce((sum,w) => sum+w.guest.guestSeconds,0) : report.guest.guestSeconds;
    check(!!exitHits === verify,'dispatch verification');
    return {restored:true,ack,restoreMs,...(steering && {steering}),firstRestore,listenerActive,directHits,exitHits,
      startTicks,endTicks,chainedDelta,cpuMs,coverage:bounds,...(pipeline && {pipeline}),
      cpuPerGuestSecond:cpuMs === null ? null : cpuMs/guest,clockIssue:read.reason ?? null,report,windows};
  }
  // A marked verification launch uses the suite's input and restore
  // sequence, but never opens a profiler or supplies a CPU score.
  return verify ? observe(Object.assign(() => null,{reason:'dispatch verification'})) :
    withGuestCpu(browser,page,frame,variant,observe);
}

export async function play(config) {
  const {profile,cpus,directory,variant,diagnostics,root,seed} = config;
  const exit = dispatchForPlayer(config);
  const origin = JSON.parse(readFileSync(join(root,'.data/dev/session.json'))).urls.player;
  const options = chromiumOptions();
  const eager = '--js-flags=--no-wasm-lazy-compilation';
  if (config.compilation !== undefined) {
    check(['default','eager'].includes(config.compilation) && !seed && variant === 'release' &&
      config.pictures === 'profile' && diagnostics && config.level === 'compatibility' &&
      profile === 'reference' && config.seconds === 30 && options.chromiumSandbox &&
      !options.args.some(a => a.startsWith('--js-flags')),'picture compilation mode');
    if (config.compilation === 'eager') options.args.push(eager);
  }
  options.args = options.args.map(a => a.startsWith('--host-resolver-rules=') ? a+', EXCLUDE localhost' : a);
  const context = await chromium.launchPersistentContext(directory,
    // Mesa's disk-cache pool otherwise escapes taskset at initialization.
    {...options,env:{...process.env,MESA_SHADER_CACHE_DISABLE:'true'},viewport:{width:1280,height:720}});
  try {
    const browser = context.browser();
    await requireHardware(browser,true);
    if (config.level === 'startup') return await startup(context.pages()[0],origin,config);
    if (config.compilation) {
      const session = await browser.newBrowserCDPSession();
      try {
        const {arguments:args} = await session.send('Browser.getBrowserCommandLine');
        const flags = args.filter(a => a.startsWith('--js-flags'));
        check(config.compilation === 'eager' ? flags.length === 1 && flags[0] === eager :
          !flags.length,'picture compilation flags');
      } finally {
        await session.detach();
      }
    }
    if (config.level === 'smoke' && config.assembly === 'worker')
      await context.addInitScript(verifyAssembly,{origin,identity:config.identity,worker:config.worker,owners:smokeEntries()});
    if (seed || config.level === 'smoke') await context.addInitScript(installInputProbe,{origin});
    if (config.steering) await context.addInitScript(installSteering,{origin});
    if (diagnostics) await context.addInitScript(installObserver,{origin,motion:config.motion});
    const warmup = config.warmup && await routeWarmup(context,origin,config);
    const {hardware,result} = await withHardware(browser,profile,cpus,async () => {
      const page = context.pages()[0];
      const {placement,identity,version} = config;
      const batch = Boolean(placement?.combined && placement.apply);
      if (placement) check(variant === (batch ? 'rust' : 'baseline') && browser.version() === placement.browser &&
        (!batch || (config.worker === placement.worker && config.assembly === 'inline')),'placement runtime');
      const mark = config.direct?.apply && config.level === 'smoke' && !seed;
      const beforeStart = mark ? frame => frame.evaluate(observeDirect,{origin,identity,version}) :
        placement ? frame => frame.evaluate(activate,{
        origin,identity,version,diagnostics,batch,apply:placement.apply,data:placement.data,exit
      }) : undefined;
      const start = now();
      const session = await openRomd(page,{root,diagnostics,beforeStart});
      const launchMs = now()-start;
      if (diagnostics) await begin(session.frame);
      const status = await prepared(session.frame,{...config,mark});
      const readyMs = now()-start;
      const startup = diagnostics ? await finish(session.frame) : null;
      if (!seed && config.level === 'smoke') {
        // Run the standalone capability probe in both live security contexts.
        // It must leave the existing playback observer untouched.
        const probe = async target => validateClient(await target.evaluate(installObserver,{probe:true}));
        status.probes = {portal:await probe(page),player:await probe(session.frame)};
      }
      if (seed) await checkpoint(session,page);
      const inputProbe = seed || config.level === 'smoke' ? await verifyInput(page,session.frame) : null;
      check(inputProbe?.reason !== 'release','input release');
      let measurement;
      try {
        measurement = await measure({...config,mark},browser,page,session);
      } finally {
        if (config.pictures) await session.frame.evaluate(() => {
          try { window.dolphinCopies?.stop(); } finally { window.dolphinRings?.stop(); }
        });
      }
      const {directHits,exitHits,...measured} = measurement;
      if (mark) Object.assign(status.direct,directHits);
      if (exitHits) Object.assign(status.placement.exit,exitHits);
      let resumeVerified = false, resumeSave = null;
      if (!seed && config.level === 'smoke') {
        await session.restore();
        await session.quit();
        await session.recover();
        // Try the earliest interactive save on the new document. A fresh
        // private profile owns this second slot. Never overwrite a slot.
        const states = await session.save('2');
        await session.resume();
        const resumed = await prepared(session.frame,{...config,mark});
        if (config.direct) check(resumed.direct.ownerDigest === status.direct.ownerDigest,'direct resume');
        const restore = await session.restore('2');
        resumeSave = {...states,restore};
        resumeVerified = true;
      }
      await session.quit({save:false});
      await page.goto('about:blank');
      return {launchMs,readyMs,startup,inputProbe,resumeVerified,resumeSave,...status,...measured};
    });
    return {...result,browser:browser.version(),hardware,...(warmup && {warmup:warmup()})};
  } finally {
    await context.close();
  }
}
