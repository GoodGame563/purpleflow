import type { HarnessRun } from '@purpleflow/core';

export type ObservationHistoryFilter = { project: string; scenario: string; stage: string; reason: string };
export const emptyObservationFilter = (): ObservationHistoryFilter => ({ project: '', scenario: '', stage: '', reason: '' });

/** Filters only the already authorized history projection; it never broadens the source query. */
export function filterObservedRuns(runs: readonly HarnessRun[], filter: ObservationHistoryFilter): HarnessRun[] {
  return runs.filter(
    (run) =>
      (!filter.project || run.projectPath === filter.project) &&
      (!filter.scenario || run.workflow.name === filter.scenario) &&
      (!filter.stage || run.workflow.stages.some((stage) => stage.id === filter.stage)) &&
      (!filter.reason ||
        (!filter.stage && run.status === filter.reason) ||
        run.attempts.some((attempt) =>
          attempt.stages.some(
            (row) =>
              (!filter.stage || row.stageId === filter.stage) &&
              (row.status === filter.reason || row.instructionGate?.state === filter.reason),
          ),
        )),
  );
}
