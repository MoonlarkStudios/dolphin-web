// SPDX-License-Identifier: GPL-2.0-or-later
// Use a dedicated local ROMD source session and an isolated browser profile.
// All launches, state changes and shutdowns go through the normal portal UI.
import {readFile, readdir, realpath} from 'node:fs/promises';
import {join} from 'node:path';

// Playwright diagnostics can include form values, grant URLs and private paths.
// Report only static stage names, including for read and navigation failures.
function sessionStages(timings) {
  return async (name, run) => {
    const start = timings && performance.now();
    let outcome = 'passed';
    try { return await run(); }
    catch (error) {
      outcome = error?.name === 'TimeoutError' ? 'timeout' : 'failed';
      throw Error('ROMD qualification failed at ' + name);
    } finally {
      timings?.push({stage:name,ms:Math.round(performance.now()-start),outcome});
    }
  };
}
const prerequisite = sessionStages();

function requireMatch(condition) {
  if (!condition) throw Error('Unexpected ROMD fixture or session');
}

async function source(root, ...parts) {
  const path = join(root,...parts);
  requireMatch(await realpath(path) === path);
  return readFile(path,'utf8');
}

// Only the development consumer constant from the trusted checkout, never
// administrator credentials. Do not execute Python or load its environment.
async function demoPassword(root) {
  const text = await source(root,'scripts','dev','demo.py');
  const constants = [...text.matchAll(/^PASSWORD = (['"])([^'"\\\r\n]+)\1$/gm)];
  requireMatch(constants.length === 1);
  return constants[0][2];
}

async function fixture({root, fingerprint, titleId, demoRoot},system) {
  root = await realpath(root);
  const json = async (...parts) => JSON.parse(await source(root,...parts));
  const session = await json('.data','dev','session.json');
  requireMatch(session.mode === 'source' && session.state === 'ready' && session.checkout === root);
  const {consumer_web:origin, consumer_api:api, player} = session.urls;
  const urls = [origin,api,player];
  requireMatch(new Set(urls).size === urls.length && urls.every(url =>
    /^http:\/\/localhost:\d+$/.test(url) && new URL(url).origin === url && +new URL(url).port >= 1024));

  // A separate local demo has its own verification receipts. Do not
  // guess a title, combine manifests or change the trusted host checkout.
  if (demoRoot !== undefined)
    requireMatch(typeof titleId === 'string' && /^[A-Za-z0-9_-]+$/.test(titleId) &&
      typeof demoRoot === 'string' && await realpath(demoRoot) === demoRoot);
  const receipts = demoRoot ?? join(root,'.demo');
  const candidates = [];
  for (const dir of await readdir(join(receipts,'state'),{withFileTypes:true})) {
    const key = dir.name;
    if (!dir.isDirectory() || !/^[a-f0-9]{64}$/.test(key) || (fingerprint && key !== fingerprint)) continue;
    const read = async file => JSON.parse(await source(receipts,'state',key,file));
    const manifest = await read('manifest.json');
    if (!manifest.entries.some(e => e.system === system && e.present && !e.bios)) continue;
    const state = await read('state.json');
    if (state.status !== 'ready') continue;
    const {consumerTitleIds:ids,expectedConsumerTitleIds:expected} = await read('verification.json');
    requireMatch(state.fingerprint === key && manifest.fingerprint === key &&
      state.consumerEmail === 'demo-'+key.slice(0,12)+'@localhost' &&
      typeof state.instanceId === 'string' && state.instanceId &&
      Array.isArray(ids) && ids.length && ids.length === state.ownedTitles &&
      ids.length === new Set(ids).size && Array.isArray(expected) && ids.length === expected.length &&
      ids.every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id) && expected.includes(id)));
    if (titleId && !ids.includes(titleId)) continue;
    candidates.push({root,origin,player,email:state.consumerEmail,instance:state.instanceId,
      titles:titleId ? [titleId] : ids});
  }
  requireMatch(candidates.length === 1);
  return candidates[0];
}

const button = (scope,name) => scope.getByRole('button',{name,exact:true});
const at = (url, origin, path) => url.origin === origin && url.pathname === path;

// Both saves must start with an empty slot. Returning to the first title
// must recover its own slot after the second title has used the same number.
export function switchPlan(first,second) {
  requireMatch([first,second].every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id)) &&
    first !== second);
  return [{titleId:first,action:'save'},{titleId:second,action:'save'},{titleId:first,action:'resume'}];
}

