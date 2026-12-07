import fs from 'node:fs';
import path from 'node:path';
import { run, type RunResult } from '../proc.js';
import type {
  AdapterEventKind,
  AdapterFacts,
  AdapterManifest,
  AdapterNotice,
  AdapterPreview,
  AdapterReply,
  AdapterRequest,
  Json,
} from '../model/adapters.js';
import { parseUniqueJson } from './manifest.js';
import { canonical, validate } from './schema.js';
import { verifyInstalledPackage } from './packages.js';
import type { LocalOwnerPort, StopRef } from '../windows-receipts.js';
import { projectOwnerDiagnostic, type OwnerDiagnostic } from '../owner-diagnostic.js';

/** Private capability supplied by the existing graph owner for one reserved read execution. */
export interface AdapterOwnedInvocation {
  prepared: ReturnType<LocalOwnerPort['prepare']>;
  /** Native proof is separate from the validated reply; raw streams never cross this boundary. */
  completed(outcome: RunResult, reply?: AdapterReply): void;
}

export const ADAPTER_LIMIT_BYTES = 1024 * 1024;
const messages: Record<string, string> = {
  SPAWN: 'Не удалось запустить адаптер.',
  PACKAGE_CHANGED: 'Закреплённая копия адаптера изменилась.',
  RUNTIME: 'Путь или версия runtime недоступны.',
  DEPENDENCY: 'Зависимость адаптера недоступна.',
  ACCESS: 'Вызов не прошёл обязательный допуск.',
  EXIT: 'Адаптер завершился с ошибкой.',
  TIMEOUT: 'Адаптер превысил лимит времени.',
  LIMIT: 'Адаптер превысил лимит размера данных.',
  JSON: 'Адаптер вернул некорректный JSON или UTF-8.',
  SCHEMA: 'Ответ адаптера не соответствует объявленной схеме.',
  ARTIFACT: 'Адаптер не вернул обязательный артефакт.',
  SECRET_ECHO: 'В потоке адаптера обнаружено значение секрета.',
  EVENT_CONFLICT: 'Событие адаптера конфликтует с журналом.',
  RECEIPT_FAILED: 'Не удалось сохранить подтверждение локальной остановки.',
  OWNER_UNAVAILABLE: 'Владелец локального процесса Windows недоступен.',
};
const SAFE_NATIVE_CODES = new Set([
  'CREATE_JOB_FAILED',
  'SET_JOB_LIMITS_FAILED',
  'FRAME_TOO_LARGE',
  'BAD_STOP_FRAME',
  'CONTROL_EOF',
  'START_REQUIRED',
  'BAD_START',
  'BAD_EXECUTABLE',
  'BAD_CWD',
  'BAD_ARGV',
  'BAD_LIMITS',
  'BAD_ENV',
  'CREATE_PIPE_FAILED',
  'PIPE_NONINHERIT_FAILED',
  'ATTR_SIZE_QUERY_FAILED',
  'ATTR_LIST_INIT_FAILED',
  'JOB_LIST_ATTRIBUTE_FAILED',
  'HANDLE_LIST_ATTRIBUTE_FAILED',
  'CREATE_PROCESS_FAILED',
  'VERIFY_JOB_FAILED',
  'PROCESS_NOT_IN_JOB',
  'RESUME_FAILED',
  'WAIT_PROCESS_FAILED',
  'PROCESS_EXIT_UNVERIFIED',
  'GET_EXIT_CODE_FAILED',
  'OUTPUT_DRAIN_TIMEOUT',
  'JOB_NOT_EMPTY',
  'TERMINATE_JOB_FAILED',
  'QUERY_JOB_FAILED',
  'INPUT_REQUIRED',
  'BAD_CONTROL_FRAME',
  'CONTROL_ERROR',
  'BAD_RECEIPT_ARGS',
  'RECEIPT_FAILED',
  'OWNER_INTERNAL',
]);
export class AdapterTransportError extends Error {
  readonly ownerDiagnostic?: OwnerDiagnostic;
  constructor(
    readonly code: string,
    readonly localStop?: 'unverified',
    ownerDiagnostic?: OwnerDiagnostic,
  ) {
    super(messages[code] ?? 'Вызов адаптера не выполнен.');
    this.name = 'AdapterTransportError';
    this.ownerDiagnostic = projectOwnerDiagnostic(ownerDiagnostic);
  }
}
const fail = (code: string, localStop?: 'unverified'): never => {
  throw new AdapterTransportError(code, localStop);
};
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const idOk = (s: unknown) => typeof s === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(s);
const connectionOk = (s: unknown) =>
  typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
