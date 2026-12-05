import type { CoreApi, HarnessRun } from '@purpleflow/core';
import type { HarnessOperations, HarnessSelectionRef } from './operations';
import { sameProjectPath } from './schedules-operations';

/** A delayed schedule response may navigate only on behalf of the selection that requested it. */
export async function selectScheduleRun({
  operations,
  selection,
  runId,
  api,
  mounted,
  commit,
  fail,
}: {
  operations: HarnessOperations;
  selection: HarnessSelectionRef;
  runId: string;
  api: Pick<CoreApi, 'getHarnessRun'>;
  mounted: () => boolean;
  commit: (generation: number) => void;
  fail: (error: unknown) => void;
}): Promise<boolean> {
  if (!mounted() || operations.busy) return false;
  const navigation = operations.issueNavigation(selection);
  if (!navigation) return false;
  const current = () => mounted() && !operations.busy && operations.isCurrentNavigation(navigation);
  let run: HarnessRun | null;
  try {
    run = await api.getHarnessRun(runId);
  } catch (error) {
    // Error delivery is synchronous under the same latest-intent check as successful selection.
    if (current()) fail(error);
    return false;
  }
  if (!current() || !run || run.id !== runId || !sameProjectPath(run.projectPath, selection.project)) return false;
  // Select and update React state without another asynchronous boundary. This read does not admit a snapshot;
  // the existing selected-run poll must still perform its own fresh addressed get.
  commit(operations.selectRun(runId, true));
  return true;
}
