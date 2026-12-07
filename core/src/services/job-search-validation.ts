import type { JobDocumentInput, JobWorkspaceData } from '../model/job-search.js';
import type { JobAnalysisHistory } from '../model/job-search-analysis.js';
import { assertPreparedApplications } from './job-search-applications-validation.js';
import { jobModelMeasurement } from './job-search-measurement.js';
import { JOB_SOURCE_OPERATIONS } from '../model/job-search-source-workspace.js';
import { validateJobSourceWorkspaceData } from './job-search-source-workspace.js';

import { object, text, integer, storedList, flag, oneOf, ref } from './job-search-values.js';
export { object, text, integer, list, storedList, flag, oneOf, ref } from './job-search-values.js';

export function assertModelDocumentOrigin(document: JobDocumentInput, analyses: JobAnalysisHistory[]): void {
  if (document.source !== 'model' && document.analysisKey === undefined) return;
  const origin = analyses.find((entry) => entry.result.key === document.analysisKey);
  if (!origin || origin.command.kind !== 'adaptResume' || origin.result.output.sections.length === 0)
    throw new Error('Для модельного варианта выберите сохранённое предложение резюме');
  if (document.source !== 'model') return; // An explicit owner edit retains the original task lineage, not a claim of fresh model generation.
  if (document.kind !== 'resume-variant') throw new Error('Модельное предложение относится к варианту резюме');
  const command = origin.command;
  if (
    document.base?.id !== command.resume.id ||
    document.base.version !== command.resume.version ||
    document.profile?.id !== command.profile.id ||
    document.profile.version !== command.profile.version ||
    !document.vacancy ||
    (['sourceId', 'accountId', 'id', 'version'] as const).some((field) => document.vacancy![field] !== command.vacancy[field])
  )
    throw new Error('Источник модельного варианта не соответствует основе, профилю или версии вакансии');
}
export function checkWorkspace(value: unknown, schema5Applications = false): asserts value is JobWorkspaceData {
  const state = object(value);
  for (const key of ['profiles', 'facts', 'documents', 'templates', 'history', 'analyses']) storedList(state[key]);
  for (const key of ['profiles', 'facts', 'documents', 'templates']) {
    const seen = new Set<string>();
    for (const item of storedList(state[key])) {
      const row = object(item);
      const identity = ref(row);
      const signature = JSON.stringify(identity);
      if (seen.has(signature)) throw new Error('Повтор версии в хранилище');
      seen.add(signature);
      text(row.createdAt, 'Дата');
      if (key === 'profiles') {
        text(row.name, 'Название');
        storedList(row.directions).forEach((v) => text(v, 'Направление'));
        storedList(row.preferences).forEach((v) => text(v, 'Предпочтение'));
        text(row.notes, 'Заметки', true);
        storedList(row.constraints).forEach((v) => {
          const rule = object(v);
          oneOf(rule.field, ['title', 'company', 'location', 'employment']);
          oneOf(rule.operator, ['contains', 'equals', 'excludes']);
          text(rule.value, 'Ограничение');
        });
      } else if (key === 'facts') {
        oneOf(row.kind, ['experience', 'project', 'achievement', 'skill', 'link']);
        text(row.title, 'Заголовок');
        text(row.text, 'Опыт');
        text(row.source, 'Источник', true);
        flag(row.confirmed);
      } else if (key === 'documents') {
        oneOf(row.kind, ['base-resume', 'resume-variant', 'cover-letter']);
        oneOf(row.source, ['owner', 'import', 'model']);
        if (row.analysisKey !== undefined) text(row.analysisKey, 'Анализ');
        text(row.title, 'Название');
        text(row.platform, 'Площадка', true);
        if (row.base !== null) ref(row.base);
        if (row.profile !== null) ref(row.profile);
        if (row.vacancy !== null) {
          const vacancy = object(row.vacancy);
          for (const field of ['sourceId', 'accountId', 'id', 'version']) text(vacancy[field], field);
        }
        storedList(row.sections).forEach((v) => {
          const section = object(v);
          text(section.heading, 'Раздел');
          text(section.text, 'Текст');
          flag(section.confirmedByOwner);
          storedList(section.facts).forEach(ref);
        });
      } else {
        text(row.name, 'Название');
        storedList(row.fields).forEach((v) => {
          const field = object(v);
          text(field.key, 'Ключ');
          text(field.label, 'Подпись');
          text(field.heading, 'Раздел');
          flag(field.required);
        });
      }
    }
  }
  for (const value of storedList(state.history)) {
    const row = object(value);
    text(row.id, 'ID');
    text(row.at, 'Дата');
    text(row.kind, 'Действие');
    if (row.reference !== null) ref(row.reference);
  }
  const typed = value as JobWorkspaceData;
  const key = (reference: { id: string; version: number }) => JSON.stringify([reference.id, reference.version]);
  const factKeys = new Set(typed.facts.map(key));
  const profileKeys = new Set(typed.profiles.map(key));
  const documents = new Map(typed.documents.map((document) => [key(document), document]));
  for (const document of typed.documents) {
    if (document.profile && !profileKeys.has(key(document.profile))) throw new Error('Документ ссылается на отсутствующую версию профиля');
    for (const section of document.sections)
      for (const reference of section.facts) {
        if (!factKeys.has(key(reference))) throw new Error('Документ ссылается на отсутствующую версию факта');
      }
    const visited = new Set<string>([key(document)]);
    let base = document.base;
    while (base) {
      const signature = key(base);
      if (visited.has(signature)) throw new Error('Циклическая основа документа');
      visited.add(signature);
      const source = documents.get(signature);
      if (!source) throw new Error('Документ ссылается на отсутствующую основу');
      base = source.base;
    }
  }
  for (const value of storedList(state.analyses)) {
    const row = object(value);
    text(row.id, 'ID анализа');
    const command = object(row.command);
    const kind = oneOf(command.kind, ['evaluateVacancy', 'adaptResume', 'interpretProfile', 'proposeSource']);
    if (kind === 'proposeSource') {
      const url = new URL(text(command.url, 'Площадка'));
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
        throw new Error('Некорректный адрес сохранённой площадки');
      storedList(command.operations).forEach((value) => oneOf(value, [...JOB_SOURCE_OPERATIONS, 'messages']));
    } else {
      if (!profileKeys.has(key(ref(command.profile)))) throw new Error('Анализ ссылается на отсутствующий профиль');
      if (kind !== 'interpretProfile') {
        flag(command.includeNotes);
        const vacancy = object(command.vacancy);
        for (const field of ['sourceId', 'accountId', 'id', 'version']) text(vacancy[field], field);
      }
      if (kind === 'adaptResume') {
        if (!documents.has(key(ref(command.resume)))) throw new Error('Анализ ссылается на отсутствующее резюме');
        storedList(command.facts)
          .map(ref)
          .forEach((reference) => {
            if (!factKeys.has(key(reference))) throw new Error('Анализ ссылается на отсутствующий факт');
          });
      }
    }
    const result = object(row.result);
    if (!/^[0-9a-f]{64}$/.test(text(result.key, 'Ключ анализа'))) throw new Error('Некорректный ключ анализа');
    text(result.createdAt, 'Дата анализа');
    flag(result.cacheHit);
    oneOf(result.reason, ['saved-inputs', 'new-inputs']);
    if (result.modelCalls !== null) integer(result.modelCalls);
    if (integer(result.runnerCalls) > 1) throw new Error('Некорректное число вызовов исполнителя');
    const output = object(result.output);
    text(output.summary, 'Результат анализа');
    if (
      output.score !== null &&
      (typeof output.score !== 'number' || !Number.isFinite(output.score) || output.score < 0 || output.score > 100)
    )
      throw new Error('Некорректная оценка');
    storedList(output.sections).forEach((value) => {
      const section = object(value);
      text(section.heading, 'Раздел');
      text(section.text, 'Текст');
      if (section.confirmedByOwner !== false) throw new Error('Модельное предложение не может быть подтверждено автоматически');
      storedList(section.facts)
        .map(ref)
        .forEach((reference) => {
          if (
            kind !== 'adaptResume' ||
            !storedList(command.facts)
              .map(ref)
              .some((fact) => key(fact) === key(reference)) ||
            !typed.facts.some((fact) => key(fact) === key(reference) && fact.confirmed)
          )
            throw new Error('Предложение ссылается на неподключённый подтверждённый факт');
        });
    });
    storedList(output.proposedConstraints).forEach((value) => {
      const rule = object(value);
      oneOf(rule.field, ['title', 'company', 'location', 'employment']);
      oneOf(rule.operator, ['contains', 'equals', 'excludes']);
      text(rule.value, 'Предлагаемое условие');
    });
    storedList(output.unsupportedClaims).forEach((value) => text(value, 'Неподтверждённое утверждение'));
    jobModelMeasurement(result.measurement);
    if (row.lastRetrieval !== undefined) {
      const retrieval = object(row.lastRetrieval);
      text(retrieval.at, 'Дата получения');
      flag(retrieval.cacheHit);
      if (retrieval.modelCalls !== null) integer(retrieval.modelCalls);
      if (integer(retrieval.runnerCalls) > 1) throw new Error('Некорректный счётчик получения результата');
    }
  }
  for (const document of typed.documents) {
    assertModelDocumentOrigin(document, typed.analyses);
  }
  assertPreparedApplications(typed, schema5Applications);
  const sourceData = validateJobSourceWorkspaceData(typed.sourceWorkspace);
  for (const link of sourceData.links) {
    if (link.kind !== 'proposal') continue;
    const source = sourceData.sources.find((item) => item.id === link.source.id && item.version === link.source.version)!;
    const analysis = typed.analyses.find((item) => item.result.key === link.proposalKey);
    if (
      !analysis ||
      analysis.command.kind !== 'proposeSource' ||
      analysis.command.url !== source.address ||
      JSON.stringify([...analysis.command.operations].sort()) !== JSON.stringify([...source.desiredOperations].sort())
    )
      throw new Error('Предложение источника не соответствует сохранённым адресу и операциям');
  }
}
