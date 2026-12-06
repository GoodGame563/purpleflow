import { randomUUID } from 'node:crypto';
import type { JobCommandResult, JobVacancyRef, JobVersionRef } from '../model/job-search.js';
import type { JobAnalysisRequest, JobAnalysisResult, JobAnalysisVacancy, JobAnalyzeCommand } from '../model/job-search-analysis.js';
import { JobRevisionConflict, type JobSearchStore } from './job-search-store.js';
import type { JobSearchModelBridge } from './job-search-modelbridge.js';
import { flag, list, object, oneOf, ref, text } from './job-search-validation.js';
import { JOB_SOURCE_OPERATIONS } from '../model/job-search-source-workspace.js';

export class JobFeatureUnavailable extends Error {}
export function resolveJobVersion<T extends JobVersionRef>(items: T[], reference: JobVersionRef): T {
  const found = items.find((item) => item.id === reference.id && item.version === reference.version);
  if (!found) throw new Error('Сохранённая версия не найдена в этом проекте');
  return found;
}
export function jobVacancyRef(value: unknown): JobVacancyRef {
  const row = object(value);
  return {
    sourceId: text(row.sourceId, 'Источник'),
    accountId: text(row.accountId, 'Аккаунт'),
    id: text(row.id, 'Вакансия'),
    version: text(row.version, 'Версия вакансии'),
  };
}
export function jobSourceUrl(value: unknown): string {
  const url = new URL(text(value, 'Адрес площадки'));
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Укажите HTTPS-адрес площадки без пароля, параметров и фрагмента');
  return url.href;
}
/** Original measurements are retained even when the attaching request used an already saved generation. */
export function originalJobExecution(result: JobAnalysisResult): JobAnalysisResult {
  return { ...result, cacheHit: false, modelCalls: result.measurement.modelCalls, runnerCalls: 1, reason: 'new-inputs' };
}

/** Resolves references server-side. The public command never accepts an arbitrary model prompt or a full profile projection. */
export async function analyzeJobCommand(
  store: JobSearchStore,
  model: JobSearchModelBridge | undefined,
  getVacancy: ((projectId: string, reference: JobVacancyRef) => Promise<JobAnalysisVacancy>) | undefined,
  projectId: string,
  expectedRevision: number,
  raw: Record<string, unknown>,
  authorizeProject: () => void | Promise<void>,
): Promise<JobCommandResult> {
  const current = store.read(projectId);
  if (current.revision !== expectedRevision) throw new JobRevisionConflict('Рабочее пространство изменилось. Обновите снимок.');
  if (!model)
    throw new JobFeatureUnavailable('Содержательная модель ещё не подключена. Профиль, опыт и документы можно редактировать вручную.');
  const kind = oneOf(raw.kind, ['evaluateVacancy', 'adaptResume', 'interpretProfile', 'proposeSource']);
  let command: JobAnalyzeCommand;
  let task: JobAnalysisRequest['task'];
  if (kind === 'proposeSource') {
    const url = jobSourceUrl(raw.url);
    const operations = list(raw.operations).map((value) => oneOf(value, JOB_SOURCE_OPERATIONS));
    if (!operations.length) throw new Error('Выберите необходимые операции площадки');
    command = { kind, url, operations };
    task = { kind: 'adapter-proposal', url, operations };
  } else {
    const profileRef = ref(raw.profile);
    const savedProfile = resolveJobVersion(current.data.profiles, profileRef);
    const includeNotes = kind === 'interpretProfile' || flag(raw.includeNotes);
    const profile = { ...savedProfile, notes: includeNotes ? savedProfile.notes : '' };
    if (kind === 'interpretProfile') {
      command = { kind, profile: profileRef };
      task = { kind: 'profile-interpretation', profile };
    } else {
      const vacancyRef = jobVacancyRef(raw.vacancy);
      if (!getVacancy) throw new JobFeatureUnavailable('Чтение вакансий через проверенное подключение ещё не доступно');
      const vacancy = await getVacancy(projectId, vacancyRef);
      const returned = jobVacancyRef(vacancy.reference);
      if (JSON.stringify(returned) !== JSON.stringify(vacancyRef)) throw new Error('Источник вернул другую версию вакансии');
      for (const field of ['title', 'text', 'company', 'location', 'employment'] as const) text(vacancy[field], field, true);
      if (!vacancy.text.trim())
        throw new JobFeatureUnavailable(
          'У сохранённой вакансии нет содержательного текста для анализа. Обновите её через разрешённый источник.',
        );
      if (kind === 'evaluateVacancy') {
        command = { kind, profile: profileRef, vacancy: vacancyRef, includeNotes };
        task = { kind: 'vacancy-evaluation', profile, vacancy };
      } else {
        const resumeRef = ref(raw.resume);
        const resume = resolveJobVersion(current.data.documents, resumeRef);
        if (resume.kind === 'cover-letter') throw new Error('Для основы выберите резюме');
        const selected = list(raw.facts).map(ref);
        const facts = selected.map((reference) => resolveJobVersion(current.data.facts, reference));
        if (facts.some((fact) => !fact.confirmed)) throw new Error('Перед анализом подтвердите выбранные факты');
        command = { kind, profile: profileRef, vacancy: vacancyRef, resume: resumeRef, facts: selected, includeNotes };
        task = { kind: 'resume-adaptation', vacancy, profile, facts, resume };
      }
    }
  }
  const request = { projectId, logicVersion: 'job-workspace-analysis-1', task };
  await authorizeProject();
  const result = await model.analyze(request);
  await authorizeProject();
  await model.assertAuthorized(request);
  const saved = store.update(projectId, expectedRevision, (data) => {
    const existing = data.analyses.find((entry) => entry.result.key === result.key);
    const identity = { id: existing?.id ?? randomUUID(), version: 1 };
    const lastRetrieval = {
      at: new Date().toISOString(),
      cacheHit: result.cacheHit,
      modelCalls: result.modelCalls,
      runnerCalls: result.runnerCalls,
    };
    if (existing) {
      // Older schema-3 development snapshots kept retrieval flags in result; restore known original metadata once.
      if (!existing.lastRetrieval) existing.result = originalJobExecution(existing.result);
      existing.lastRetrieval = lastRetrieval;
    } else data.analyses.push({ id: identity.id, command, result: originalJobExecution(result), lastRetrieval });
    data.history.push({ id: randomUUID(), at: new Date().toISOString(), kind: existing ? 'reuse-analysis' : kind, reference: identity });
    return identity;
  });
  return { ok: true, revision: saved.revision, reference: saved.result, analysis: result };
}
