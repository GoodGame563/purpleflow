import type { JobWorkspaceData } from '../model/job-search.js';

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Ожидался объект');
  return value as Record<string, unknown>;
}
export function text(value: unknown, name: string, empty = false): string {
  if (typeof value !== 'string' || value.length > 100_000 || (!empty && !value.trim())) throw new Error(`Проверьте поле «${name}»`);
  return value;
}
export function integer(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error('Некорректная версия');
  return Number(value);
}
export function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > 10_000) throw new Error('Некорректный список');
  return value;
}
function storedList(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Повреждён список в хранилище');
  return value;
}
export function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Требуется явный выбор');
  return value;
}
export function oneOf<T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T)) throw new Error('Неподдерживаемое значение');
  return value as T;
}
export function ref(value: unknown): { id: string; version: number } {
  const row = object(value);
  const version = integer(row.version);
  if (version < 1) throw new Error('Некорректная версия');
  return { id: text(row.id, 'ID'), version };
}
export function checkWorkspace(value: unknown): asserts value is JobWorkspaceData {
  const state = object(value);
  for (const key of ['profiles', 'facts', 'documents', 'templates', 'history']) storedList(state[key]);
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
        oneOf(row.source, ['owner', 'import']);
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
}
