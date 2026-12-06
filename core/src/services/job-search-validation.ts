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
  for (const key of ['profiles', 'facts', 'documents', 'templates', 'history']) list(state[key]);
  for (const key of ['profiles', 'facts', 'documents', 'templates']) {
    const seen = new Set<string>();
    for (const item of list(state[key])) {
      const row = object(item);
      const identity = ref(row);
      const signature = JSON.stringify(identity);
      if (seen.has(signature)) throw new Error('Повтор версии в хранилище');
      seen.add(signature);
      text(row.createdAt, 'Дата');
      if (key === 'profiles') {
        text(row.name, 'Название');
        list(row.directions).forEach((v) => text(v, 'Направление'));
        list(row.preferences).forEach((v) => text(v, 'Предпочтение'));
        text(row.notes, 'Заметки', true);
        list(row.constraints).forEach((v) => {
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
        list(row.sections).forEach((v) => {
          const section = object(v);
          text(section.heading, 'Раздел');
          text(section.text, 'Текст');
          flag(section.confirmedByOwner);
          list(section.facts).forEach(ref);
        });
      } else {
        text(row.name, 'Название');
        list(row.fields).forEach((v) => {
          const field = object(v);
          text(field.key, 'Ключ');
          text(field.label, 'Подпись');
          text(field.heading, 'Раздел');
          flag(field.required);
        });
      }
    }
  }
  for (const value of list(state.history)) {
    const row = object(value);
    text(row.id, 'ID');
    text(row.at, 'Дата');
    text(row.kind, 'Действие');
    if (row.reference !== null) ref(row.reference);
  }
}
