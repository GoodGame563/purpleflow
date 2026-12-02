import type { AdapterIssue, Json, ValueSchema } from '../model/adapters.js';

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const pointer = (base: string, key: string | number) => `${base}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor']);
const scalarType = (v: unknown) => (v === null ? 'null' : typeof v);

export function inspectSchema(schema: unknown): AdapterIssue | null {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || (schema as { type?: unknown }).type !== 'object')
    return { code: 'SCHEMA', path: '' };
  return schemaIssue(schema);
}

function schemaIssue(schema: unknown, path = '', depth = 0): AdapterIssue | null {
  if (depth > 16 || !schema || typeof schema !== 'object' || Array.isArray(schema)) return { code: 'SCHEMA', path };
  const s = schema as Record<string, unknown>;
  if (Object.keys(s).some((k) => forbiddenKeys.has(k))) return { code: 'SCHEMA', path };
  const type = s.type;
  if (typeof type !== 'string') return { code: 'SCHEMA', path: pointer(path, 'type') };
  const common = ['type', 'title', 'description'];
  if (s.title !== undefined && (typeof s.title !== 'string' || /<\/?[a-z][^>]*>/i.test(s.title)))
    return { code: 'SCHEMA', path: pointer(path, 'title') };
  if (s.description !== undefined && (typeof s.description !== 'string' || /<\/?[a-z][^>]*>/i.test(s.description)))
    return { code: 'SCHEMA', path: pointer(path, 'description') };
  if (type === 'object') {
    if (
      Object.keys(s).some((k) => ![...common, 'properties', 'required', 'additionalProperties'].includes(k)) ||
      s.additionalProperties !== false ||
      !s.properties ||
      typeof s.properties !== 'object' ||
      Array.isArray(s.properties) ||
      !Array.isArray(s.required)
    )
      return { code: 'SCHEMA', path };
    const props = s.properties as Record<string, unknown>;
    if (Object.keys(props).some((k) => forbiddenKeys.has(k))) return { code: 'SCHEMA', path: pointer(path, 'properties') };
    const seen = new Set<string>();
    for (let i = 0; i < s.required.length; i++) {
      const key = s.required[i];
      if (typeof key !== 'string' || seen.has(key) || !own(props, key))
        return { code: 'SCHEMA', path: pointer(pointer(path, 'required'), i) };
      seen.add(key);
    }
    for (const [k, child] of Object.entries(props)) {
      const issue = schemaIssue(child, pointer(pointer(path, 'properties'), k), depth + 1);
      if (issue) return issue;
    }
    return null;
  }
  if (type === 'array') {
    if (Object.keys(s).some((k) => ![...common, 'items'].includes(k)) || !own(s, 'items')) return { code: 'SCHEMA', path };
    return schemaIssue(s.items, pointer(path, 'items'), depth + 1);
  }
  if (!['string', 'boolean', 'integer', 'number'].includes(String(type)) || Object.keys(s).some((k) => ![...common, 'enum'].includes(k)))
    return { code: 'SCHEMA', path };
  if (s.enum !== undefined) {
    if (!Array.isArray(s.enum) || s.enum.length === 0) return { code: 'SCHEMA', path: pointer(path, 'enum') };
    let expected: string | undefined;
    for (let i = 0; i < s.enum.length; i++) {
      const v = s.enum[i];
      const actual = scalarType(v);
      if (!['string', 'number', 'boolean'].includes(actual) || (actual === 'number' && !Number.isFinite(v)))
        return { code: 'SCHEMA', path: pointer(pointer(path, 'enum'), i) };
      if (expected !== undefined && actual !== expected) return { code: 'SCHEMA', path: pointer(pointer(path, 'enum'), i) };
      expected = actual;
    }
    const type = s.type;
    const enumMatches =
      type === 'string'
        ? expected === 'string'
        : type === 'boolean'
          ? expected === 'boolean'
          : expected === 'number' && (type !== 'integer' || s.enum.every((v) => Number.isSafeInteger(v)));
    if (!enumMatches) return { code: 'SCHEMA', path: pointer(path, 'enum') };
  }
  return null;
}

export function validate(schema: unknown, value: unknown): AdapterIssue | null {
  const invalid = inspectSchema(schema);
  if (invalid) return invalid;
  const visit = (s: ValueSchema, v: unknown, path: string, depth: number): AdapterIssue | null => {
    if (depth > 16) return { code: 'SCHEMA', path };
    if (s.type === 'object') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return { code: 'SCHEMA', path };
      const obj = v as Record<string, unknown>;
      for (const key of Object.keys(obj)) {
        if (forbiddenKeys.has(key) || !own(s.properties, key)) return { code: 'SCHEMA', path: pointer(path, key) };
      }
      for (const key of s.required) if (!own(obj, key)) return { code: 'SCHEMA', path: pointer(path, key) };
      for (const [key, child] of Object.entries(s.properties))
        if (own(obj, key)) {
          const issue = visit(child, obj[key], pointer(path, key), depth + 1);
          if (issue) return issue;
        }
      return null;
    }
    if (s.type === 'array') {
      if (!Array.isArray(v)) return { code: 'SCHEMA', path };
      for (let i = 0; i < v.length; i++) {
        const issue = visit(s.items, v[i], pointer(path, i), depth + 1);
        if (issue) return issue;
      }
      return null;
    }
    const good =
      s.type === 'string'
        ? typeof v === 'string'
        : s.type === 'boolean'
          ? typeof v === 'boolean'
          : s.type === 'integer'
            ? typeof v === 'number' && Number.isSafeInteger(v)
            : typeof v === 'number' && Number.isFinite(v);
    if (!good || (s.enum && !s.enum.some((x) => Object.is(x, v)))) return { code: 'SCHEMA', path };
    return null;
  };
  return visit(schema as ValueSchema, value, '', 0);
}

export function canonical(value: Json): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('invalid JSON number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v)).join(',')}]`;
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}
