import { randomUUID } from 'node:crypto';
import type { JobCommandResult, JobWorkspaceData } from '../model/job-search.js';
import type {
  JobSourceLink,
  JobSourceTaskLink,
  JobSourceWorkspaceDependencies,
  JobSourceQualificationAuthority,
} from '../model/job-search-source-workspace.js';
import { JOB_SOURCE_OPERATIONS } from '../model/job-search-source-workspace.js';
import { JobRevisionConflict, type JobSearchStore } from './job-search-store.js';
import { JobSourceWorkspaceService, validateJobSourceInput } from './job-search-source-workspace.js';
import { hashJobValue } from './job-search-documents.js';
import { object, oneOf, ref, text } from './job-search-values.js';
import { jobSourceAuthority } from './job-search-source-authority.js';
import { assertQualificationCurrent, captureQualificationAuthority } from './job-search-qualification-authority.js';

/** CAS owner for source preferences and reference links. Host tasks and receipts keep their existing owners. */
export class JobSourceCommands {
  readonly service: JobSourceWorkspaceService;
  constructor(
    private store: JobSearchStore,
    private deps: JobSourceWorkspaceDependencies,
    private now: () => string,
  ) {
    this.service = new JobSourceWorkspaceService(deps);
  }
  private append(data: JobWorkspaceData, link: JobSourceLink, kind: string): void {
    data.sourceWorkspace = { ...data.sourceWorkspace, links: [...data.sourceWorkspace.links, link] };
    data.history.push({ id: randomUUID(), at: this.now(), kind, reference: link.source });
  }
  captureQualificationAuthority(projectId: string): JobSourceQualificationAuthority {
    return captureQualificationAuthority(this.deps, projectId);
  }
  async command(
    projectId: string,
    expectedRevision: number,
    raw: Record<string, unknown>,
    authority?: JobSourceQualificationAuthority,
  ): Promise<JobCommandResult> {
    await this.deps.assertProject(projectId);
    const snapshot = this.store.read(projectId);
    if (snapshot.revision !== expectedRevision) throw new JobRevisionConflict('Рабочее пространство изменилось. Обновите источники.');
    if (raw.kind === 'saveSource') {
      const input = validateJobSourceInput(object(raw.input));
      const previous = input.id ? snapshot.data.sourceWorkspace.sources.filter((item) => item.id === input.id) : [];
      if (input.id && !previous.length) throw new Error('Редактируемый источник не найден в этом проекте');
      const latest = previous.reduce<(typeof previous)[number] | undefined>(
        (best, item) => (!best || item.version > best.version ? item : best),
        undefined,
      );
      if (
        latest &&
        hashJobValue({
          address: latest.address,
          desiredOperations: [...latest.desiredOperations].sort(),
          existingConnectionId: latest.existingConnectionId,
        }) ===
          hashJobValue({
            address: input.address,
            desiredOperations: [...input.desiredOperations].sort(),
            existingConnectionId: input.existingConnectionId,
          })
      )
        return { ok: true, revision: snapshot.revision, reference: { id: latest.id, version: latest.version } };
      const source = {
        ...input,
        id: input.id ?? randomUUID(),
        version: latest ? latest.version + 1 : 1,
      };
      const saved = this.store.update(projectId, expectedRevision, (data) => {
        data.sourceWorkspace = { ...data.sourceWorkspace, sources: [...data.sourceWorkspace.sources, source] };
        data.history.push({ id: randomUUID(), at: this.now(), kind: 'saveSource', reference: { id: source.id, version: source.version } });
      });
      return { ok: true, revision: saved.revision, reference: { id: source.id, version: source.version } };
    }
    const source = ref(raw.source);
    if (raw.kind === 'prepareSourcePackage')
      return this.package(projectId, expectedRevision, snapshot.data, source, text(raw.reason, 'Причина подготовки'));
    const data = snapshot.data.sourceWorkspace;
    let currentQualification: JobSourceQualificationAuthority | undefined;
    if (raw.kind === 'qualifySource') {
      const lease = authority ?? this.captureQualificationAuthority(projectId);
      const request = {
        kind: 'selection' as const,
        source,
        optionId: text(raw.optionId, 'Операция подключения'),
        operation: oneOf(raw.operation, JOB_SOURCE_OPERATIONS),
      };
      const initial = jobSourceAuthority(projectId, snapshot, request);
      currentQualification = {
        assertCurrent: () => {
          assertQualificationCurrent(lease);
          const current = this.store.read(projectId);
          if (current.revision !== expectedRevision) throw new JobRevisionConflict('Рабочее пространство изменилось. Обновите источники.');
          const latest = jobSourceAuthority(projectId, current, request);
          if (
            hashJobValue(latest.source) !== hashJobValue(initial.source) ||
            hashJobValue(latest.selection) !== hashJobValue(initial.selection)
          )
            throw new JobRevisionConflict('Выбор источника изменился. Обновите источники.');
        },
      };
    }
    const link =
      raw.kind === 'selectSourceConnection'
        ? await this.service.selectOption(projectId, data, source, text(raw.optionId, 'Операция подключения'))
        : raw.kind === 'qualifySource'
          ? await this.service.qualifySourceOption(
              projectId,
              data,
              source,
              text(raw.optionId, 'Операция подключения'),
              oneOf(raw.operation, JOB_SOURCE_OPERATIONS),
              currentQualification!,
            )
          : await this.service.linkSourceProposal(projectId, data, source, text(raw.analysisKey, 'Предложение'));
    await this.deps.assertProject(projectId);
    const saved = this.store.update(projectId, expectedRevision, (current) => {
      if (currentQualification) assertQualificationCurrent(currentQualification);
      this.append(current, link, String(raw.kind));
    });
    return { ok: true, revision: saved.revision, reference: source };
  }
  private async package(
    projectId: string,
    expectedRevision: number,
    data: JobWorkspaceData,
    source: { id: string; version: number },
    reason: string,
  ): Promise<JobCommandResult> {
    const prior = data.sourceWorkspace.links
      .filter(
        (item): item is JobSourceTaskLink => item.kind === 'task' && item.source.id === source.id && item.source.version === source.version,
      )
      .at(-1);
    const reserved = prior ?? this.service.reservePackage(data.sourceWorkspace, source, randomUUID(), reason);
    if (!prior)
      this.store.update(projectId, expectedRevision, (current) => this.append(current, reserved, 'prepareSourcePackage.requested'));
    let result: JobSourceTaskLink;
    try {
      result = prior
        ? await this.service.recoverPackage(projectId, data.sourceWorkspace, source, reserved.requestKey)
        : await this.service.preparePackage(projectId, this.store.read(projectId).data.sourceWorkspace, reserved);
    } catch {
      result = { ...reserved, state: 'unknown' };
    }
    await this.deps.assertProject(projectId);
    // Completion is appended to the reserved source version, even if the owner edited its newer input meanwhile.
    const current = this.store.read(projectId);
    const latest = current.data.sourceWorkspace.links
      .filter((item): item is JobSourceTaskLink => item.kind === 'task' && item.requestKey === reserved.requestKey)
      .at(-1);
    // A reply from the earlier reservation cannot erase a task established by a newer observer.
    if (latest?.task && result.state === 'unknown' && hashJobValue(latest) !== hashJobValue(reserved)) result = latest;
    if (
      latest?.state === 'linked' &&
      latest.task?.state === 'ready' &&
      result.state === 'linked' &&
      result.task?.state === 'running' &&
      latest.task.kind === result.task.kind &&
      latest.task.id === result.task.id
    )
      result = latest;
    if (!latest || hashJobValue(latest) !== hashJobValue(result)) {
      const saved = this.store.update(projectId, current.revision, (state) => this.append(state, result, 'prepareSourcePackage.observed'));
      return { ok: true, revision: saved.revision, reference: source };
    }
    return { ok: true, revision: current.revision, reference: source };
  }
}