const sameEnvelope = (v: Record<string, unknown>, r: AdapterRequest) =>
  typeof v.protocol === 'number' &&
  v.protocol === 1 &&
  v.protocol === r.protocol &&
  v.method === r.method &&
  v.key === r.key &&
  v.operation === r.operation;
const keysOnly = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every((k) => allowed.includes(k));

function safeUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.includes('?') || value.includes('#')) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}
function decodedForms(value: string): string[] {
  const out = [value];
  let current = value;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      out.push(next);
      current = next;
    } catch {
      break;
    }
  }
  return out;
}
function containsSecret(value: unknown, secrets: string[]): boolean {
  if (typeof value === 'string')
    return secrets.some((secret) => secret !== '' && decodedForms(value).some((form) => form.includes(secret)));
  if (Array.isArray(value)) return value.some((v) => containsSecret(v, secrets));
  if (isRecord(value)) return Object.entries(value).some(([k, v]) => containsSecret(k, secrets) || containsSecret(v, secrets));
  return false;
}
function checkFacts(value: unknown): value is AdapterFacts {
  if (
    !isRecord(value) ||
    !keysOnly(value, ['destination', 'capability', 'trade']) ||
    typeof value.destination !== 'string' ||
    !value.destination ||
    typeof value.capability !== 'string'
  )
    return false;
  if (!own(value, 'trade')) return true;
  if (!isRecord(value.trade) || typeof value.trade.account !== 'string' || typeof value.trade.instrument !== 'string') return false;
  const trade = value.trade;
  if (own(trade, 'orderId'))
    return keysOnly(trade, ['account', 'instrument', 'orderId']) && typeof trade.orderId === 'string' && Boolean(trade.orderId);
  return (
    keysOnly(trade, ['account', 'instrument', 'units', 'priceCeiling', 'currency', 'margin', 'short']) &&
    typeof trade.units === 'string' &&
    typeof trade.priceCeiling === 'string' &&
    typeof trade.currency === 'string' &&
    typeof trade.margin === 'boolean' &&
    typeof trade.short === 'boolean'
  );
}

function safeWorkDirectory(dataDir: string, connectionId: string): string {
  const profile = path.resolve(dataDir);
  const chain = [
    profile,
    path.join(profile, 'adapters'),
    path.join(profile, 'adapters', 'work'),
    path.join(profile, 'adapters', 'work', connectionId),
  ];
  for (const dir of chain) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    const stat = fs.lstatSync(dir);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      path.resolve(fs.realpathSync(dir)).toLowerCase() !== path.resolve(dir).toLowerCase()
    )
      fail('ACCESS');
  }
  return chain[chain.length - 1];
}

