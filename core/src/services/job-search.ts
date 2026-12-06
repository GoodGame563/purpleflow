import { resolveJobVersion, previewJobDocument, exportJobDocument, hashJobValue } from './job-search-documents.js';
import { randomUUID } from 'node:crypto';
import type {
  JobCommand,
  JobCommandResult,
  JobDocument,
  JobDocumentInput,
  JobExport,
  JobFact,
  JobProfile,
  JobSearchApi,
  JobVersionRef,
  JobVacancyRef,
  JobWorkspaceData,
  JobWorkspaceView,
} from '../model/job-search.js';
import type { JobAnalysisVacancy, JobModelPort } from '../model/job-search-analysis.js';
import { analyzeJobCommand, JobFeatureUnavailable, originalJobExecution } from './job-search-analysis-service.js';
import { JobSearchModelBridge } from './job-search-modelbridge.js';
import type { JobApplicationPort } from '../model/job-search-applications.js';
import { JobApplications, JobApplicationUnavailable } from './job-search-applications.js';
import { JobRevisionConflict, JobSearchStore } from './job-search-store.js';
import { assertModelDocumentOrigin, flag, integer, list, object, oneOf, ref, text } from './job-search-validation.js';
import type { JobSourceRecord, JobSourceRef, JobSourceWorkspaceDependencies } from '../model/job-search-source-workspace.js';
import { JobSourceCommands } from './job-search-source-commands.js';
import { JOB_SOURCE_OPERATIONS } from '../model/job-search-source-workspace.js';
import { JobSourceWorkspaceError, validateJobSourceRecord } from './job-search-source-workspace.js';
import type { JobSourceAuthority, JobSourceAuthorityRequest } from '../model/job-search-source-authority.js';
import { jobSourceAuthority } from './job-search-source-authority.js';
import type {
  JobSourceTaskKey,
  JobSourceTaskClaimRequest,
  JobSourceTaskClaimRead,
  JobSourceTaskClaimResult,
} from '../model/job-search-source-task-claim.js';
import { readJobSourceTaskClaim as readStoredTaskClaim, claimJobSourceTask as claimStoredTask } from './job-search-source-task-claim.js';
import type { JobSourceReadAuthorityFactory, JobSourceReadPort } from '../model/job-search-source-read.js';
import {
  prepareJobSourceRead,
  captureJobSourceReadAuthority,
  assertJobSourceReadAccess,
  JobSourceReadAccessChanged,
} from './job-search-source-read.js';
import type { JobPreparedApplicationAuthority, JobPreparedApplicationRequest } from '../model/job-search-prepared-application.js';
import { storedPreparedJobApplication } from './job-search-prepared-application.js';
import {
  assertQualificationCurrent,
  JobQualificationAccessChanged,
  JobQualificationUnavailable,
} from './job-search-qualification-authority.js';

function next<T extends JobVersionRef>(items: T[], input: Record<string, unknown>): JobVersionRef {
  if (input.id === undefined) return { id: randomUUID(), version: 1 };
  const id = text(input.id, 'ID');
  const versions = items.filter((item) => item.id === id);
  if (!versions.length) throw new Error('Редактируемая запись не найдена в этом проекте');
  return { id, version: Math.max(...versions.map((item) => item.version)) + 1 };
}
function optionalRef(value: unknown): JobVersionRef | null {
  return value === null ? null : ref(value);
}
export interface JobSearchDependencies {
  /** Must resolve canonical project identity and reject access before reading owner data. */
  assertProject(projectId: string): void | Promise<void>;
  now?: () => string;
  model?: JobModelPort;
  getVacancy?: (projectId: string, reference: JobVacancyRef) => Promise<JobAnalysisVacancy>;
  /** Read retained normalized records only. Opening the editor does not initiate a network import. */
  listVacancies?: (projectId: string) => Promise<JobAnalysisVacancy[]>;
  applications?: JobApplicationPort;
  sources?: Partial<Omit<JobSourceWorkspaceDependencies, 'assertProject' | 'getSourceProposal'>>;
  sourceRead?: JobSourceReadPort;
  sourceReadAuthority?: JobSourceReadAuthorityFactory;
}

