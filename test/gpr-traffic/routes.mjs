// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';

// The test server alone supplies these two hooks. Plan the original Wasm
// bodies under the original continuation limits. Splice counters before
// assembly, so real sizes still govern all queue and installation checks.
export function trafficRoutes(routes) {
  const url = '/player/gpr-traffic.js';
  routes.set(url, 'test/gpr-traffic/emit.js');
  const overrides = new Map();
  function hook(module, name, from, to) {
    const route = '/player/devices/' + module + '.js';
    const parts = readFileSync(routes.get(route), 'utf8').split(from);
    if (parts.length !== 2) throw Error('Unexpected GPR hook in ' + module);
    overrides.set(route, 'import {' + name + '} from "' + url + '";\n' + parts.join(to));
  }
  hook('aot-orchestrator', 'readSites', 'fragment: { entry, entries, code: m.HEAPU8.slice(',
    'fragment: { sites: readSites(m), entry, entries, code: m.HEAPU8.slice(');
  hook('aot-optimizer', 'instrumentFragment', 'await this.assemble(fragments)',
    'await this.assemble(fragments.map(instrumentFragment))');
  return (route, body) => overrides.get(route) ?? body;
}
