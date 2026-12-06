import type { JobAnalysisRequest, JobAnalysisTask, JobAnalysisVacancy } from '../model/job-search-analysis.js';
import type { JobDocument, JobProfile } from '../model/job-search.js';
import { flag, list, object, oneOf, ref, text } from './job-search-validation.js';
import { JOB_SOURCE_OPERATIONS } from '../model/job-search-source-workspace.js';

/** Closed projection: an extra property in a stored/imported DTO cannot reach a model or its cache key. */
export function projectJobAnalysis(value: unknown): JobAnalysisRequest {
  const request = object(value);
  const raw = object(request.task);
  const kind = oneOf(raw.kind, ['vacancy-evaluation', 'resume-adaptation', 'profile-interpretation', 'adapter-proposal']);
  const vacancy = (value: unknown): JobAnalysisVacancy => {
    const row = object(value);
    const reference = object(row.reference);
    return {
      reference: {
        sourceId: text(reference.sourceId, 'Источник'),
        accountId: text(reference.accountId, 'Аккаунт'),
        id: text(reference.id, 'Вакансия'),
        version: text(reference.version, 'Версия вакансии'),
      },
      title: text(row.title, 'Заголовок', true),
      text: text(row.text, 'Текст', true),
      company: text(row.company, 'Компания', true),
      location: text(row.location, 'Место', true),
      employment: text(row.employment, 'Занятость', true),
    };
  };
  const profile = (value: unknown): JobProfile => {
    const row = object(value);
    return {
      ...ref(row),
      createdAt: text(row.createdAt, 'Дата'),
      name: text(row.name, 'Название'),
      directions: list(row.directions).map((v) => text(v, 'Направление')),
      constraints: list(row.constraints).map((value) => {
        const rule = object(value);
        return {
          field: oneOf(rule.field, ['title', 'company', 'location', 'employment']),
          operator: oneOf(rule.operator, ['contains', 'equals', 'excludes']),
          value: text(rule.value, 'Ограничение'),
        };
      }),
      preferences: list(row.preferences).map((v) => text(v, 'Предпочтение')),
      notes: text(row.notes, 'Выбранные заметки', true),
    };
  };
  const document = (value: unknown): JobDocument => {
    const row = object(value);
    return {
      ...ref(row),
      createdAt: text(row.createdAt, 'Дата'),
      title: text(row.title, 'Название'),
      kind: oneOf(row.kind, ['base-resume', 'resume-variant', 'cover-letter']),
      source: oneOf(row.source, ['owner', 'import', 'model']),
      ...(row.analysisKey === undefined ? {} : { analysisKey: text(row.analysisKey, 'Анализ') }),
      base: row.base === null ? null : ref(row.base),
      profile: row.profile === null ? null : ref(row.profile),
      vacancy:
        row.vacancy === null
          ? null
          : vacancy({ reference: row.vacancy, title: '', text: '', company: '', location: '', employment: '' }).reference,
      platform: text(row.platform, 'Площадка', true),
      sections: list(row.sections).map((value) => {
        const section = object(value);
        return {
          heading: text(section.heading, 'Раздел'),
          text: text(section.text, 'Текст'),
          facts: list(section.facts).map(ref),
          confirmedByOwner: flag(section.confirmedByOwner),
        };
      }),
    };
  };
  let task: JobAnalysisTask;
  if (kind === 'adapter-proposal') {
    const url = new URL(text(raw.url, 'Площадка'));
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      throw new Error('Адрес площадки должен быть HTTPS без секретов и параметров');
    task = { kind, url: url.href, operations: list(raw.operations).map((v) => oneOf(v, [...JOB_SOURCE_OPERATIONS, 'messages'])) };
  } else if (kind === 'profile-interpretation') task = { kind, profile: profile(raw.profile) };
  else if (kind === 'vacancy-evaluation') task = { kind, profile: profile(raw.profile), vacancy: vacancy(raw.vacancy) };
  else
    task = {
      kind,
      profile: profile(raw.profile),
      vacancy: vacancy(raw.vacancy),
      resume: document(raw.resume),
      facts: list(raw.facts).map((value) => {
        const fact = object(value);
        return {
          ...ref(fact),
          createdAt: text(fact.createdAt, 'Дата'),
          kind: oneOf(fact.kind, ['experience', 'project', 'achievement', 'skill', 'link']),
          title: text(fact.title, 'Заголовок'),
          text: text(fact.text, 'Опыт'),
          source: text(fact.source, 'Источник', true),
          confirmed: flag(fact.confirmed),
        };
      }),
    };
  return { projectId: text(request.projectId, 'Проект'), logicVersion: text(request.logicVersion, 'Версия анализа'), task };
}