/** Owner GUI service. Agent access requires a separate ACL-filtered projection, never this API. */
export class JobSearchService implements JobSearchApi {
  private store: JobSearchStore;
  private model: JobSearchModelBridge | undefined;
  private applications: JobApplications;
  private sources: JobSourceCommands;
  constructor(
    dataDir: string,
    private deps: JobSearchDependencies,
  ) {
    this.store = new JobSearchStore(dataDir);
    const unavailable = {
      state: 'unavailable' as const,
      reason: 'Проверка операций источника ещё не подключена. Откройте настройки подключений.',
      manualStep: null,
    };
    this.sources = new JobSourceCommands(
      this.store,
      {
        assertProject: (id) => deps.assertProject(id),
        listSourceOptions: async (...args) => (deps.sources?.listSourceOptions ? deps.sources.listSourceOptions(...args) : unavailable),
        getQualifiedJobOperation: async (...args) =>
          deps.sources?.getQualifiedJobOperation ? deps.sources.getQualifiedJobOperation(...args) : unavailable,
        ...(deps.sources?.qualifyJobOperation ? { qualifyJobOperation: deps.sources.qualifyJobOperation.bind(deps.sources) } : {}),
        ...(deps.sources?.captureQualificationAuthority
          ? { captureQualificationAuthority: deps.sources.captureQualificationAuthority.bind(deps.sources) }
          : {}),
        prepareSourcePackage: async (id, request) => {
          await deps.assertProject(id);
          const current = this.store.read(id).data.sourceWorkspace;
          const latest = current.links.filter((item) => item.kind === 'task' && item.requestKey === request.requestKey).at(-1);
          if (
            !latest ||
            latest.kind !== 'task' ||
            latest.state !== 'requested' ||
            latest.source.id !== request.source.id ||
            latest.source.version !== request.source.version ||
            latest.reason !== request.reason
          )
            return {
              state: 'unknown',
              reason: 'Состояние запроса подготовки изменилось. Сверьте тот же запрос; повторный запуск не выдан.',
            };
          if (current.sources.some((source) => source.id === request.source.id && source.version > request.source.version))
            return { state: 'unavailable', reason: 'Настройки источника изменились до выдачи задачи. Сохранённый запрос не запущен.' };
          return deps.sources?.prepareSourcePackage
            ? deps.sources.prepareSourcePackage(id, request)
            : { state: 'unavailable', reason: 'Подготовка пакета через штатную задачу пока не подключена.' };
        },
        lookupSourcePackageTask: async (...args) =>
          deps.sources?.lookupSourcePackageTask
            ? deps.sources.lookupSourcePackageTask(...args)
            : { state: 'unavailable', reason: 'Сверка задачи подготовки пока не подключена.' },
        getSourceProposal: async (id, analysisKey) => {
          await deps.assertProject(id);
          const entry = this.store.read(id).data.analyses.find((item) => item.result.key === analysisKey);
          if (!entry || entry.command.kind !== 'proposeSource') throw new Error('Сохранённое предложение подключения не найдено');
          const operations = entry.command.operations.map((value) => oneOf(value, JOB_SOURCE_OPERATIONS));
          return { projectId: id, kind: 'proposeSource', key: entry.result.key, address: entry.command.url, operations };
        },
      },
      () => this.now(),
    );
    this.applications = new JobApplications(this.store, {
      port: deps.applications,
      getVacancy: deps.getVacancy,
      authorize: deps.assertProject,
      now: deps.now,
    });
    try {
      if (deps.model) {
        const model = deps.model;
        this.model = new JobSearchModelBridge(dataDir, {
          run: (request) => model.run(request),
          authorize: async (request) => {
            await deps.assertProject(request.projectId);
            await model.authorize(request);
            await deps.assertProject(request.projectId);
          },
        });
      }
    } catch (error) {
      this.store.close();
      throw error;
    }
  }
  private now(): string {
    return this.deps.now?.() ?? new Date().toISOString();
  }

  /** Host-only final admission snapshot. The trusted caller checks synchronous membership,
   * access, connection/proof/secret pins before consuming a gate. No authorization is inferred here. */
  readJobSourceAuthority(projectId: string, request: JobSourceAuthorityRequest): JobSourceAuthority {
    text(projectId, 'Проект');
    return jobSourceAuthority(projectId, this.store.read(projectId), request);
  }

  /** Private synchronous pins only. Caller verifies membership/access and current source authority separately. */
  readPreparedJobApplication(projectId: string, request: JobPreparedApplicationRequest): JobPreparedApplicationAuthority | null {
    try {
      text(projectId, 'Проект');
      return storedPreparedJobApplication(this.store.read(projectId), request);
    } catch {
      return null;
    }
  }

