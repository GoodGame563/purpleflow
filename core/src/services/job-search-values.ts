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
export function storedList(value: unknown): unknown[] {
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
