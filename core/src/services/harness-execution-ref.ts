import type { HarnessRun } from '../model/harness.js';

/** Navigation identity only. A legacy reference never attests a process launch or grants an action. */
export function harnessExecutionRef(run: HarnessRun, cycle: number, index: number): string | null {
  const attempts = run.attempts.filter((attempt) => attempt.cycle === cycle);
  if (attempts.length !== 1 || !Number.isSafeInteger(index) || index < 0) return null;
  const rows = attempts[0].stages,
    row = rows[index];
  if (!row) return null;
  const allRows = run.attempts.flatMap((attempt) => attempt.stages);
  if (row.executionId !== undefined)
    return typeof row.executionId === 'string' &&
      row.executionId.length > 0 &&
      allRows.filter((candidate) => candidate.executionId === row.executionId).length === 1
      ? row.executionId
      : null;
  // Linear rows have one immutable position per stage. Do not invent identity for graph returns or ambiguous history.
  if (
    run.workflow.version !== 1 ||
    rows.length !== run.workflow.stages.length ||
    new Set(rows.map((candidate) => candidate.stageId)).size !== rows.length ||
    rows.some((candidate, position) => candidate.stageId !== run.workflow.stages[position]?.id)
  )
    return null;
  const reference = `legacy-linear-${cycle}-${index}-${row.stageId}`;
  return allRows.some((candidate) => candidate.executionId === reference) ? null : reference;
}
