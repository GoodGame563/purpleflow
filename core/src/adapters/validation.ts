import type { AdapterBinding, AdapterCall, Json } from '../model/adapters.js';
import { canonical } from './schema.js';

export class AdapterInputError extends Error {
  readonly code = 'ADAPTER_BAD_REQUEST';
  constructor() {
    super('ADAPTER_BAD_REQUEST');
    this.name = 'AdapterInputError';
  }
}
const invalid = (): never => {
  throw new AdapterInputError();
};
function json(value: unknown, depth = 0): value is Json {
  if (depth > 16) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return Array.from(value).every((item) => json(item, depth + 1));
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  return (
    Object.getOwnPropertySymbols(value).length === 0 &&
    Object.entries(value).every(([key, item]) => !['__proto__', 'prototype', 'constructor'].includes(key) && json(item, depth + 1))
  );
}

/** Validate before intent lookup or journal writes, and detach mutable caller objects. */
export function parseAdapterCall(value: unknown, intent: true): AdapterCall;
export function parseAdapterCall(value: unknown, intent?: false): AdapterBinding;
export function parseAdapterCall(value: unknown, intent = false): AdapterBinding | AdapterCall {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const record = value as Record<string, unknown>;
  const expected = intent ? 'connectionId,input,intent,operation,revision' : 'connectionId,input,operation,revision';
  if (Object.keys(record).sort().join(',') !== expected) return invalid();
  if (
    typeof record.connectionId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.connectionId)
  )
    return invalid();
  for (const key of intent ? ['revision', 'operation', 'intent'] : ['revision', 'operation']) {
    const text = record[key];
    if (typeof text !== 'string' || !text.trim() || text.length > 512 || text.includes('\0')) return invalid();
  }
  if (
    !/^[a-z][a-z0-9-]{0,63}$/.test(record.operation as string) ||
    !json(record.input) ||
    Buffer.byteLength(canonical(record.input)) > 1024 * 1024
  )
    return invalid();
  return structuredClone(record) as unknown as AdapterBinding | AdapterCall;
}
