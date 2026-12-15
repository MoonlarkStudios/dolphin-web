// Playwright exposes a CDP session for the page but not for its pthreads.
// Route profiler commands on a dedicated browser session. Only attach to
// the linked player's local pthreads in this fresh benchmark context.
function workerCommands(cdp) {
  const pending = new Map();
  let sequence = 0;
  cdp.on('Target.detachedFromTarget', ({sessionId}) => {
    for (const request of pending.values()) {
      if (request.sessionId === sessionId) request.reject(Error('Guest CPU worker detached'));
    }
  });
  cdp.on('Target.receivedMessageFromTarget', ({sessionId, message}) => {
    const {id, result, error} = JSON.parse(message);
    const request = pending.get(id);
    if (!request || request.sessionId !== sessionId) return;
    pending.delete(id);
    if (error) request.reject(Error(error.message));
    else request.resolve(result);
  });
  return async (sessionId, method, params = {}) => {
    const id = ++sequence;
    const request = Promise.withResolvers();
    pending.set(id, {sessionId, ...request});
    const message = JSON.stringify({id, method, params});
    const send = cdp.send('Target.sendMessageToTarget', {sessionId, message});
    try {
      return (await Promise.all([send, request.promise]))[1];
    } finally {
      pending.delete(id);
    }
  };
}

export async function beginGuestCpu(browser, pageSession, symbols) {
  const {targetInfo:page} = await pageSession.send('Target.getTargetInfo');
  const cdp = await browser.newBrowserCDPSession();
  const send = workerCommands(cdp);
  try {
    const {targetInfos} = await cdp.send('Target.getTargets');
    const workers = targetInfos.filter(t => t.type === 'worker' && t.title === 'em-pthread' &&
      t.browserContextId === page.browserContextId && t.url.startsWith('blob:' + new URL(page.url).origin + '/'));
    // All pthreads have the same name. Identify the guest from a short
    // pre-restore profile, then release all other workers before warmup.
    const loop = [...symbols].find(([, name]) => name === 'CachedInterpreter::Run()')[0];
    const matches = await Promise.all(workers.map(async ({targetId}) => {
      const {sessionId} = await cdp.send('Target.attachToTarget', {targetId});
      await send(sessionId, 'Profiler.enable');
      await send(sessionId, 'Profiler.setSamplingInterval', {interval:1000});
      await send(sessionId, 'Profiler.start');
      await new Promise(resolve => setTimeout(resolve, 400));
      const {profile} = await send(sessionId, 'Profiler.stop');
      if (profile.nodes.some(n => n.callFrame.functionName === 'wasm-function[' + loop + ']'))
        return sessionId;
      await cdp.send('Target.detachFromTarget', {sessionId});
    }));
    const selected = matches.filter(Boolean);
    if (selected.length !== 1) throw Error('Expected one active guest CPU worker');
    const [sessionId] = selected;
    await send(sessionId, 'Profiler.start');
    return async () => {
      try {
        const {profile} = await send(sessionId, 'Profiler.stop');
        await cdp.send('Target.detachFromTarget', {sessionId});
        return {symbols, profile};
      } finally {
        await cdp.detach();
      }
    };
  } catch (error) {
    await cdp.detach();
    throw error;
  }
}