function validateReply(value: unknown, request: AdapterRequest, manifest: AdapterManifest, secrets: string[]): AdapterReply {
  if (
    !isRecord(value) ||
    !keysOnly(value, [
      'protocol',
      'method',
      'key',
      'operation',
      'state',
      'externalId',
      'url',
      'checked',
      'facts',
      'reason',
      'output',
      'artifacts',
    ]) ||
    !sameEnvelope(value, request)
  )
    fail('JSON');
  const replyValue = value as Record<string, unknown>;
  if (typeof replyValue.protocol !== 'number') fail('JSON');
  if (typeof replyValue.state !== 'string') fail('SCHEMA');
  if (
    replyValue.externalId !== undefined &&
    (typeof replyValue.externalId !== 'string' || replyValue.externalId.length === 0 || replyValue.externalId.length > 1024)
  )
    fail('SCHEMA');
  if (replyValue.url !== undefined && !safeUrl(replyValue.url)) fail('SCHEMA');
  if (replyValue.facts !== undefined && !checkFacts(replyValue.facts)) fail('SCHEMA');
  const operation = manifest.operations.find((x) => x.id === request.operation)!;
  if (
    replyValue.facts !== undefined &&
    (!checkFacts(replyValue.facts) ||
      replyValue.facts.destination !== request.destination ||
      replyValue.facts.capability !== operation.capability)
  )
    fail('SCHEMA');
  if (request.method === 'preflight') {
    if (
      replyValue.state === 'unavailable' &&
      typeof replyValue.reason === 'string' &&
      ['dependency', 'access', 'unsupported'].includes(replyValue.reason) &&
      keysOnly(replyValue, ['protocol', 'method', 'key', 'operation', 'state', 'reason'])
    )
      return replyValue as unknown as AdapterReply;
    if (
      replyValue.state !== 'ready' ||
      !Array.isArray(replyValue.checked) ||
      !replyValue.checked.every((x) => typeof x === 'string') ||
      new Set(replyValue.checked).size !== replyValue.checked.length ||
      !['runtime', 'config', 'connection', ...manifest.dependencies].every((x) => (replyValue.checked as string[]).includes(x))
    )
      fail('SCHEMA');
    if (operation.access === 'write' && replyValue.facts === undefined) fail('SCHEMA');
    if (!keysOnly(replyValue, ['protocol', 'method', 'key', 'operation', 'state', 'checked', 'facts', 'externalId', 'url'])) fail('SCHEMA');
  } else {
    const allowed =
      request.method === 'status'
        ? ['succeeded', 'pending', 'rejected', 'absent', 'unknown']
        : ['succeeded', 'pending', 'rejected', 'unknown'];
    if (typeof replyValue.state !== 'string' || !allowed.includes(replyValue.state)) fail('SCHEMA');
    if (replyValue.state === 'succeeded') {
      if (!own(replyValue, 'output') || !own(replyValue, 'artifacts') || !isRecord(replyValue.artifacts)) fail('ARTIFACT');
      if (validate(operation.output, replyValue.output)) fail('SCHEMA');
      const artifacts = replyValue.artifacts as Record<string, unknown>;
      const artifactKeys = Object.keys(artifacts);
      if (
        artifactKeys.some((k) => !operation.artifacts.includes(k)) ||
        operation.artifacts.some((k) => !own(artifacts, k)) ||
        artifactKeys.some((k) => typeof artifacts[k] !== 'string')
      )
        fail('ARTIFACT');
      if (!keysOnly(replyValue, ['protocol', 'method', 'key', 'operation', 'state', 'output', 'artifacts', 'externalId', 'url']))
        fail('SCHEMA');
    } else if (!keysOnly(replyValue, ['protocol', 'method', 'key', 'operation', 'state', 'externalId', 'url'])) fail('SCHEMA');
  }
  if (containsSecret(replyValue, secrets)) fail('SECRET_ECHO');
  return replyValue as unknown as AdapterReply;
}

function parseNotice(
  line: string,
  request: AdapterRequest,
  manifest: AdapterManifest,
  seen: Map<string, { canonical: string; notice: AdapterNotice }>,
  secrets: string[],
): AdapterNotice | null {
  if (!line.startsWith('@harness ')) return null;
  let value: unknown;
  try {
    value = parseUniqueJson(line.slice(9));
  } catch {
    fail('JSON');
  }
  if (
    !isRecord(value) ||
    !keysOnly(value, ['id', 'key', 'kind', 'externalId', 'url']) ||
    !idOk(value.id) ||
    value.key !== request.key ||
    typeof value.kind !== 'string' ||
    !['sent', 'accepted', 'started'].includes(value.kind)
  )
    fail('JSON');
  const notice = value as unknown as AdapterNotice;
  const op = manifest.operations.find((x) => x.id === request.operation)!;
  if (
    !op.events.includes(notice.kind as AdapterEventKind) ||
    (notice.externalId !== undefined && (typeof notice.externalId !== 'string' || !notice.externalId)) ||
    (notice.url !== undefined && !safeUrl(notice.url))
  )
    fail('SCHEMA');
  if (containsSecret(notice, secrets)) fail('SECRET_ECHO');
  const json = canonical(notice as unknown as Json);
  const previous = seen.get(notice.id);
  if (previous) {
    if (previous.canonical !== json) fail('EVENT_CONFLICT');
    return null;
  }
  seen.set(notice.id, { canonical: json, notice });
  return notice;
}

