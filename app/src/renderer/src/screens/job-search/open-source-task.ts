import type { RunFile } from '@purpleflow/core';
import type { JobWorkspaceView } from '../../../../../../core/src/model/job-search.js';
import type { JobSourceTaskTarget } from './SourceOnboarding';

const unavailable = () => ({
  state: 'unavailable' as const,
  message: 'Сохранённая задача недоступна в текущем проекте. Новая подготовка не запускалась.',
});
/** Existing owner read APIs only. A retained ID is not a launch command or proof that a task exists. */
export async function resolveJobSourceTask(
  projectId: string,
  target: JobSourceTaskTarget,
  api: { getJobSearchWorkspace(projectId: string): Promise<JobWorkspaceView>; getRun(id: string): Promise<RunFile | null> },
): Promise<{ state: 'ready'; id: string } | { state: 'unavailable'; message: string }> {
  if (target.kind !== 'harness')
    return {
      state: 'unavailable',
      message: 'Сохранена ссылка на старый чат. Откройте его в разделе чатов; новая задача здесь не создаётся.',
    };
  try {
    const workspace = await api.getJobSearchWorkspace(projectId);
    const matches = workspace.sourceWorkspaceView.sources.filter(
      (item) => item.taskRef?.kind === target.kind && item.taskRef.id === target.id,
    );
    if (workspace.projectId !== projectId || matches.length !== 1 || !matches[0].taskPreparation) return unavailable();
    const original = matches[0];
    const run = await api.getRun(target.id);
    const identity = run?.sourcePackage;
    if (
      !run ||
      run.id !== target.id ||
      !identity ||
      identity.version !== 1 ||
      identity.projectId !== projectId ||
      identity.source.id !== original.source.id ||
      identity.source.version !== original.source.version ||
      identity.requestKey !== original.taskPreparation!.requestKey
    )
      return unavailable();
    const fresh = await api.getJobSearchWorkspace(projectId);
    const retained = fresh.sourceWorkspaceView.sources.filter(
      (item) => item.taskRef?.kind === target.kind && item.taskRef.id === target.id,
    );
    if (
      fresh.projectId !== projectId ||
      retained.length !== 1 ||
      retained[0].source.id !== identity.source.id ||
      retained[0].source.version !== identity.source.version ||
      retained[0].taskPreparation?.requestKey !== identity.requestKey
    )
      return unavailable();
    return { state: 'ready', id: target.id };
  } catch {
    return unavailable();
  }
}
