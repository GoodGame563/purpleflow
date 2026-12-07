import type { Json, ValueSchema } from '@purpleflow/core';

/** Values are created only after the owner explicitly includes a field/item. */
export function newSchemaValue(schema: ValueSchema): Json {
  if (schema.type === 'object') return {};
  if (schema.type === 'array') return [];
  if (schema.enum) return schema.enum[0];
  if (schema.type === 'boolean') return false;
  if (schema.type === 'string') return '';
  return 0;
}
export function setSchemaProperty(value: Json, name: string, next: Json | undefined): Json {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
  if (next === undefined) delete record[name];
  else record[name] = next;
  return record;
}
/** Keep an invalid numeric draft visible as a string; core validation rejects it without coercion. */
export function schemaNumber(text: string): Json {
  if (!text.trim()) return text;
  const number = Number(text);
  return Number.isFinite(number) ? number : text;
}
