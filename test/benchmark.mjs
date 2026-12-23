// Local comparison only. The disc and checkpoint go through file inputs.
// No file, screenshot, game ID or save data is written to the report.
import {createHash} from 'node:crypto';
import {branchPasses, callPasses, pairedCallPasses} from './rust-regions/routes.mjs';
import {preparePlacement} from './rust-regions/placement-routes.mjs';
import {gatherDifference,gatherNames} from './rust-regions/gather.js';
import {dispatchDifference} from './rust-regions/dispatch-exit.js';
import {dualSelection,dualHits} from './rust-regions/dual-dispatch.mjs';
import {registerDifference,registerModes,runProbe} from './rust-regions/register-routes.mjs';
import {loadArms,loadDifference} from './rust-regions/load-routes.mjs';
import {cumulativeLoadArms,cumulativeHits} from './rust-regions/cumulative-load-routes.mjs';
import {endianSelection,endianDifference,endianHits} from './rust-regions/endian-routes.mjs';
import {scalarSelection,scalarHits} from './rust-regions/scalar-routes.mjs';
import {returnDifference} from './rust-regions/return-counters.js';
import {returnArms} from './rust-regions/return-routes.mjs';
import {publicPairDifference} from './rust-regions/public-pair-routes.mjs';
import {replayAdapter} from './rust-regions/replay-identity.mjs';
import {checkChainArchive, validCallChain} from './rust-regions/chain-stub.mjs';
import { chromium } from 'playwright';
import { readFileSync, statSync } from 'node:fs';
import { serve } from '../scripts/serve.mjs';
import { browserEngine, checkStagedTimer } from '../scripts/browser-engine.mjs';
import { summarizePresentation } from './presentation.mjs';
import { serveEmulatorJS } from '../scripts/serve-emulatorjs.mjs';
import { measureCanvas } from './measure-canvas.mjs';
import {observeWorkerOutput, prepareWorkerRegions, serveWorkerRegions} from './worker-regions.mjs';
import {observePlan} from './gpr-traffic/plan.mjs';
import {censusPasses, difference} from './rust-regions/census.js';
import {candidates, isPipeline, stageDifference} from './rust-regions/pipeline.js';
import { observeAudioSchedule, summarizeAudio } from './audio-schedule.mjs';
import {observeRefill} from './refill.mjs';
import {checkRefillTrace, observeRefillTrace} from './refill-trace.mjs';
import {serviceMode, selectService, readService, checkService} from './worker-service.mjs';
import {preViBudget} from './guest-deadline.mjs';
import { measureSegments, segmentCount, summarizeStability } from './stability.mjs';
import { guestAssets, guestControls, guestVariant, dispatchVariants, compareGuest, measureGuest } from './guest.mjs';
import { beginGuestCpu, directEntry, supportsGuestCpu } from './guest-worker.mjs';
import { parseGuestSymbols } from './guest-cpu.mjs';
import { beginGuestTrace } from './guest-trace.mjs';
import {withGuestScheduler} from './guest-scheduler.mjs';
import {traceDisplay} from './guest-display.mjs';
import {traceAudio, observeContinuityController, observeContinuityWorklet} from './audio-continuity.mjs';
import {queueMode, traceQueue} from './display-queue.mjs';
import {traceMixer} from './audio-mixer.mjs';
import {traceReserve} from './audio-reserve.mjs';
import {traceStalls} from './admission-stalls.mjs';
import {traceValidation, validateReplayWorker} from './display-validation.mjs';
import {observeController, observeWorklet, startupReport} from './audio-startup.mjs';
import { parseSyncBudget } from './sync-budget.mjs';
import { joinPolicyCode } from './join/check.mjs';
import {regionMode, setRegionPolicy, waitForRegions} from './guest-regions.mjs';
import { beginReplayBudget, installReplayBudget } from './replay-budget.mjs';
import { beginBrowserProfile, gpuBudgets, installProfile, observeStandalone, setGpuBudget } from './profile.mjs';
import { observeDiscWrite } from './observe-disc.mjs';
import { chromiumOptions, requireHardware } from './chromium.mjs';

const { GAMECUBE_DISC:disc, GAMECUBE_STATE:state } = process.env;
const seconds = Number(process.env.BENCH_SECONDS ?? 12);
if (!Number.isInteger(seconds) || seconds < 4 || seconds > 600 || seconds % 4)
  throw Error('BENCH_SECONDS must be a multiple of four from 4 through 600');
const holdA = process.env.BENCH_HOLD_A === '1';
if (!disc || !state) throw Error('Set GAMECUBE_DISC and GAMECUBE_STATE to a matching disc and raw Dolphin save');
const targets = process.argv.length > 2 ? process.argv.slice(2) : ['emulatorjs', 'webgpu'];
const profile = process.env.BENCH_PROFILE;
const guest = profile === 'guest';
if (targets.includes('direct') && !guest)
  throw Error('Use BENCH_PROFILE=guest with the direct browser host');
const traceGuest = process.env.BENCH_TRACE === '1';
const control = process.env.BENCH_CONTROL;
const variantName = process.env.BENCH_VARIANT;
const variant = guestVariant(variantName, {guest, targets, control});
const workerRegions = variant?.build === 'worker-regions';
const pictures = process.env.BENCH_PICTURES === '1';
if (process.env.BENCH_PICTURES !== undefined &&
    (!pictures || !guest || !traceGuest || targets.length !== 1 || (!workerRegions && targets[0] !== 'direct')))
  throw Error('Use BENCH_PICTURES=1 with a traced direct or worker region guest replay only');
const recovery = process.env.BENCH_RECOVERY === '1';
if (process.env.BENCH_RECOVERY !== undefined &&
    (!recovery || !guest || targets.length !== 1 || targets[0] !== 'direct'))
  throw Error('Use BENCH_RECOVERY=1 with the direct guest profile only');
const sampleCpu = process.env.BENCH_CPU === '1';
if (process.env.BENCH_CPU !== undefined &&
    (!sampleCpu || !guest || !traceGuest || !targets.every(supportsGuestCpu)))
  throw Error('Use BENCH_CPU=1 with BENCH_PROFILE=guest BENCH_TRACE=1 and emulatorjs-worker, webgpu or direct');
if (process.env.BENCH_TRACE !== undefined && (!guest || !traceGuest))
  throw Error('Use BENCH_TRACE=1 with BENCH_PROFILE=guest only');
const stability = profile === 'stability';
const segments = segmentCount(process.env.BENCH_SEGMENTS, profile, seconds);
if (stability && targets.some(t => t !== 'emulatorjs-worker' && t !== 'emulatorjs-webgpu'))
  throw Error('Stability measurements require a direct EmulatorJS target');
if (guest && (!holdA || process.env.BENCH_SECONDS))
  throw Error('Guest replay requires BENCH_HOLD_A=1 and a fixed field count. Unset BENCH_SECONDS.');
const syncBudgetUs = process.env.BENCH_SYNC_US === undefined ? 0 : parseSyncBudget(process.env.BENCH_SYNC_US);
if (syncBudgetUs && (!pictures || control !== undefined || recovery))
  throw Error('Use BENCH_SYNC_US with a direct picture trace, regular timer and no other control');
