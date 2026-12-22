// SPDX-License-Identifier: GPL-2.0-or-later
// Disposable profile only. Hold one launch request inside Playwright,
// before the server can issue a grant. Never capture headers or bodies.
export async function interruptManifest(page) {
  const match = url => /^\/api\/releases\/[^/]+\/manifest$/.test(url.pathname);
  const timeout = 30000;
  let blocked, retrying = false, granted = false, requests = 0, premature = false;
  const watch = request => {
    if (!granted && new URL(request.url()).pathname.startsWith('/delivery/content/')) premature = true;
  };
  const intercept = route => {
    const request = route.request();
    // The title's optional Check playability request must succeed first.
    if (request.method() !== 'POST' || !new URL(page.url()).pathname.endsWith('/play'))
      return route.continue();
    ++requests;
    if (requests === 1 && !retrying) {
      blocked = route;
      return;
    }
    if (!retrying || requests !== 2 || request.url() !== blocked?.request().url())
      return route.abort();
    return route.continue();
  };
  page.on('request',watch);
  await page.route(match,intercept);
  return async () => {
    const launch = page.locator('[data-testid="player-launch"]');
    const alert = launch.getByRole('alert').first();
    const doc = await page.evaluateHandle(() => document);
    try {
      await alert.waitFor({timeout});
      if (!blocked || requests !== 1 || premature || await launch.locator('iframe').count() ||
          !await alert.getByText('Preparing your game timed out. Check your connection and try again.',
            {exact:true}).isVisible()) throw Error('Missing bounded timeout');
      await blocked.abort();
      retrying = true;
      await Promise.all([
        page.waitForResponse(r => {
          if (r.request().method() !== 'POST' || r.url() !== blocked.request().url()) return false;
          granted = r.ok();
          return true;
        },{timeout}),
        launch.getByRole('button',{name:'Try again',exact:true}).click({timeout})
      ]);
      if (premature || requests !== 2 || !granted || !await doc.evaluate(original => original === document))
        throw Error('Missing same-page retry');
    } finally {
      page.off('request',watch);
      if (blocked && !retrying) {
        try { await blocked.abort(); } catch { /* The page may have closed. */ }
      }
      await page.unroute(match,intercept);
      await doc.dispose();
    }
  };
}
