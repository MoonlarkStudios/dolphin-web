// Direct worker turns can start while a field is still running. Join by
// the active sequence on resume, never by the nearest worker timestamp.
// guestThreads has already validated the guest timeline and resume pairs.
export function summarizeAdmission(admits, boundaries, resumes, intervals, threshold, byField) {
  const first = boundaries.get(0);
  const host = admits[0]?.tid;
  const ordered = [...admits].sort((a, b) => a.ts - b.ts);
  const turns = new Map();
  let previous;
  for (const mark of ordered) {
    const parts = /^dolphin\.admit\.([1-9]\d*)\.(?:reset|(-?\d+)\.(\d+))$/.exec(mark.name);
    if (!parts || !Number.isSafeInteger(mark.ts) || mark.ts < 0 || !Number.isSafeInteger(host) || host <= 0 ||
        mark.pid !== first.pid || mark.tid !== host || host === first.tid)
      throw Error('Invalid guest admission mark or thread');
    const sequence = Number(parts[1]);
    if (!Number.isSafeInteger(sequence) ||
        (previous && (sequence !== previous.sequence + 1 || mark.ts <= previous.ts)))
      throw Error('Invalid guest admission sequence or clock');
    previous = {sequence, ts:mark.ts};
    if (parts[2] !== undefined) {
      const late = Number(parts[2]), delay = Number(parts[3]);
      const due = mark.ts - late;
      const arm = due - delay;
      if (![late, delay, due, arm].every(Number.isSafeInteger) || arm < 0 || arm > mark.ts)
        throw Error('Invalid guest admission timer');
      previous.arm = arm;
      previous.due = due;
    }
    turns.set(sequence, previous);
  }

  // At either boundary the worker can have a running field, one queued
  // continuation and one turn waiting for a slot. Trace begins before
  // restore and ends after the measured fields, so exclude both margins.
  let cursor = 0;
  while (cursor < ordered.length && ordered[cursor].ts < first.ts) ++cursor;
  const start = cursor;
  const rows = [];
  let lastTurn = 0;
  for (const [i, interval] of intervals.entries()) {
    const end = boundaries.get(i + 1).ts;
    while (cursor < ordered.length && ordered[cursor].ts < end) ++cursor;
    if (Math.abs(cursor - start - (i + 1)) > 3)
      throw Error('Incomplete guest admission coverage');

    const resume = resumes.get(i);
    if (!resume) continue;
    const stop = boundaries.get(i).ts;
    const turn = turns.get(resume.turn);
    if (!turn || resume.turn <= lastTurn || resume.tid !== host || resume.pid !== first.pid ||
        !Number.isSafeInteger(resume.ts) || resume.ts < Math.max(stop, turn.ts) || resume.ts > end ||
        turns.get(resume.turn + 1)?.ts <= resume.ts)
      throw Error('Invalid guest admission and resume pairing');
    lastTurn = resume.turn;
    const slow = interval.wall > threshold;
    if (turn.arm === undefined) {
      rows.push({slow, reset:resume.ts - stop});
      if (byField) byField[i] = rows.at(-1);
      continue;
    }
    // Clip the previous turn, armed timer and current turn to the
    // stop..resume window. An early callback ends the planned wait.
    // These are elapsed times including stalls, not worker CPU time.
    const wake = Math.max(stop, turn.ts);
    const arm = Math.max(stop, turn.arm);
    const due = Math.min(wake, Math.max(stop, turn.due));
    rows.push({slow, before:turn.ts < stop, priorTurn:arm - stop, planned:due - arm,
      overshoot:wake - due, inTurn:resume.ts - wake});
    if (byField) byField[i] = rows.at(-1);
  }
  if (cursor === start && !rows.length) throw Error('Missing guest admission turns');
  return {turns:cursor - start, all:summarizeTurns(rows), slow:summarizeTurns(rows.filter(r => r.slow))};
}

export function summarizeTurns(rows) {
  const matched = rows.filter(r => r.reset === undefined);
  const sumMs = key => rows.reduce((n, r) => n + (r[key] ?? 0), 0) / 1000;
  const delays = matched.map(r => r.overshoot).sort((a, b) => a - b);
  return {
    resumed:rows.length, matched:matched.length, resets:rows.length - matched.length,
    beforeStop:matched.filter(r => r.before).length,
    priorTurnMs:sumMs('priorTurn'), plannedMs:sumMs('planned'),
    overshootMs:sumMs('overshoot'), inTurnMs:sumMs('inTurn'),
    resetMs:sumMs('reset'), p95OvershootMs:delays.length ? delays[Math.ceil(.95 * delays.length) - 1] / 1000 : null
  };
}
