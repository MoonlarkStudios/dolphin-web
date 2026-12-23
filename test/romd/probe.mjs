// SPDX-License-Identifier: GPL-2.0-or-later
import {createHash} from 'node:crypto';

function requireCheck(ok) {
  if (!ok) throw Error('Invalid qualification probe');
}

export async function installProbe(page,playerOrigin,version,files,prefix,names,transform,
    {sharedModule} = {}) {
  const port = Number(process.env.ROMD_IMAGE_PORT);
  requireCheck(/^http:\/\/localhost:\d+$/.test(playerOrigin) &&
    new URL(playerOrigin).origin === playerOrigin && +new URL(playerOrigin).port >= 1024 &&
    Number.isInteger(port) && port >= 1024 && port <= 65535 && /^4\.2\.3-\d+$/.test(version));
  const session = {remaining:names.length};
  // Node's HTTP client doesn't inherit Chromium's loopback resolver map.
  // Fetch only verified static files from the same nginx image.
  const assets = [];
  for (const name of names) {
    const path = '/dolphin/'+version+'/'+prefix+name;
    const response = await fetch('http://127.0.0.1:'+port+path,{redirect:'error',credentials:'omit'});
    requireCheck(response.status === 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    requireCheck(Object.hasOwn(files,prefix+name) &&
      createHash('sha256').update(bytes).digest('hex') === files[prefix+name]);
    // A module imported by both the page and a dedicated worker must
    // retain the image's isolation headers on both responses.
    const headers = {'cache-control':'no-store'};
    for (const [key,value] of response.headers)
      if (key.startsWith('cross-origin-') || key === 'content-security-policy' ||
          key === 'x-content-type-options') headers[key] = value;
    assets.push({name,url:playerOrigin+path,bytes,headers});
  }
  for (const {name,url,bytes,headers} of assets) {
    const body = transform(name,bytes.toString());
    const shared = name === sharedModule;
    if (shared) ++session.remaining;
    let left = shared ? 2 : 1;
    await (shared ? page.context() : page).route(url,async route => {
      if (!left || route.request().url() !== url || route.request().method() !== 'GET') {
        session.failed = true;
        return route.abort();
      }
      --left;
      await route.fulfill({status:200,contentType:'text/javascript',headers,body});
      --session.remaining;
    });
  }
  return () => requireCheck(!session.failed && session.remaining === 0);
}
