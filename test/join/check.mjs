export function checkJoin(join, blocks) {
  const {installed, rejected, bytes, skipped, compileMs, attempts, full, stops, halts,
    inside, barriers, captured, denied, missing, untracked} = join ?? {};
  // Bytes and omitted loads describe the installed code, independent of replay frequency.
  const counts = [installed, rejected, bytes, skipped, attempts, full, stops, halts, inside, barriers,
    captured, denied, missing, untracked, blocks];
  if (!counts.every(n => Number.isSafeInteger(n) && n >= 0) || !installed || installed + rejected > 128 ||
      !captured || captured > 64 * 1024 * 1024 || !bytes || !skipped || skipped > 96 * installed ||
      !Number.isFinite(compileMs) || compileMs <= 0)
    throw Error('Invalid four-block join counters');
  // Each attempt enters one block. Full paths take all three interior edges,
  // stops miss at least one, and halts can occur after any block.
  if (!full || attempts !== full + stops + halts || barriers > stops ||
      inside < 3 * full || inside > 3 * (attempts - stops) + 2 * stops || attempts + inside > blocks)
    throw Error('Inconsistent four-block join execution');
}
