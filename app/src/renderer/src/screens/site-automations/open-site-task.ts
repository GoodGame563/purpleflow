import type { RunFile, SiteAutomationTaskView } from '@purpleflow/core';
import type { SiteTaskRef } from '../../../../../../core/src/model/site-automation-tasks.js';

const same = (left: SiteTaskRef, right: SiteTaskRef) =>
  left.automationId === right.automationId && left.briefRevision === right.briefRevision && left.requestKey === right.requestKey;
/** Read-only owner navigation. An opaque reference is never a start or a worker path. */
export async function resolveSiteAutomationTask(
  projectId: string,
  value: SiteTaskRef,
  api: {
    lookupSiteAutomationTask(projectId: string, ref: SiteTaskRef): Promise<SiteAutomationTaskView>;
    getRun(id: string): Promise<RunFile | null>;
  },
): Promise<{ state: 'ready'; id: string } | { state: 'unavailable'; message: string }> {
  const ref = { automationId: value.automationId, briefRevision: value.briefRevision, requestKey: value.requestKey };
  const unavailable = () => ({
    state: 'unavailable' as const,
    message: 'Сохранённая задача недоступна в текущем проекте. Новый запуск не создаётся.',
  });
  const matches = (run: RunFile | null, id: string) => {
    const identity = run?.sourcePackage;
    return (
      run?.id === id &&
      identity?.version === 2 &&
      identity.kind === 'site-automation' &&
      identity.projectId === projectId &&
      identity.automationId === ref.automationId &&
      identity.briefRevision === ref.briefRevision &&
      identity.requestKey === ref.requestKey
    );
  };
  try {
    const first = await api.lookupSiteAutomationTask(projectId, ref);
    if (first.state !== 'linked' || !same(first.ref, ref) || first.task.requestKey !== ref.requestKey) return unavailable();
    const run = await api.getRun(first.task.runId);
    if (!run || !matches(run, first.task.runId)) return unavailable();
    const fresh = await api.lookupSiteAutomationTask(projectId, ref);
    if (fresh.state !== 'linked' || !same(fresh.ref, ref) || fresh.task.runId !== run.id || fresh.task.requestKey !== ref.requestKey)
      return unavailable();
    // Unknown also represents a missing profile. Retaining a ref cannot validate the older read.
    if (fresh.task.state === 'unknown' && !matches(await api.getRun(fresh.task.runId), fresh.task.runId)) return unavailable();
    return { state: 'ready', id: run.id };
  } catch {
    return unavailable();
  }
}