  /** Private host discovery only. Authorization and RunStore identity checks belong to the caller. */
  readJobSourceTaskClaim(projectId: string, key: JobSourceTaskKey): JobSourceTaskClaimRead {
    text(projectId, 'Проект');
    return readStoredTaskClaim(projectId, this.store.read(projectId).data, key);
  }

  /** Private one-shot CAS; only a 'claimed' winner may invoke engine.start with this assigned ID. */
  claimJobSourceTask(projectId: string, request: JobSourceTaskClaimRequest): JobSourceTaskClaimResult {
    text(projectId, 'Проект');
    return claimStoredTask(this.store, projectId, request, () => this.now());
  }

  /** Trusted host DI only; not part of JobSearchApi/CoreApi/IPC. No full view or host port is invoked. */
  async listCurrentJobSources(projectId: string): Promise<readonly JobSourceRecord[]> {
    text(projectId, 'Проект');
    await this.deps.assertProject(projectId);
    const snapshot = () => {
      const records = new Map<string, JobSourceRecord>();
      for (const source of this.store.read(projectId).data.sourceWorkspace.sources) {
        if (!records.has(source.id) || records.get(source.id)!.version < source.version) records.set(source.id, source);
      }
      return Object.freeze([...records.values()].map(validateJobSourceRecord));
    };
    const result = snapshot();
    await this.deps.assertProject(projectId);
    if (JSON.stringify(result) !== JSON.stringify(snapshot()))
      throw new JobSourceWorkspaceError('stale', 'Источники изменились во время проверки доступа. Повторите чтение.');
    return result;
  }

  /** Exact historical lookup for a host resolver. New operations must additionally match listCurrentJobSources. */
  async getJobSourceRecord(projectId: string, reference: JobSourceRef): Promise<JobSourceRecord | null> {
    text(projectId, 'Проект');
    await this.deps.assertProject(projectId);
    const requested = ref(reference);
    const source = this.store
      .read(projectId)
      .data.sourceWorkspace.sources.find((item) => item.id === requested.id && item.version === requested.version);
    const result = source ? validateJobSourceRecord(source) : null;
    await this.deps.assertProject(projectId);
    const current = this.store
      .read(projectId)
      .data.sourceWorkspace.sources.find((item) => item.id === requested.id && item.version === requested.version);
    if (JSON.stringify(result) !== JSON.stringify(current ? validateJobSourceRecord(current) : null))
      throw new JobSourceWorkspaceError('stale', 'Версия источника изменилась во время проверки доступа. Повторите чтение.');
    return result;
  }

  async getJobSearchWorkspace(projectId: string): Promise<JobWorkspaceView> {
    text(projectId, 'Проект');
    await this.deps.assertProject(projectId);
    const { revision, data } = this.store.read(projectId);
    let vacancies: JobAnalysisVacancy[] = [];
    let connections: JobWorkspaceView['connections'] = {
      state: 'unavailable',
      reason: 'Выберите проверенное подключение площадки или почты. Живой доступ ещё не подтверждён.',
    };
    if (this.deps.listVacancies && this.deps.getVacancy) {
      try {
        vacancies = await this.deps.listVacancies(projectId);
        connections = {
          state: 'available',
          reason: 'Показаны сохранённые вакансии разрешённых источников. Поиск, сообщения и отправка имеют отдельные права.',
        };
      } catch {
        connections = { state: 'unavailable', reason: 'Источник временно недоступен. Сохранённые профиль, опыт и документы доступны.' };
      }
    }
    const applications = await this.applications.view(projectId, data);
    const sourceWorkspaceView = await this.sources.service.projectView(projectId, data.sourceWorkspace);
    await this.deps.assertProject(projectId);
    if (hashJobValue(this.store.read(projectId).data.sourceWorkspace) !== hashJobValue(data.sourceWorkspace))
      throw new JobSourceWorkspaceError('stale', 'Настройки или подтверждения источников изменились во время чтения. Обновите снимок.');
    return {
      ...data,
      analyses: data.analyses.map((entry) => ({ ...entry, result: originalJobExecution(entry.result) })),
      projectId,
      revision,
      previews: data.documents.map((doc) => previewJobDocument(data, doc)),
      connections,
      vacancies,
      applications,
      sourceWorkspaceView,
      model: {
        state: this.model ? 'available' : 'unavailable',
        reason: this.model
          ? 'Передаётся только выбранный профиль и материалы. Предложения требуют проверки.'
          : 'Модель анализа ещё не подключена. Редакторы работают без неё.',
      },
    };
  }