const regions = regionMode(process.env.BENCH_REGIONS, {variant, control, traceGuest, sampleCpu, pictures, recovery});
const directRegions = variant?.build === 'direct-regions';
const inSession = directRegions || workerRegions;
const display = process.env.BENCH_DISPLAY === '1';
const scheduling = process.env.BENCH_SCHEDULER === '1';
if (process.env.BENCH_SCHEDULER !== undefined && (!scheduling || display ||
    !(variant?.returns || variant?.unmatched ? regions === 'diagnostic' :
      regions === 'on' && ['region-fe','region-msr','region-xer','region-rfi','region-continue','region-gpr'].includes(variantName))))
  throw Error('Use BENCH_SCHEDULER=1 with FE, MSR, XER, RFI or continuation timing or return diagnostics without display sampling');
const continuity = scheduling && regions === 'on' && ['region-rfi','region-continue','region-gpr'].includes(variantName);
const preViUs = preViBudget(process.env.BENCH_PRE_VI_US, {variant, scheduling});
const refill = process.env.BENCH_REFILL;
if (refill !== undefined && (!workerRegions || !continuity || !['normal','low'].includes(refill)))
  throw Error('Use BENCH_REFILL=normal|low only with the paired worker timing probes');
const refillTrace = process.env.BENCH_REFILL_TRACE;
if (refillTrace !== undefined && (refillTrace !== '1' || !refill))
  throw Error('Use BENCH_REFILL_TRACE=1 only with an explicit worker refill policy');
const lateProfile = process.env.BENCH_LATE_PROFILE;
if (lateProfile !== undefined && (lateProfile !== '1' || !refillTrace))
  throw Error('Use BENCH_LATE_PROFILE=1 only for separate refill diagnostics');
const service = serviceMode(process.env.BENCH_SERVICE, {variant, refill, refillTrace, lateProfile});
const gprPlan = variant?.gpr || process.env.BENCH_GPR_PLAN === '1';
const rust = process.env.BENCH_RUST_REGIONS;
const rustPass = process.env.BENCH_RUST_PASS;
const chainStub = rustPass === 'chainStub';
if (chainStub && (sampleCpu || !['control','timing','hits'].includes(rust)))
  throw Error('Expected isolated chain stub replay');
const selecting = ['selection', 'sourceSelection'].includes(rustPass);
const pairedBody = ['pairedBody', 'pairedSplit', 'pairedBridge', 'pairedMerged'].includes(rustPass);
const fallbackStudy = process.env.BENCH_FALLBACK_STUDY === '1';
if (fallbackStudy && (!pairedBody || !['timing','control','hits'].includes(rust) || sampleCpu))
  throw Error('Fallback study requires an isolated replay');
const outline = process.env.BENCH_FP_OUTLINE;
if (outline !== undefined && (!fallbackStudy || rustPass !== 'pairedSplit' ||
    !['timing','hits'].includes(outline) || (rust !== 'control' && rust !== outline)))
  throw Error('Invalid FP outline study');
const wordReturn = rustPass === 'wordReturn';
const pairedCall = pairedCallPasses.includes(rustPass);
const callStudy = pairedCall || callPasses.includes(rustPass);
const callChain = process.env.BENCH_CALL_CHAIN;
const parentExits = process.env.BENCH_PARENT_EXITS;
if (parentExits !== undefined && (parentExits !== '1' || rustPass !== 'parentInline' || rust !== 'hits'))
  throw Error('Parent exit probes require a separate parentInline hits run');
if (callChain !== undefined && (sampleCpu || !validCallChain(rustPass,rust,callChain)))
  throw Error('Invalid call and chain combination');
if (callStudy !== (process.env.BENCH_CALL_RECIPE !== undefined) ||
    (callStudy && ((sampleCpu && rust !== 'machine') || !gprPlan || fallbackStudy ||
      (rustPass === 'callJoint' && rust !== 'machine') ||
      (['callOriginal','callSolo','callThrough',...branchPasses].includes(rustPass) && rust !== 'control'))))
  throw Error('Invalid guarded call study');
const registerTransfer = ['registerSave','registerRestore'].includes(rustPass);
const rustBlocks = registerTransfer || chainStub || callStudy || selecting || pairedBody || wordReturn ||
  ['blocks', 'blockBatch', 'blockSource', 'blockPaths'].includes(rustPass);
const counters = ['paired','multi','transfer'].includes(rust);
if (counters && (sampleCpu || rustPass !== undefined)) throw Error('Counters require a separate run');
const machine = (counters || rust === 'machine') && await import('./rust-regions/machine-sample.mjs');
if (Boolean(machine) !== (process.env.BENCH_MACHINE_DIR !== undefined))
  throw Error('Expected private output only for the machine profile');
const coverage = rust === 'coverage' || rust === 'source' || rust === 'machine';
const directProfile = rust === 'machine' && (pairedBody || wordReturn || callStudy);
if (coverage && (!sampleCpu || (rustPass !== undefined && !directProfile)))
  throw Error('Expected a separate CPU sampling run with a supported compiler');
if (rustPass !== undefined && (!rust || !rustBlocks && !candidates.includes(rustPass) &&
    !(censusPasses.includes(rustPass) && rust === 'hits')))
  throw Error('Select a Rust pass only in a Rust region comparison');
const rustModes = directProfile ? ['machine'] : selecting ? ['hits','control'] :
  rustBlocks ? ['timing','hits','control'] :
    ['timing','hits','coverage','source','machine','paired','multi','transfer'];
if (rust !== undefined && (!rustModes.includes(rust) || !gprPlan || variantName !== 'region-continue'))
  throw Error('Use Rust timing or hits with the matched continuation worker and plan verification');
if (gprPlan && (!workerRegions || !variant.continuation || refill !== 'normal' || refillTrace || service ||
    (sampleCpu && !coverage)))
  throw Error('Use the GPR worker with normal refill, scheduler evidence and no additional diagnostics');
if (sampleCpu && workerRegions && (refill !== 'normal' || refillTrace || service))
  throw Error('Sample the continuation worker only with BENCH_SCHEDULER=1 BENCH_REFILL=normal and no refill diagnostics');
const placement = process.env.BENCH_PLACEMENT;
const placementProfile = process.env.BENCH_PLACEMENT_PROFILE;
const auditPlacement = process.env.BENCH_PLACEMENT_AUDIT === '1';
const placementBatch = process.env.BENCH_PLACEMENT_BATCH;
const dual = dualSelection(process.env);
const gather = dual ? 'timing' : process.env.BENCH_GATHER_STORE;
const gatherProbe = gather === 'probe' || gather === 'hits';
const dispatch = dual?.mode ?? process.env.BENCH_DISPATCH_EXIT;
const training = process.env.BENCH_DISPATCH_TRAINING;
const dispatchProbe = dispatch === 'train' || dispatch === 'verify';
const registerRun = process.env.BENCH_REGISTER_RUN;
const registerProbe = runProbe(registerRun);
const placementProbe = process.env.BENCH_PLACEMENT_PROBE;
const loadGroup = process.env.BENCH_LOAD_GROUP;
const privateReturn = process.env.BENCH_PRIVATE_RETURN;
const cumulativeLoad = process.env.BENCH_CUMULATIVE_LOAD;
const vectors = endianSelection(process.env);
const endian = vectors?.id;
const scalarRun = scalarSelection(process.env);
const scalar = scalarRun?.id;
const ownerStudy = registerRun || placementProbe || privateReturn || loadGroup || cumulativeLoad || endian || scalar;
const returnStudy = placementProbe === 'returns' || privateReturn !== undefined;
const publicPair = dual?.pair ?? process.env.BENCH_PUBLIC_PAIR;
if (cumulativeLoad !== undefined && (!Object.hasOwn(cumulativeLoadArms,cumulativeLoad) ||
    [placementProbe,loadGroup,privateReturn,registerRun,publicPair,process.env.BENCH_PLACEMENT_AUDIT,
      process.env.BENCH_FALLBACK_STUDY].some(v => v !== undefined)))
  throw Error('Expected one cumulative load arm');
