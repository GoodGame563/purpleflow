import { randomUUID } from 'node:crypto';
import type { JobSourcePackageRequest, JobSourceTaskLink, JobSourceTaskRef } from '../model/job-search-source-workspace.js';
import type {
  JobSourceTaskKey,
  JobSourceTaskClaimRequest,
  JobSourceTaskClaimRead,
  JobSourceTaskClaimResult,
} from '../model/job-search-source-task-claim.js';
import type { JobWorkspaceData } from '../model/job-search.js';
import { hashJobValue } from './job-search-documents.js';
import { JobRevisionConflict, type JobSearchStore } from './job-search-store.js';
import { jobHash } from './job-search-applications-validation.js';
import { ref, text } from './job-search-values.js';

/** Shared canonical identity of the original request, never reconstructed from the current GUI draft. */
export function packageRequestHash(projectId: string, request: JobSourcePackageRequest): string {
  return hashJobValue({
    projectId,
    source: request.source,
    requestKey: request.requestKey,
    address: request.address,
    operations: request.operations,
    contractVersion: request.contractVersion,
    reason: request.reason,
  });
}
const unknown = (): Readonly<{ state: 'unknown'; reason: string }> => ({
  state: 'unknown',
  reason: 'Исходный запрос подготовки или назначенная задача не подтверждены. Новый запуск не выдан.',
});
function inspect(projectId: string, data: JobWorkspaceData, key: JobSourceTaskKey): JobSourceTaskClaimRead {
  const requested = ref(key.source),
    requestKey = text(key.requestKey, 'Ключ подготовки');
  const links = data.sourceWorkspace.links.filter(
    (item): item is JobSourceTaskLink => item.kind === 'task' && item.requestKey === requestKey,
  );
  if (!links.length || links.some((item) => item.source.id !== requested.id || item.source.version !== requested.version)) return unknown();
  const original = links.find((item) => item.state === 'requested');
  const source = data.sourceWorkspace.sources.find((item) => item.id === requested.id && item.version === requested.version);
  if (!original || !source || links.some((item) => item.state === 'requested' && item.reason !== original.reason)) return unknown();
  const request: JobSourcePackageRequest = {
    source: requested,
    requestKey,
    address: source.address,
    operations: source.desiredOperations,
    contractVersion: 1,
    reason: original.reason,
  };
  const requestHash = packageRequestHash(projectId, request);
  const assigned = links.flatMap((item) => (item.task ? [item.task] : []));
  const task = assigned.at(-1);
  if (task) {
    if (assigned.some((item) => item.kind !== task.kind || item.id !== task.id)) return unknown();
    return Object.freeze({ state: 'assigned', task: Object.freeze({ ...task }), requestHash });
  }
  if (links.some((item) => item.state !== 'requested')) return unknown();
  return Object.freeze({ state: 'unassigned', requestHash });
}
/** Read-only discovery. Does not reserve an ID, mark issuance, or start a run. */
export function readJobSourceTaskClaim(projectId: string, data: JobWorkspaceData, key: JobSourceTaskKey): JobSourceTaskClaimRead {
  return inspect(projectId, data, key);
}

/** One-shot marker in the existing source link, committed before the caller may start its engine.
 * Caller independently authorizes current project/scope and owns collision-safe RunFile creation. */
export function claimJobSourceTask(
  store: JobSearchStore,
  projectId: string,
  request: JobSourceTaskClaimRequest,
  now: () => string,
): JobSourceTaskClaimResult {
  const expectedHash = jobHash(request.requestHash);
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = store.read(projectId);
    const state = inspect(projectId, snapshot.data, request);
    if (!('requestHash' in state)) return state;
    if (state.requestHash !== expectedHash) return unknown();
    if (state.state === 'assigned') return Object.freeze({ state: 'held', task: state.task, requestHash: state.requestHash });
    const source = ref(request.source);
    if (snapshot.data.sourceWorkspace.sources.some((item) => item.id === source.id && item.version > source.version))
      return { state: 'unavailable', reason: 'Настройки источника изменились. Старый запрос не может начать новую задачу.' };
    const id = text(request.assignedRunId, 'Идентификатор задачи');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) return unknown();
    if (
      snapshot.data.sourceWorkspace.links.some(
        (item) => item.kind === 'task' && item.requestKey !== request.requestKey && item.task?.kind === 'harness' && item.task.id === id,
      )
    )
      return unknown();
    try {
      const saved = store.update(projectId, snapshot.revision, (data) => {
        const current = inspect(projectId, data, request);
        if (current.state !== 'unassigned' || current.requestHash !== expectedHash)
          throw new JobRevisionConflict('Подготовка уже выдана или её состояние изменилось');
        const original = data.sourceWorkspace.links.find(
          (item): item is JobSourceTaskLink => item.kind === 'task' && item.requestKey === request.requestKey && item.state === 'requested',
        )!;
        const task: JobSourceTaskRef = Object.freeze({ kind: 'harness', id, state: 'unknown', resultSha: null });
        const marker: JobSourceTaskLink = { ...original, state: 'unknown', task };
        data.sourceWorkspace = { ...data.sourceWorkspace, links: [...data.sourceWorkspace.links, marker] };
        data.history.push({ id: randomUUID(), at: now(), kind: 'prepareSourcePackage.issued', reference: source });
        return Object.freeze({ state: 'claimed' as const, task, requestHash: expectedHash });
      });
      return saved.result;
    } catch (error) {
      if (!(error instanceof JobRevisionConflict)) throw error;
    }
  }
  return { state: 'unavailable', reason: 'Состояние подготовки сейчас изменяется. Выполните только сверку исходного запроса.' };
}
