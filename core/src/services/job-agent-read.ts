import type { AdapterOperationState } from '../model/adapters.js';
import type { JobAgentJsonResponse } from '../model/job-agent-json.js';
import { parseUniqueJson } from '../adapters/manifest.js';

export type JobAgentCollection = 'vacancy' | 'recruiter-message' | 'mail' | 'queue' | 'rules';
export type JobAgentReadRequest =
  | { action: 'list'; collection: JobAgentCollection; cursor?: string; limit?: number }
  | { action: 'get'; ref: string }
  | { action: 'adapter-read'; operationRef: string; intent: string }
  | { action: 'adapter-result'; intent: string };
export type JobAgentReadRow =
  | { kind: 'vacancy'; ref: string; title: string; company: string; text?: string }
  | {
      kind: 'recruiter-message' | 'mail';
      ref: string;
      title: string;
      direction: 'incoming' | 'outgoing' | 'unknown';
      updatedAt: string | null;
      text?: string;
    }
  | { kind: 'queue'; ref: string; title: string; status: string; nextStep: string | null }
  | {
      kind: 'rules';
      ref: string;
      ruleVersion: number | string;
      recordKind: 'vacancy' | 'recruiter-message' | 'mail';
      category: string;
      status?: string;
      nextStep?: string | null;
    };
export interface JobAgentReadPage {
  rows: readonly JobAgentReadRow[];
  next: string | null;
  truncated: boolean;
}
export type JobAgentReadResponse =
  | ({ ok: true } & JobAgentReadPage)
  | { ok: true; operation: { key: string; seq: number; state: AdapterOperationState; code?: string; output?: JobAgentReadPage } }
  | { ok: false; code: 'invalid' | 'forbidden' | 'unavailable' | 'unknown'; intent?: string };
export interface JobAgentReadAuthority {
  assertCurrent(): void;
}
export interface JobAgentReadPorts {
  captureAuthority(): JobAgentReadAuthority;
  list(collection: JobAgentCollection, page: Readonly<{ cursor?: string; limit: number; maxBytes: 65536 }>): Promise<unknown>;
  get(ref: string): Promise<unknown | null>;
  adapterRead(operationRef: string, intent: string): Promise<JobAgentJsonResponse>;
  adapterResult(intent: string): Promise<JobAgentJsonResponse>;
}