const joint = cumulativeLoadArms[cumulativeLoad];
const loadProbe = placementProbe === 'loads' || joint?.load === 'probe';
const pairProbe = publicPair === 'hits' || joint?.pair === 'hits' || vectors?.probe === true || scalarRun?.probe === true;
const visitStudy = scalar === 'H' ? 'scalarStudy' : endian === 'H' ? 'endianStudy' : undefined;
if (publicPair !== undefined && (!['control','timing','hits'].includes(publicPair) ||
    placementBatch !== '1' || !['control','timing'].includes(gather) ||
    (!dual && (dispatch !== undefined || training !== undefined)) ||
    registerRun !== undefined || placementProbe !== undefined ||
    fallbackStudy || outline || callChain !== undefined))
  throw Error('Expected public pair with weighted batch and fixed gather mode');
if (placementProbe !== undefined && (!['loads','returns'].includes(placementProbe) || registerRun !== undefined))
  throw Error('Expected one isolated placement probe');
if (registerRun !== undefined && !registerModes.includes(registerRun))
  throw Error('Unexpected register run mode');
if (privateReturn !== undefined && (!Object.values(returnArms).includes(privateReturn) ||
    publicPair !== undefined || placementProbe !== undefined || registerRun !== undefined))
  throw Error('Expected one unmarked private return arm');
if (loadGroup !== undefined && (!Object.values(loadArms).includes(loadGroup) || privateReturn !== undefined ||
    publicPair !== undefined || placementProbe !== undefined || registerRun !== undefined))
  throw Error('Expected one unmarked load group arm');
if (ownerStudy && (placement !== 'weighted' ||
    placementBatch !== (privateReturn === 'cpp' ? undefined : '1') || auditPlacement || sampleCpu ||
    rust !== undefined || rustPass !== undefined || gather !== undefined || dispatch !== undefined ||
    training !== undefined || fallbackStudy || outline || callChain !== undefined))
  throw Error('Expected isolated owner study on the cumulative worker');
if ((dispatch !== undefined || training !== undefined) &&
    (!placementBatch || !['control','timing'].includes(gather) ||
      !['train','verify','timing','control'].includes(dispatch) ||
      Boolean(training) !== (dispatch !== 'train') || (dispatchProbe && gather !== (dual ? 'timing' : 'control'))))
  throw Error('Expected isolated dispatch study on the cumulative worker');
if (gather !== undefined && (placement !== 'weighted' || auditPlacement || sampleCpu ||
    rust !== undefined || rustPass !== undefined || (gatherProbe ? !placementBatch :
      !['timing','control'].includes(gather))))
  throw Error('Expected isolated gather study with fixed weighted placement');
if (placementBatch !== undefined && (placementBatch !== '1' || !placement))
  throw Error('Batch placement requires an isolated placement replay');
if (auditPlacement && !placement) throw Error('Missing placement for audit');
// The two machine diagnostics bind to the preparation audit but must
// run to completion on the analyzer link. Never score either one.
const profilePlacement = placement && (rust === 'machine' || rust === 'transfer');
const placedCall = placement && callStudy;
if (pairedCall && (!placementBatch || placement !== 'weighted'))
  throw Error('Paired calls require weighted batch placement');
if (registerTransfer && (placement !== 'weighted' || auditPlacement || sampleCpu))
  throw Error('Register transfer requires weighted placement');
const explainPlacement = auditPlacement || Boolean(profilePlacement) || gatherProbe || dispatchProbe || registerProbe ||
  Boolean(placementProbe) || pairProbe || ((placedCall || registerTransfer) && rust === 'hits');
const invalidStudy = placedCall ?
  placement !== 'weighted' || auditPlacement || callChain !== undefined || sampleCpu ||
    !pairedCall && !['parentTriple','parentInline','leafJoint','leafInline'].includes(rustPass) :
  (!registerTransfer && rustPass !== undefined) || (profilePlacement ? auditPlacement || sampleCpu !== (rust === 'machine') :
    (!registerTransfer && rust !== undefined) || sampleCpu);
if ((placement !== undefined || placementProfile !== undefined) &&
    (!['control','weighted'].includes(placement) || !placementProfile || !gprPlan ||
      variantName !== 'region-continue' || !continuity || invalidStudy ||
      process.env.BENCH_V8_TIERS !== undefined))
  throw Error('Expected isolated placement replay with a frozen profile');
const tierProbe = process.env.BENCH_V8_TIERS;
if (tierProbe !== undefined && (tierProbe !== '1' || !sampleCpu || !workerRegions || !scheduling ||
    variantName !== 'region-continue' || gprPlan || rust !== undefined || !process.connected ||
    targets.length !== 1 || targets[0] !== 'emulatorjs-worker'))
  throw Error('V8 tiers require the isolated continuation worker profiler');
const tiers = tierProbe && await import('./rust-regions/gameplay-tiers.mjs');
const archive = rustBlocks || machine || gather || ownerStudy ? {...variant, folder:'region-analysis/'} :
  service ? {...variant, folder:'region-service/'} : variant;
const queue = queueMode(process.env.BENCH_QUEUE, display);
const split = process.env.BENCH_SPLIT;
const audioStart = process.env.BENCH_AUDIO_START;
if (variant?.mixer) {
  if (regions === 'diagnostic' ? split !== undefined || audioStart !== undefined :
      regions !== 'on' || split !== 'on' || !['measured','reserve'].includes(audioStart))
    throw Error('Use region-audio with direct diagnostics or split=on and measured|reserve');
} else if (audioStart !== undefined && (!split || !['observe','serviced'].includes(audioStart)))
  throw Error('Use BENCH_AUDIO_START=observe|serviced with BENCH_SPLIT=off|on');
if (split !== undefined && (queue !== 'bounded' || (!variant?.mixer && variantName !== 'region-fe') || regions !== 'on'))
  throw Error('Use BENCH_SPLIT only with bounded direct FE timing replays');
if (process.env.BENCH_DISPLAY !== undefined && (!display || !directRegions || regions === 'diagnostic'))
  throw Error('Use BENCH_DISPLAY=1 only with direct region timing replays');
const joinPolicy = process.env.BENCH_JOIN_POLICY;
if (joinPolicy !== undefined && (!variant?.joined || !pictures || control !== 'sync-idle' ||
    recovery || sampleCpu))
  throw Error('Use BENCH_JOIN_POLICY only with a matched join replay');
if (variant?.diagnostic && (!pictures || control !== 'sync-idle' || recovery || sampleCpu))
  throw Error('Use the census only with a direct sync-idle picture trace without sampling');
const directTargets = ['emulatorjs-webgpu', 'emulatorjs-worker'];
const controls = new Map([['inline-jit', ['webgpu']]]);
for (const key of gpuBudgets.keys()) controls.set(key, directTargets);
if (guest) {
  controls.set('unlimited', ['webgpu']);
  controls.set('sync-idle', workerRegions ? ['emulatorjs-worker'] : ['webgpu', 'direct']);
  for (const key of [...guestControls.keys(), ...dispatchVariants.keys(), 'replay-4'])
    controls.set(key, ['emulatorjs-worker']);
}
if (control !== undefined && (!profile || targets.some(t => !controls.get(control)?.includes(t))))
  throw Error('Invalid BENCH_CONTROL for this profile and target. See BENCHMARK.md.');
