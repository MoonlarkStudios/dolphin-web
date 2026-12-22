// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {privateFpAssembler} from './private-fp.js';

// Operate on final C++ fragments after membership has been decided.
// Do not change the queue, exports or ownership for the helper.
export function outlineRoutes(routes, transform, mode) {
  const optimizer = '/player/devices/aot-optimizer.js';
  const assembler = '/player/devices/aot-region-module.js';
  const get = path => transform(path, readFileSync(routes.get(path))).toString();
  const original = get(optimizer);
  const parts = original.split('await this.assemble(blocks.rewrite(fragments))');
  if (!['hits','timing'].includes(mode) || parts.length !== 2) throw Error('Invalid FP hook');
  routes.set('/player/fp-pass.js','test/rust-regions/fp-pass.js');
  routes.set('/player/private-fp.js','test/rust-regions/private-fp.js');
  if (mode === 'hits') routes.set('/player/marker.js','test/gpr-traffic/emit.js');
  const setup = `import {fpPass} from '/player/fp-pass.js';
import {outlineFp} from '/player/private-fp.js';
${mode === 'hits' ? "import {instrumentSites as instrumentFp} from '/player/marker.js';" : ''}
const outlined = fpPass(window.EJS_emulator.Module,outlineFp,${mode === 'hits' ? 'instrumentFp' : 'null'});
window.outlined = outlined;
`;
  const source = setup + parts.join('await this.assemble(outlined.rewrite(blocks.rewrite(fragments)))');
  const adapted = privateFpAssembler(get(assembler));
  return (path,bytes) => path === optimizer ? source : path === assembler ? adapted : transform(path,bytes);
}
