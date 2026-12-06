import { randomUUID } from 'node:crypto';
import type {
  JobCommand,
  JobCommandResult,
  JobDocument,
  JobDocumentInput,
  JobDocumentPreview,
  JobExport,
  JobExportTemplate,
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
import { JobRevisionConflict, JobSearchStore } from './job-search-store.js';
import { assertModelDocumentOrigin, flag, integer, list, object, oneOf, ref, text } from './job-search-validation.js';

function resolve<T extends JobVersionRef>(items: T[], reference: JobVersionRef): T {
  const found = items.find((item) => item.id === reference.id && item.version === reference.version);
  if (!found) throw new Error('Сохранённая версия не найдена в этом проекте');
  return found;
}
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
function preview(data: JobWorkspaceData, document: JobDocument): JobDocumentPreview {
  const issues: string[] = [];
  const outdatedFacts: JobVersionRef[] = [];
  document.sections.forEach((section) => {
    // A cited fact supports provenance, not arbitrary new claims. The owner confirms the final wording.
    if (!section.confirmedByOwner) issues.push(`Подтвердите текст раздела «${section.heading}»`);
    for (const reference of section.facts) {
      const fact = resolve(data.facts, reference);
      if (!fact.confirmed) issues.push(`Подтвердите факт «${fact.title}» версии ${fact.version}`);
      if (data.facts.some((item) => item.id === fact.id && item.version > fact.version)) outdatedFacts.push(reference);
    }
  });
  const base = document.base ? resolve(data.documents, document.base) : null;
  const originals = base?.sections ?? [];
  const originalText = originals.map((section) => JSON.stringify(section));
  const currentText = document.sections.map((section) => JSON.stringify(section));
  const byContent = new Map<string, number[]>();
  const byHeading = new Map<string, number[]>();
  originals.forEach((section, index) => {
    const sameContent = byContent.get(originalText[index]);
    if (sameContent) sameContent.push(index);
    else byContent.set(originalText[index], [index]);
    const sameHeading = byHeading.get(section.heading);
    if (sameHeading) sameHeading.push(index);
    else byHeading.set(section.heading, [index]);
  });
  const matched = new Set<number>();
  const associations = new Map<number, number>();
  // Match unchanged duplicates first, before an ordinal/heading fallback can consume their identity.
  document.sections.forEach((_, index) => {
    const candidates = byContent.get(currentText[index]);
    const found = originalText[index] === currentText[index] && !matched.has(index) ? index : candidates?.find((i) => !matched.has(i));
    if (found !== undefined) {
      matched.add(found);
      associations.set(index, found);
    }
  });
  document.sections.forEach((section, index) => {
    if (associations.has(index)) return;
    const found =
      originals[index]?.heading === section.heading && !matched.has(index)
        ? index
        : byHeading.get(section.heading)?.find((i) => !matched.has(i));
    if (found !== undefined) {
      matched.add(found);
      associations.set(index, found);
    }
  });
  const changedSections = document.sections.flatMap((_, index) => {
    const from = associations.get(index);
    return from === index && originalText[from] === currentText[index] ? [] : [index];
  });
  const removedSections = originals.flatMap((section, index) => (matched.has(index) ? [] : [{ index, section }]));
  return { document, ready: issues.length === 0 && document.sections.length > 0, issues, outdatedFacts, changedSections, removedSections };
}

export interface JobSearchDependencies {
  /** Must resolve canonical project identity and reject access before reading owner data. */
  assertProject(projectId: string): void | Promise<void>;
  now?: () => string;
  model?: JobModelPort;
  getVacancy?: (projectId: string, reference: JobVacancyRef) => Promise<JobAnalysisVacancy>;
  /** Read retained normalized records only. Opening the editor does not initiate a network import. */
  listVacancies?: (projectId: string) => Promise<JobAnalysisVacancy[]>;
}

/** Owner GUI service. Agent access requires a separate ACL-filtered projection, never this API. */
export class JobSearchService implements JobSearchApi {
  private store: JobSearchStore;
  private model: JobSearchModelBridge | undefined;
  constructor(
    dataDir: string,
    private deps: JobSearchDependencies,
  ) {
    this.store = new JobSearchStore(dataDir);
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
    await this.deps.assertProject(projectId);
    return {
      ...data,
      analyses: data.analyses.map((entry) => ({ ...entry, result: originalJobExecution(entry.result) })),
      projectId,
      revision,
      previews: data.documents.map((doc) => preview(data, doc)),
      connections,
      vacancies,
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
      const { revision, result } = this.store.update(projectId, expectedRevision, (data) => {
        const kind = oneOf(row.kind, ['saveProfile', 'saveFact', 'saveDocument', 'saveExportTemplate', 'exportDocument']);
        let reference: JobVersionRef | null;
        let exported: JobExport | undefined;
        if (kind === 'exportDocument') {
          reference = ref(row.reference);
          const document = resolve(data.documents, reference);
          const template = row.template === null ? null : resolve(data.templates, ref(row.template));
          exported = this.exportDocument(data, document, oneOf(row.format, ['markdown', 'json']), template);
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
        return { ok: false, revision: 0, code: 'forbidden', message: 'Доступ к проекту отозван. Результат не прикреплён.' };
      }
      return {
        ok: false,
        revision: this.store.read(projectId).revision,
        code: error instanceof JobRevisionConflict ? 'conflict' : error instanceof JobFeatureUnavailable ? 'unavailable' : 'invalid',
        message: error instanceof Error ? error.message : 'Не удалось сохранить изменение',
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
    if (base) resolve(data.documents, base);
    if (profile) resolve(data.profiles, profile);
    const sections = list(input.sections).map((value) => {
      const section = object(value);
      const facts = list(section.facts).map(ref);
      facts.forEach((reference) => resolve(data.facts, reference));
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

  private exportDocument(
    data: JobWorkspaceData,
    document: JobDocument,
    format: 'markdown' | 'json',
    template: JobExportTemplate | null,
  ): JobExport {
    const checked = preview(data, document);
    if (!checked.ready) throw new Error(checked.issues[0] ?? 'Документ не готов');
    let mapped: Record<string, string> | null = null;
    if (template) {
      mapped = Object.create(null) as Record<string, string>;
      for (const field of template.fields) {
        const value = document.sections
          .filter((section) => section.heading === field.heading)
          .map((section) => section.text)
          .join('\n\n');
        if (field.required && !value) throw new Error(`Площадка требует поле «${field.label}»: добавьте раздел «${field.heading}»`);
        mapped[field.key] = value;
      }
    }
    const body = mapped
      ? Object.entries(mapped)
          .map(([key, value]) => `## ${key}\n\n${value}`)
          .join('\n\n')
      : document.sections.map((section) => `## ${section.heading}\n\n${section.text}`).join('\n\n');
    return {
      filename: `resume-${document.id}-v${document.version}.${format === 'json' ? 'json' : 'md'}`,
      mime: format === 'json' ? 'application/json' : 'text/markdown',
      text: format === 'json' ? JSON.stringify(mapped ? { fields: mapped } : { document }, null, 2) : `# ${document.title}\n\n${body}\n`,
    };
  }

  close(): void {
    this.model?.close();
    this.store.close();
  }
}
