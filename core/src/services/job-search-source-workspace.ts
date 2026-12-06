import type {
  JobSourceInput,
  JobSourceRef,
  JobSourceRecord,
  JobSourceOperation,
  JobSourceOperationIdentity,
  JobSourceManualStep,
  JobSourceOption,
  JobSourceQualificationReceipt,
  JobSourceSelectionLink,
  JobSourceQualificationLink,
  JobSourceProposalLink,
  JobSourceTaskLink,
  JobSourceTaskRef,
  JobSourceLink,
  JobSourceWorkspaceData,
  JobSourceWorkspaceView,
  JobSourceOperationView,
  JobSourceWorkspaceDependencies,
  JobSourceQualificationAuthority,
} from '../model/job-search-source-workspace.js';
import { JOB_SOURCE_OPERATIONS } from '../model/job-search-source-workspace.js';
import { assertQualificationCurrent } from './job-search-qualification-authority.js';

export class JobSourceWorkspaceError extends Error {
  constructor(
    readonly code: 'invalid' | 'stale' | 'unavailable',
    message: string,
  ) {
    super(message);
  }
}
/** Only constructed from a closed, validated trusted-port response, never a transport exception. */
class QualificationUnavailable extends JobSourceWorkspaceError {
  constructor(
    message: string,
    readonly manualStep: JobSourceManualStep | null,
  ) {
    super('unavailable', message);
  }
}
const invalid = (message = 'Некорректные данные рабочего пространства источников'): never => {
  throw new JobSourceWorkspaceError('invalid', message);
};
const unavailable = (message: string): never => {
  throw new JobSourceWorkspaceError('unavailable', message);
};
function object(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return invalid();
  const row = value as Record<string, unknown>;
  if (required.some((key) => !Object.hasOwn(row, key)) || Object.keys(row).some((key) => ![...required, ...optional].includes(key)))
    return invalid();
  return row;
}
function text(value: unknown, max = 512, empty = false): string {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim()) || /[\u0000-\u001f\u007f]/u.test(value))
    return invalid();
  return value;
}
function number(value: unknown, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) return invalid();
  return value;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) return invalid();
  return value;
}
function one<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) return invalid();
  return value as T;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function canonical(value: unknown): string {
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
    .join(',')}}`;
}
function address(value: unknown): string {
  const raw = text(value, 2048).trim();
  if (/[?#\s]/u.test(raw)) return invalid('Укажите HTTPS-адрес без логина, пароля, параметров и фрагмента');
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) return invalid();
    return url.href;
  } catch {
    return invalid('Укажите HTTPS-адрес без логина, пароля, параметров и фрагмента');
  }
}
function ref(value: unknown): JobSourceRef {
  const row = object(value, ['id', 'version']);
  return { id: text(row.id), version: number(row.version, 1) };
}
const sameRef = (a: JobSourceRef, b: JobSourceRef) => a.id === b.id && a.version === b.version;
const recordRef = (source: JobSourceRecord): JobSourceRef => ({ id: source.id, version: source.version });
function operations(value: unknown): JobSourceOperation[] {
  const result = array(value).map((item) => one(item, JOB_SOURCE_OPERATIONS));
  if (!result.length || result.length > JOB_SOURCE_OPERATIONS.length || new Set(result).size !== result.length) return invalid();
  return JOB_SOURCE_OPERATIONS.filter((operation) => result.includes(operation));
}
function evidence(value: unknown, required = false): string[] {
  const refs = array(value).map((item) => {
    const id = text(item);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(id))
      return invalid('Свидетельства должны содержать безопасные идентификаторы без адресов, путей и секретов');
    return id;
  });
  if (required && !refs.length) return invalid();
  return [...new Set(refs)];
}
function hash(value: unknown): string {
  const result = text(value);
  if (!/^[a-f0-9]{64}$/u.test(result)) return invalid();
  return result;
}
function manual(value: unknown): JobSourceManualStep | null {
  if (value === null) return null;
  const row = object(value, ['kind', 'message']);
  return {
    kind: one(row.kind, ['configure', 'consent', 'login', 'otp', 'captcha', 'install', 'repair']),
    message: text(row.message, 1000),
  };
}
export function validateJobSourceInput(value: unknown): JobSourceInput {
  const row = object(value, ['address', 'desiredOperations', 'existingConnectionId'], ['id']);
  return freeze({
    ...(row.id === undefined ? {} : { id: text(row.id) }),
    address: address(row.address),
    desiredOperations: operations(row.desiredOperations),
    existingConnectionId: row.existingConnectionId === null ? null : text(row.existingConnectionId),
  });
}
export function validateJobSourceRecord(value: unknown): JobSourceRecord {
  const row = object(value, ['id', 'version', 'address', 'desiredOperations', 'existingConnectionId']);
  const input = validateJobSourceInput({
    id: row.id,
    address: row.address,
    desiredOperations: row.desiredOperations,
    existingConnectionId: row.existingConnectionId,
  });
  if (row.address !== input.address || canonical(row.desiredOperations) !== canonical(input.desiredOperations))
    return invalid('Сохранённая версия источника должна иметь нормализованный формат');
  return freeze({ ...input, id: text(row.id), version: number(row.version, 1) });
}
function identity(value: unknown): JobSourceOperationIdentity {
  const row = object(value, [
    'projectId',
    'source',
    'connectionId',
    'revision',
    'epoch',
    'packageDigest',
    'configHash',
    'policyEpoch',
    'trustEpoch',
    'destination',
    'host',
    'account',
    'operation',
    'operationId',
    'capability',
    'access',
    'logicalSourceId',
    'streamId',
    'normalizerVersion',
  ]);
  const account = object(row.account, ['providerId', 'accountId', 'verification']);
  const verified = object(account.verification, ['kind', 'basis', 'evidenceRefs']);
  const destination = address(row.destination);
  if (destination !== row.destination || new URL(destination).host !== row.host)
    return invalid('Адрес назначения или узел подключения не нормализован');
  const result: JobSourceOperationIdentity = {
    projectId: text(row.projectId),
    source: ref(row.source),
    connectionId: text(row.connectionId),
    revision: text(row.revision),
    epoch: number(row.epoch, 1),
    packageDigest: hash(row.packageDigest),
    configHash: hash(row.configHash),
    policyEpoch: number(row.policyEpoch),
    trustEpoch: number(row.trustEpoch),
    destination,
    host: text(row.host),
    account: {
      providerId: text(account.providerId),
      accountId: text(account.accountId),
      verification: {
        kind: one(verified.kind, ['anonymous', 'verified']),
        basis: text(verified.basis),
        evidenceRefs: evidence(verified.evidenceRefs),
      },
    },
    operation: one(row.operation, JOB_SOURCE_OPERATIONS),
    operationId: text(row.operationId),
    capability: text(row.capability),
    access: one(row.access, ['read', 'write']),
    logicalSourceId: text(row.logicalSourceId),
    streamId: text(row.streamId),
    normalizerVersion: text(row.normalizerVersion),
  };
  return freeze(result);
}
function receipt(value: unknown): JobSourceQualificationReceipt {
  const row = object(value, ['id', 'identity', 'contour', 'evidenceRefs', 'checkedAt']);
  const checkedAt = text(row.checkedAt);
  if (!Number.isFinite(Date.parse(checkedAt)) || new Date(checkedAt).toISOString() !== checkedAt) return invalid();
  return freeze({
    id: text(row.id),
    identity: identity(row.identity),
    contour: one(row.contour, ['control', 'live']),
    evidenceRefs: evidence(row.evidenceRefs, true),
    checkedAt,
  });
}
function task(value: unknown): JobSourceTaskRef {
  const row = object(value, ['kind', 'id', 'state', 'resultSha']);
  const resultSha = row.resultSha === null ? null : text(row.resultSha);
  if (resultSha !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(resultSha)) return invalid();
  const state = one(row.state, ['running', 'ready', 'unknown', 'failed']);
  if (state === 'ready' && resultSha === null) return invalid('Готовой задаче подготовки нужен SHA результата');
  return freeze({ kind: one(row.kind, ['chat', 'harness']), id: text(row.id), state, resultSha });
}
function link(value: unknown): JobSourceLink {
  const raw = object(
    value,
    ['kind', 'source'],
    ['operation', 'optionId', 'identity', 'receipt', 'proposalKey', 'requestKey', 'task', 'state', 'reason'],
  );
  const source = ref(raw.source);
  if (raw.kind === 'selection') {
    const row = object(value, ['kind', 'source', 'operation', 'optionId', 'identity']);
    const bound = identity(row.identity);
    const operation = one(row.operation, JOB_SOURCE_OPERATIONS);
    if (!sameRef(source, bound.source) || operation !== bound.operation) return invalid();
    return freeze({ kind: 'selection', source, operation, optionId: text(row.optionId), identity: bound });
  }
  if (raw.kind === 'qualification') {
    const row = object(value, ['kind', 'source', 'operation', 'optionId', 'receipt']);
    const proof = receipt(row.receipt);
    const operation = one(row.operation, JOB_SOURCE_OPERATIONS);
    if (!sameRef(source, proof.identity.source) || operation !== proof.identity.operation) return invalid();
    return freeze({ kind: 'qualification', source, operation, optionId: text(row.optionId), receipt: proof });
  }
  if (raw.kind === 'proposal') {
    const row = object(value, ['kind', 'source', 'proposalKey']);
    return freeze({ kind: 'proposal', source, proposalKey: text(row.proposalKey) });
  }
  if (raw.kind === 'task') {
    const row = object(value, ['kind', 'source', 'requestKey', 'task', 'state', 'reason']);
    const state = one(row.state, ['requested', 'linked', 'unknown']);
    const result = row.task === null ? null : task(row.task);
    if ((state === 'requested' && result !== null) || (state === 'linked' && result === null)) return invalid();
    return freeze({ kind: 'task', source, requestKey: text(row.requestKey), task: result, state, reason: text(row.reason, 1000, true) });
  }
  return invalid();
}
export function validateJobSourceWorkspaceData(value: unknown): JobSourceWorkspaceData {
  const row = object(value, ['sources', 'links']);
  const sources = array(row.sources).map(validateJobSourceRecord);
  const links = array(row.links).map(link);
  const refs = new Set(sources.map((source) => canonical({ id: source.id, version: source.version })));
  if (refs.size !== sources.length || links.some((item) => !refs.has(canonical(item.source))))
    return invalid('Конфликт неизменяемых версий источника или ссылка на отсутствующую версию');
  const taskScopes = new Map<string, string>();
  const proofs = new Map<string, string>();
  for (const item of links) {
    const source = sources.find((record) => sameRef(record, item.source))!;
    if ('operation' in item && !source.desiredOperations.includes(item.operation))
      return invalid('Ссылка источника содержит незапрошенную операцию');
    if (item.kind === 'task') {
      const previous = taskScopes.get(item.requestKey);
      if (previous && previous !== canonical(item.source)) return invalid('Ключ подготовки принадлежит другой версии источника');
      taskScopes.set(item.requestKey, canonical(item.source));
    }
    if (item.kind === 'qualification') {
      const previous = proofs.get(item.receipt.id);
      if (previous && previous !== canonical(item.receipt)) return invalid('Изменилось неизменяемое свидетельство проверки');
      proofs.set(item.receipt.id, canonical(item.receipt));
    }
  }
  return freeze({ sources, links });
}
function current(data: JobSourceWorkspaceData, reference: JobSourceRef, historical = false): JobSourceRecord {
  const source = data.sources.find((item) => sameRef(item, reference));
  if (!source || (!historical && data.sources.some((item) => item.id === reference.id && item.version > reference.version)))
    throw new JobSourceWorkspaceError('stale', 'Обновите версию источника перед продолжением');
  return source;
}
function scoped(
  bound: JobSourceOperationIdentity,
  projectId: string,
  source: JobSourceRecord,
  operation: JobSourceOperation,
  requireVerified = true,
): void {
  if (
    bound.projectId !== projectId ||
    !sameRef(bound.source, source) ||
    bound.operation !== operation ||
    (source.existingConnectionId !== null && bound.connectionId !== source.existingConnectionId)
  )
    return unavailable('Привязка операции устарела или относится к другому проекту');
  const write = operation === 'apply' || operation === 'update-resume';
  if (
    bound.access !== (write ? 'write' : 'read') ||
    (write
      ? !/^site\.(?!read$)[a-z][a-z0-9-]*$/u.test(bound.capability)
      : bound.capability !== (operation === 'read-mail' ? 'mail.read' : 'site.read'))
  )
    return unavailable('Эта возможность не подтверждает запрошенную операцию');
  if (requireVerified && write && (bound.account.verification.kind !== 'verified' || !bound.account.verification.evidenceRefs.length))
    return unavailable('Для операции записи требуется подтверждённый аккаунт');
}

/** Projections use read-only lookups; explicit qualification has its own optional host port.
 * The caller owns CAS, source version checks after
 * awaits, append-only historical links and persistence in the existing JobSearchStore. */
export class JobSourceWorkspaceService {
  /** Active-call coalescing only. Durable idempotency belongs to the existing host task owner. */
  private readonly preparing = new Map<string, Promise<JobSourceTaskLink>>();

  constructor(private readonly deps: JobSourceWorkspaceDependencies) {}

  private async options(projectId: string, source: JobSourceRecord) {
    await this.deps.assertProject(projectId);
    const result = await this.deps.listSourceOptions(projectId, source);
    await this.deps.assertProject(projectId);
    if (result.state !== 'ready') {
      const row = object(result, ['state', 'reason', 'manualStep']);
      return {
        state: one(row.state, ['pending', 'unavailable']),
        reason: text(row.reason, 1000),
        manualStep: manual(row.manualStep),
        options: [] as JobSourceOption[],
        invalidOperations: new Set<JobSourceOperation>(),
      };
    }
    object(result, ['state', 'options']);
    const options: JobSourceOption[] = [];
    const invalidOperations = new Set<JobSourceOperation>();
    for (const raw of array(result.options)) {
      let operation: JobSourceOperation | undefined;
      try {
        if (raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype)
          operation = one((raw as Record<string, unknown>).operation, JOB_SOURCE_OPERATIONS);
        const row = object(raw, ['optionId', 'operation', 'identity', 'state', 'reason', 'manualStep']);
        operation = one(row.operation, JOB_SOURCE_OPERATIONS);
        const bound = row.identity === null ? null : identity(row.identity);
        if (bound) scoped(bound, projectId, source, operation, false);
        const state = one(row.state, ['prepared', 'needs_owner', 'available', 'unavailable']);
        if (state === 'available' && !bound) return invalid();
        options.push(
          freeze({
            optionId: text(row.optionId),
            operation,
            identity: bound,
            state,
            reason: text(row.reason, 1000, true),
            manualStep: manual(row.manualStep),
          }),
        );
      } catch {
        if (operation) invalidOperations.add(operation);
      }
    }
    for (const option of options)
      if (options.filter((item) => item.optionId === option.optionId).length !== 1) invalidOperations.add(option.operation);
    return { state: 'ready' as const, reason: '', manualStep: null, options, invalidOperations };
  }

  async selectOption(
    projectId: string,
    value: JobSourceWorkspaceData,
    sourceRef: JobSourceRef,
    optionId: string,
  ): Promise<JobSourceSelectionLink> {
    const data = validateJobSourceWorkspaceData(value);
    const source = current(data, ref(sourceRef));
    text(optionId);
    const catalog = await this.options(projectId, source);
    const matches = catalog.options.filter((item) => item.optionId === optionId);
    if (catalog.state !== 'ready' || matches.length !== 1 || catalog.invalidOperations.has(matches[0].operation))
      return unavailable('Обновите варианты зарегистрированного подключения');
    const option = matches[0];
    if (!source.desiredOperations.includes(option.operation) || !option.identity || option.state === 'unavailable')
      return unavailable('Выбранная операция сейчас не поддерживается');
    return freeze({ kind: 'selection', source: recordRef(source), operation: option.operation, optionId, identity: option.identity });
  }

  async qualifyOption(
    projectId: string,
    value: JobSourceWorkspaceData,
    sourceRef: JobSourceRef,
    optionId: string,
    operation: JobSourceOperation,
  ): Promise<JobSourceQualificationLink> {
    return this.qualification(projectId, value, sourceRef, optionId, operation, this.deps.getQualifiedJobOperation.bind(this.deps));
  }

  /** Called by the explicit owner command only, never by projectView or readonly discovery. */
  async qualifySourceOption(
    projectId: string,
    value: JobSourceWorkspaceData,
    sourceRef: JobSourceRef,
    optionId: string,
    operation: JobSourceOperation,
    authority: JobSourceQualificationAuthority,
  ): Promise<JobSourceQualificationLink> {
    const qualify = this.deps.qualifyJobOperation ?? this.deps.getQualifiedJobOperation;
    return this.qualification(projectId, value, sourceRef, optionId, operation, qualify.bind(this.deps), () =>
      assertQualificationCurrent(authority),
    );
  }

  private async qualification(
    projectId: string,
    value: JobSourceWorkspaceData,
    sourceRef: JobSourceRef,
    optionId: string,
    operation: JobSourceOperation,
    lookup: JobSourceWorkspaceDependencies['getQualifiedJobOperation'],
    beforeLookup?: () => void,
  ): Promise<JobSourceQualificationLink> {
    const data = validateJobSourceWorkspaceData(value);
    const source = current(data, ref(sourceRef));
    one(operation, JOB_SOURCE_OPERATIONS);
    const selected = data.links
      .filter(
        (item): item is JobSourceSelectionLink => item.kind === 'selection' && sameRef(item.source, source) && item.operation === operation,
      )
      .at(-1);
    if (!selected || selected.optionId !== optionId) return unavailable('Сначала выберите точную зарегистрированную операцию');
    const before = await this.options(projectId, source);
    const option = before.options.find((item) => item.optionId === optionId && item.operation === operation);
    if (
      before.state !== 'ready' ||
      before.invalidOperations.has(operation) ||
      !option?.identity ||
      option.state !== 'available' ||
      canonical(option.identity) !== canonical(selected.identity)
    )
      return unavailable('Выбранной операции требуется действие владельца или повторная проверка');
    beforeLookup?.();
    let response: Awaited<ReturnType<typeof lookup>>;
    try {
      response = await lookup(projectId, freeze(recordRef(source)), option.identity.connectionId, operation, optionId);
    } catch {
      return unavailable('Не удалось получить подтверждение операции. Обновите состояние источника.');
    }
    await this.deps.assertProject(projectId);
    if (response.state !== 'qualified') {
      object(response, ['state', 'reason', 'manualStep']);
      one(response.state, ['unavailable']);
      throw new QualificationUnavailable(text(response.reason, 1000), freeze(manual(response.manualStep)));
    }
    object(response, ['state', 'receipt']);
    const proof = receipt(response.receipt);
    const after = await this.options(projectId, source);
    const fresh = after.options.find((item) => item.optionId === optionId && item.operation === operation);
    scoped(proof.identity, projectId, source, operation);
    if (
      after.state !== 'ready' ||
      after.invalidOperations.has(operation) ||
      fresh?.state !== 'available' ||
      !fresh.identity ||
      canonical(fresh.identity) !== canonical(option.identity) ||
      canonical(proof.identity) !== canonical(fresh.identity)
    )
      return unavailable('Свидетельство проверки или текущая привязка устарели');
    const qualified: JobSourceQualificationLink = freeze({
      kind: 'qualification',
      source: recordRef(source),
      operation,
      optionId,
      receipt: proof,
    });
    // Apply the durable invariant before publishing a host reply, including contour/evidence/time.
    validateJobSourceWorkspaceData({ ...data, links: [...data.links, qualified] });
    return qualified;
  }

  async linkSourceProposal(
    projectId: string,
    value: JobSourceWorkspaceData,
    sourceRef: JobSourceRef,
    analysisKey: string,
  ): Promise<JobSourceProposalLink> {
    const data = validateJobSourceWorkspaceData(value);
    const source = current(data, ref(sourceRef));
    text(analysisKey);
    await this.deps.assertProject(projectId);
    const found = await this.deps.getSourceProposal(projectId, analysisKey);
    await this.deps.assertProject(projectId);
    object(found, ['projectId', 'kind', 'key', 'address', 'operations']);
    if (
      found.projectId !== projectId ||
      found.kind !== 'proposeSource' ||
      found.key !== analysisKey ||
      address(found.address) !== source.address ||
      canonical(operations(found.operations)) !== canonical(source.desiredOperations)
    )
      return unavailable('Предложение не соответствует сохранённому источнику');
    return freeze({ kind: 'proposal', source: recordRef(source), proposalKey: analysisKey });
  }

  reservePackage(value: JobSourceWorkspaceData, sourceRef: JobSourceRef, requestKey: string, reason: string): JobSourceTaskLink {
    const data = validateJobSourceWorkspaceData(value);
    const source = current(data, ref(sourceRef));
    text(requestKey);
    text(reason, 1000);
    const previous = data.links.filter((item): item is JobSourceTaskLink => item.kind === 'task' && sameRef(item.source, source)).at(-1);
    if (
      previous &&
      (previous.reason === reason ||
        previous.state !== 'linked' ||
        previous.task?.state === 'running' ||
        previous.task?.state === 'unknown')
    )
      return previous;
    return freeze({ kind: 'task', source: recordRef(source), requestKey, task: null, state: 'requested', reason });
  }

  private taskResult(reserved: JobSourceTaskLink, raw: unknown): JobSourceTaskLink {
    const row = object(raw, ['state'], ['task', 'reason']);
    if (row.state === 'linked') {
      object(raw, ['state', 'task']);
      return freeze({ ...reserved, state: 'linked', task: task(row.task) });
    }
    one(row.state, ['missing', 'unknown', 'unavailable']);
    object(raw, ['state', 'reason']);
    text(row.reason, 1000);
    return freeze({ ...reserved, state: 'unknown' });
  }

  async preparePackage(projectId: string, value: JobSourceWorkspaceData, reservation: JobSourceTaskLink): Promise<JobSourceTaskLink> {
    const data = validateJobSourceWorkspaceData(value);
    const supplied = link(reservation);
    if (supplied.kind !== 'task') return invalid();
    if (!data.links.some((item) => canonical(item) === canonical(supplied)))
      return invalid('Сохраните ключ запроса через CAS рабочего пространства до начала подготовки');
    const reserved = data.links
      .filter(
        (item): item is JobSourceTaskLink =>
          item.kind === 'task' && sameRef(item.source, supplied.source) && item.requestKey === supplied.requestKey,
      )
      .at(-1)!;
    const source = current(data, reserved.source, true);
    const key = canonical([projectId, reserved.source, reserved.requestKey]);
    const running = this.preparing.get(key);
    if (running) {
      // Each caller still needs its own final authorization check before receiving a reference.
      await this.deps.assertProject(projectId);
      const result = await running;
      await this.deps.assertProject(projectId);
      return result;
    }
    const pending = this.prepareReservedPackage(projectId, data, source, reserved);
    this.preparing.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.preparing.get(key) === pending) this.preparing.delete(key);
    }
  }

  private async prepareReservedPackage(
    projectId: string,
    data: JobSourceWorkspaceData,
    source: JobSourceRecord,
    reserved: JobSourceTaskLink,
  ): Promise<JobSourceTaskLink> {
    await this.deps.assertProject(projectId);
    const known = await this.deps.lookupSourcePackageTask(projectId, reserved.source, reserved.requestKey);
    await this.deps.assertProject(projectId);
    const knownResult = this.taskResult(reserved, known);
    if (known.state !== 'missing' || reserved.state !== 'requested') return knownResult;
    current(data, reserved.source); // Historical recovery is allowed; starting new work for stale input is not.
    let response: unknown;
    try {
      response = await this.deps.prepareSourcePackage(projectId, {
        source: recordRef(source),
        requestKey: reserved.requestKey,
        address: source.address,
        operations: source.desiredOperations,
        contractVersion: 1,
        reason: reserved.reason,
      });
    } catch {
      response = { state: 'unknown', reason: 'Исход подготовки неизвестен; сверьте тот же ключ запроса' };
    }
    await this.deps.assertProject(projectId);
    return this.taskResult(reserved, response);
  }

  async recoverPackage(
    projectId: string,
    value: JobSourceWorkspaceData,
    sourceRef: JobSourceRef,
    requestKey: string,
  ): Promise<JobSourceTaskLink> {
    const data = validateJobSourceWorkspaceData(value);
    current(data, ref(sourceRef), true);
    const reserved = data.links
      .filter(
        (item): item is JobSourceTaskLink => item.kind === 'task' && sameRef(item.source, sourceRef) && item.requestKey === requestKey,
      )
      .at(-1);
    if (!reserved) return invalid('Сохранённый ключ запроса подготовки отсутствует');
    await this.deps.assertProject(projectId);
    const found = await this.deps.lookupSourcePackageTask(projectId, reserved.source, requestKey);
    await this.deps.assertProject(projectId);
    return this.taskResult(reserved, found);
  }

  async projectView(projectId: string, value: JobSourceWorkspaceData): Promise<JobSourceWorkspaceView> {
    const data = validateJobSourceWorkspaceData(value);
    await this.deps.assertProject(projectId);
    const latest = data.sources.filter((source) => !data.sources.some((other) => other.id === source.id && other.version > source.version));
    const sources = await Promise.all(
      latest.map(async (source) => {
        const links = data.links.filter((item) => sameRef(item.source, source));
        const proposal = links.filter((item): item is JobSourceProposalLink => item.kind === 'proposal').at(-1);
        let preparation = links.filter((item): item is JobSourceTaskLink => item.kind === 'task').at(-1);
        if (preparation) {
          try {
            const found = await this.deps.lookupSourcePackageTask(projectId, preparation.source, preparation.requestKey);
            preparation = this.taskResult(preparation, found);
          } catch {
            preparation = { ...preparation, state: 'unknown' };
          }
          await this.deps.assertProject(projectId);
        }
        let catalog: Awaited<ReturnType<JobSourceWorkspaceService['options']>>;
        try {
          catalog = await this.options(projectId, source);
        } catch {
          await this.deps.assertProject(projectId);
          catalog = {
            state: 'unavailable',
            reason: 'Каталог подключений источника недоступен',
            manualStep: null,
            options: [],
            invalidOperations: new Set(),
          };
        }
        const operations = await Promise.all(
          source.desiredOperations.map(async (operation): Promise<JobSourceOperationView> => {
            const selected = links
              .filter((item): item is JobSourceSelectionLink => item.kind === 'selection' && item.operation === operation)
              .at(-1);
            const options = catalog.options.filter((item) => item.operation === operation && !catalog.invalidOperations.has(operation));
            const base = {
              operation,
              options,
              selectedOptionId: selected?.optionId ?? null,
              receipt: null,
              evidenceRefs: [],
              manualStep: null,
            };
            if (catalog.state !== 'ready')
              return {
                ...base,
                state: catalog.state === 'pending' ? 'desired' : 'unavailable',
                reason: catalog.reason,
                manualStep: catalog.manualStep,
              };
            if (catalog.invalidOperations.has(operation))
              return { ...base, state: 'unavailable', reason: 'Идентичность подключения некорректна или неоднозначна' };
            if (selected) {
              const option = options.find((item) => item.optionId === selected.optionId);
              if (!option?.identity || canonical(option.identity) !== canonical(selected.identity))
                return {
                  ...base,
                  selectedOptionId: null,
                  state: 'unavailable',
                  reason: 'Привязка источника изменилась; выберите и проверьте её заново',
                };
              if (option.state !== 'available')
                return { ...base, state: option.state, reason: option.reason, manualStep: option.manualStep };
              try {
                const qualified = await this.qualifyOption(projectId, data, recordRef(source), option.optionId, operation);
                return {
                  ...base,
                  state: 'qualified',
                  reason: `Проверено в ${qualified.receipt.contour === 'control' ? 'контрольном' : 'живом'} контуре`,
                  receipt: qualified.receipt,
                  evidenceRefs: qualified.receipt.evidenceRefs,
                };
              } catch (error) {
                if (error instanceof QualificationUnavailable)
                  return {
                    ...base,
                    state: error.manualStep ? 'needs_owner' : 'unavailable',
                    reason: error.message,
                    manualStep: error.manualStep,
                  };
                return { ...base, state: 'unavailable', reason: 'Нет действующего доверенного свидетельства этой операции' };
              }
            }
            if (options.some((item) => item.state === 'needs_owner')) {
              const option = options.find((item) => item.state === 'needs_owner')!;
              return { ...base, state: 'needs_owner', reason: option.reason, manualStep: option.manualStep };
            }
            if (preparation?.state === 'unknown' || preparation?.task?.state === 'unknown')
              return { ...base, state: 'unavailable', reason: 'Перед повтором сверьте сохранённый запрос подготовки пакета' };
            if (
              options.some((item) => item.state === 'available' || item.state === 'prepared') ||
              (preparation?.state === 'linked' && preparation.task?.state === 'ready')
            )
              return {
                ...base,
                state: 'prepared',
                reason: 'Выберите, установите или проверьте подготовленный пакет в настройках подключения',
              };
            const unavailableOption = options.find((item) => item.state === 'unavailable');
            if (unavailableOption)
              return { ...base, state: 'unavailable', reason: unavailableOption.reason, manualStep: unavailableOption.manualStep };
            if (preparation?.task?.state === 'failed')
              return { ...base, state: 'unavailable', reason: 'Перед ремонтом откройте существующую задачу с ошибкой подготовки' };
            return {
              ...base,
              state: 'missingadapter',
              reason: 'Нет проверенного адаптера этой операции; предложение ещё не является установленным пакетом',
            };
          }),
        );
        return {
          source,
          operations,
          proposalKey: proposal?.proposalKey ?? null,
          taskRef: preparation?.task
            ? preparation.state === 'unknown'
              ? { ...preparation.task, state: 'unknown' as const }
              : preparation.task
            : null,
          taskPreparation: preparation
            ? { requestKey: preparation.requestKey, state: preparation.state, reason: preparation.reason }
            : null,
        };
      }),
    );
    await this.deps.assertProject(projectId);
    return freeze({ sources });
  }
}
