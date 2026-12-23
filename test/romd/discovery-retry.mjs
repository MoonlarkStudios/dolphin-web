// SPDX-License-Identifier: GPL-2.0-or-later
// Interrupt only title-page discovery. Earlier visits can also fetch
// player-config.json. Never serialize a media URL or a granted manifest.
export async function interruptDiscovery(page,origin) {
  const config = origin+'/player-config.json';
  const timeout = 30000;
  let blocked = false, retrying = false, retried, duplicate = false, premature = false;
  const watch = request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/delivery/content/') ||
        /^\/api\/releases\/[^/]+\/manifest$/.test(path)) premature = true;
  };
  const intercept = route => {
    // The hidden save preview needs its own independent player config.
    const request = route.request();
    if (request.method() !== 'GET' || request.frame() !== page.mainFrame() ||
        !/^\/titles\/[^/]+$/.test(new URL(page.url()).pathname)) return route.continue();
    if (retrying) {
      if (retried) duplicate = true;
      else retried = request;
      return route.continue();
    }
    blocked = true;
    return route.abort();
  };
  page.on('request',watch);
  await page.route(config,intercept);
  return async (check,resume) => {
    const doc = await page.evaluateHandle(() => document);
    try {
      await check.waitFor({timeout});
      if (!blocked || premature) throw Error('Missing discovery interruption');
      retrying = true;
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === config && r.request() === retried,{timeout}),
        check.click({timeout})
      ]);
      if (!retried || !response.ok()) throw Error('Missing same-page discovery retry');
      // A 200 can precede a rejected or unreadable body. Require the
      // actual saved game action without a second playability click.
      await resume.waitFor({timeout});
      if (duplicate || premature || !await doc.evaluate(original => original === document))
        throw Error('Missing same-page discovery retry');
    } finally {
      page.off('request',watch);
      await page.unroute(config,intercept);
      await doc.dispose();
    }
  };
}