if (profile !== undefined && (!['on', 'no-capture', 'guest', 'stability'].includes(profile) ||
    targets.some(target => !['webgpu', 'emulatorjs-webgpu', 'emulatorjs-worker', 'direct'].includes(target))))
  throw Error('BENCH_PROFILE requires on, no-capture, guest or stability and direct WebGPU targets only');
const renderers = new Map([
  ['emulatorjs', 'software'],
  ['emulatorjs-webgpu', 'webgpu'],
  ['emulatorjs-worker', 'webgpu-worker'],
  ['emulatorjs-readback', 'webgpu-readback']
]);
if (targets.some(target => !renderers.has(target) && !['webgpu', 'software', 'direct'].includes(target))) {
  throw Error('Expected emulatorjs, emulatorjs-worker, emulatorjs-webgpu, emulatorjs-readback, webgpu, direct or software');
}
if (statSync(state).size <= 28 || statSync(state).size > 64 * 1024 * 1024 - 28)
  throw Error('Invalid checkpoint size');

async function startStandalone({renderer, holdA}) {
  const {openGameCube} = await import('/player/index.js');
  const game = await openGameCube(document.querySelector('#view'), document.querySelector('#disc').files[0],
    {renderer, onError: error => { window.sceneError = error.message; }});
  await game.setMuted(false);
  window.scene = {
    gameId:game.gameId,
    canvas:document.querySelector('#view iframe').contentDocument.querySelector('#screen'),
    restore:bytes => game.importState(bytes),
    ticks:() => game.metrics().ticks,
    regions:() => game.metrics().regions,
    stick(x) {
      const buttons = holdA ? ['A'] : [];
      if (x) buttons.push(x > 0 ? 'STICK_RIGHT' : 'STICK_LEFT');
      game.setPad(0, {buttons});
    },
    audioRunning:() => game.metrics().audioRunning,
    audioUnderruns:() => game.metrics().audioUnderruns,
    close:() => game.close()
  };
}

