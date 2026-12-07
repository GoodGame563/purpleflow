import type { CoreApi, HarnessRun } from '@purpleflow/core';
import type { HarnessOperations, HarnessSelectionRef } from './operations';
import { sameProjectPath } from './schedules-operations';

type NavigationOptions = {
  operations: HarnessOperations;
  selection: HarnessSelectionRef;
  api: Pick<CoreApi, 'getHarnessRun'>;
  mounted: () => boolean;
  commit: (generation: number, runId: string) => void;
  fail: (error: unknown) => void;
};

/** Reserve at the user gesture, before a manual dispatch can delay the returned run ID. */
export function prepareScheduleNavigation({
  operations,
  selection,
  api,
  mounted,
  commit,
  fail,
}: NavigationOptions): { open: (runId: string) => Promise<boolean> } | null {
  if (!mounted() || operations.busy) return null;
  const navigation = operations.issueNavigation(selection);
  if (!navigation) return null;
  const current = () => mounted() && !operations.busy && operations.isCurrentNavigation(navigation);
  let started = false;
  return {
    open: async (runId) => {
      if (started || !current()) return false;
      started = true;
      let run: HarnessRun | null;
      try {
        run = await api.getHarnessRun(runId);
      } catch (error) {
        // Error delivery is synchronous under the same latest-intent check as successful selection.
        if (current()) fail(error);
        return false;
      }
      if (!current() || !run || run.id !== runId || !sameProjectPath(run.projectPath, selection.project)) return false;
      // This read does not admit a snapshot; the existing selected-run poll still performs its own addressed get.
      commit(operations.selectRun(runId, true), runId);
      return true;
    },
  };
}
