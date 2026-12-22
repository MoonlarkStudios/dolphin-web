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