/** Execute one adapter CLI call through stdin/stdout with bounded streams and an isolated environment. */
export async function invoke(
  preview: AdapterPreview,
  request: AdapterRequest,
  group: string,
  onEvent: (notice: AdapterNotice) => void,
  beforeSpawn: () => void,
  localOwner?: LocalOwnerPort,
  ownedInvocation?: AdapterOwnedInvocation,
  onWritePrepared?: (ref: StopRef) => void,
): Promise<AdapterReply> {
  if (
    !preview.installedPath ||
    typeof request.protocol !== 'number' ||
    request.protocol !== 1 ||
    !connectionOk(request.connectionId) ||
    typeof request.destination !== 'string' ||
    !request.destination ||
    typeof request.key !== 'string' ||
    !request.key ||
    !group
  )
    fail('ACCESS');
  const op = preview.manifest.operations.find((x) => x.id === request.operation);
  if (!op || !['preflight', 'execute', 'status'].includes(request.method)) fail('ACCESS');
  const operation = op!;
  if (ownedInvocation && (process.platform !== 'win32' || request.method !== 'execute' || operation.access !== 'read')) fail('ACCESS');
  if (
    onWritePrepared !== undefined &&
    (typeof onWritePrepared !== 'function' || process.platform !== 'win32' || request.method !== 'execute' || operation.access !== 'write')
  )
    fail('ACCESS');
  if (request.method === 'status' && !operation.status) fail('ACCESS');
  const secretNames = operation.secrets[request.method];
  if (
    !isRecord(request.secrets) ||
    Object.keys(request.secrets).some((k) => !secretNames.includes(k)) ||
    Object.values(request.secrets).some((v) => typeof v !== 'string')
  )
    fail('ACCESS');
  if (
    request.facts !== undefined &&
    (!checkFacts(request.facts) || request.facts.destination !== request.destination || request.facts.capability !== operation.capability)
  )
    fail('ACCESS');
  if (operation.access === 'write' && request.method === 'execute' && request.facts === undefined) fail('ACCESS');
  if (validate(preview.manifest.config, request.config) || validate(operation.input, request.input)) fail('SCHEMA');
  const workDirectory = safeWorkDirectory(preview.dataDir, request.connectionId);
  if (preview.workDirectory && path.resolve(preview.workDirectory).toLowerCase() !== workDirectory.toLowerCase()) fail('ACCESS');
  try {
    verifyInstalledPackage(preview);
  } catch (error) {
    if ((error as { code?: string }).code === 'RUNTIME') fail('RUNTIME');
    fail('PACKAGE_CHANGED');
  }
  const wire: Record<string, unknown> = {
    protocol: request.protocol,
    method: request.method,
    key: request.key,
    operation: request.operation,
    destination: request.destination,
    config: request.config,
    input: request.input,
    secrets: request.secrets,
  };
  if (request.externalId !== undefined) wire.externalId = request.externalId;
  if (request.facts !== undefined) wire.facts = request.facts;
  const input = canonical(wire as Json);
  if (Buffer.byteLength(input, 'utf8') > ADAPTER_LIMIT_BYTES) fail('LIMIT');
  const stdoutLimit = ADAPTER_LIMIT_BYTES;
  let stderrPending = '';
  const seen = new Map<string, { canonical: string; notice: AdapterNotice }>();
  const secrets = Object.values(request.secrets).filter(Boolean);
  let eventFailureCode: string | null = null;
  let admissionFailureCode: string | null = null;
  const publishNotice = (notice: AdapterNotice) => {
    try {
      const callbackResult = onEvent(notice) as unknown;
      if (callbackResult && typeof (callbackResult as { then?: unknown }).then === 'function') {
        // Avoid an unhandled rejection while enforcing the synchronous event contract.
        void Promise.resolve(callbackResult).catch(() => {});
        fail('EVENT_CONFLICT');
      }
    } catch {
      eventFailureCode = 'EVENT_CONFLICT';
      fail('EVENT_CONFLICT');
    }
  };
  const processStderr = (chunk: string) => {
    stderrPending += chunk;
    let newline: number;
    while ((newline = stderrPending.indexOf('\n')) >= 0) {
      const line = stderrPending.slice(0, newline).replace(/\r$/, '');
      stderrPending = stderrPending.slice(newline + 1);
      let notice: AdapterNotice | null;
      try {
        notice = parseNotice(line, request, preview.manifest, seen, secrets);
      } catch (error) {
        eventFailureCode = (error as { code?: string }).code ?? 'JSON';
        throw error;
      }
      if (notice) {
        publishNotice(notice);
      }
    }
  };
  let executable: string;
  let args: string[];
  if (preview.manifest.runtime === 'native') {
    executable = path.join(preview.installedPath!, ...preview.manifest.entry.split(/[\\/]/));
    args = [...preview.manifest.args];
  } else {
    if (!preview.runtimePath || !path.isAbsolute(preview.runtimePath) || !fs.existsSync(preview.runtimePath)) fail('RUNTIME');
    executable = preview.runtimePath!;
    args = [
      ...(preview.manifest.runtime === 'python' ? ['-B', '-E', '-s', '-X', 'utf8'] : []),
      path.join(preview.installedPath!, ...preview.manifest.entry.split(/[\\/]/)),
      ...preview.manifest.args,
    ];
  }
  const env: NodeJS.ProcessEnv = {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    // Windows may add its ambient PATH to an explicit child environment when no key is present.
    // An empty value keeps command lookup parent-controlled and removes case-insensitive PATH variants.
    PATH: '',
    TEMP: workDirectory,
    TMP: workDirectory,
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPATH: '',
    PYTHONHOME: '',
  };
  const admission = () => {
    try {
      verifyInstalledPackage(preview);
    } catch (error) {
      admissionFailureCode = (error as { code?: string }).code === 'RUNTIME' ? 'RUNTIME' : 'PACKAGE_CHANGED';
      fail(admissionFailureCode);
    }
    let gate: unknown;
    try {
      gate = beforeSpawn() as unknown;
    } catch {
      admissionFailureCode = 'ACCESS';
      fail('ACCESS');
    }
    let thenable = false;
    try {
      thenable =
        gate != null && (typeof gate === 'object' || typeof gate === 'function') && typeof (gate as { then?: unknown }).then === 'function';
    } catch {
      void Promise.resolve(gate).catch(() => undefined);
      admissionFailureCode = 'ACCESS';
      fail('ACCESS');
    }
    if (thenable) {
      void Promise.resolve(gate as PromiseLike<unknown>).catch(() => undefined);
      admissionFailureCode = 'ACCESS';
      fail('ACCESS');
    }
    try {
      verifyInstalledPackage(preview);
    } catch (error) {
      admissionFailureCode = (error as { code?: string }).code === 'RUNTIME' ? 'RUNTIME' : 'PACKAGE_CHANGED';
      fail(admissionFailureCode);
    }
  };
  let prepared: ReturnType<LocalOwnerPort['prepare']> | undefined;
  if (process.platform === 'win32') {
    if (!localOwner && !ownedInvocation) fail('OWNER_UNAVAILABLE');
    try {
      prepared = ownedInvocation?.prepared ?? localOwner!.prepare();
    } catch {
      fail('OWNER_UNAVAILABLE');
    }
    if (onWritePrepared) {
      try {
        const observed = onWritePrepared(Object.freeze({ ...prepared!.target.ref })) as unknown;
        if (observed !== undefined) {
          if (observed && typeof (observed as { then?: unknown }).then === 'function')
            void Promise.resolve(observed).catch(() => undefined);
          fail('ACCESS');
        }
      } catch {
        fail('ACCESS');
      }
    }
  } else admission();
  const owned = prepared
    ? {
        ...prepared,
        beforeSpawn: admission,
      }
    : undefined;
  const result = await run(executable, args, {
    cwd: workDirectory,
    env,
    input,
    maxBytes: stdoutLimit,
    mode: 'adapter',
    ...(owned ? { owned } : {}),
    timeoutMs: operation.timeoutMs,
    group,
    onStderr: processStderr,
  });
  let reply: AdapterReply | undefined;
  try {
    if (result.spawnError === 'RECEIPT_FAILED') fail('RECEIPT_FAILED', 'unverified');
    if (eventFailureCode) fail(eventFailureCode);
    if (result.spawnError && SAFE_NATIVE_CODES.has(result.spawnError))
      fail(result.spawnError, result.localStop === 'unverified' ? 'unverified' : undefined);
    if (result.spawnError?.startsWith('OWNER_')) {
      if (admissionFailureCode) fail(admissionFailureCode, result.localStop === 'unverified' ? 'unverified' : undefined);
      if (result.spawnError === 'OWNER_CALLBACK_FAILED') fail('ACCESS', result.localStop === 'unverified' ? 'unverified' : undefined);
      if (result.spawnError === 'OWNER_UNAVAILABLE' || result.spawnError === 'OWNER_BAD_OPTIONS') fail('OWNER_UNAVAILABLE');
      fail('EXIT', result.localStop === 'unverified' ? 'unverified' : undefined);
    }
    if (result.limitExceeded) fail('LIMIT', result.localStop === 'verified' ? undefined : 'unverified');
    if (result.encodingError) fail('JSON');
    if (result.spawnError) fail(preview.manifest.runtime === 'native' ? 'SPAWN' : 'RUNTIME');
    if (result.timedOut) fail('TIMEOUT', result.localStop === 'verified' ? undefined : 'unverified');
    if (result.callbackError) fail('EVENT_CONFLICT');
    if (stderrPending) {
      let notice: AdapterNotice | null;
      try {
        notice = parseNotice(stderrPending.replace(/\r$/, ''), request, preview.manifest, seen, secrets);
      } catch (error) {
        fail((error as { code?: string }).code ?? 'JSON');
      }
      if (notice!) {
        publishNotice(notice!);
      }
    }
    if (containsSecret(result.stdout, secrets) || containsSecret(result.stderr, secrets)) fail('SECRET_ECHO');
    if (result.code !== 0) fail('EXIT');
    let parsed: unknown;
    try {
      parsed = parseUniqueJson(result.stdout);
    } catch {
      fail('JSON');
    }
    reply = validateReply(parsed, request, preview.manifest, secrets);
    return reply;
  } catch (error) {
    const diagnostic = projectOwnerDiagnostic(result.ownerDiagnostic);
    if (error instanceof AdapterTransportError && diagnostic) throw new AdapterTransportError(error.code, error.localStop, diagnostic);
    throw error;
  } finally {
    if (ownedInvocation) {
      // Do not retain native stream bytes, including malformed output or an echoed secret.
      const outcome: RunResult = { ...result, stdout: '', stderr: '' };
      if (outcome.spawnError && !SAFE_NATIVE_CODES.has(outcome.spawnError)) outcome.spawnError = 'SPAWN';
      try {
        const callback = ownedInvocation.completed(outcome, reply) as unknown;
        if (callback && typeof (callback as { then?: unknown }).then === 'function') {
          void Promise.resolve(callback).catch(() => undefined);
          fail('ACCESS');
        }
      } catch {
        fail('ACCESS');
      }
    }
  }
}