const MAX_BYTES = 64 * 1024;
const opaque = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const collections = new Set<JobAgentCollection>(['vacancy', 'recruiter-message', 'mail', 'queue', 'rules']);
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
const codes = new Set(['invalid', 'forbidden', 'unavailable', 'unknown']);
const ownRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor']);
class Invalid extends Error {}
class Forbidden {}
function thenable(value: unknown): boolean {
  try {
    if (value && (typeof value === 'object' || typeof value === 'function') && 'then' in value && typeof value.then === 'function') {
      void Promise.resolve(value).catch(() => {});
      return true;
    }
  } catch {
    return true;
  }
  return false;
}
function assertCurrent(authority: JobAgentReadAuthority): void {
  try {
    const result = authority.assertCurrent();
    if (thenable(result) || result !== undefined) throw new Forbidden();
  } catch {
    throw new Forbidden();
  }
}
function safeString(value: unknown, max: number, bytes = false): string {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
  )
    throw new Invalid();
  if ((bytes ? Buffer.byteLength(value, 'utf8') : [...value].length) > max) throw new Invalid();
  return value;
}
function opaqueString(value: unknown): string {
  if (typeof value !== 'string' || !opaque.test(value)) throw new Invalid();
  return value;
}
function dataObject(value: unknown): Record<string, unknown> {
  if (!ownRecord(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length)
    throw new Invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const result: Record<string, unknown> = {};
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (forbiddenKeys.has(key) || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Invalid();
    result[key] = descriptor.value;
  }
  return result;
}
function exactKeys(row: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  if (
    required.some((key) => !Object.hasOwn(row, key)) ||
    Object.keys(row).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw new Invalid();
}
function request(raw: string): JobAgentReadRequest {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_BYTES) throw new Invalid();
  // Limit structural nesting before invoking either JSON parser.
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
      if (++depth > 8) throw new Invalid();
    } else if (char === '}' || char === ']') {
      if (--depth < 0) throw new Invalid();
    }
  }
  if (quoted || depth !== 0) throw new Invalid();
  parseUniqueJson(raw);
  const row = dataObject(JSON.parse(raw));
  if (row.action === 'list') {
    exactKeys(row, ['action', 'collection'], ['cursor', 'limit']);
    if (typeof row.collection !== 'string' || !collections.has(row.collection as JobAgentCollection)) throw new Invalid();
    const limit = row.limit === undefined ? 20 : row.limit;
    if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 50) throw new Invalid();
    const cursor = row.cursor === undefined ? undefined : opaqueString(row.cursor);
    return {
      action: 'list',
      collection: row.collection as JobAgentCollection,
      ...(cursor === undefined ? {} : { cursor }),
      limit: limit as number,
    };
  }
  if (row.action === 'get') {
    exactKeys(row, ['action', 'ref']);
    return { action: 'get', ref: opaqueString(row.ref) };
  }
  if (row.action === 'adapter-read') {
    exactKeys(row, ['action', 'operationRef', 'intent']);
    return { action: 'adapter-read', operationRef: opaqueString(row.operationRef), intent: opaqueString(row.intent) };
  }
  if (row.action === 'adapter-result') {
    exactKeys(row, ['action', 'intent']);
    return { action: 'adapter-result', intent: opaqueString(row.intent) };
  }
  throw new Invalid();
}
function rowProjection(value: unknown): JobAgentReadRow {
  const row = dataObject(value);
  const kind = row.kind;
  const ref = opaqueString(row.ref);
  if (kind === 'vacancy') {
    if (typeof row.company !== 'string') throw new Invalid();
    return {
      kind,
      ref,
      title: safeString(row.title, 512),
      company: safeString(row.company, 512),
      ...(Object.hasOwn(row, 'text') ? { text: safeString(row.text, 8192, true) } : {}),
    };
  }
  if (kind === 'recruiter-message' || kind === 'mail') {
    const title = safeString(row.title, 512);
    if (typeof row.direction !== 'string' || !['incoming', 'outgoing', 'unknown'].includes(row.direction)) throw new Invalid();
    const updatedAt = row.updatedAt;
    if (
      updatedAt !== null &&
      (typeof updatedAt !== 'string' ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(updatedAt) ||
        new Date(updatedAt).toISOString() !== updatedAt)
    )
      throw new Invalid();
    return {
      kind,
      ref,
      title,
      direction: row.direction as 'incoming' | 'outgoing' | 'unknown',
      updatedAt: updatedAt as string | null,
      ...(Object.hasOwn(row, 'text') ? { text: safeString(row.text, 8192, true) } : {}),
    };
  }
  if (kind === 'queue') {
    const title = safeString(row.title, 512);
    if (row.nextStep !== null && typeof row.nextStep !== 'string') throw new Invalid();
    return {
      kind,
      ref,
      title,
      status: safeString(row.status, 128),
      nextStep: row.nextStep === null ? null : safeString(row.nextStep, 1024),
    };
  }
  if (kind === 'rules') {
    if (
      (!(typeof row.ruleVersion === 'number' && Number.isSafeInteger(row.ruleVersion) && row.ruleVersion > 0) &&
        !(typeof row.ruleVersion === 'string' && opaque.test(row.ruleVersion))) ||
      typeof row.recordKind !== 'string' ||
      !['vacancy', 'recruiter-message', 'mail'].includes(row.recordKind)
    )
      throw new Invalid();
    if (Object.hasOwn(row, 'nextStep') && row.nextStep !== null && typeof row.nextStep !== 'string') throw new Invalid();
    return {
      kind,
      ref,
      ruleVersion: row.ruleVersion as number | string,
      recordKind: row.recordKind as 'vacancy' | 'recruiter-message' | 'mail',
      category: safeString(row.category, 128),
      ...(Object.hasOwn(row, 'status') ? { status: safeString(row.status, 128) } : {}),
      ...(Object.hasOwn(row, 'nextStep') ? { nextStep: row.nextStep === null ? null : safeString(row.nextStep, 1024) } : {}),
    };
  }
  throw new Invalid();
}
function pageProjection(value: unknown, maxRows: number): JobAgentReadPage {
  const row = dataObject(value);
  exactKeys(row, ['rows', 'next', 'truncated']);
  const rows = row.rows;
  if (
    !Array.isArray(rows) ||
    Object.getPrototypeOf(rows) !== Array.prototype ||
    Object.getOwnPropertySymbols(rows).length ||
    rows.length > maxRows
  )
    throw new Invalid();
  const descriptors = Object.getOwnPropertyDescriptors(rows);
  if (
    Object.keys(descriptors).length !== rows.length + 1 ||
    Object.keys(descriptors).some((key, index) => key !== (index === rows.length ? 'length' : String(index))) ||
    Object.values(descriptors).some(
      (descriptor) => (descriptor.enumerable === false && descriptor.value !== rows.length) || !Object.hasOwn(descriptor, 'value'),
    )
  )
    throw new Invalid();
  if ((row.next !== null && (typeof row.next !== 'string' || !opaque.test(row.next))) || typeof row.truncated !== 'boolean')
    throw new Invalid();
  const result: JobAgentReadPage = {
    rows: rows.map((item) => rowProjection(item)),
    next: row.next as string | null,
    truncated: row.truncated,
  };
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_BYTES) throw new Invalid();
  return result;
}
function collectionKind(collection: JobAgentCollection): JobAgentReadRow['kind'] {
  return collection;
}
function responseFailure(code: 'invalid' | 'forbidden' | 'unavailable' | 'unknown', intent?: string): JobAgentReadResponse {
  return { ok: false, code, ...(intent === undefined ? {} : { intent }) };
}
function adapterOperation(value: JobAgentJsonResponse, intent: string): JobAgentReadResponse {
  const row = dataObject(value);
  if (row.protocol !== 1 || typeof row.ok !== 'boolean') throw new Invalid();
  if (!row.ok) {
    if (typeof row.code !== 'string' || !codes.has(row.code)) throw new Invalid();
    return responseFailure(row.code as 'invalid' | 'forbidden' | 'unavailable' | 'unknown', intent);
  }
  exactKeys(row, ['protocol', 'ok', 'operation']);
  const operation = dataObject(row.operation);
  exactKeys(operation, ['key', 'seq', 'state'], ['code', 'output']);
  const key = opaqueString(operation.key);
  if (
    !Number.isSafeInteger(operation.seq) ||
    (operation.seq as number) < 0 ||
    typeof operation.state !== 'string' ||
    !states.includes(operation.state as AdapterOperationState)
  )
    throw new Invalid();
  const result: { key: string; seq: number; state: AdapterOperationState; code?: string; output?: JobAgentReadPage } = {
    key,
    seq: operation.seq as number,
    state: operation.state as AdapterOperationState,
  };
  if (Object.hasOwn(operation, 'code')) {
    if (typeof operation.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(operation.code)) throw new Invalid();
    result.code = operation.code;
  }
  if (Object.hasOwn(operation, 'output')) result.output = pageProjection(operation.output, 50);
  return { ok: true, operation: result };
}