async function signIn(page, demo, password, timeout) {
  const {origin,root,email,instance} = demo;
  const identity = await page.request.get(origin+'/api/server/identity',{maxRedirects:0,timeout});
  requireMatch(identity.status() === 200 && (await identity.json()).instanceId === instance);
  const account = button(page,'Account');
  const login = button(page,'Sign in');
  const form = page.locator('form[method="post"][action="/connect/login"]');
  // A new tab in the same profile may already have a session or complete
  // the standard OIDC redirect without an additional sign-in prompt.
  let profile;
  const observe = response => {
    if (response.status() === 200 && at(new URL(response.url()),origin,'/api/me')) profile = response;
  };
  page.on('response',observe);
  try {
    await page.goto(origin+'/login',{waitUntil:'domcontentloaded',timeout});
    await account.or(login).waitFor({timeout});
    if (!await account.isVisible()) {
      requireMatch(at(new URL(page.url()),origin,'/login'));
      await login.click({timeout});
      await account.or(form).waitFor({timeout});
      if (await form.isVisible()) {
        requireMatch(at(new URL(page.url()),origin,'/connect/login'));
        const value = password ?? await demoPassword(root);
        requireMatch(typeof value === 'string' && value.length > 0);
        await form.getByLabel('Email or username').fill(email,{timeout});
        await form.getByLabel('Password',{exact:true}).fill(value,{timeout});
        await button(form,'Sign in').click({timeout});
      }
    }
    await account.waitFor({timeout});
    const user = await profile.json();
    requireMatch(new URL(page.url()).origin === origin && user.email === email &&
      user.roles?.length === 1 && user.roles[0] === 'User');
  } finally {
    page.off('response',observe);
  }
}

async function selectTitle(page, {origin,titles}, timeout, system) {
  for (const id of titles) {
    const path = '/titles/'+id;
    const [response] = await Promise.all([
      page.waitForResponse(r => at(new URL(r.url()),origin,'/api'+path),{timeout}),
      page.goto(origin+path,{waitUntil:'domcontentloaded',timeout})
    ]);
    requireMatch(response.status() === 200 && at(new URL(page.url()),origin,path));
    const title = await response.json();
    requireMatch(title.id === id);
    if (title.system.key === system) return path;
  }
  throw Error('No verified title for the requested system');
}

// Error text can contain file names and grants. Recognize known portal
// messages only and never include any part of the original text in logs.
export function launchAlertStage(message) {
  if (message.includes('ROMD cannot deliver this disc.'))
    return 'disc delivery unavailable';
  if (message.includes('This release needs a complete, supported single-disc launch target.'))
    return 'incomplete disc launch manifest';
  if (message.includes('Choose one complete disc image or a single CUE with its BIN tracks.'))
    return 'disc layout';
  if (message.includes('Preparing your game timed out. Check your connection and try again.'))
    return 'playback metadata timeout';
  return 'portal launch alert';
}

// Inspect the portal only after a timeout. The live announcement can still
// describe a previous stage, so use the current loading placeholder instead.
// Neither its text nor the iframe's title or URL leaves the page.
async function handoffStage(page) {
  let deadline;
  try {
    const stage = await Promise.race([
      page.evaluate((doc = document) => {
        const launch = doc.querySelector('[data-testid="player-launch"]');
        if (!launch || launch.querySelector('[role="alert"]')) return;
        const frame = launch.querySelector('iframe');
        if (frame) return frame.hasAttribute('data-ready') ? undefined : 'iframe not ready';
        const label = launch.querySelector('.romd-loading-placeholder .romd-card-title')?.textContent;
        if (label === 'Connecting to your player…') return 'connecting';
        if (label === 'Preparing your game…') return 'preparing';
        if (label === 'Checking your game…' ||
            /^(?:Downloading and checking|Checking) disc \(\d+(?:\.\d)? [KMGTPE]?B\)(?: · file \d+ of \d+)?…$/.test(label))
          return 'verifying';
      }),
      new Promise(resolve => { deadline = setTimeout(resolve,250); })
    ]);
    if (['connecting','preparing','verifying','iframe not ready'].includes(stage)) return stage;
  } catch {
    // A retired page must not replace the original timeout.
  } finally { clearTimeout(deadline); }
  return 'unknown';
}

