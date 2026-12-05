import type { CoreApi } from '@purpleflow/core';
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
}: {
  operations: HarnessOperations;
  selection: HarnessSelectionRef;
  runId: string;
  api: Pick<CoreApi, 'getHarnessRun'>;
  mounted: () => boolean;
  commit: (generation: number) => void;
}): Promise<boolean> {
  const current = () => mounted() && !operations.busy && operations.isCurrentSelectionRef(selection);
  if (!current()) return false;
  const run = await api.getHarnessRun(runId);
  if (!current() || !run || run.id !== runId || !sameProjectPath(run.projectPath, selection.project)) return false;
  // Select and update React state without another asynchronous boundary. This read does not admit a snapshot;
  // the existing selected-run poll must still perform its own fresh addressed get.
  commit(operations.selectRun(runId, true));
  return true;
}
