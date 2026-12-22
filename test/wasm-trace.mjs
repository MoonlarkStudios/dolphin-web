// SPDX-License-Identifier: GPL-2.0-or-later
// A browser-wide trace for one isolated diagnostic. Only the caller's
// collector sees event contents. Never include CDP errors in reports.
const batchEvent = 'Tracing.dataCollected';
const completionEvent = 'Tracing.tracingComplete';

async function bounded(operation,stage) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation).catch(() => { throw Error('Wasm trace failed at '+stage); }),
      new Promise((_,reject) => {
        timer = setTimeout(() => reject(Error('Wasm trace timeout at '+stage)),10000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function startWasmTrace(browser,collect) {
  if (typeof collect !== 'function') throw Error('Missing Wasm trace collector');
  const opening = Promise.resolve().then(() => browser.newBrowserCDPSession());
  let session;
  try {
    session = await bounded(() => opening,'session');
  } catch (error) {
    // A session can arrive after a timeout.
    opening.then(cdp => cdp.detach()).catch(() => {});
    throw error;
  }

  let closing, ending = false, complete = false, lost = false, invalid = false;
  const flushed = Promise.withResolvers();
  let pending = Promise.resolve();
  function batch(event) {
    if (complete || !Array.isArray(event?.value)) {
      invalid = true;
      return;
    }
    // Preserve order for async collectors. An exception in a CDP event
    // callback must not escape into Playwright or interrupt trace cleanup.
    pending = pending.then(() => {
      if (!invalid) return collect({value:event.value});
    }).catch(() => { invalid = true; });
  }
  function done(event) {
    if (!ending || complete || !event ||
        (event.dataLossOccurred !== undefined && typeof event.dataLossOccurred !== 'boolean'))
      invalid = true;
    lost ||= event?.dataLossOccurred === true;
    complete = true;
    flushed.resolve();
  }
  async function release() {
    session.off(batchEvent,batch);
    session.off(completionEvent,done);
    await bounded(() => session.detach(),'detach');
  }

  try {
    const result = await bounded(() => session.send('Tracing.getCategories'),'category query');
    if (!Array.isArray(result?.categories) || !result.categories.includes('v8.wasm'))
      throw Error('Missing Chromium Wasm trace category');
    session.on(batchEvent,batch);
    session.on(completionEvent,done);
    await bounded(() => session.send('Tracing.start',{
      categories:'-*,v8.wasm,blink.user_timing',transferMode:'ReportEvents'
    }),'start');
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }

  async function close() {
    ending = true;
    try {
      await bounded(async () => {
        if (!complete) await session.send('Tracing.end');
        await flushed.promise;
        await pending;
      },'flush');
      if (lost) throw Error('Lost Wasm trace events');
      if (invalid) throw Error('Invalid Wasm trace or collector failure');
    } finally {
      await release();
    }
  }

  return {
    async finish() {
      if (closing) throw Error('Wasm trace already closed');
      closing = close();
      await closing;
    },
    async stop() {
      closing ??= close();
      await closing.catch(() => {});
    }
  };
}
