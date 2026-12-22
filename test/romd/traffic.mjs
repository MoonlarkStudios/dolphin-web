// SPDX-License-Identifier: GPL-2.0-or-later
// Count successful responses only. A zero delivery count is consistent
// with local reuse, but does not identify the underlying storage layer.
export function launchTraffic({consumer_web,consumer_api}) {
  let manifests = 0, transfers = 0;
  return {
    observe({origin,pathname},method) {
      if (origin !== consumer_web && origin !== consumer_api) return;
      if (method === 'POST' && /^\/api\/releases\/[^/]+\/manifest$/.test(pathname)) ++manifests;
      if (method === 'GET' && pathname.startsWith('/delivery/content/')) ++transfers;
    },
    counts:() => ({manifests,transfers})
  };
}

// Use only with a newly created, dedicated Chromium profile. The portal
// clears cached game files for all accounts on its origin.
export async function clearGameCache(page,timeout) {
  const click = locator => locator.click({timeout});
  await click(page.getByRole('button',{name:'Account',exact:true}));
  await click(page.getByRole('menuitem',{name:'Game cache',exact:true}));
  const dialog = page.getByRole('dialog',{name:'Game cache',exact:true});
  const status = dialog.getByRole('status');
  await status.filter({hasText:/^[1-9]\d*(?:\.\d)? [KMGTPE]?B cached$/}).waitFor({timeout});
  await click(dialog.getByRole('button',{name:'Clear cache',exact:true}));
  await status.filter({hasText:/^0 B cached$/}).waitFor({timeout});
  await click(dialog.getByRole('button',{name:'Close game cache',exact:true}));
  await dialog.waitFor({state:'hidden',timeout});
}

export function verifyDelivery(phase,{manifests,transfers}) {
  if (!['cold','warm','cleared'].includes(phase) || manifests !== 1 ||
      transfers !== Number(phase !== 'warm')) throw Error('Unverified game cache lifecycle');
}