async function startPlayer(page, {origin, player}, path, recover, timeout, stage,
    {beforeStart,beforePlayability,beforeHandoff}) {
  const check = button(page,'Check playability');
  const play = recover ? button(page,'Resume') : page.getByRole('link',{name:/^(Play Now|Start normally)$/});
  if (beforePlayability) await stage('interrupted discovery retry',() => beforePlayability(check,play));
  else await stage('playability',async () => {
    await check.or(play).waitFor({timeout});
    if (await check.isVisible()) await check.click({timeout});
  });
  await stage('play or resume click',() => play.click({timeout}));
  await stage('play route',() => page.waitForURL(url => url.origin === origin &&
    url.pathname.startsWith(path+'/releases/') && url.pathname.endsWith('/play'),{timeout}));
  if (beforeHandoff) await stage('interrupted manifest retry',beforeHandoff);
  const iframe = page.locator('[data-testid="player-stage"] iframe[data-ready="true"]');
  const alert = page.locator('[data-testid="player-launch"] [role="alert"]').first();
  let refusal, timedOut;
  try {
    await stage('verified media handoff',async () => {
      try { await iframe.or(alert).first().waitFor({timeout}); }
      catch (error) {
        timedOut = error?.name === 'TimeoutError';
        throw error;
      }
      if (await alert.isVisible()) {
        refusal = launchAlertStage(await alert.innerText({timeout}));
        throw Error('Media unavailable');
      }
    });
  } catch (error) {
    if (refusal) throw Error('ROMD qualification failed at ' + refusal);
    if (timedOut) throw Error('ROMD qualification failed at verified media handoff timeout - ' +
      await handoffStage(page));
    throw error;
  }
  const frame = await stage('player origin',async () => {
    const target = await (await iframe.elementHandle({timeout})).contentFrame();
    requireMatch(target && new URL(target.url()).origin === player);
    if (beforeStart) await beforeStart(target);
    return target;
  });
  await stage('player start button',() => button(frame,recover ? 'Resume game' : 'Start game').click({timeout}));
  await stage('frame playing',() => frame.locator('body[data-playing="true"]').waitFor({timeout}));
  await stage('portal playing',() =>
    page.locator('[data-testid="player-launch"][data-playing="true"]').waitFor({timeout}));
  return frame;
}

async function launch(page,demo,path,recover,timeout,stage,options) {
  const {diagnostics = true,startup = false} = options;
  const frame = await startPlayer(page,demo,path,recover,timeout,stage,options);
  // Only a cold diagnostic can observe a player before its first picture.
  // Checkpoint, resume and timing callers still require guest output.
  if (startup) {
    requireMatch(!recover && diagnostics && await frame.evaluate(() => window.crossOriginIsolated));
    return frame;
  }
  await stage('first guest output',() => frame.waitForFunction(({resume,diagnostics}) => {
    const core = window.EJS_emulator?.Module;
    const stats = core?.presentation?.stats;
    if (!window.crossOriginIsolated || !stats?.direct || !stats.active ||
        (resume && (!stats.epoch || stats.epoch !== stats.appliedEpoch))) return false;
    // Direct presentation only posts a per-picture message when asked.
    // Without diagnostics, a fenced XFB count proves guest output only.
    return diagnostics ? stats.frames > 0 :
      window.EJS_emulator.started && core._DolphinWeb_SyncField() && (core._GetFrame() >>> 0) > 0;
  },{resume:recover,diagnostics},{timeout,polling:100}));
  return frame;
}

