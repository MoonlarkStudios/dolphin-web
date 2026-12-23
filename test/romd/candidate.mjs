// SPDX-License-Identifier: GPL-2.0-or-later
// End-to-end player smoke. Only authorized demo titles, an isolated local
// source session, and a dedicated Chromium profile under test-results.
import {createHash} from 'node:crypto';
import {readFileSync,realpathSync,lstatSync,mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {chromium} from 'playwright';
import {chromiumOptions,requireHardware} from '../chromium.mjs';
import {openRomd,checkNes,checkUnavailable,switchPlan} from './session.mjs';
import {interruptManifest} from './manifest-retry.mjs';
import {interruptDiscovery} from './discovery-retry.mjs';
import {beginResumeAudio,captureAtRestore,observePlayback,playback,windowCount} from './playback.mjs';
import {failureSignal} from '../endurance.mjs';
import {installExecutionMarkers,readExecutionMarkers} from './execution.mjs';
import {installProbe} from './probe.mjs';
import {installPacing,pacingExposure,verifyPacingSample} from './pacing.mjs';
import {batchSource,verifyBatchStages} from './batch-slicing.mjs';
import {warmupEvidence,warmupSource} from './delayed-warmup.mjs';
import {verifiedReport} from './diagnostics.mjs';
import {clearGameCache,launchTraffic,verifyDelivery} from './traffic.mjs';
import {workerFiles,workerSource,verifyWorker} from './worker-rewrite.mjs';
import {imagePin,playerEntry,readImagePin} from './image-pin.mjs';
import {profiles,withHardware} from '../qualification/hardware/index.mjs';

function requireCheck(ok) {
  if (!ok) throw Error('Unexpected qualification result');
}
const json = path => JSON.parse(readFileSync(path,'utf8'));
const [mode,action] = process.argv.slice(2);
const transition = action === 'transition';
const display = action === 'display' || transition;
const quality = action === 'quality' || display;
const fallback = action === 'fallback';
const unavailable = action === 'unavailable';
const refuseWebGL = action === 'webgl-unavailable';
const diagnostic = action === 'execution';
const slicing = action === 'resume-batch' || action === 'resume-sliced';
const sliced = action === 'resume-sliced';
const workerArm = new Map([['resume-page','same'],['resume-worker','move'],
  ['resume-worker-check','check']]).get(action);
const pacing = action === 'resume-paced' || action === 'resume-unpaced' || slicing || !!workerArm;
const paced = action === 'resume-paced';
const startup = action === 'resume-audio' || action === 'resume-audio-warm' || pacing;
const retry = action === 'resume-retry' || action === 'resume-discovery';
const recover = action === 'resume' || retry || action === 'reloads' || quality || startup;
const env = process.env;
const warmupArm = env.ROMD_WARMUP_STUDY;
const study = warmupArm !== undefined;
const warm = action === 'resume-audio-warm' || env.ROMD_TRANSITION_PROFILE === 'compile-warm';
const compile = ['compile-warm','compile'].includes(env.ROMD_TRANSITION_PROFILE);
const diagnosticLabel = study ? {diagnostic:'delayed-warmup',warmupArm} : startup ? {diagnostic:action} : env.ROMD_TRANSITION_LINK ?
  {diagnostic:warm ? 'resume-warmup' : compile ? 'worker-compilation' : 'worker-profile'} : {};
let step = 'setup';
let context;

async function checkDownload(page,frame,dolphin,rust,first) {
  step = 'diagnostic download';
  const panel = frame.locator('details.romd-diagnostics');
  await page.mouse.move(1230,666);
  await panel.locator('summary').click({timeout:10000});
  const [download] = await Promise.all([page.waitForEvent('download',{timeout:10000}),
    panel.getByRole('button',{name:'Download diagnostics'}).click({timeout:10000})]);
  requireCheck(download.suggestedFilename() === 'romd-gamecube-diagnostics.json');
  const report = json(await download.path());
  requireCheck(verifiedReport(report,dolphin,env.ROMD_IMAGE_REVISION,rust,first,env.ROMD_DIAGNOSTIC_SCHEMA));
  await download.delete();
  await panel.locator('summary').click({timeout:10000});
}

// Buffer fixed labels and monotonic durations until each UI operation
// finishes. Never serialize Playwright errors, locators or page content.
function reportStages(timings,operation,index) {
  if (timings?.length)
    console.log(JSON.stringify({event:'session-stages',operation,index,stages:timings.splice(0)}));
}

async function lifecycle(page,session,sample,action,timings) {
  const {frame} = session;
  let prematureRemovals = 0;
  if (action === 'reloads') {
    // Observe the in-memory temporary file only. Keep filenames, paths,
    // state bytes and console output out of the report.
    page.on('console',message => {
      if (message.type() === 'debug' && message.text() === 'romd-state-removed-during-load') {
        ++prematureRemovals;
        console.log(JSON.stringify({event:'temporary-state-removed'}));
      }
    });
    await frame.evaluate(() => {
      const manager = window.EJS_emulator.gameManager;
      const {FS,loadState} = manager;
      const {unlink} = FS;
      const {stats} = manager.Module.presentation;
      let writing = false, epoch;
      manager.loadState = function(...args) {
        writing = true;
        epoch = stats.epoch;
        try { return loadState.apply(this,args); }
        finally { writing = false; }
      };
      FS.unlink = function(path,...args) {
        const result = unlink.call(this,path,...args);
        if (!writing && stats.epoch === epoch && path === 'game.state')
          console.debug('romd-state-removed-during-load');
        return result;
      };
    });
  }
  step = 'pause and resume';
  try {
    await session.pause();
    await session.resume();
  } finally { reportStages(timings,'pause'); }
  if (action === 'save') {
    step = 'save';
    await session.save();
    await session.resume();
  }
  if (action === 'save' || action === 'resume' || action === 'reloads') {
    step = 'slot restore';
    let previous;
    const count = action === 'reloads' ? 12 : 2;
    for (let index = 1; index <= count; ++index) {
      const started = performance.now();
      const {epoch,armedToAckMs} = await session.restore().catch(async error => {
        const ms = Math.round(performance.now()-started);
        const detached = frame.isDetached();
        reportStages(timings,'restore',index);
        const alert = await page.locator('[data-testid="player-launch"] [role="alert"]').first()
          .innerText({timeout:2000}).catch(() => '');
        console.error(JSON.stringify({event:'restore-failure',index,detached,ms,
          reason:alert.includes('Dolphin could not confirm') ? 'acknowledgement' :
            alert.includes('Dolphin stopped') ? 'stopped' :
            alert.includes('working WebGPU adapter') ? 'graphics' : alert ? 'other' : 'unknown'}));
        throw error;
      });
      const ms = Math.round(performance.now()-started);
      reportStages(timings,'restore',index);
      requireCheck(!previous || epoch === previous + 1);
      previous = epoch;
      if (action === 'reloads') {
        requireCheck(Number.isSafeInteger(armedToAckMs) && armedToAckMs >= 0);
        console.log(JSON.stringify({event:'reloaded',index,ms,armedToAckMs}));
      }
    }
  }
  step = 'guest progress';
  const a = await sample();
  await page.waitForTimeout(3000);
  const b = await sample();
  requireCheck(b.frame > a.frame && b.chains > a.chains && b.presenting &&
    (action === 'smoke' || fallback || b.restored));
  step = 'temporary state lifetime';
  requireCheck(!prematureRemovals);
  step = 'quit';
  try { await session.quit({save:action === 'save' || action === 'resume'}); }
  finally { reportStages(timings,'quit'); }
  console.log(JSON.stringify({event:'shutdown',mode,action,fields:b.frame-a.frame,
    audio:b.audio,restored:b.restored,download:true,detached:frame.isDetached()}));
}

async function run() {
  if (study) requireCheck(['off','delayed'].includes(warmupArm) &&
    (action === 'resume-unpaced' || action === 'quality' || transition) &&
    [env.ROMD_TRANSITION_LINK,env.ROMD_TRANSITION_MAP_SHA256,env.ROMD_TRANSITION_PROFILE]
      .every(value => value === undefined));
  const motion = env.ROMD_RELOAD_MOTION;
  if (motion !== undefined)
    requireCheck(action === 'reloads' && ['reduce','no-preference'].includes(motion));
  if (slicing || workerArm) requireCheck(mode === 'default');
  requireCheck(process.argv.length === 4 && (unavailable || action === 'nes' ? ['default','disabled'].includes(mode) :
    ['default','cpp'].includes(mode) && (['smoke','save','resume','reloads','switch','cache'].includes(action) || quality || startup || retry ||
    ((diagnostic || fallback || refuseWebGL) && mode === 'default'))));
  const root = realpathSync(env.ROMD_ROOT);
  const {urls} = json(join(root,'.data/dev/session.json'));
  const player = new URL(urls.player);
  requireCheck(player.hostname === 'localhost' && player.protocol === 'http:' &&
    player.origin === urls.player && Number(player.port) >= 1024);
  const port = Number(env.ROMD_IMAGE_PORT);
  requireCheck(Number.isInteger(port) && port >= 1024 && port <= 65535);
  step = 'image source revision';
  const dolphin = imagePin(json(join(root,'web/tools/emulatorjs/pin.json')),env.ROMD_IMAGE_REVISION,
    revision => readImagePin(root,revision));
  const path = '/dolphin/' + dolphin.version + '/';
  mkdirSync('test-results',{recursive:true,mode:0o700});
  const base = realpathSync('test-results');
  const profile = env.ROMD_TEST_PROFILE;
  requireCheck(!profile || /^[a-zA-Z0-9-]{1,64}$/.test(profile));
  const create = action === 'save' || action === 'switch' || action === 'cache';
  requireCheck(Boolean(profile) === (recover || create));
  const directory = profile ? resolve(base,'romd-'+profile) : '';
  if (recover) requireCheck(realpathSync(directory) === directory);
  if (create) {
    requireCheck(!lstatSync(directory,{throwIfNoEntry:false}));
    mkdirSync(directory,{mode:0o700});
  }
  const options = chromiumOptions();
  // Mesa's disk cache can widen its thread affinity during GPU startup.
  // Use the same process-local setting as the qualification harness.
  if (env.ROMD_HARDWARE) options.env = {...env,MESA_SHADER_CACHE_DISABLE:'true'};
  // Keep normal Chromium defaults on a machine lacking a usable adapter.
  if (unavailable && mode === 'default') requireCheck(env.DOLPHIN_LINUX_GPU !== '1');
  // The API's configured player URL, Origin and CSP all remain unchanged.
  // Map just its TCP destination to a disposable loopback nginx container.
  options.args = options.args.map(a => a.startsWith('--host-resolver-rules=') ?
    '--host-resolver-rules=MAP '+player.host+' 127.0.0.1:'+port : a);
  step = 'chromium';
  context = await chromium.launchPersistentContext(directory,{...options,
    viewport:{width:1280,height:720},acceptDownloads:true});
  step = 'hardware';
  if (mode !== 'default' || !unavailable) await requireHardware(context.browser(),true);
  const page = context.pages()[0];
  if (action === 'reloads') {
    step = 'reload motion';
    if (motion) await page.emulateMedia({reducedMotion:motion});
    const reduced = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
    requireCheck(!motion || reduced === (motion === 'reduce'));
    console.log(JSON.stringify({event:'reload-motion',reduced,emulated:Boolean(motion)}));
  }
  const exercise = async () => {
    if (action === 'cache') {
      for (const phase of ['cold','warm','cleared'])
        await launch(page,root,player,path,dolphin,{phase,action:phase === 'cold' ? 'save' : 'resume'});
      return;
    }
    if (action !== 'switch') return launch(page,root,player,path,dolphin);
    for (const visit of switchPlan(env.QUAL_TITLE,env.QUAL_SECOND_TITLE)) {
      await launch(page,root,player,path,dolphin,visit);
    }
  };
  if (env.ROMD_HARDWARE || env.ROMD_CPUS) {
    requireCheck((quality || startup) && env.ROMD_HARDWARE && env.ROMD_CPUS);
    if (display) requireCheck(env.ROMD_HARDWARE === 'reference');
    // Contender subprocesses have an independent 30-minute safety stop.
    requireCheck(profiles[env.ROMD_HARDWARE]?.target === 100 || windowCount(env.ROMD_SECONDS) <= 30);
    const {hardware} = await withHardware(context.browser(),env.ROMD_HARDWARE,env.ROMD_CPUS,async () => {
      await exercise();
      await page.goto('about:blank');
      step = 'calibration';
    });
    console.log(JSON.stringify({event:'hardware',hardware}));
    requireCheck(hardware.onTarget && hardware.repeatable && hardware.noQuota &&
      hardware.isolation.affinityVerified && hardware.isolation.lowResidual &&
      hardware.isolation.lowSiblingActivity && hardware.isolation.pressureObserved !== false &&
      hardware.contendersStopped);
  } else await exercise();
  console.log(JSON.stringify({status:'passed',mode,action,...diagnosticLabel}));
}

async function launch(page,root,player,path,dolphin,visit) {
  step = 'pinned image';
  const config = await page.goto(player.origin+'/player-config.json');
  step = 'nginx configuration';
  const settings = await config.json();
  const entry = playerEntry(player.origin,settings);
  requireCheck(config.status() === 200 && config.headers().server?.startsWith('nginx/') &&
    settings.cores.includes('dolphin') === (mode !== 'disabled') &&
    settings.dolphinRustEnabled === (mode === 'disabled' ? undefined : mode === 'default'));
  const fixture = {root,diagnostics:false,recover:visit ? visit.action === 'resume' : recover,
    fingerprint:env.QUAL_FINGERPRINT,titleId:visit?.titleId ?? env.QUAL_TITLE,timeoutMs:120000};
  if (action === 'nes') {
    step = 'NES fixture';
    requireCheck(settings.cores.includes('fceumm'));
    await checkNes(page,fixture,entry);
    return;
  }
  if (action === 'reloads' || retry) fixture.timings = [];
  if (visit?.phase === 'cleared') fixture.beforeLaunch = () => clearGameCache(page,15000);
  if (action === 'resume-retry') fixture.beforeHandoff = await interruptManifest(page);
  if (action === 'resume-discovery') fixture.beforePlayability = await interruptDiscovery(page,player.origin);
  if (unavailable || refuseWebGL) {
    let transferred = false;
    await page.route('**/*',route => {
      const r = route.request();
      const url = new URL(r.url());
      if ((url.origin === player.origin && url.pathname.startsWith(path)) ||
          /^\/api\/releases\/[^/]+\/manifest$/.test(url.pathname)) {
        transferred = true;
        return route.abort();
      }
      return route.continue();
    });
    await checkUnavailable(page,fixture,mode === 'disabled' ? 'disabled' : action);
    requireCheck(!transferred);
    console.log(JSON.stringify({event:'unavailable',mode,transferred}));
    return;
  }
  step = 'manifest identity';
  const response = await page.goto(player.origin+path+'manifest.json');
  requireCheck(response.status() === 200 &&
    createHash('sha256').update(await response.body()).digest('hex') === dolphin.manifestSha256);
  if (diagnostic) {
    step = 'instrumentation';
    await installExecutionMarkers(page,player.origin,dolphin.version,(await response.json()).files);
  }
  let verifyDisplay;
  if (display || (study && quality)) {
    step = 'presentation probe';
    if (study) await page.addInitScript({content:'window.captureResume = ' + beginResumeAudio.toString()});
    verifyDisplay = await installProbe(page,player.origin,dolphin.version,(await response.json()).files,
      'data/cores/dolphin-webgpu/',['host.js'],(_,source) => {
        if (study) source = captureAtRestore(source);
        if (!display) return source;
        const parts = source.split('diagnostics = false, WorkerClass');
        requireCheck(parts.length === 2);
        return parts.join('diagnostics = true, WorkerClass');
      });
  }
  const count = quality && windowCount(env.ROMD_SECONDS);
  if (transition) requireCheck(count === 4);
  let profiler, finishLookup, identify, verifyWarmup;
  let verifyAck,verifyBatch,verifyRoutes;
  if (pacing) {
    step = 'translation pacing probe';
    // Use the existing presentation messages for first output instead of
    // asking openRomd to fence the CPU inside the passive interval.
    fixture.diagnostics = true;
    verifyAck = await installPacing(page,player.origin,dolphin.version,(await response.json()).files,paced);
    if (slicing) verifyBatch = await installProbe(page,player.origin,dolphin.version,(await response.json()).files,
      'data/cores/dolphin-webgpu/compiler/',['index.js'],(_,source) => batchSource(source,sliced));
    if (workerArm) verifyRoutes = await installProbe(page,player.origin,dolphin.version,(await response.json()).files,
      'data/cores/dolphin-webgpu/',workerFiles,(name,source) => workerSource(name,source,workerArm),
      {sharedModule:'devices/aot-assembler-worker.js'});
  } else if (startup) {
    step = 'first restore acknowledgement';
    await page.addInitScript({content:'window.captureResume = ' + beginResumeAudio.toString()});
    verifyAck = await installProbe(page,player.origin,dolphin.version,(await response.json()).files,
      'data/cores/dolphin-webgpu/',['host.js'],(_,source) => captureAtRestore(source));
  }
  if (env.ROMD_TRANSITION_LINK !== undefined || env.ROMD_TRANSITION_MAP_SHA256 !== undefined ||
      env.ROMD_TRANSITION_PROFILE !== undefined) {
    step = 'matching transition core';
    requireCheck(transition && env.ROMD_TRANSITION_LINK && !env.ROMD_HARDWARE);
    requireCheck(env.ROMD_TRANSITION_PROFILE === undefined || (compile && process.platform === 'linux'));
    const {linkSymbols,sampleTransition,workerLookup} = await import('./transition-cpu.mjs');
    const link = linkSymbols(env.ROMD_TRANSITION_LINK,(await response.json()).files,env.ROMD_TRANSITION_MAP_SHA256);
    if (process.platform === 'linux') fixture.beforeStart = async () => {
      finishLookup = await workerLookup(page.context().browser());
    };
    profiler = (frame,capture) => sampleTransition(frame,link,capture,identify,compile);
  }
  if (study) {
    step = 'delayed warmup probe';
    verifyWarmup = await installProbe(page,player.origin,dolphin.version,(await response.json()).files,
      'data/cores/dolphin-webgpu/',['region-session.js'],(_,source) => warmupSource(source,warmupArm));
  } else if (warm) {
    // Test the existing scratch worker after Resume. Preserve the
    // normal limits, error handling, preparation and shutdown cleanup.
    verifyWarmup = await installProbe(page,player.origin,dolphin.version,(await response.json()).files,
      'data/cores/dolphin-webgpu/',['region-session.js'],(_,source) => {
        const parts = source.split('stopWarmup:warmup.close');
        requireCheck(parts.length === 2);
        return parts.join('stopWarmup:() => {}');
      });
  }
  if (quality || startup) await observePlayback(page,display,transition);
  let aborted = 0;
  if (fallback) {
    await page.route(player.origin+path+'data/cores/dolphin-webgpu/compiler/region-worker.wasm',
      route => {
        ++aborted;
        return route.abort();
      });
  }
  const loaded = new Set();
  const traffic = launchTraffic(json(join(root,'.data/dev/session.json')).urls);
  let staleEntry = false;
  const observed = r => {
    const url = new URL(r.url());
    if (r.ok()) traffic.observe(url,r.request().method());
    if (url.origin === player.origin && url.pathname === '/' &&
        r.request().resourceType() === 'document' && url.href !== entry)
      staleEntry = true;
    if (url.origin === player.origin && url.pathname.startsWith(path) && r.ok())
      loaded.add(url.pathname.slice(path.length));
  };
  page.on('response',observed);
  const started = performance.now();
  step = 'launch';
  let session;
  try { session = await openRomd(page,fixture); }
  catch (error) {
    page.off('response',observed);
    reportStages(fixture.timings,'launch');
    if (staleEntry) throw Error('ROMD qualification failed at player entry revision');
    throw error;
  }
  finally { if (finishLookup) identify = await finishLookup(); }
  const launchMs = Math.round(performance.now()-started);
  reportStages(fixture.timings,'launch');
  const {frame} = session;
  step = 'player entry revision';
  requireCheck(!staleEntry && frame.url() === entry);
  if (compile) await frame.evaluate(beginResumeAudio);
  let passive;
  if (pacing) {
    step = 'passive Resume observation';
    const pending = await frame.waitForFunction(() => window.finishPacing(),null,
      {polling:100,timeout:60000});
    try { passive = await pending.jsonValue(); }
    finally { await pending.dispose(); }
    verifyPacingSample(passive);
  }
  step = 'region readiness and chaining';
  const ready = await frame.waitForFunction(() => {
    const r = window.EJS_emulator.Module.dolphinRegions?.();
    return r && r.state !== 'preparing' && (r.state !== 'ready' || r.chained > 0);
  },null,{polling:200,timeout:120000});
  await ready.dispose();
  const sample = async () => {
    const result = await frame.evaluate(readPlayerState);
    if (!result) throw Error('ROMD qualification failed at field fence');
    return result;
  };
  function readPlayerState() {
    const c = window.EJS_emulator.Module;
    if (!c._DolphinWeb_SyncField()) return null;
    const r = c.dolphinRegions();
    const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
    const declined = count(r.declined), invalid = count(r.invalid), stale = count(r.stale);
    const rejected = [declined,invalid,stale].includes(null) ? null : count(declined+invalid+stale);
    return {state:r.state,reused:r.reused === true,chains:r.chained,ms:r.ms,modules:r.modules,warmed:r.warmed,
      ...(r.warmupStudy && {warmupStudy:r.warmupStudy,warmupAnchor:c.presentation.stats.active &&
        c.presentation.stats.epoch === 1 && c.presentation.stats.appliedEpoch === 1 &&
        Number.isFinite(c.presentation.stats.firstAppliedAt) && c.presentation.stats.firstAppliedAt >= 0 &&
        c.presentation.stats.firstAppliedAt <= performance.now() && !document.hidden}),
      deferred:count(r.deferred),refused:count(r.refused),declined,invalid,stale,rejected,
      assemblyFallback:typeof r.assemblyFallback === 'boolean' ? r.assemblyFallback : null,
      compiler:c.dolphinCompiler(),frame:c._GetFrame()>>>0,
      audio:c.AL?.currentCtx?.audioCtx?.state,presenting:c.presentation.stats.active,
      restored:c.presentation.stats.epoch > 0 &&
        c.presentation.stats.epoch === c.presentation.stats.appliedEpoch};
  }
  step = 'initial player snapshot';
  const first = await sample();
  page.off('response',observed);
  const delivery = traffic.counts();
  step = 'fresh release authorization';
  requireCheck(delivery.manifests > 0);
  if (visit?.phase) {
    step = 'game cache ' + visit.phase;
    verifyDelivery(visit.phase,delivery);
  }
  if (compile || (startup && !pacing) || (study && quality)) {
    step = 'Resume audio coverage';
    const pending = await frame.waitForFunction(() => window.finishResumeAudio(),null,
      {polling:100,timeout:10000});
    const audio = await pending.jsonValue();
    await pending.dispose();
    console.log(JSON.stringify({event:'resume',...diagnosticLabel,
      anchor:startup || study ? 'applied' : 'output',audio}));
  }
  const prefix = 'data/cores/dolphin-webgpu/';
  const rust = mode === 'default';
  if (diagnostic) {
    step = 'execution proof';
    const initial = await readExecutionMarkers(frame);
    await page.waitForTimeout(15000);
    const final = await readExecutionMarkers(frame);
    console.log(JSON.stringify({version:dolphin.version,action,initial,final}));
    requireCheck(first.state === 'ready' && !first.compiler.fallbacks && first.compiler.direct > 0 &&
      final.hot > initial.hot && final.rewritten > initial.rewritten);
    await session.quit({save:false});
    return;
  }
  console.log(JSON.stringify({version:dolphin.version,mode,action,phase:visit?.phase,...diagnosticLabel,launchMs,delivery,first,
    compilerFetch:loaded.has(prefix+'compiler/region-worker.wasm'),
    directFetch:loaded.has(prefix+'compiler/paired-worker.wasm')}));
  step = 'region installation and compiler checks';
  // A launch that reuses saved modules has no work for the compiler.
  const lowered = rust && !fallback && !first.reused;
  requireCheck(first.state === 'ready' && first.rejected === 0 && first.chains > 0 &&
    first.presenting && first.compiler.policy && first.compiler.requested === rust &&
    first.compiler.fallbacks === Number(fallback) && aborted === Number(fallback) &&
    (first.compiler.rewritten > 0) === (rust && !fallback) &&
    loaded.has(prefix+'compiler/region-worker.wasm') === lowered &&
    ((rust && !fallback) || !first.compiler.direct) &&
    (!first.compiler.direct || first.reused || loaded.has(prefix+'compiler/paired-worker.wasm')) &&
    (rust || !loaded.has(prefix+'compiler/paired-worker.wasm')));
  verifyWarmup?.();
  if (study) {
    step = 'delayed warmup accounting';
    console.log(JSON.stringify({event:'warmup',...diagnosticLabel,...warmupEvidence(warmupArm,first)}));
  }
  if (compile || warm) requireCheck(first.restored && Number.isSafeInteger(first.warmed) &&
    first.warmed >= (warm ? 1 : 0) && first.warmed <= first.modules);
  if (startup) {
    verifyAck();
    requireCheck(first.restored);
    if (pacing) {
      step = 'translation pacing exposure';
      const observation = await frame.evaluate(() => {
        const core = window.EJS_emulator.Module;
        return {requested:core.dolphinPaceTranslation,metrics:core.dolphinRegions().translationPacing};
      });
      verifyBatch?.();
      verifyRoutes?.();
      const worker = workerArm && verifyWorker(first,workerArm,await frame.evaluate(() => window.workerReport()));
      const stages = slicing ? await frame.evaluate(() =>
        window.batchReport(window.EJS_emulator.Module.presentation.stats.firstAppliedAt)) : undefined;
      await session.quit({save:false});
      const exposure = pacingExposure(paced,observation);
      console.log(JSON.stringify({event:'resume',...diagnosticLabel,anchor:'applied',exposure,stages,worker,...passive}));
      requireCheck(exposure.exposed === paced);
      if (slicing) verifyBatchStages(first,stages,sliced);
      return;
    }
    await session.quit({save:false});
    return;
  }
  if (quality) {
    verifyDisplay?.();
    step = 'playback';
    const emit = row => console.log(JSON.stringify({...row,...diagnosticLabel}));
    const capture = onGap => playback(session,count,display,emit,transition,onGap);
    if (profiler) emit({event:'worker',...await profiler(frame,capture)});
    else await capture();
    await session.quit({save:false});
    return;
  }
  await checkDownload(page,frame,dolphin,rust,first);
  await lifecycle(page,session,sample,visit?.action ?? action,fixture.timings);
}

try {
  await run();
} catch (error) {
  const detail = /^ROMD qualification failed at [a-zA-Z -]+$/.test(error.message) ? error.message : step;
  if (step === 'playback') {
    const {kind,operation} = failureSignal(error);
    console.error(JSON.stringify({kind,operation}));
  }
  console.error('Player smoke failed at '+detail);
  process.exitCode = 1;
} finally {
  await context?.close();
}
