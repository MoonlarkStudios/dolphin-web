// SPDX-License-Identifier: GPL-2.0-or-later
import {fork} from 'node:child_process';
import {open} from 'node:fs/promises';
import {join} from 'node:path';

// Each trace belongs to a new child, with its own private profile and log.
export async function compilerTrace(program, args, work, payload, timeout = 0) {
  const trace = join(work,'trace.log');
  const log = await open(trace,'wx',0o600);
  try {
    const child = fork(program,args,{cwd:work, timeout,
      stdio:['ignore','ignore',log.fd,'ipc'], serialization:'advanced', execArgv:[],
      env:{...process.env,TMPDIR:work,DEBUG:'pw:browser',DEBUG_COLORS:'0',DEBUG_FILE:'',VERBOSE:''}});
    const messages = [];
    child.on('message', data => messages.push(data));
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
      child.send(payload);
    });
    if (status !== 0 || messages.length !== 1 || !messages[0]?.product || !messages[0]?.jsVersion)
      throw Error('Sandboxed Chromium compilation failed');
    return {trace, result:messages[0]};
  } finally {
    await log.close();
  }
}

// An isolated CPU-only compiler diagnostic. Caller owns the page work.
export async function compilerBrowser(flags, run) {
  const {chromium} = await import('playwright');
  const browser = await chromium.launch({headless:true, channel:'chromium', chromiumSandbox:true,
    env:{...process.env, XDG_CONFIG_HOME:process.cwd(), XDG_CACHE_HOME:process.cwd()},
    args:['--disable-gpu', '--disable-software-rasterizer', '--disable-webgl',
      '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--no-proxy-server', '--js-flags=' + flags.join(' ')]});
  try {
    const cdp = await browser.newBrowserCDPSession();
    const {product, jsVersion} = await cdp.send('Browser.getVersion');
    const {arguments:args} = await cdp.send('Browser.getBrowserCommandLine');
    if (args.includes('--no-sandbox')) throw Error('Expected Chromium sandbox');
    const context = await browser.newContext({offline:true, serviceWorkers:'block'});
    const page = await context.newPage();
    const result = await run(page);
    await context.close();
    return {product, jsVersion, ...result};
  } finally {
    await browser.close();
  }
}
