// SPDX-License-Identifier: GPL-2.0-or-later
// This module is private to one pinned lab document. A fresh document
// creates a new translator and compiler. Both arms verify the same Wasm.
import {abi,file,pass} from './backend.js';
import {directCompiler} from './direct.js';

export let session;
let requested = false, started = false;

// Only the unscored smoke harness requests counters before launch.
export function observeDirect() {
  if (started || requested) throw Error('Late direct observation');
  requested = true;
}

export async function startDirect(core, key, signal, sha256, apply) {
  if (started || (requested && !apply)) throw Error('Repeated direct activation');
  started = true;
  const url = new URL(file,import.meta.url);
  const response = await fetch(url,{signal,mode:'same-origin',credentials:'omit',redirect:'error'});
  if (!response.ok) throw Error('Missing direct compiler');
  const bytes = await response.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  if (Array.from(hash,b => b.toString(16).padStart(2,'0')).join('') !== sha256)
    throw Error('Incompatible direct compiler');
  const module = await WebAssembly.compile(bytes);
  signal.throwIfAborted();
  const live = directCompiler(core,key,module,module,apply,requested);
  session = live;
  core.dolphinDirect = () => ({abi,sha256,apply,mark:requested,...live.report()});
  core.dolphinDirectProof = live.proof;
  if (apply) core.dolphinQualification = () => ({
    state:live.supported ? 'ready' : 'unsupported',pass,sha256,...key,...live.report()
  });
}
