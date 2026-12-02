import { TextDecoder } from 'node:util';
import type { AdapterEventKind, AdapterManifest, AdapterOperation, AdapterIssue, Json, ValueSchema } from '../model/adapters.js';
import { inspectSchema } from './schema.js';

const idPattern = /^[a-z][a-z0-9-]{0,63}$/;
const pointer = (base: string, key: string | number) => `${base}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;
const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const only = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every((k) => keys.includes(k));
const arrStrings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Parse JSON while preserving duplicate-key detection (JSON.parse by itself silently accepts duplicates). */
export function parseUniqueJson(text: string): unknown {
  let i = 0;
  const ws = () => {
    while (/[ \t\r\n]/.test(text[i] ?? '') && i < text.length) i++;
  };
  const quoted = (): string => {
    const start = i++;
    while (i < text.length) {
      if (text[i] === '\\') {
        i += 2;
        continue;
      }
      if (text[i++] === '"') return JSON.parse(text.slice(start, i)) as string;
    }
    throw new Error('JSON');
  };
  const value = (): unknown => {
    ws();
    if (text[i] === '{') {
      i++;
      ws();
      const out: Record<string, unknown> = Object.create(null);
      const seen = new Set<string>();
      if (text[i] === '}') {
        i++;
        return out;
      }
      while (i < text.length) {
        ws();
        if (text[i] !== '"') throw new Error('JSON');
        const key = quoted();
        if (seen.has(key)) throw new Error('DUPLICATE_KEY');
        seen.add(key);
        ws();
        if (text[i++] !== ':') throw new Error('JSON');
        out[key] = value();
        ws();
        if (text[i] === '}') {
          i++;
          return out;
        }
        if (text[i++] !== ',') throw new Error('JSON');
      }
      throw new Error('JSON');
    }
    if (text[i] === '[') {
      i++;
      ws();
      const out: unknown[] = [];
      if (text[i] === ']') {
        i++;
        return out;
      }
      while (i < text.length) {
        out.push(value());
        ws();
        if (text[i] === ']') {
          i++;
          return out;
        }
        if (text[i++] !== ',') throw new Error('JSON');
      }
      throw new Error('JSON');
    }
    if (text[i] === '"') return quoted();
    const rest = text.slice(i);
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rest);
    if (!m) throw new Error('JSON');
    i += m[0].length;
    return JSON.parse(m[0]) as unknown;
  };
  const result = value();
  ws();
  if (i !== text.length) throw new Error('JSON');
  return JSON.parse(JSON.stringify(result)) as unknown;
}

function validateOperation(raw: unknown, index: number): AdapterOperation | AdapterIssue {
  const path = `/operations/${index}`;
  if (
    !record(raw) ||
    !only(raw, [
      'id',
      'title',
      'access',
      'capability',
      'input',
      'output',
      'secrets',
      'timeoutMs',
      'retry',
      'status',
      'events',
      'idempotency',
      'cancelOperation',
      'artifacts',
    ])
  )
    return { code: 'MANIFEST', path };
  const o = raw;
  if (typeof o.id !== 'string' || !idPattern.test(o.id)) return { code: 'MANIFEST', path: pointer(path, 'id') };
  if (typeof o.title !== 'string' || !o.title.trim()) return { code: 'MANIFEST', path: pointer(path, 'title') };
  if (o.access !== 'read' && o.access !== 'write') return { code: 'MANIFEST', path: pointer(path, 'access') };
  if (typeof o.capability !== 'string') return { code: 'CAPABILITY', path: pointer(path, 'capability') };
  const cap = o.capability;
  const readDomains = ['generic.read', 'git.read', 'site.read', 'mail.read', 'trade.read'];
  const writes = ['git.push', 'git.pr', 'git.ci', 'git.merge', 'trade.submit', 'trade.cancel'];
  const writeDomain = /^(generic|site|mail)\.[a-z][a-z0-9-]{0,63}$/.test(cap) && !cap.endsWith('.read');
  if (o.access === 'read' ? !readDomains.includes(cap) : !(writes.includes(cap) || writeDomain))
    return { code: 'CAPABILITY', path: pointer(path, 'capability') };
  for (const key of ['input', 'output'] as const) {
    const issue = inspectSchema(o[key]);
    if (issue) return { code: 'SCHEMA', path: pointer(path, key) + issue.path };
  }
  const rawSecrets = o.secrets;
  if (
    !record(rawSecrets) ||
    !only(rawSecrets, ['preflight', 'execute', 'status']) ||
    !['preflight', 'execute', 'status'].every((k) => arrStrings(rawSecrets[k]))
  )
    return { code: 'MANIFEST', path: pointer(path, 'secrets') };
  const secrets = rawSecrets as { preflight: string[]; execute: string[]; status: string[] };
  if (!Number.isInteger(o.timeoutMs) || (o.timeoutMs as number) < 100 || (o.timeoutMs as number) > 3600000)
    return { code: 'MANIFEST', path: pointer(path, 'timeoutMs') };
  if (
    !record(o.retry) ||
    !only(o.retry, ['intervalMs', 'limit']) ||
    !Number.isInteger(o.retry.intervalMs) ||
    (o.retry.intervalMs as number) < 1000 ||
    (o.retry.intervalMs as number) > 60000 ||
    !Number.isInteger(o.retry.limit) ||
    (o.retry.limit as number) < 0 ||
    (o.retry.limit as number) > 5
  )
    return { code: 'MANIFEST', path: pointer(path, 'retry') };
  const eventKinds: AdapterEventKind[] = ['sent', 'accepted', 'started'];
  if (
    typeof o.status !== 'boolean' ||
    !Array.isArray(o.events) ||
    !o.events.every((x) => eventKinds.includes(x as AdapterEventKind)) ||
    new Set(o.events).size !== o.events.length
  )
    return { code: 'MANIFEST', path: pointer(path, 'events') };
  if (o.idempotency !== 'none' && o.idempotency !== 'key') return { code: 'MANIFEST', path: pointer(path, 'idempotency') };
  if (o.cancelOperation !== null && (typeof o.cancelOperation !== 'string' || !idPattern.test(o.cancelOperation)))
    return { code: 'MANIFEST', path: pointer(path, 'cancelOperation') };
  if (!arrStrings(o.artifacts) || o.artifacts.some((x) => !idPattern.test(x)) || new Set(o.artifacts).size !== o.artifacts.length)
    return { code: 'MANIFEST', path: pointer(path, 'artifacts') };
  return { ...(o as unknown as AdapterOperation), secrets };
}

export function parseManifest(bytes: Uint8Array): AdapterManifest {
  if (bytes.byteLength > 256 * 1024) throw { code: 'LIMIT', path: '' } satisfies AdapterIssue;
  let raw: unknown;
  try {
    raw = parseUniqueJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch (e) {
    throw { code: e instanceof Error && e.message === 'DUPLICATE_KEY' ? 'DUPLICATE_KEY' : 'JSON', path: '' } satisfies AdapterIssue;
  }
  const fail = (code: string, path: string): never => {
    throw { code, path } satisfies AdapterIssue;
  };
  if (
    !record(raw) ||
    !only(raw, [
      'protocol',
      'id',
      'version',
      'title',
      'runtime',
      'entry',
      'files',
      'args',
      'dependencies',
      'secretNames',
      'config',
      'operations',
    ])
  )
    fail('MANIFEST', '');
  const m = raw as Record<string, unknown>;
  if (m.protocol !== 1) fail('MANIFEST', '/protocol');
  if (typeof m.id !== 'string' || !idPattern.test(m.id)) fail('MANIFEST', '/id');
  if (typeof m.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(m.version)) fail('MANIFEST', '/version');
  if (typeof m.title !== 'string' || !m.title.trim()) fail('MANIFEST', '/title');
  if (typeof m.runtime !== 'string' || !['node', 'python', 'native'].includes(m.runtime)) fail('MANIFEST', '/runtime');
  if (typeof m.entry !== 'string' || !m.entry || pathLikeInvalid(m.entry)) fail('MANIFEST', '/entry');
  if (!arrStrings(m.files) || m.files.length < 1 || m.files.length > 256 || !m.files.includes(m.entry as string))
    fail('MANIFEST', '/files');
  const fileNames = m.files as string[];
  const normalized = fileNames.map((x) => x.replace(/\\/g, '/').toLowerCase());
  if (normalized.some(pathLikeInvalid) || new Set(normalized).size !== normalized.length) fail('MANIFEST', '/files');
  if (
    !arrStrings(m.args) ||
    m.args.some(
      (arg) =>
        arg.includes('\0') ||
        arg.includes(':') ||
        /^(?:[a-z]:|\\\\|\/)/i.test(arg) ||
        arg.split(/[\\/]/).some((part) => part === '..' || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)),
    )
  )
    fail('MANIFEST', '/args');
  if (
    !arrStrings(m.dependencies) ||
    m.dependencies.some((x) => !idPattern.test(x)) ||
    new Set(m.dependencies).size !== m.dependencies.length
  )
    fail('MANIFEST', '/dependencies');
  if (
    !arrStrings(m.secretNames) ||
    m.secretNames.some((x) => !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(x)) ||
    new Set(m.secretNames).size !== m.secretNames.length
  )
    fail('MANIFEST', '/secretNames');
  const configIssue = inspectSchema(m.config);
  if (configIssue) fail('SCHEMA', `/config${configIssue.path}`);
  if (!Array.isArray(m.operations) || !m.operations.length) fail('MANIFEST', '/operations');
  const rawOperations = m.operations as unknown[];
  const operations: AdapterOperation[] = [];
  for (let i = 0; i < rawOperations.length; i++) {
    const op = validateOperation(rawOperations[i], i);
    if ('code' in op) fail(op.code, op.path);
    operations.push(op as AdapterOperation);
  }
  if (new Set(operations.map((x) => x.id)).size !== operations.length) fail('MANIFEST', '/operations');
  const byId = new Map(operations.map((x) => [x.id, x]));
  for (let i = 0; i < operations.length; i++) {
    const op = operations[i];
    if (op.capability.endsWith('.cancel') && op.cancelOperation === null) fail('MANIFEST', `/operations/${i}/cancelOperation`);
    if (op.cancelOperation) {
      const target = byId.get(op.cancelOperation);
      if (!target) fail('MANIFEST', `/operations/${i}/cancelOperation`);
      const targetOp = target as AdapterOperation;
      if (
        op.access !== 'write' ||
        !op.capability.endsWith('.cancel') ||
        targetOp.access !== 'write' ||
        targetOp === op ||
        targetOp.capability.endsWith('.cancel') ||
        !targetOp.capability.startsWith(`${op.capability.slice(0, op.capability.lastIndexOf('.'))}.`)
      )
        fail('MANIFEST', `/operations/${i}/cancelOperation`);
      const input = op.input;
      if (input.type !== 'object' || !input.required.includes('targetKey') || input.properties.targetKey?.type !== 'string')
        fail('MANIFEST', `/operations/${i}/cancelOperation`);
    }
    for (const k of ['preflight', 'execute', 'status'] as const)
      if (op.secrets[k].some((s) => !(m.secretNames as string[]).includes(s))) fail('MANIFEST', `/operations/${i}/secrets/${k}`);
  }
  return m as unknown as AdapterManifest;
}

function pathLikeInvalid(name: string): boolean {
  return (
    !name ||
    name.includes('\0') ||
    name.startsWith('/') ||
    /^[a-z]:/i.test(name) ||
    name.includes(':') ||
    name
      .split(/[\\/]/)
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          part.toLowerCase() === '.git' ||
          /[ .]$/.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
  );
}

export type { Json, ValueSchema };