async function startRetroArch({holdA, stability, profileBeforeLoad}) {
  const e = window.EJS_emulator;
  if (!e?.started || e.getCore() !== 'dolphin') throw Error('EmulatorJS failed to boot');
  const {Module:c, gameManager:m} = e;
  const {identifyDisc} = await import('/disc.js');
  const gameId = await identifyDisc(document.querySelector('footer input[type=file]').files[0]);
  let expectedStick = 0;
  window.scene = {
    gameId, canvas:e.canvas,
    async restore(bytes) {
      // The sampler returns the stick to neutral but leaves A held. Every
      // warmup needs the same neutral controls, even in a reused player.
      if (holdA && stability) m.simulateInput(0, 8, 0);
      // Libretro accepts a bare core state. Prefix the exact StateHeader from
      // libretro/core.cpp. Dolphin still validates the original save payload.
      const data = new Uint8Array(28 + bytes.byteLength);
      data.set(new TextEncoder().encode('aff2fd53-1'));
      data.set(new Uint8Array(bytes, 0, 6), 16);
      new DataView(data.buffer).setUint32(24, bytes.byteLength, true);
      data.set(new Uint8Array(bytes), 28);
      const generation = c._GetLastLoadedCheckpointGeneration();
      // Reading generation has already drained the worker. Arm the native
      // counters here so profiling cannot block the first post-load tick.
      if (profileBeforeLoad) {
        if (!c._DolphinWeb_Profile(1)) throw Error('Cannot arm worker profile');
        window.scene.armedProfile = c;
      }
      m.loadState(data);
      const deadline = performance.now() + 15000;
      while (generation === c._GetLastLoadedCheckpointGeneration()) {
        if (performance.now() >= deadline) throw Error('RetroArch did not apply the checkpoint');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    },
    ticks() {
      if (!c._DolphinWeb_SyncField()) throw Error('Guest failed to finish field');
      return (c._GetCoreTicksHigh() >>> 0) * 2**32 + (c._GetCoreTicksLow() >>> 0);
    },
    stick(x) {
      if (!stability && expectedStick) {
        if (!c._DolphinWeb_SyncField()) throw Error('Guest failed to finish field');
        const stats = c.UTF8ToString(c._GetVideoStats());
        if (holdA && !(parseInt(stats.match(/ buttons:([0-9a-f]+)/)?.[1], 16) & 0x0100))
          throw Error('Dolphin did not observe the held A button');
        const actual = Number(stats.match(/ stick:(\d+),/)?.[1]);
        if (actual !== 128 + expectedStick * 101) throw Error('Dolphin did not observe the requested stick movement');
      }
      if (holdA) m.simulateInput(0, 8, 1);
      m.simulateInput(0, 16, x > 0 ? 32767 : 0);
      m.simulateInput(0, 17, x < 0 ? 32767 : 0);
      expectedStick = x;
    },
    audioRunning:() => !e.muted && c.AL.currentCtx?.audioCtx?.state === 'running',
    close() {
      if (holdA) m.simulateInput(0, 8, 0);
      c.pauseMainLoop();
    }
  };
}

// Only the loopback Playwright context can substitute the instrumented
// engine. Never serve it through the direct demo.
function directAssets() {
  checkStagedTimer(undefined, directRegions);
  const {js, wasm, symbolMap} = browserEngine(true, variantName);
  const symbols = sampleCpu && parseGuestSymbols(symbolMap.toString());
  const headers = {'Cross-Origin-Embedder-Policy':'require-corp', 'Cache-Control':'no-store'};
  const setup = 'globalThis.dolphinGuestTrace=' + traceGuest + ';globalThis.dolphinRecovery=' + recovery +
    ';globalThis.dolphinRegionDiagnostic=' + (regions === 'diagnostic') +
    ';globalThis.dolphinPictures=' + pictures + ';globalThis.dolphinSyncBudgetUs=' + syncBudgetUs +
    (variant?.unmatched ? ';globalThis.dolphinPreViUs=' + preViUs : '') +
    ';globalThis.dolphinJoinPolicy=' + joinPolicyCode(joinPolicy) + ';\n';
  const body = Buffer.concat([Buffer.from(setup), js]);
  const script = {body, headers, contentType:'text/javascript'};
  const assets = new Map([
    [directEntry, script],
    ['/player/engine.wasm', {body:wasm, headers, contentType:'application/wasm'}]
  ]);
  function instrument(path, transform) {
    const source = readFileSync('libretro-build/host-regions/' + path, 'utf8');
    assets.set('/player/' + path, {headers, contentType:'text/javascript', body:transform(source)});
  }
  if (queue) instrument('devices/replay.js', source => {
    const replay = traceQueue(source, queue, split);
    return split ? traceValidation(replay) : replay;
  });
  if (continuity) instrument('devices/audio.js', observeContinuityController);
  if (audioStart) {
    instrument('devices/audio.js', observeController);
    instrument('runtime.js', source => {
      const mixer = traceMixer(source, audioStart);
      if (!variant.mixer) return mixer;
      const timed = traceStalls(mixer);
      return audioStart === 'reserve' ? traceReserve(timed) : timed;
    });
  }
  if (directRegions && regions === 'off')
    assets.set('/player/region-build.js', {headers, contentType:'text/javascript',
      body:'export const beginRegions = null;'});
  if (control === 'sync-idle') {
    // Pass the fork's existing module option before CoreInit. Keep both
    // the generated glue and the ordinary runtime unchanged. The probe
    // reads the active config back at the end of replay.
    assets.set('/player/probe.js', script);
    assets.set(directEntry, {headers, contentType:'text/javascript', body:
      "import create from './probe.js'; export default options => create({...options, dolphinSyncOnSkipIdle:true});"});
  }
  return {symbols, assets};
}

// Sample outside the timing window on both sides of restore and replay.
function readRegionCompiler() {
  const core = window.EJS_emulator.Module;
  const ptr = core._malloc(8) >>> 0;
  if (!ptr) throw Error('Missing compiler identity');
  try {
    core._DolphinWeb_AotKeyParts(ptr);
    const [version, mask] = new Uint32Array(core.HEAPU8.buffer, ptr, 2);
    return {version, mask, layout:core._DolphinWeb_AotLayoutHash() >>> 0};
  } finally {
    core._free(ptr);
  }
}

// Sample the two channels together so they span the same gameplay window.
function pairSnapshot(study) {
  const pairs = window.publicPairStudy.snapshot();
  return {pairs,...(study && {visits:window[study].snapshot()})};
}

async function trial(target, url, browser) {
  const linked = renderers.has(target);
  const ctx = await browser.newContext({serviceWorkers:'block', viewport:{width:1024, height:800}});
  const errors = [];
  const {assets, symbols} = target === 'direct' ? directAssets() :
    guest ? guestAssets({linked, trace:traceGuest, sampleCpu, variant:archive, regions}) : {};
  if (chainStub || callChain || gather || ownerStudy) {
    checkChainArchive(assets.get('/data/cores/dolphin-thread-wasm.data')?.body);
  }
  if (control === 'replay-4') installReplayBudget(assets);
  const result = Promise.withResolvers();
  let optionalCacheAbsent = false;
  await ctx.route('**/*', route => {
    const request = route.request();
    if (request.url().startsWith(url) && ['GET','HEAD'].includes(request.method())) {
      const asset = guest && assets.get(new URL(request.url()).pathname);
      return asset ? route.fulfill(asset) : route.continue();
    }
    errors.push('Unexpected external request');
    return route.abort();
  });
  // Give both arms an identical cold preparation, then open a fresh player
  // on the same origin so that the warm trial sees the cached modules.
  let cold;
  if (regions && !inSession) {
    const seed = await ctx.newPage();
    seed.on('pageerror', error => errors.push(error.message));
    await seed.addInitScript(observeStandalone, control);
    await seed.addInitScript(setRegionPolicy, true);
    await seed.goto(url);
    await seed.evaluate(() => {
      const input = document.createElement('input');
      input.type = 'file';
      input.id = 'disc';
      document.body.appendChild(input);
    });
    await seed.locator('#disc').setInputFiles(disc);
    await seed.evaluate(startStandalone, {renderer:'webgpu', holdA});
    cold = await waitForRegions(seed, true);
    await seed.evaluate(() => window.scene.close());
    await seed.close();
    if (errors.length) throw Error(errors[0]);
  }
  const page = await ctx.newPage();
  if (regions && !inSession) await page.addInitScript(setRegionPolicy, regions !== 'off');
  if (linked && traceGuest) await page.addInitScript(enabled => {
    window.dolphinGuestTrace = true;
    window.dolphinPictures = enabled;
  }, pictures);
  if (guest && guestControls.has(control))
    await page.addInitScript(value => { window.dolphinGuestControl = value; }, guestControls.get(control));
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    // The standalone worker probes for a prewarmed JIT cache. The pinned
    // source ships without it and explicitly treats this one 404 as a miss.
    if (!linked && response.status() === 404 && response.url() === url + 'player/cores/dolphin/prebuilt-jit-cache.bin') {
      optionalCacheAbsent = true;
      return;
    }
    if (response.status() >= 400) errors.push('HTTP ' + response.status() + ' ' + new URL(response.url()).pathname);
  });
  page.on('console', msg => {
    if (guest && msg.text().startsWith('[guest-profile]')) result.resolve(msg.text().slice(15));
    if (process.env.VERBOSE && !msg.text().startsWith('[s27-')) console.log(msg.text().slice(0,220));
    if (/Dolphin Libretro:|block not installed|Aborted\(|Failed to start game/.test(msg.text())) errors.push(msg.text());
  });
  if (linked) {
    await page.addInitScript(() => { window.EJS_dolphinDiagnostics = true; });
    await page.addInitScript(observeDiscWrite, workerRegions);
  }
  else if (profile) await page.addInitScript(observeStandalone, display ? {control, display, split} : control);
  if (stability || workerRegions) await page.addInitScript(observeAudioSchedule);
  await page.goto(url);
  await page.evaluate(() => {
    document.querySelector('#view').style.cssText = 'width:640px;height:480px';
    for (const name of ['disc', 'state']) {
      const input = document.createElement('input');
      input.type = 'file';
      input.hidden = true;
      input.id = name;
      document.body.appendChild(input);
    }
  });
  const cdp = await ctx.newCDPSession(page);
  const launch = performance.now();
  if (linked) {
    await page.selectOption('#renderer', renderers.get(target));
    await page.locator('footer input[type=file]').setInputFiles(disc);
    await page.waitForFunction(() => /^(Running|Startup failed)/.test(document.querySelector('output').textContent));
    await page.evaluate(startRetroArch, {holdA, stability,
      profileBeforeLoad:workerRegions && continuity && !lateProfile});
  } else {
    await page.locator('#disc').setInputFiles(disc);
    await page.evaluate(startStandalone, {renderer:target === 'direct' ? 'webgpu' : target, holdA});
  }
  const bootMs = Math.round(performance.now() - launch);
  if (errors.length) throw Error(errors[0]);
  const {backingStorageSize} = await cdp.send('Runtime.getHeapUsage');
  const write = await page.evaluate(() => window.discWrite);
  if (linked && write?.bytes !== statSync(disc).size) throw Error('Disc write not observed');
  let prepared;
  if (gprPlan) await page.evaluate(observePlan);
  if (placement) await page.evaluate(preparePlacement,{
    explain:explainPlacement,batch:placementBatch === '1',apply:placement === 'weighted',
    data:readFileSync(placementProfile,'utf8'),run:registerRun,probe:placementProbe,pair:publicPair,
    returns:privateReturn,loads:loadGroup,cumulativeLoad,endian,scalar
  });
  if (callStudy) {
    const bytes = readFileSync(process.env.BENCH_CALL_RECIPE);
    const recipe = createHash('sha256').update(bytes).digest('hex');
    const {owners,edges} = JSON.parse(bytes);
    await page.evaluate(value => { window.callRecipe = value; }, {recipe,owners,edges});
  }
  if (workerRegions) await page.evaluate(prepareWorkerRegions);
  if (inSession && regions !== 'off') {
    await page.waitForFunction(() => window.scene.regions()?.state &&
      window.scene.regions().state !== 'preparing', undefined, {timeout:180000});
    prepared = await page.evaluate(() => window.scene.regions());
    if (prepared.state !== 'ready') {
      // Report the first rejected boundary even if the optimizer handled
      // the exception as a recoverable per-module translation failure.
      if (pairedCall) await page.evaluate(() => window.rustBlocks?.report());
      throw Error('In-session region preparation ' + prepared.state);
    }
    if (gprPlan) {
      prepared.planDigest = await page.evaluate(n => window.readRegionPlan(n), prepared.modules);
      prepared.regionCompiler = await page.evaluate(readRegionCompiler);
    }
    if (placement) {
      prepared.placement = await page.evaluate(audit => window.placementStudy.report({audit}),explainPlacement);
      if (auditPlacement) {
        await page.evaluate(() => window.scene.close());
        if (errors.length) throw Error('Placement audit failed');
        return {browser:browser.version(),prepared};
      }
    }
    if (chainStub || callChain) {
      prepared.chainStub = await page.evaluate(() => window.chainStudy.report());
    }
    if (gather || joint || vectors || scalarRun) prepared.gather = await page.evaluate(() => window.gatherStudy.report());
    if (publicPair || joint || vectors || scalarRun) prepared.publicPair = await page.evaluate(async () => ({
      ...await window.publicPairStudy.report(),setupMs:window.pairSetupMs
    }));
    if (vectors) prepared.endian = await page.evaluate(() => window.endianStudy.report());
    if (scalarRun) prepared.scalar = await page.evaluate(() => window.scalarStudy.report());
    if (dispatch) prepared.dispatchExit = await page.evaluate(() => window.dispatchStudy.report());
    if (placementProbe === 'loads') prepared.loadGroup = await page.evaluate(() => window.loadGroupStudy.report());
    if (loadGroup || joint) {
      Object.assign(prepared,await page.evaluate(async () => ({
        loadGroup:await window.loadGroupStudy.report(),loadSetupMs:window.loadSetupMs
      })));
      if (!Number.isFinite(prepared.loadSetupMs) || prepared.loadSetupMs < 0 ||
          prepared.loadGroup.mode !== (joint?.load ?? loadGroup) ||
          (loadProbe ? !(prepared.loadGroup.markers > 0) : prepared.loadGroup.markers !== 0))
        throw Error('Invalid load group preparation');
    }
    if (returnStudy) Object.assign(prepared,await page.evaluate(() => ({
      privateReturn:window.privateReturnStudy.report(),returnSetupMs:window.returnSetupMs
    })));
    if (registerRun) Object.assign(prepared,await page.evaluate(async () => ({
      registerRun:await window.registerRunStudy.report(),registerSetupMs:window.registerSetupMs
    })));
    if (rustBlocks && !chainStub) {
      const {inputs, stats, paths, study, call, insertion} = await page.evaluate(() => window.rustBlocks.report());
      if (callStudy) prepared.call = call;
      if (registerTransfer && insertion) prepared.insertion = insertion;
      if (fallbackStudy) prepared.study = {...study, ...await page.evaluate(() => window.fallbackTotals)};
      if (outline) {
        prepared.outline = await page.evaluate(() => window.outlined.report());
        if (outline === 'hits' && rust === 'control') prepared.rust = prepared.outline;
      }
      prepared.blockInputs = inputs;
      if (paths) prepared.blockSelection = paths;
      if (stats) prepared.rust = stats;
    } else if (rust && !coverage && !chainStub) prepared.rust = await page.evaluate(() => window.rustReport());
    if (rust === 'source') prepared.rustSource = await page.evaluate(() => window.rustSourceReport());
  }
  const warm = regions && regions !== 'off' && !inSession ? await waitForRegions(page, false) : undefined;
  if (!warm) await page.waitForTimeout(3000);
  // The FIFO reads this atomic setting on every idle loop, including after restore.
  if (gpuBudgets.has(control)) await page.evaluate(setGpuBudget, gpuBudgets.get(control));
  await page.locator('#state').setInputFiles(state);
  const metrics = await measureSegments(segments, async () => {
    const sample = await measureSegment(target, page, browser, cdp, result, symbols);
    if (errors.length) throw Error(errors[0]);
    return sample;
  });
  if (gprPlan) {
    const before = prepared.regionCompiler;
    const after = await page.evaluate(readRegionCompiler);
    if (before.version !== after.version || before.mask !== after.mask || before.layout !== after.layout)
      throw Error('Region compiler changed across restore or replay');
  }
  if (fallbackStudy || (placement && !explainPlacement && process.platform === 'linux')) {
    const {rendererMemory} = await import('./rust-regions/fallback-metrics.mjs');
    metrics.memory = await rendererMemory(browser);
  }
  if (rust === 'multi' || rust === 'transfer') await machine.saveMulti(page, prepared.rust.bodies);
  else if (rust === 'paired') await machine.savePaired(page);
  else if (machine) await machine.saveBodies(page, metrics.guest.thread, prepared);
  const failure = await page.evaluate(async () => {
    await window.scene.close();
    return window.sceneError;
  });
  if (failure || errors.length) throw Error(failure || errors[0]);
  return {
    target, browser:browser.version(), bootMs, holdA, ...(control && {control}),
    ...(variantName && {variant:variantName}),
    ...(regions && {preparation:{mode:regions, cold, warm, prepared}}),
    ...(!linked && target !== 'direct' && {optionalCacheAbsent}),
    ...(linked && {discShared:write.shared, discWriteMs:Math.round(write.ms*100)/100,
      startupBackingMiB:Math.round(backingStorageSize/1048576)}),
    ...metrics
  };
}

