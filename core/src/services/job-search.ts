import { resolveJobVersion, previewJobDocument, exportJobDocument } from './job-search-documents.js';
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
}

/** Owner GUI service. Agent access requires a separate ACL-filtered projection, never this API. */
export class JobSearchService implements JobSearchApi {
  private store: JobSearchStore;
  private model: JobSearchModelBridge | undefined;
  private applications: JobApplications;
  constructor(
    dataDir: string,
    private deps: JobSearchDependencies,
  ) {
    this.store = new JobSearchStore(dataDir);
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
    await this.deps.assertProject(projectId);
    return {
      ...data,
      analyses: data.analyses.map((entry) => ({ ...entry, result: originalJobExecution(entry.result) })),
      projectId,
      revision,
      previews: data.documents.map((doc) => previewJobDocument(data, doc)),
      connections,
      vacancies,
      applications,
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
          error instanceof JobRevisionConflict
            ? 'conflict'
            : error instanceof JobFeatureUnavailable || error instanceof JobApplicationUnavailable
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