  async applyJobSearchCommand(projectId: string, command: JobCommand): Promise<JobCommandResult> {
    text(projectId, 'Проект');
    await this.deps.assertProject(projectId);
    try {
      const row = object(command);
      const expectedRevision = integer(row.expectedRevision);
      if (row.kind === 'prepareSourceRead') {
        const authority = captureJobSourceReadAuthority(this.deps.sourceReadAuthority, projectId);
        const result = await prepareJobSourceRead(
          this.store,
          this.deps.sourceRead,
          authority,
          (id) => this.deps.assertProject(id),
          projectId,
          expectedRevision,
          row,
        );
        assertJobSourceReadAccess(authority);
        if (this.store.read(projectId).revision !== expectedRevision)
          throw new JobRevisionConflict('Состояние проекта изменилось. Обновите форму чтения.');
        return result;
      }
      if (
        ['saveSource', 'selectSourceConnection', 'qualifySource', 'linkSourceProposal', 'prepareSourcePackage'].includes(String(row.kind))
      ) {
        if (row.kind === 'qualifySource') {
          const authority = this.sources.captureQualificationAuthority(projectId);
          const result = await this.sources.command(projectId, expectedRevision, row, authority);
          assertQualificationCurrent(authority);
          return result;
        }
        if (
          row.kind === 'prepareSourcePackage' &&
          (!this.deps.sources?.prepareSourcePackage || !this.deps.sources.lookupSourcePackageTask)
        ) {
          const source = ref(row.source);
          const prior = this.store
            .read(projectId)
            .data.sourceWorkspace.links.some(
              (item) => item.kind === 'task' && item.source.id === source.id && item.source.version === source.version,
            );
          if (!prior) throw new JobFeatureUnavailable('Подготовка пакета через штатную задачу пока не подключена. Запрос не создан.');
        }
        return await this.sources.command(projectId, expectedRevision, row);
      }
      if (['evaluateVacancy', 'adaptResume', 'interpretProfile', 'proposeSource'].includes(String(row.kind))) {
        return await analyzeJobCommand(this.store, this.model, this.deps.getVacancy, projectId, expectedRevision, row, () =>
          this.deps.assertProject(projectId),
        );
      }
      if (['prepareApplication', 'submitApplication', 'decideApplication', 'reconcileApplication'].includes(String(row.kind)))
        return await this.applications.command(projectId, expectedRevision, row);
      const { revision, result } = this.store.update(projectId, expectedRevision, (data) => {
        const kind = oneOf(row.kind, ['saveProfile', 'saveFact', 'saveDocument', 'saveExportTemplate', 'exportDocument']);
        let reference: JobVersionRef | null;
        let exported: JobExport | undefined;
        if (kind === 'exportDocument') {
          reference = ref(row.reference);
          const document = resolveJobVersion(data.documents, reference);
          const template = row.template === null ? null : resolveJobVersion(data.templates, ref(row.template));
          exported = exportJobDocument(data, document, oneOf(row.format, ['markdown', 'json']), template);
        } else {
          const input = object(row.input);
          reference =
            kind === 'saveProfile'
              ? this.saveProfile(data, input)
              : kind === 'saveFact'
                ? this.saveFact(data, input)
                : kind === 'saveDocument'
                  ? this.saveDocument(data, input)
                  : this.saveTemplate(data, input);
        }
        data.history.push({ id: randomUUID(), at: this.now(), kind, reference });
        return { reference, ...(exported ? { exported } : {}) };
      });
      return { ok: true, revision, ...result };
    } catch (error) {
      if (error instanceof JobSourceReadAccessChanged || error instanceof JobQualificationAccessChanged)
        return { ok: false, revision: 0, code: 'forbidden', message: error.message, refreshRequired: true };
      try {
        await this.deps.assertProject(projectId);
      } catch {
        return {
          ok: false,
          revision: 0,
          code: 'forbidden',
          message: 'Доступ к проекту отозван. Обновите состояние проекта.',
          refreshRequired: true,
        };
      }
      return {
        ok: false,
        revision: this.store.read(projectId).revision,
        code:
          error instanceof JobRevisionConflict || (error instanceof JobSourceWorkspaceError && error.code === 'stale')
            ? 'conflict'
            : error instanceof JobFeatureUnavailable ||
                error instanceof JobQualificationUnavailable ||
                error instanceof JobApplicationUnavailable ||
                (error instanceof JobSourceWorkspaceError && error.code === 'unavailable')
              ? 'unavailable'
              : 'invalid',
        message: error instanceof Error ? error.message : 'Не удалось сохранить изменение',
        ...(error instanceof JobApplicationUnavailable && error.refreshRequired ? { refreshRequired: true } : {}),
      };
    }
  }