// Runs inside the player frame. ROMD resumes automatically after a menu
// load, so sample pause and listener gain on the acknowledgement itself.
export function watchRestore(view = window) {
  const emulator = view.EJS_emulator;
  const {stats,resetEvents} = emulator.Module.presentation;
  if (!emulator.paused || !stats.active || stats.epoch !== stats.appliedEpoch)
    throw Error('Restore requires an idle paused player');
  const target = stats.epoch+1;
  const armed = view.performance.now();
  let result;
  function observe() {
    if (!stats.active || stats.epoch !== target || stats.appliedEpoch !== target) return;
    result = {epoch:stats.epoch,appliedEpoch:stats.appliedEpoch,pausedAtAck:emulator.paused,
      armedToAckMs:Math.round(view.performance.now()-armed),
      silentAtAck:emulator.Module.AL?.currentCtx?.gain?.gain?.value === 0};
  }
  resetEvents.addEventListener('change',observe);
  return () => {
    resetEvents.removeEventListener('change',observe);
    if (stats.active && stats.epoch === target && stats.appliedEpoch === target) return result;
  };
}

async function titlePage(page,options,timeout,system = 'gc') {
  const demo = await prerequisite('fixture validation',() => fixture(options,system));
  const login = async target => prerequisite('local consumer sign-in',() => signIn(target,demo,options.password,timeout));
  await login(page);
  const path = await prerequisite(system === 'gc' ? 'GameCube selection' : 'NES selection',
    () => selectTitle(page,demo,timeout,system));
  return {demo,login,path};
}

// A separate disposable NES fixture exercises the ordinary CDN path. Never
// bypass Dolphin output checks for a GameCube launch or transfer a save.
export async function checkNes(page,options,entry) {
  const timeout = options.timeoutMs ?? 120_000;
  let dolphin = false, loaded = false;
  const request = event => {
    if (new URL(event.url()).pathname.startsWith('/dolphin/')) dolphin = true;
  };
  const response = event => {
    const url = new URL(event.url());
    if (url.origin === 'https://cdn.emulatorjs.org' && /\/cores\/fceumm[^/]*\.data$/.test(url.pathname) &&
        event.ok()) loaded = true;
  };
  page.on('request',request);
  page.on('response',response);
  try {
    const {demo,path} = await titlePage(page,options,timeout,'nes');
    const frame = await startPlayer(page,demo,path,false,timeout,prerequisite,{});
    await prerequisite('NES player isolation',() =>
      requireMatch(frame.url() === entry && loaded && !dolphin));
  } finally {
    page.off('request',request);
    page.off('response',response);
  }
}

export async function checkUnavailable(page,options,reason) {
  const timeout = options.timeoutMs ?? 120_000;
  const refuseWebGL = reason === 'webgl-unavailable';
  if (refuseWebGL) {
    // Keep the constructor and WebGPU adapter available. Only context
    // allocation fails, as it can under graphics resource pressure.
    await page.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function(type,...args) {
        return type === 'webgl2' ? null : original.call(this,type,...args);
      };
    });
  }
  await titlePage(page,options,timeout);
  await prerequisite('unsupported browser feedback',async () => {
    if (refuseWebGL || (reason === 'unavailable' && await page.evaluate(() => Boolean(navigator.gpu)))) {
      const available = await page.evaluate(async () => Boolean(await navigator.gpu.requestAdapter()));
      requireMatch(available === refuseWebGL);
      await page.getByRole('link',{name:'Play Now',exact:true}).click({timeout});
      const message = refuseWebGL ? /GameCube requires a working WebGL 2 context/ :
        /GameCube requires a working WebGPU adapter/;
      await page.getByText(message).waitFor({timeout});
      return;
    }
    await page.getByText('GameCube requires the Dolphin core and an isolated browser with WebGPU and WebAssembly JSPI.',
      {exact:true}).first().waitFor({timeout});
    requireMatch(!await page.getByRole('link',{name:/^(Play Now|Start normally)$/}).count() &&
      !await button(page,'Resume').count());
  });
}

