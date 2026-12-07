const MINUTE = 60_000;

export type DueSlot = { slot: number; nextDue: number };

/** Return the latest elapsed interval and the strictly future following instant. */
export function dueSlot(firstDue: number, periodMs: number, now: number): DueSlot | null {
  for (const [value, name] of [
    [firstDue, 'firstDue'],
    [periodMs, 'periodMs'],
    [now, 'now'],
  ] as const) {
    if (!Number.isSafeInteger(value)) throw new RangeError(`${name} must be a safe integer`);
  }
  if (firstDue < 0 || now < 0 || periodMs < MINUTE || periodMs % MINUTE !== 0) {
    throw new RangeError('Expected non-negative UTC instants and a positive whole-minute period');
  }
  if (now < firstDue) return null;
  const offset = now - firstDue;
  if (!Number.isSafeInteger(offset)) throw new RangeError('Schedule offset is outside the safe integer range');
  const slot = firstDue + Math.floor(offset / periodMs) * periodMs;
  const nextDue = slot + periodMs;
  if (!Number.isSafeInteger(slot) || !Number.isSafeInteger(nextDue))
    throw new RangeError('Schedule result is outside the safe integer range');
  return { slot, nextDue };
}
