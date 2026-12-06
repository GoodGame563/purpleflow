import type { CoreApi, HarnessNotificationTarget, ParticipationRequestRef } from '@purpleflow/core';
import type { HarnessOperations, HarnessSelectionRef } from './operations';
import { sameProjectPath } from './schedules-operations';

/** Reserve the owner's navigation intent before the asynchronous current-request lookup. */
export async function openNotificationReference(options: {
  operations: HarnessOperations;
  selection: HarnessSelectionRef;
  ref: ParticipationRequestRef;
  api: Pick<CoreApi, 'openHarnessNotification'>;
  mounted(): boolean;
  commit(generation: number, target: HarnessNotificationTarget): void;
}): Promise<boolean> {
  const { operations, selection, ref } = options;
  if (!options.mounted() || operations.busy || !sameProjectPath(ref.project, selection.project)) return false;
  const navigation = operations.issueNavigation(selection);
  if (!navigation) return false;
  const current = () => options.mounted() && !operations.busy && operations.isCurrentNavigation(navigation);
  let target: HarnessNotificationTarget;
  try {
    target = await options.api.openHarnessNotification(selection.project, ref);
  } catch (error) {
    if (current()) throw error;
    return false;
  }
  if (
    !current() ||
    !sameProjectPath(target.projectPath, selection.project) ||
    !target.runId ||
    !target.executionId ||
    !Number.isSafeInteger(target.cycle) ||
    target.cycle < 1
  )
    return false;
  options.commit(operations.selectRun(target.runId, true), target);
  return true;
}
