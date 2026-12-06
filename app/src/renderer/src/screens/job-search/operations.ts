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
  const result = await api.applyJobSearchCommand(projectId, { ...command, expectedRevision: revision });
  if (!result.ok && result.code !== 'conflict' && !result.refreshRequired) return { result, view: null, refreshFailed: false };
  try {
    return { result, view: await api.getJobSearchWorkspace(projectId), refreshFailed: false };
  } catch {
    return { result, view: null, refreshFailed: true };
  }
}
