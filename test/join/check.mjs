import {browserVariants} from '../../scripts/browser-engine.mjs';

// Same ordered values as guest_join::Policy. Runtime controls cannot
// substitute a different engine or replay with different synchronization.
const policies = ['execute', 'lookup', 'track', 'idle'];
export const joinTrials = new Map();
for (const [candidate, variant] of browserVariants) {
  if (!variant.joined) continue;
  for (const joinPolicy of policies.slice(1))
    joinTrials.set(candidate + '-' + joinPolicy, {candidate, mode:variant.mode, joinPolicy});
}

export function joinPolicyCode(name = 'execute') {
  const code = policies.indexOf(name);
  if (code < 0) throw Error('Invalid join policy');
  return code;
}

export function checkJoin(join, blocks, requested = 'execute') {
  const {installed, rejected, bytes, skipped, compileMs, attempts, full, stops, halts,
    inside, barriers, captured, denied, missing, untracked, policy, warmAttempts, helpers, bypassed} = join ?? {};
  // Bytes and omitted loads describe the installed code, independent of replay frequency.
  const counts = [installed, rejected, bytes, skipped, attempts, full, stops, halts, inside, barriers,
    captured, denied, missing, untracked, blocks, warmAttempts, helpers, bypassed];
  if (!counts.every(n => Number.isSafeInteger(n) && n >= 0) || !installed || installed + rejected > 128 ||
      !captured || captured > 64 * 1024 * 1024 || !bytes || !skipped || skipped > 96 * installed ||
      !Number.isFinite(compileMs) || compileMs <= 0)
    throw Error('Invalid four-block join counters');
  if (policy !== joinPolicyCode(requested) || !warmAttempts ||
      (requested === 'idle') !== (helpers === 0) ||
      (requested === 'lookup') !== (bypassed > 0) || bypassed > blocks)
    throw Error('Unexpected four-block join policy or activity');
  if (requested !== 'execute') {
    if (attempts || full || stops || halts || inside || barriers)
      throw Error('Unexpected execution in a four-block join control');
    return;
  }
  // Each attempt enters one block. Full paths take all three interior edges,
  // stops miss at least one, and halts can occur after any block.
  if (!full || attempts !== full + stops + halts || barriers > stops ||
      inside < 3 * full || inside > 3 * (attempts - stops) + 2 * stops || attempts + inside > blocks)
    throw Error('Inconsistent four-block join execution');
}