  private saveProfile(data: JobWorkspaceData, input: Record<string, unknown>): JobVersionRef {
    const identity = next(data.profiles, input);
    const profile: JobProfile = {
      ...identity,
      createdAt: this.now(),
      name: text(input.name, 'Название'),
      directions: list(input.directions).map((value) => text(value, 'Направление')),
      constraints: list(input.constraints).map((value) => {
        const rule = object(value);
        return {
          field: oneOf(rule.field, ['title', 'company', 'location', 'employment']),
          operator: oneOf(rule.operator, ['contains', 'equals', 'excludes']),
          value: text(rule.value, 'Ограничение'),
        };
      }),
      preferences: list(input.preferences).map((value) => text(value, 'Предпочтение')),
      notes: text(input.notes, 'Заметки', true),
    };
    data.profiles.push(profile);
    return identity;
  }

  private saveFact(data: JobWorkspaceData, input: Record<string, unknown>): JobVersionRef {
    const identity = next(data.facts, input);
    const fact: JobFact = {
      ...identity,
      createdAt: this.now(),
      kind: oneOf(input.kind, ['experience', 'project', 'achievement', 'skill', 'link']),
      title: text(input.title, 'Заголовок'),
      text: text(input.text, 'Опыт'),
      source: text(input.source, 'Источник', true),
      confirmed: flag(input.confirmed),
    };
    data.facts.push(fact);
    return identity;
  }

  private saveDocument(data: JobWorkspaceData, input: Record<string, unknown>): JobVersionRef {
    const identity = next(data.documents, input);
    const base = optionalRef(input.base);
    const profile = optionalRef(input.profile);
    if (base) resolveJobVersion(data.documents, base);
    if (profile) resolveJobVersion(data.profiles, profile);
    const sections = list(input.sections).map((value) => {
      const section = object(value);
      const facts = list(section.facts).map(ref);
      facts.forEach((reference) => resolveJobVersion(data.facts, reference));
      return {
        heading: text(section.heading, 'Раздел'),
        text: text(section.text, 'Текст'),
        facts,
        confirmedByOwner: flag(section.confirmedByOwner),
      };
    });
    if (!sections.length) throw new Error('Добавьте хотя бы один раздел');
    let vacancy: JobDocumentInput['vacancy'] = null;
    if (input.vacancy !== null) {
      const value = object(input.vacancy);
      vacancy = {
        sourceId: text(value.sourceId, 'Источник вакансии'),
        accountId: text(value.accountId, 'Аккаунт'),
        id: text(value.id, 'Вакансия'),
        version: text(value.version, 'Версия вакансии'),
      };
    }
    const source = oneOf(input.source, ['owner', 'import', 'model']);
    const analysisKey = input.analysisKey === undefined ? undefined : text(input.analysisKey, 'Анализ');
    if (source === 'model' && (!analysisKey || !data.analyses.some((entry) => entry.result.key === analysisKey)))
      throw new Error('Выберите сохранённый результат анализа');
    const document: JobDocument = {
      ...identity,
      createdAt: this.now(),
      title: text(input.title, 'Название'),
      kind: oneOf(input.kind, ['base-resume', 'resume-variant', 'cover-letter']),
      source,
      ...(analysisKey ? { analysisKey } : {}),
      base,
      profile,
      vacancy,
      platform: text(input.platform, 'Площадка', true),
      sections,
    };
    assertModelDocumentOrigin(document, data.analyses);
    data.documents.push(document);
    return identity;
  }

  private saveTemplate(data: JobWorkspaceData, input: Record<string, unknown>): JobVersionRef {
    const identity = next(data.templates, input);
    const keys = new Set<string>();
    const fields = list(input.fields).map((value) => {
      const field = object(value);
      const key = text(field.key, 'Ключ');
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) || keys.has(key) || ['constructor', 'prototype', '__proto__'].includes(key))
        throw new Error('Ключи полей должны быть уникальными латинскими именами');
      keys.add(key);
      return { key, label: text(field.label, 'Подпись'), heading: text(field.heading, 'Раздел'), required: flag(field.required) };
    });
    if (!fields.length) throw new Error('Добавьте поля площадки');
    data.templates.push({ ...identity, createdAt: this.now(), name: text(input.name, 'Название'), fields });
    return identity;
  }

  close(): void {
    this.model?.close();
    this.store.close();
  }
}