/** Closed DTO projection and synchronous authority checks around host-owned scoped reads. */
export async function dispatchJobAgentRead(raw: string, ports: JobAgentReadPorts): Promise<JobAgentReadResponse> {
  let parsed: JobAgentReadRequest;
  try {
    parsed = request(raw);
  } catch {
    return responseFailure('invalid');
  }
  const intent = parsed.action === 'adapter-result' || parsed.action === 'adapter-read' ? parsed.intent : undefined;
  let authority: JobAgentReadAuthority;
  try {
    if (!ports || typeof ports.captureAuthority !== 'function') return responseFailure('unavailable', intent);
    const captured: unknown = ports.captureAuthority();
    if (thenable(captured) || !captured || typeof (captured as JobAgentReadAuthority).assertCurrent !== 'function')
      return responseFailure('unavailable', intent);
    authority = captured as JobAgentReadAuthority;
    assertCurrent(authority);
  } catch {
    return responseFailure('forbidden', intent);
  }
  let enteredAdapter = false;
  try {
    assertCurrent(authority);
    let value: unknown;
    if (parsed.action === 'list') {
      if (typeof ports.list !== 'function') return responseFailure('unavailable');
      value = await ports.list(parsed.collection, {
        ...(parsed.cursor ? { cursor: parsed.cursor } : {}),
        limit: parsed.limit!,
        maxBytes: MAX_BYTES as 65536,
      });
    } else if (parsed.action === 'get') {
      if (typeof ports.get !== 'function') return responseFailure('unavailable');
      value = await ports.get(parsed.ref);
    } else if (parsed.action === 'adapter-read') {
      if (typeof ports.adapterRead !== 'function') return responseFailure('unavailable', parsed.intent);
      enteredAdapter = true;
      value = await ports.adapterRead(parsed.operationRef, parsed.intent);
    } else {
      if (typeof ports.adapterResult !== 'function') return responseFailure('unavailable', parsed.intent);
      value = await ports.adapterResult(parsed.intent);
    }
    assertCurrent(authority);
    let result: JobAgentReadResponse;
    if (parsed.action === 'list') {
      const page = pageProjection(value, parsed.limit!);
      if (page.rows.some((item) => item.kind !== collectionKind(parsed.collection))) throw new Invalid();
      result = { ok: true, ...page };
    } else if (parsed.action === 'get') {
      if (value === null) result = responseFailure('forbidden');
      else {
        const page = pageProjection({ rows: [value], next: null, truncated: false }, 1);
        if (page.rows[0]?.ref !== parsed.ref) throw new Invalid();
        result = { ok: true, ...page };
      }
    } else result = adapterOperation(value as JobAgentJsonResponse, parsed.intent);
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_BYTES) throw new Invalid();
    assertCurrent(authority);
    return result;
  } catch (error) {
    if (error instanceof Forbidden) return enteredAdapter ? responseFailure('unknown', intent) : responseFailure('forbidden', intent);
    try {
      assertCurrent(authority);
    } catch {
      return enteredAdapter ? responseFailure('unknown', intent) : responseFailure('forbidden', intent);
    }
    return enteredAdapter ? responseFailure('unknown', intent) : responseFailure('unavailable', intent);
  }
}