async function measureSegment(target, page, browser, cdp, result, symbols) {
  const linked = renderers.has(target);
  const browserHost = target === 'direct';
  const gpuMode = browserHost || (linked && renderers.get(target) !== 'software');
  const stopSampling = symbols && await beginGuestCpu(browser, cdp, symbols, target);
  // Fetch names only after sampling stops. Only the eligibility masks and
  // their aggregate weights can appear in the replay report.
  const finishCpu = tiers ? async marks => tiers.tierSample(await stopSampling(), page, marks) : coverage ? async () => {
    const profile = await stopSampling();
    if (machine) return machine.sample(profile, page);
    const {coverageMap} = await import('./rust-regions/weights.mjs');
    profile.coverage = coverageMap(await page.evaluate(() => window.rustCoverage()), profile.profile.nodes);
    return profile;
  } : stopSampling;
  const trace = traceGuest && await beginGuestTrace(browser);
  const screen = display && await traceDisplay(page, trace);
  if (refill) await page.evaluate(observeRefill, refill);
  if (refillTrace) await page.evaluate(observeRefillTrace);
  if (service) await page.evaluate(selectService, service);
  // Reconcile the existing field and OpenAL traces after capture. No
  // additional per-field or audio-thread work during the comparison.
  const parentAudio = callStudy && ['parentInline','parentTriple','parentFrame'].includes(rustPass);
  const gaps = (fallbackStudy || parentAudio || scalarRun || dual) &&
    (await import('./rust-regions/gap-context.mjs')).gapContext;
  const output = continuity && await traceAudio(page, trace, browserHost, gaps);
  const finishTrace = screen?.finish ?? output?.finish ?? trace;
  const readAudio = () => page.evaluate(() => {
    const player = document.querySelector('#view iframe').contentWindow;
    return {...player.audioStartup(), mixer:player.mixerStartup};
  });
  const audioEpoch = audioStart && (await readAudio()).epoch;
  if (tiers) await tiers.beforeRestore();
  await page.evaluate(async () => {
    const bytes = await document.querySelector('#state').files[0].arrayBuffer();
    if (new TextDecoder().decode(new Uint8Array(bytes, 0, 6)) !== window.scene.gameId)
      throw Error('Checkpoint is for another game');
    window.beginAudioWindow?.();
    await window.scene.restore(bytes);
  });
  if (!guest) await page.waitForTimeout(5000);
  if (browserHost) await page.waitForFunction(() =>
    document.querySelector('#view iframe').contentWindow.directStats?.epoch > 0);
  const gpuStats = () => page.evaluate(() => window.EJS_emulator?.Module.presentation.stats ??
    document.querySelector('#view iframe').contentWindow.directStats);
  const before = gpuMode && await gpuStats();
  const replay = control === 'replay-4' && await beginReplayBudget(page);
  if (profile) await page.evaluate(installProfile, profile);
  const finish = profile && await beginBrowserProfile(browser, cdp);
  if (workerRegions) await page.evaluate(observeWorkerOutput);
  const fpBefore = outline === 'hits' && await page.evaluate(() => window.outlined.sample());
  const hits = (rust === 'hits' || counters) && await page.evaluate(() => window.rustHits());
  const gatherBefore = gatherProbe && await page.evaluate(() => window.gatherStudy.stableSnapshot());
  const dispatchBefore = dispatchProbe && await page.evaluate(() => window.dispatchStudy.stableSnapshot());
  const runBefore = registerProbe && await page.evaluate(() => window.registerRunStudy.snapshot());
  const loadBefore = loadProbe && await page.evaluate(() => window.loadGroupStudy.snapshot());
  const returnBefore = placementProbe === 'returns' && await page.evaluate(() => window.privateReturnStudy.snapshot());
  const pairBefore = pairProbe && await page.evaluate(pairSnapshot,visitStudy);
  const exitSample = callChain === 'hits' && await page.evaluate(() => window.chainStudy.snapshot());
  const capture = scheduler => measureGuest(page, result.promise, guestControls.get(control),
    {linked:linked || browserHost, finishTrace, finishCpu, variant, pacing:control, joinPolicy, regions,
      expectedRecovery:browserHost ? recovery : undefined, pictures, syncBudgetUs, preViUs, scheduler});
  const metrics = scheduling ? await withGuestScheduler(browser, capture) : guest ? await capture() :
    await page.evaluate(measureCanvas, {seconds, clockHz:486000000, captureVideo:profile !== 'no-capture'});
  if (profile) metrics.profile.browser = await finish();
  if (output) metrics.profile.continuity = output.summary();
  if (refill) {
    const {refill:result, gameplay} = metrics.profile.continuity;
    checkRefillTrace(result, gameplay, Boolean(refillTrace));
    if (service) {
      result.service = await page.evaluate(readService);
      checkService(result.service, service);
    }
  }
  if (workerRegions) {
    if (placementProbe === 'returns') {
      const after = await page.evaluate(() => window.privateReturnStudy.snapshot());
      metrics.rustReturns = returnDifference(returnBefore,after);
      metrics.rustHits = metrics.rustReturns[0];
      metrics.speedPercent = null;
    }
    if (loadProbe) {
      const after = await page.evaluate(() => window.loadGroupStudy.snapshot());
      metrics.rustLoads = loadDifference(loadBefore,after);
      metrics.rustHits = metrics.rustLoads[0]+metrics.rustLoads[6];
      metrics.speedPercent = null;
    }
    if (registerProbe) {
      const after = await page.evaluate(() => window.registerRunStudy.snapshot());
      metrics.rustRuns = registerDifference(runBefore,after);
      metrics.rustHits = metrics.rustRuns.reduce((n,v) => n+v,0);
      metrics.speedPercent = null;
    }
    if (pairProbe) {
      const after = await page.evaluate(pairSnapshot,visitStudy);
      metrics.rustPairCalls = publicPairDifference(pairBefore.pairs,after.pairs);
      if (endian === 'H') metrics.rustEndian = endianDifference(pairBefore.visits,after.visits);
      if (scalar === 'H') metrics.rustScalar = publicPairDifference(pairBefore.visits,after.visits);
      metrics.rustHits = scalarRun ? scalarHits(scalar,metrics.rustPairCalls,metrics.rustScalar) :
        vectors ? endianHits(endian,metrics.rustPairCalls,metrics.rustEndian) :
        joint ? cumulativeHits(metrics.rustLoads,metrics.rustPairCalls) :
        metrics.rustPairCalls.reduce((n,v) => n+v,0);
      metrics.speedPercent = null;
    }
    if (gatherProbe) {
      metrics.rustGather = gatherDifference(gatherBefore,await page.evaluate(() => window.gatherStudy.stableSnapshot()));
      metrics.rustHits = gatherNames.reduce((n,k) => n+metrics.rustGather[k].calls,0);
      metrics.speedPercent = null;
    }
    if (dispatchProbe) {
      const after = await page.evaluate(() => window.dispatchStudy.stableSnapshot());
      metrics.rustDispatch = dispatchDifference(dispatchBefore,after);
      metrics.rustHits = dual ? dualHits(metrics.rustPairCalls,metrics.rustDispatch) :
        metrics.rustDispatch.reduce((n,row) => n+row[1],0);
      metrics.speedPercent = null;
    }
    if (outline === 'hits') {
      const {fpDifference} = await import('./rust-regions/fp-pass.js');
      const [after, roster] = await page.evaluate(() => [window.outlined.sample(),window.outlined.selected()]);
      metrics.outlineCounts = fpDifference(fpBefore,after,roster);
      if (rust === 'control') metrics.rustHits = metrics.outlineCounts.entries;
      metrics.speedPercent = null;
    }
    if (rust === 'hits' || counters) {
      const after = await page.evaluate(() => window.rustHits());
      if (callChain === 'hits') {
        const {chainDifference} = await import('./rust-regions/chain-exit.js');
        metrics.rustChain = chainDifference(exitSample, await page.evaluate(() => window.chainStudy.snapshot()));
      }
      if (chainStub) {
        const {chainDifference} = await import('./rust-regions/chain-exit.js');
        metrics.rustChain = chainDifference(hits, after);
        metrics.rustHits = metrics.rustChain.hit;
      } else if (censusPasses.includes(rustPass) || rustPass === 'blockSource') {
        metrics.rustCensus = difference(hits, after, rustPass === 'blockSource' ? 'sourceSelection' : rustPass);
        metrics.rustHits = metrics.rustCensus.activations;
      } else if (callStudy) {
        if (![hits,after].every(a => Array.isArray(a) && a.length === (pairedCall || parentExits ? 7 : 4) &&
            a.every((n,i) => Number.isSafeInteger(n) && n >= 0 && n >= hits[i])))
          throw Error('Invalid call counter snapshot');
        const delta = after.map((v,i) => v - hits[i]);
        if (pairedCall) {
          const [hot,cold,interpreted,fallback,inlineHot,inlineCold,refused] = delta;
          metrics.rustPairs = {hot,cold,interpreted,fallback,inlineHot,inlineCold,refused};
          metrics.rustHits = delta.reduce((n,v) => n+v,0);
        } else if (rustPass === 'leafInline') {
          const [hot,nested,exhausted,flat] = delta;
          metrics.rustLeaf = {hot,nested,exhausted,flat};
          metrics.rustHits = hot;
        } else {
          const [hot,second,continuation,fallback] = delta;
          metrics.rustCall = {hot,second,continuation,fallback};
          metrics.rustHits = hot + fallback;
          if (parentExits) {
            const [budget,mismatch,direct] = delta.slice(4);
            metrics.rustParentExits = {budget,mismatch,direct};
          }
        }
      } else if (registerTransfer) {
        if (![hits,after].every(a => Array.isArray(a) && a.length === 2 &&
            a.every((n,i) => Number.isSafeInteger(n) && n >= 0 && n >= hits[i])))
          throw Error('Invalid register transfer counter snapshot');
        const [hot,fallback] = after.map((v,i) => v - hits[i]);
        metrics[rustPass === 'registerRestore' ? 'rustRestore' : 'rustSave'] = {hot,fallback};
        metrics.rustHits = hot + fallback;
      } else if (wordReturn) {
        const {wordDifference} = await import('./rust-regions/word-counts.mjs');
        metrics.rustWord = wordDifference(hits, after);
        metrics.rustHits = metrics.rustWord.first + metrics.rustWord.second;
      } else if (pairedBody) {
        const {pairedDifference} = await import('./rust-regions/paired-counts.mjs');
        if (fallbackStudy) {
          const {exitCounts} = await import('./rust-regions/fallback-metrics.mjs');
          metrics.privateExits = exitCounts(hits, after);
        }
        metrics.rustPaired = fallbackStudy ? pairedDifference(hits.slice(0,8), after.slice(0,8)) :
          pairedDifference(hits, after);
        metrics.rustHits = metrics.rustPaired.hot + metrics.rustPaired.cold;
      } else if (rustPass === 'blockPaths') {
        metrics.rustInlined = after.inline - hits.inline;
        metrics.rustHits = after.entries - hits.entries + metrics.rustInlined;
      } else if (isPipeline(rustPass)) {
        metrics.rustStages = stageDifference(hits, after);
        metrics.rustHits = Object.values(metrics.rustStages).reduce((sum, n) => sum + n, 0);
      } else {
        metrics.rustHits = after - hits;
      }
      metrics.speedPercent = null;
    }
    metrics.profile.presentation = summarizePresentation(metrics.profile.presentation);
    metrics.profile.audio = summarizeAudio(metrics.profile.audio);
  }
  if (audioStart) metrics.profile.startup = startupReport(audioEpoch, await readAudio(), audioStart);
  if (stability) Object.assign(metrics, summarizeStability(metrics.audio, metrics.presentation, seconds));
  if (profile && linked) {
    const {calls, workerCalls} = metrics.profile.run;
    if (workerCalls !== (target === 'emulatorjs-worker' ? calls : 0))
      throw Error('RetroArch ran on the wrong thread');
  }
  if (gpuMode) {
    if (browserHost) {
      const {from, to} = metrics.profile;
      await page.waitForFunction(end => document.querySelector('#view iframe').contentWindow.swaps.at(-1)?.at > end, to);
      const frames = await page.evaluate(() => document.querySelector('#view iframe').contentWindow.swaps);
      metrics.profile.presentation = summarizePresentation({from, to, frames});
      if (screen) metrics.profile.display = screen.summarize(frames, before.dropped, queue);
      if (split) metrics.profile.display.validationScopes = await page.evaluate(validateReplayWorker);
      delete metrics.profile.from;
      delete metrics.profile.to;
    }
    const after = await gpuStats();
    if (!before?.active || !after?.active || !before.epoch || before.epoch !== after.epoch)
      throw Error('WebGPU replay unavailable');
    const direct = browserHost || target === 'emulatorjs-webgpu' || target === 'emulatorjs-worker';
    if (before.direct !== direct || after.direct !== direct) throw Error('Wrong presentation path');
    const gpu = {direct};
    if (replay) gpu.replay = await replay();
    if (segments > 1) gpu.epoch = before.epoch;
    if (stability || browserHost || workerRegions) {
      for (const key of ['dropped', 'byTimer', 'byLate', 'byNoBeginFrame']) {
        gpu[key] = after[key] - before[key];
        if (!Number.isSafeInteger(gpu[key]) || gpu[key] < 0) throw Error('Invalid presentation counter ' + key);
      }
    }
    for (const key of ['draws', 'presents', 'frames', 'readbacks', 'missPipe', 'missBg', 'skipDraw'])
      gpu[key] = after[key] - before[key];
    if (!(gpu.draws > 0 && gpu.presents > 0 && gpu.frames > 0)) throw Error('No WebGPU progress');
    if (direct ? after.readbacks !== 0 : !(gpu.readbacks > 0)) throw Error('Unexpected framebuffer transfers');
    if (gpu.missPipe !== 0 || gpu.missBg !== 0 || gpu.skipDraw !== 0)
      throw Error('Incomplete WebGPU replay ' + JSON.stringify(gpu));
    if (workerRegions && gprPlan) gpu.adapterDigest = await replayAdapter(page);
    metrics.gpu = gpu;
  }
  return metrics;
}