// Own no process or browser. The caller supplies a fresh dedicated context
// and can reuse it for a second tab, or reopen the same disk profile.
export async function openRomd(page, options) {
  const {timeoutMs:timeout = 120_000, recover = false} = options;
  const stage = sessionStages(options.timings);
  const {demo,login,path} = await titlePage(page,options,timeout);
  if (options.beforeLaunch) await stage('game cache clear',options.beforeLaunch);
  let frame = await launch(page,demo,path,recover,timeout,stage,options);
  const menu = () => page.getByRole('dialog',{name:'Paused',exact:true});
  const paused = value => frame.waitForFunction(expected =>
    window.EJS_emulator?.paused === expected,value,{timeout});
  async function pause() {
    await stage('pause request',async () => {
      if (!await menu().isVisible()) await page.keyboard.press('Escape');
    });
    await stage('pause menu',() => menu().waitFor({timeout}));
    await stage('player paused',() => paused(true));
    await stage('pause menu back',async () => {
      const back = button(menu(),'Back to pause menu');
      if (await back.isVisible()) await back.click({timeout});
    });
  }
  async function saves(slot) {
    await stage('slot selection',() => requireMatch(['1','2','3','4'].includes(slot)));
    await pause();
    return stage('paused slot menu',async () => {
      await menu().locator('[data-item="saves"]').click({timeout});
      return menu().locator('[data-row="'+slot+'"]');
    });
  }
  return {
    get frame() { return frame; },
    pause,
    resume:() => stage('resume',async () => {
      await menu().locator('[data-item="resume"]').click({timeout});
      await paused(false);
    }),
    save:async (slot = '1') => {
      const row = await saves(slot);
      const before = await stage('empty slot selection',async () => {
        requireMatch(await row.getAttribute('aria-expanded',{timeout}) === null);
        return frame.evaluate(() =>
          window.EJS_emulator.Module.dolphinRegions?.()?.state === 'preparing');
      });
      await stage('empty slot save',async () => {
        await row.click({timeout});
        const message = text => menu().getByText(text+' Slot '+slot+'.',{exact:true});
        const ok = message('Saved to');
        await ok.or(message("Couldn't save to")).waitFor({timeout});
        requireMatch(await ok.isVisible());
      });
      return stage('saved slot refresh',async () => {
        // The acknowledgement and the updated slot list can arrive on
        // different renders. Require both before leaving the pause menu.
        await menu().locator('[data-row="'+slot+'"][aria-expanded]').waitFor({timeout});
        const after = await frame.evaluate(() =>
          window.EJS_emulator.Module.dolphinRegions?.()?.state === 'preparing');
        return {preparingBefore:before,preparingAfter:after};
      });
    },
    async restore(slot = '1') {
      const row = await saves(slot);
      await stage('paused slot availability',async () => {
        requireMatch(await row.getAttribute('aria-expanded',{timeout}) === 'false');
      });
      await stage('paused slot actions',() => row.click({timeout}));
      const watcher = await stage('paused restore observer',() => frame.evaluateHandle(watchRestore));
      let result, failure;
      try {
        await stage('paused slot load',() =>
          button(menu().locator('[data-actions="'+slot+'"]'),'Load').click({timeout}));
        await stage('slot resume',() => paused(false));
      } catch (error) { failure = error; }
      // A retired iframe also destroys the observer. Keep the original
      // failure and still dispose the handle on every path.
      try { result = await stage('restore observer result',() => watcher.evaluate(finish => finish())); }
      catch (error) { failure ??= error; }
      try { await stage('restore observer disposal',() => watcher.dispose()); }
      catch (error) { failure ??= error; }
      if (failure) throw failure;
      await stage('slot acknowledgement',() => requireMatch(result));
      await stage('pause at acknowledgement',() => requireMatch(result.pausedAtAck));
      await stage('silence at acknowledgement',() => requireMatch(result.silentAtAck));
      return result;
    },
    async quit({save = true} = {}) {
      await pause();
      await stage('quit click',() => menu().locator('[data-item="quit"]').click({timeout}));
      await stage('quit confirmation',async () => {
        const dialog = page.getByRole('dialog',{name:'Leave this game?',exact:true});
        await button(dialog,save ? 'Save & quit' : 'Leave without saving').click({timeout});
      });
      await stage('quit navigation',() => page.waitForURL(url => at(url,demo.origin,path),{timeout}));
      await stage('quit frame detachment',() => requireMatch(frame.isDetached()));
      frame = null;
    },
    recover:(nextPage = page) => stage('checkpoint recovery',async () => {
      requireMatch(!frame && nextPage.context() === page.context());
      if (nextPage !== page) {
        await login(nextPage);
        await nextPage.goto(demo.origin+path,{waitUntil:'domcontentloaded',timeout});
        page = nextPage;
      }
      frame = await launch(page,demo,path,true,timeout,stage,{...options,startup:false});
      return frame;
    })
  };
}
