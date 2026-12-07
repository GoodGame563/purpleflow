import type { HarnessRun } from '../model/harness.js';

/** One operation-local snapshot. Never cache this index across writer calls or renderer snapshots. */
export function indexHarnessExecutions(run: HarnessRun) {
  type Entry = { id: unknown; stageId: string; ordinal: number; reference: string | null };
  type Cycle = { count: number; legacy: boolean; entries: Entry[] };
  const cycles = new Map<number, Cycle>(),
    identities = new Map<string, number>();
  const linear = run.workflow?.version === 1 && Array.isArray(run.workflow.stages) ? run.workflow.stages.map((stage) => stage.id) : null;
  for (const attempt of run.attempts) {
    const seen = new Set<string>(),
      ordinals = new Map<string, number>();
    let legacy = linear !== null && attempt.stages.length === linear.length;
    const entries = attempt.stages.map((row, index): Entry => {
      const id: unknown = row.executionId,
        stageId = row.stageId,
        ordinal = (ordinals.get(stageId) ?? 0) + 1;
      ordinals.set(stageId, ordinal);
      if (seen.has(stageId) || linear?.[index] !== stageId) legacy = false;
      seen.add(stageId);
      if (typeof id === 'string') identities.set(id, (identities.get(id) ?? 0) + 1);
      return { id, stageId, ordinal, reference: null };
    });
    const previous = cycles.get(attempt.cycle);
    if (previous) previous.count++;
    else cycles.set(attempt.cycle, { count: 1, legacy, entries });
  }
  for (const [cycle, value] of cycles) {
    if (value.count !== 1) continue;
    value.entries.forEach((entry, index) => {
      if (typeof entry.id === 'string' && entry.id.length > 0 && identities.get(entry.id) === 1) entry.reference = entry.id;
      else if (entry.id === undefined && value.legacy) {
        const reference = `legacy-linear-${cycle}-${index}-${entry.stageId}`;
        if (!identities.has(reference)) entry.reference = reference;
      }
    });
  }
  const entry = (cycle: number, index: number) => {
    const value = cycles.get(cycle);
    return value?.count === 1 && Number.isSafeInteger(index) && index >= 0 ? value.entries[index] : undefined;
  };
  return {
    get: (cycle: number, index: number): string | null => entry(cycle, index)?.reference ?? null,
    ordinal: (cycle: number, index: number): number | null => entry(cycle, index)?.ordinal ?? null,
  };
}

/** Navigation identity only. For a loop use indexHarnessExecutions once, rather than rebuilding per row. */
export function harnessExecutionRef(run: HarnessRun, cycle: number, index: number): string | null {
  return indexHarnessExecutions(run).get(cycle, index);
}