async function run(target) {
  // Chromium fetches AudioWorklet modules outside the Playwright route.
  const observe = continuity ? observeContinuityWorklet : audioStart && observeWorklet;
  const transform = observe && ((route, body) => route === '/player/devices/audio-worklet-processor.js'
    ? observe(body.toString()) : body);
  const mode = placementProbe ? 'placementProbe' : privateReturn ? 'placementReturn' : registerRun ? 'placementRun' :
    loadGroup ? 'placementLoad' : joint ? 'placementCumulativeLoad' : vectors?.lanes ? 'placementLanes' :
    vectors?.bias ? 'placementBias' : vectors ? 'placementEndian' : scalarRun ? 'placementScalar' :
    gather ? 'placementGather' : registerTransfer || pairedCall ? 'placementDirect' : placedCall ? 'placementCall' :
    profilePlacement ? (rust === 'machine' ? 'placementMachine' : 'placementTransfer') :
    placement ? 'placement' : tiers ? 'tiers' : rust;
  const exit = dispatch && {mode:dispatch,...(dual && {arm:dual.id,selection:dual.selection}),recipe:training ?
    (await import('./rust-regions/dispatch-evidence.mjs')).selectDispatch(
      JSON.parse(readFileSync(training)).result.rustDispatch,Boolean(dual)) : []};
  const pass = ownerStudy || (gather ? {batch:!!placementBatch,mode:gather,exit,pair:publicPair} : placedCall || registerTransfer ?
    {batch:!!placementBatch,mode:rust,pass:rustPass} : placementBatch ? 'batch' : rustPass);
  const server = await (workerRegions ? serveWorkerRegions(variant.gpr, mode, pass, gprPlan) : renderers.has(target) ? serveEmulatorJS() :
    serve(0, {direct:target === 'direct', regions:directRegions, transform}));
  let browser, timer;
  try {
    const options = chromiumOptions();
    browser = await chromium.launch(tiers ? tiers.tierOptions(options) : options);
    await requireHardware(browser, !['emulatorjs', 'software'].includes(target));
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(target + ' benchmark timed out')),
        (regions ? 540 : guest ? 150 : (seconds + 20) * segments + 68) * 1000);
    });
    return await Promise.race([trial(target, server.url, browser), deadline]);
  } finally {
    clearTimeout(timer);
    await browser?.close();
    server.close();
  }
}

let reference;
for (const target of targets) {
  const metrics = await run(target);
  console.log(JSON.stringify(metrics));
  if (guest && reference) compareGuest(reference, metrics.guest);
  reference ??= metrics.guest;
}
