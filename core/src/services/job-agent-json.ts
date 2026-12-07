import type { AdapterOperationState, Json } from '../model/adapters.js';
import type {
  JobAgentJsonAuthority,
  JobAgentJsonOperation,
  JobAgentJsonPort,
  JobAgentJsonRequest,
  JobAgentJsonResponse,
} from '../model/job-agent-json.js';
import { parseUniqueJson } from '../adapters/manifest.js';

const MAX_BYTES = 64 * 1024;
const MAX_STRING_BYTES = 16 * 1024;
const MAX_DEPTH = 16;
const MAX_NODES = 4096;
const opaque = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const stableCode = /^[A-Z][A-Z0-9_]{0,63}$/;
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor']);
const states: readonly AdapterOperationState[] = [
  'queued',
  'ask',
  'blocked',
  'denied',
  'dispatching',
  'pending',
  'unknown',
  'absent',
  'succeeded',
  'rejected',
  'failed',
];
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
function invalid(): never {
  throw new Error('INVALID_AGENT_JSON');
}
function only(row: object, allowed: readonly string[]): void {
  if (Object.keys(row).some((key) => !allowed.includes(key))) invalid();
}
/** Bound recursion before either JSON parser; quoted brackets do not count as structure. */
function scanDepth(raw: string): void {
  let depth = 0,
    quoted = false,
    escaped = false;
  for (const char of raw) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') {
      if (++depth > MAX_DEPTH) invalid();
    } else if (char === '}' || char === ']') {
      if (--depth < 0) invalid();
    }
  }
  if (quoted || depth !== 0) invalid();
}
/** JSON data names are not authority. The host validates its operation schema and derives all context separately. */
function json(value: unknown): Json {
  let nodes = 0;
  const visit = (item: unknown, depth: number): Json => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) return invalid();
    if (item === null || typeof item === 'boolean') return item;
    if (typeof item === 'number') return Number.isFinite(item) ? item : invalid();
    if (typeof item === 'string') return Buffer.byteLength(item, 'utf8') <= MAX_STRING_BYTES ? item : invalid();
    if (!item || typeof item !== 'object' || Object.getOwnPropertySymbols(item).length) return invalid();
    if (Array.isArray(item)) {
      const keys = Object.getOwnPropertyNames(item);
      if (Object.getPrototypeOf(item) !== Array.prototype || keys.length !== item.length + 1 || keys.at(-1) !== 'length') return invalid();
      return keys.slice(0, -1).map((key, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
        if (key !== String(index) || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return invalid();
        return visit(descriptor.value, depth + 1);
      });
    }
    if (![Object.prototype, null].includes(Object.getPrototypeOf(item))) return invalid();
    const result: Record<string, Json> = {};
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(item))) {
      if (
        forbiddenKeys.has(key) ||
        !descriptor.enumerable ||
        !Object.hasOwn(descriptor, 'value') ||
        Buffer.byteLength(key, 'utf8') > MAX_STRING_BYTES
      )
        return invalid();
      result[key] = visit(descriptor.value, depth + 1);
    }
    return result;
  };
  const result = visit(value, 0);
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_BYTES) return invalid();
  return result;
}
function parse(raw: string): JobAgentJsonRequest {
  if (typeof raw !== 'string' || raw.length > MAX_BYTES || Buffer.byteLength(raw, 'utf8') > MAX_BYTES) return invalid();
  scanDepth(raw);
  // Keep the native parsed value: the duplicate-aware parser's serialization normalizes non-finite numbers.
  const row = json(JSON.parse(raw));
  parseUniqueJson(raw);
  if (!record(row) || row.protocol !== 1 || typeof row.intent !== 'string' || !opaque.test(row.intent)) return invalid();
  if (row.action === 'get') {
    only(row, ['protocol', 'action', 'intent']);
    return { protocol: 1, action: 'get', intent: row.intent };
  }
  if (row.action !== 'invoke' || typeof row.operationRef !== 'string' || !opaque.test(row.operationRef) || !Object.hasOwn(row, 'input'))
    return invalid();
  only(row, ['protocol', 'action', 'operationRef', 'input', 'intent']);
  return { protocol: 1, action: 'invoke', operationRef: row.operationRef, input: row.input as Json, intent: row.intent };
}
function operation(value: unknown): JobAgentJsonOperation {
  const row = json(value);
  if (!record(row)) return invalid();
  only(row, ['key', 'seq', 'state', 'code', 'output']);
  if (
    typeof row.key !== 'string' ||
    !opaque.test(row.key) ||
    !Number.isSafeInteger(row.seq) ||
    Number(row.seq) < 0 ||
    !states.includes(row.state as AdapterOperationState)
  )
    return invalid();
  if (Object.hasOwn(row, 'code') && (typeof row.code !== 'string' || !stableCode.test(row.code))) return invalid();
  return {
    key: row.key,
    seq: Number(row.seq),
    state: row.state as AdapterOperationState,
    ...(Object.hasOwn(row, 'code') ? { code: row.code as string } : {}),
    ...(Object.hasOwn(row, 'output') ? { output: row.output as Json } : {}),
  };
}
function thenable(value: unknown): boolean {
  if (value && (typeof value === 'object' || typeof value === 'function') && 'then' in value && typeof value.then === 'function') {
    void Promise.resolve(value).catch(() => {});
    return true;
  }
  return false;
}
class AccessChanged extends Error {}
function assertCurrent(authority: JobAgentJsonAuthority): void {
  try {
    const result = authority.assertCurrent();
    if (thenable(result) || result !== undefined) throw new AccessChanged();
  } catch {
    throw new AccessChanged();
  }
}
const failure = (code: Extract<JobAgentJsonResponse, { ok: false }>['code'], intent?: string): JobAgentJsonResponse => ({
  protocol: 1,
  ok: false,
  code,
  ...(intent === undefined ? {} : { intent }),
});

/** DI-only protocol leaf. No process, server, journal, grant, approval or retry is created here. */
export async function dispatchJobAgentJson(raw: string, ports: JobAgentJsonPort): Promise<JobAgentJsonResponse> {
  let request: JobAgentJsonRequest;
  try {
    request = parse(raw);
  } catch {
    return failure('invalid');
  }
  let authority: JobAgentJsonAuthority;
  try {
    if (!ports || typeof ports.captureAuthority !== 'function' || typeof ports[request.action] !== 'function')
      return failure('unavailable', request.intent);
    authority = ports.captureAuthority();
    if (thenable(authority) || !authority || typeof authority.assertCurrent !== 'function') return failure('unavailable', request.intent);
    assertCurrent(authority);
  } catch {
    return failure('forbidden', request.intent);
  }
  let invoked = false;
  try {
    assertCurrent(authority);
    let reply: unknown;
    if (request.action === 'invoke') {
      invoked = true;
      reply = await ports.invoke(request.operationRef, request.input, request.intent);
    } else reply = await ports.get(request.intent);
    assertCurrent(authority);
    if (request.action === 'get' && reply === null) return failure('unknown', request.intent);
    const response: JobAgentJsonResponse = { protocol: 1, ok: true, operation: operation(reply) };
    json(response);
    assertCurrent(authority);
    return response;
  } catch (error) {
    if (invoked) return failure('unknown', request.intent);
    try {
      assertCurrent(authority);
    } catch {
      return failure('forbidden', request.intent);
    }
    return failure(error instanceof AccessChanged ? 'forbidden' : 'unavailable', request.intent);
  }
}
