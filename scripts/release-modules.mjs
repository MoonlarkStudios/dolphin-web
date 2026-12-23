// SPDX-License-Identifier: GPL-2.0-or-later
import ts from 'typescript';

const prefix = '/data/cores/dolphin-webgpu/';

// Review new dependencies at the upstream pin. A static import must never
// silently pull in the standalone UI, demo core, or a new diagnostic tool.
// The six harness imports are still required to link the pinned replay worker.
const renderer = new Set(`
  aot-cache aot-compiler-worker audio-pcm-producer audio-pcm-ring boot-file causal-telemetry
  core-control core-lifecycle diagnostic-log-filter disc-readahead dol frame-reuse-telemetry
  gpu-completion-telemetry harness-drop-sampler harness-flicker harness-pc-sampler
  harness-pipeline-log harness-unique-frames harness-vi-ring incremental-sha256
  input-latency-telemetry input-transport input-visual-marker jit-cache-identity memcard
  occupancy-stats prebuilt-jit-cache-format presentation-pacing region-link-failures
  relaxed-madd-probe remote-disc status-rate-limit stream-capture upstream-worker-protocol
  user-data-store wasm-engine wasm-feature-probe wgpu-bind-group-cache
  wgpu-consumer-reset-attestation wgpu-depth-state wgpu-device-lifecycle
  wgpu-dirty-range-projection wgpu-display-counter wgpu-display-filter wgpu-enhancements
  wgpu-exact-capture wgpu-game-pacer wgpu-integrity wgpu-legacy-semantic-decoder
  wgpu-mapped-drain-coalescer wgpu-mapped-staging-pool wgpu-new-frames
  wgpu-ownership-command-correlator wgpu-ownership-trace wgpu-pass-package-projection
  wgpu-pass-state-cache wgpu-pipeline-prewarm wgpu-readback wgpu-renderer-runtime
  wgpu-replay-diagnostics wgpu-replay-park wgpu-replay-quiescence
  wgpu-resource-generation-tracker wgpu-ring-backpressure wgpu-sampler-state
  wgpu-semantic-digest wgpu-semantic-parity-sink wgpu-semantic-runtime
  wgpu-semantic-v2-decoder wgpu-sparse-ubo-copy-forward wgpu-stale-present
  wgpu-ubo-compute-codec wgpu-ubo-compute-projection wgpu-ubo-compute-reconstruction
  wgpu-upload-attribution wgpu-upload-probe-executor wgpu-upload-run-projection
  wgpu-upload-watermark wgpu-vi-phase-lock wgpu-visual-cadence wgpu-vsync-queue
`.trim().split(/\s+/).map(name => name + '.js'));

// Relative to the importing module. The assembler and planner also use their
// own modules as named worker entry points.
const dynamic = new Map([
  ['host.js', ['./replay.js']],
  ['mounted-regions.js', ['./compiler/index.js', './devices/aot-plan.js']],
  ['region-store.js', ['./region-store-worker.js']],
  ['region-volume.js', ['./region-planner.js']],
  ['region-warmup.js', ['./region-compiler.js']],
  ['regions.js', ['./region-policy.wasm']],
  ['devices/aot-assembler-worker.js', ['./aot-assembler-worker.js']],
  ['devices/aot-plan-worker.js', ['./aot-plan-worker.js']]
]);

// The replay patch removes the standalone worker message listener. Those
// commands cannot boot another core, prepare regions or start probe workers.
const standalone = new Set([
  '../', './aot-orchestrator.js', './aot-plan.js', './aot-optimizer.js', './aot-profile.js',
  './aot-plan-worker.js', './aot-recomp.js', './aot-hot-sampler.js', './aot-assembler-worker.js',
  './aot-region-module.js', './aot-compiler-worker.js', './wgpu-renderer-worker-probe.js'
]);

function dependencies(name, bytes) {
  const source = ts.createSourceFile(name, bytes.toString('utf8'), ts.ScriptTarget.Latest);
  if (source.parseDiagnostics.length) throw Error('Invalid staged JavaScript ' + name);
  const imports = new Set();
  function moduleUrl(node) {
    return node && ts.isNewExpression(node) && ts.isIdentifier(node.expression) &&
      node.expression.text === 'URL' && node.arguments?.[1]?.getText(source) === 'import.meta.url';
  }
  function resource(node) {
    if (!node) throw Error('Missing resource path in ' + name);
    if (ts.isStringLiteral(node)) {
      if (dynamic.get(name)?.includes(node.text)) return imports.add(node.text);
      if (name === 'replay.js' && standalone.has(node.text)) return;
      if ((name === 'aot-cache.js' || name === 'devices/aot-cache.js') &&
          node.text === './aot-sw.js?standalone=1') return;
    } else if (name === 'replay.js' && ts.isIdentifier(node) && node.text === 'coreUrl') {
      return;
    } else if (name === 'compiler/index.js' && node.getText(source) === "'./' + name + '-worker.wasm'") {
      imports.add('./region-worker.wasm');
      imports.add('./paired-worker.wasm');
      return;
    }
    throw Error('Unreviewed dynamic resource in ' + name);
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
      imports.add(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      resource(node.arguments[0]);
    if (moduleUrl(node)) resource(node.arguments[0]);
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) &&
        ['Worker', 'WorkerClass', 'SharedWorker'].includes(node.expression.text)) {
      // The dormant PC sampler alone builds a worker from an inline Blob.
      const path = node.arguments?.[0];
      const inline = name === 'harness-pc-sampler.js' && path && ts.isIdentifier(path) && path.text === 'url';
      if (!inline && !moduleUrl(path)) throw Error('Unreviewed worker in ' + name);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...imports].map(path => {
    if (!/^\.\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.(?:js|wasm)$/.test(path))
      throw Error('Invalid module path in ' + name);
    return name.slice(0, name.lastIndexOf('/') + 1) + path.slice(2);
  });
}

// Validate the complete build receipt snapshot before pruning any route.
// The demo and engineering stages retain the full upstream source inventory.
export function selectReleaseModules(assets, planner, modules) {
  const staged = new Set(['host.js', 'replay.js', ...planner.keys(),
    ...modules.filter(path => path !== 'src/upstream-discio-worker.js').map(path => path.slice(4))]);
  for (const route of assets.keys()) {
    if (route.startsWith(prefix) && !staged.has(route.slice(prefix.length)))
      throw Error('Unexpected staged GPU asset');
  }
  for (const name of staged) {
    if (!assets.has(prefix + name)) throw Error('Missing staged asset ' + name);
  }
  for (const [name, bytes] of planner) {
    if (!bytes.equals(assets.get(prefix + name))) throw Error('Stale region asset ' + name);
  }

  // The page imports host and MADD probe. The core loads mounted regions
  // after boot. Set iteration follows each dependency once, including cycles.
  const live = new Set(['host.js', 'relaxed-madd-probe.js', 'mounted-regions.js']);
  for (const name of live) {
    if (!staged.has(name)) throw Error('Missing release dependency ' + name);
    if (name !== 'host.js' && name !== 'replay.js' && !planner.has(name) && !renderer.has(name))
      throw Error('Unreviewed release module ' + name);
    if (name.endsWith('.js')) {
      for (const path of dependencies(name, assets.get(prefix + name))) live.add(path);
    }
  }
  for (const name of ['replay.js', ...planner.keys()]) {
    if (!live.has(name)) throw Error('Unreachable release dependency ' + name);
  }
  for (const name of staged) {
    if (!live.has(name)) assets.delete(prefix + name);
  }
}
