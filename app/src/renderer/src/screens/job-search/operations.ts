import type { JobCommandInput, JobCommandResult, JobSearchApi, JobWorkspaceView } from '../../../../../../core/src/model/job-search.js';

/** A committed write is successful even when the subsequent read is temporarily unavailable. */
export async function executeJobCommand(
  api: JobSearchApi,
  projectId: string,
  revision: number,
  command: JobCommandInput,
): Promise<{
  result: JobCommandResult;
  view: JobWorkspaceView | null;
  refreshFailed: boolean;
}> {
  let result: JobCommandResult;
  try {
    result = await api.applyJobSearchCommand(projectId, { ...command, expectedRevision: revision });
  } catch (error) {
    if (!['submitApplication', 'decideApplication', 'reconcileApplication', 'prepareSourcePackage'].includes(command.kind)) throw error;
    result = {
      ok: false,
      code: 'unavailable',
      revision,
      refreshRequired: true,
      message:
        command.kind === 'prepareSourcePackage'
          ? 'Ответ на подготовку пакета не получен. Исход неизвестен; обновите и сверьте тот же запрос подготовки. Новый запрос не создаётся.'
          : 'Ответ на действие с откликом не получен. Исход неизвестен; обновите и сверьте исходную операцию. Повторная передача из старого снимка заблокирована.',
    };
  }
  if (!result.ok && result.code !== 'conflict' && !result.refreshRequired) return { result, view: null, refreshFailed: false };
  try {
    return { result, view: await api.getJobSearchWorkspace(projectId), refreshFailed: false };
  } catch {
    return { result, view: null, refreshFailed: true };
  }
}
