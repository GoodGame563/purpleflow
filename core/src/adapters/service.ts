import { createHash, randomUUID } from 'node:crypto';
import type {
  AdapterBinding,
  AdapterCall,
  AdapterConnectionRight,
  AdapterContext,
  AdapterFacts,
  AdapterMode,
  AdapterNotice,
  AdapterOperationRow,
  AdapterOperations,
  AdapterPreview,
  AdapterReply,
  AdapterRequest,
  Json,
} from '../model/adapters.js';
import { AdapterJournal, projectRow, type AdapterJournalRecord } from './journal.js';
import { writeArtifact } from './artifacts.js';
import { AdapterPolicyStore, type TradeScenarioPolicy } from './policy.js';
import { unavailableRepairTrust, type RepairTrust } from './repair-trust.js';
import { canonical, validate } from './schema.js';
import { invoke as invokeTransport, AdapterTransportError, type AdapterOwnedInvocation } from './transport.js';
import { parseAdapterCall } from './validation.js';
import type { StopRef } from '../windows-receipts.js';
import { parseAdapterControlProbe, type AdapterControlProbe } from './control-probe.js';

export type AdapterServiceErrorCode =
  | 'SERVICE_UNAVAILABLE'
  | 'ACCESS'
  | 'INTENT_CONFLICT'
  | 'CONFLICT'
  | 'STALE'
  | 'STALE_DECISION'
  | 'POLICY_MISSING'
  | 'POLICY_FORBIDDEN'
  | 'INPUT_NOT_ALLOWED'
  | 'OUTCOME_UNKNOWN'
  | 'JOB_TARGET_UNAVAILABLE'
  | 'JOB_TARGET_CONFLICT'
  | 'RETRY_UNSAFE'
  | 'OPERATION_NOT_FOUND'
  | 'SEQUENCE';
export class AdapterServiceError extends Error {
  constructor(readonly code: AdapterServiceErrorCode) {
    super(code);
    this.name = 'AdapterServiceError';
  }
}

export interface AdapterServiceConnection {
  preview: AdapterPreview;
  revision: string;
  destination: string;
  config: Json;
  digest: string;
  epoch: string;
  rights: AdapterConnectionRight[];
  trusted: boolean;
  revoked: boolean;
  repairPending?: boolean;
  /** Host-supplied pre-repair snapshot, exposed only to a status lookup for a known old key. */
  repairBase?: AdapterServiceConnection;
  repairStatusOnly?: boolean;
  /** Resolve references at the trusted host boundary. Values are never journaled. */
  secrets(method: 'preflight' | 'execute' | 'status'): Promise<Record<string, string>>;
}
export interface AdapterServicePorts {
  /** Must be granted only by the desktop host after Core host ownership is authorized. */
  authorizedHost: boolean;
  resolve(ctx: AdapterContext, binding: AdapterBinding, purpose?: 'execute' | 'status'): Promise<AdapterServiceConnection>;
  /** Synchronous host-side final authority check, invoked immediately before transport spawn. */
  authorizeSpawn(
    ctx: AdapterContext,
    binding: AdapterBinding,
    snapshot: AdapterServiceConnection,
    dispatch?: { key: string; method: AdapterRequest['method'] },
  ): void;
  repairTrust?: RepairTrust;
  /** Production registry defaults empty. A package manifest alone never authorizes uncertain-write retry. */
  trustedRetry?: AdapterTrustedRetryContract;
  /** Accepted Windows owner executor. Writes remain blocked until one is injected. */
  invokeVerified?: typeof invokeTransport;
  invoke?: typeof invokeTransport;
  /** Existing graph-owner reservation, never renderer input or package authority. */
  ownedInvocation?(context: AdapterContext, binding: AdapterBinding, method: AdapterRequest['method']): AdapterOwnedInvocation | undefined;
  /** Existing graph queue lease around READY/admission only, after secrets have resolved. */
  withInvocation?(
    context: AdapterContext,
    binding: AdapterBinding,
    method: AdapterRequest['method'],
    invoke: () => Promise<AdapterReply>,
  ): Promise<AdapterReply>;
  /** Existing transport cancellation; invalidation is persisted before awaiting it. */
  cancel?(key: string): Promise<void>;
  /** Unsupported coordinators must never resume behind their run authority. */
  canResume?(context: AdapterContext): boolean;
  /** Trusted qualification lookup. Null is a known ordinary operation, never an unknown job identity. */
  jobTargets?: {
    /** Synchronous host entry association, checked even before an existing intent is returned. */
    entry?(context: AdapterContext, call: AdapterCall, probe?: AdapterControlProbe): void;
    resolve(
      context: AdapterContext,
      binding: AdapterCall,
      connection: AdapterServiceConnection,
      probe?: AdapterControlProbe,
    ): string | null;
    /** Existing unresolved rows without a key must be explicitly classified, never silently skipped. */
    legacy(record: Readonly<AdapterJournalRecord>): string | null | 'unavailable';
  };
  clock?: AdapterServiceClock;
}
export interface AdapterTrustedRetryDetails {
  connectionId: string;
  packageId: string;
  digest: string;
  destination: string;
  operation: string;
  key: string;
}
export interface AdapterTrustedRetryContract {
  allows(details: AdapterTrustedRetryDetails): boolean;
  confirmsAbsent(details: AdapterTrustedRetryDetails, reply: AdapterReply): boolean;
}

export interface AdapterServiceClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

function hash(value: unknown): string {
  return createHash('sha256')
    .update(canonical(value as Json), 'utf8')
    .digest('hex');
}
function mayHaveSent(record: AdapterJournalRecord): boolean {
  return record.attempts.some((attempt) => attempt.method === 'execute' && attempt.mayHaveSent !== false);
}
function hasUnverifiedStop(record: AdapterJournalRecord): boolean {
  return record.attempts.some((attempt) => attempt.localStop === 'unverified');
}
function unresolvedWrite(record: AdapterJournalRecord): boolean {
  if (record.access !== 'write') return false;
  if (hasUnverifiedStop(record)) return true;
  return mayHaveSent(record) && record.row.state !== 'succeeded' && record.row.state !== 'rejected';
}
function holdsEquivalent(record: AdapterJournalRecord): boolean {
  return (
    record.access === 'write' &&
    (['queued', 'ask', 'dispatching', 'pending', 'unknown', 'absent'].includes(record.row.state) || unresolvedWrite(record))
  );
}
const retryableFailureCodes = new Set(['START', 'EXIT', 'TIMEOUT', 'LIMIT', 'TRANSPORT']);
function safeFailureCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code: unknown }).code);
    if (/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code;
  }
  return 'RESOLVE';
}
function nextSendOrdinal(record: AdapterJournalRecord): number {
  return record.attempts.filter((attempt) => attempt.method === 'execute' && attempt.mayHaveSent !== false).length + 1;
}
function consentFingerprint(
  record: AdapterJournalRecord,
  connection: AdapterServiceConnection,
  epoch: string[],
  facts: AdapterFacts,
  purpose: 'send' | 'retry',
  sendOrdinal: number,
): string {
  return hash({
    key: record.row.key,
    inputHash: record.inputHash,
    destination: connection.destination,
    digest: connection.digest,
    revision: connection.revision,
    operation: record.row.call.operation,
    epoch,
    facts,
    purpose,
    sendOrdinal,
  });
}
function sameContext(a: AdapterContext, b: AdapterContext): boolean {
  return a.project === b.project && a.principalId === b.principalId && a.source === b.source;
}
function decimal(value: string): { digits: bigint; scale: number } | null {
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,8})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return { digits: BigInt(`${whole}${fraction}`), scale: fraction.length };
}
function withinTradeLimit(units: string, price: string, max: string): boolean {
  const u = decimal(units);
  const p = decimal(price);
  const m = decimal(max);
  if (!u || !p || !m || u.digits <= 0n || p.digits <= 0n || m.digits <= 0n) return false;
  const left = u.digits * p.digits * 10n ** BigInt(m.scale);
  const right = m.digits * 10n ** BigInt(u.scale + p.scale);
  return left <= right;
}

/** Durable operation coordinator. Construction is intentionally unavailable without the authorized desktop writer port. */
export class AdapterService implements AdapterOperations {
  private readonly journal: AdapterJournal;
  private readonly policies: AdapterPolicyStore;
  private readonly runTransport: typeof invokeTransport;
  readonly repairTrust: RepairTrust;
  private lifecycle: 'open' | 'closing' | 'closed' = 'open';
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly keyTails = new Map<string, Promise<unknown>>();
  private readonly continuationGeneration = new Map<string, number>();
  private readonly timers = new Map<string, unknown>();
  private readonly clock: AdapterServiceClock;
  private closePromise?: Promise<void>;
  private resolveClose?: () => void;

  constructor(
    private readonly profileDir: string,
    private readonly ports: AdapterServicePorts,
  ) {
    if (!ports.authorizedHost) throw new AdapterServiceError('SERVICE_UNAVAILABLE');
    this.journal = new AdapterJournal(profileDir, ports.authorizedHost);
    this.policies = new AdapterPolicyStore(profileDir);
    this.runTransport = ports.invoke ?? invokeTransport;
    this.repairTrust = ports.repairTrust ?? unavailableRepairTrust();
    this.clock = ports.clock ?? {
      now: () => Date.now(),
      setTimeout: (callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref?.();
        return timer;
      },
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
  }

  private assertOpen(): void {
    if (this.lifecycle !== 'open') throw new AdapterServiceError('SERVICE_UNAVAILABLE');
  }

  private generation(key: string): number {
    return this.continuationGeneration.get(key) ?? 0;
  }

  private invalidate(key: string): void {
    this.continuationGeneration.set(key, this.generation(key) + 1);
  }

  private track<T>(work: () => Promise<T>): Promise<T> {
    if (this.lifecycle !== 'open') return Promise.reject(new AdapterServiceError('SERVICE_UNAVAILABLE'));
    const task = Promise.resolve().then(() => {
      this.assertOpen();
      return work();
    });
    this.inFlight.add(task);
    void task
      .finally(() => {
        this.inFlight.delete(task);
        if (this.lifecycle === 'closing' && this.inFlight.size === 0) this.finishClose();
      })
      .catch(() => undefined);
    return task;
  }

  private serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.keyTails.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(work);
    this.keyTails.set(key, current);
    void current
      .finally(() => {
        if (this.keyTails.get(key) === current) this.keyTails.delete(key);
      })
      .catch(() => undefined);
    return current;
  }

  close(): Promise<void> {
    if (this.lifecycle === 'closed') return Promise.resolve();
    if (this.lifecycle === 'open') this.lifecycle = 'closing';
    if (!this.closePromise) {
      this.closePromise = new Promise((resolve) => (this.resolveClose = resolve));
      if (this.inFlight.size === 0) this.finishClose();
    }
    return this.closePromise;
  }

  private finishClose(): void {
    if (this.lifecycle !== 'closing' || this.inFlight.size !== 0) return;
    for (const timer of this.timers.values()) this.clock.clearTimeout(timer);
    this.timers.clear();
    this.lifecycle = 'closed';
    this.journal.close();
    this.resolveClose?.();
    this.resolveClose = undefined;
  }

  private async connection(
    ctx: AdapterContext,
    call: AdapterBinding,
    allowRepairStatus = false,
    purpose: 'execute' | 'status' = 'execute',
  ): Promise<AdapterServiceConnection> {
    this.assertOpen();
    if (!ctx.project || !ctx.principalId || !['owner', 'agent', 'stage', 'schedule'].includes(ctx.source))
      throw new AdapterServiceError('ACCESS');
    const value = await this.ports.resolve(ctx, call, purpose);
    this.assertOpen();
    let active = value;
    if (value.repairPending) {
      const base = value.repairBase;
      if (!allowRepairStatus || !base || base.revision !== call.revision || !base.trusted || base.revoked)
        throw new AdapterServiceError('ACCESS');
      active = { ...base, repairStatusOnly: true };
    }
    if (!active.trusted || active.revoked || active.repairPending || active.revision !== call.revision || active.destination.length === 0)
      throw new AdapterServiceError('ACCESS');
    const operation = active.preview.manifest.operations.find((op) => op.id === call.operation);
    if (!operation || validate(operation.input, call.input)) throw new AdapterServiceError('ACCESS');
    return active;
  }

  private selectedTradeRule(
    ctx: AdapterContext,
    connection: AdapterServiceConnection,
    operationId: string,
    input: Json,
  ): TradeScenarioPolicy | undefined {
    const operation = connection.preview.manifest.operations.find((op) => op.id === operationId)!;
    if (!operation.capability.startsWith('trade.')) return undefined;
    const policy = this.policies.read(ctx.project);
    if (!policy || !input || typeof input !== 'object' || Array.isArray(input)) return undefined;
    const account = (input as Record<string, unknown>).account;
    const instrument = (input as Record<string, unknown>).instrument;
    return policy.trade.find(
      (rule) => rule.account === account && Array.isArray(rule.instruments) && rule.instruments.includes(String(instrument)),
    );
  }

  private domainMode(ctx: AdapterContext, connection: AdapterServiceConnection, operationId: string, input: Json): AdapterMode | undefined {
    const operation = connection.preview.manifest.operations.find((op) => op.id === operationId)!;
    const gitAction = /^git\.(push|pr|ci|merge)$/.exec(operation.capability)?.[1] as 'push' | 'pr' | 'ci' | 'merge' | undefined;
    if (gitAction) return this.policies.read(ctx.project)?.git[gitAction] ?? 'forbidden';
    const tradeRule = this.selectedTradeRule(ctx, connection, operationId, input);
    if (operation.capability.startsWith('trade.')) {
      if (!tradeRule) return 'forbidden';
      return operation.capability === 'trade.submit' ? tradeRule.submit : tradeRule.cancel;
    }
    return undefined;
  }

  private decision(ctx: AdapterContext, connection: AdapterServiceConnection, connectionId: string, operationId: string, input: Json) {
    const operation = connection.preview.manifest.operations.find((op) => op.id === operationId)!;
    const result = this.policies.evaluate(
      ctx.project,
      connection.rights,
      {
        connectionId,
        revision: connection.revision,
        destination: connection.destination,
        operation: operation.id,
        capability: operation.capability,
      },
      this.domainMode(ctx, connection, operationId, input),
      input,
    );
    if (!result.allowed)
      throw new AdapterServiceError(
        result.code === 'INPUT_NOT_ALLOWED'
          ? 'INPUT_NOT_ALLOWED'
          : result.code === 'POLICY_MISSING'
            ? 'POLICY_MISSING'
            : 'POLICY_FORBIDDEN',
      );
    return result;
  }

  private validTradeFacts(
    ctx: AdapterContext,
    connection: AdapterServiceConnection,
    record: AdapterJournalRecord,
    facts: AdapterFacts,
  ): boolean {
    const operation = connection.preview.manifest.operations.find((op) => op.id === record.row.call.operation)!;
    if (facts.destination !== connection.destination || facts.capability !== operation.capability) return false;
    if (!operation.capability.startsWith('trade.')) return true;
    const rule = this.selectedTradeRule(ctx, connection, operation.id, record.row.call.input);
    const input = record.row.call.input;
    if (!rule || !input || typeof input !== 'object' || Array.isArray(input) || !facts.trade) return false;
    const request = input as Record<string, unknown>;
    if (request.account !== rule.account || typeof request.instrument !== 'string' || !rule.instruments.includes(request.instrument))
      return false;
    if (operation.capability === 'trade.submit') {
      if (
        typeof request.units !== 'string' ||
        typeof request.priceCeiling !== 'string' ||
        typeof request.currency !== 'string' ||
        request.currency !== rule.maxOrderAmount.currency ||
        !withinTradeLimit(request.units, request.priceCeiling, rule.maxOrderAmount.value) ||
        !('units' in facts.trade) ||
        facts.trade.account !== request.account ||
        facts.trade.instrument !== request.instrument ||
        facts.trade.units !== request.units ||
        facts.trade.priceCeiling !== request.priceCeiling ||
        facts.trade.currency !== request.currency ||
        (facts.trade.margin && !rule.marginOptIn) ||
        (facts.trade.short && !rule.marginOptIn)
      )
        return false;
      return true;
    }
    return (
      typeof request.orderId === 'string' &&
      'orderId' in facts.trade &&
      facts.trade.account === request.account &&
      facts.trade.instrument === request.instrument &&
      facts.trade.orderId === request.orderId
    );
  }

  private reserveRetry(record: AdapterJournalRecord, kind: 'read' | 'status', automatic: boolean): AdapterJournalRecord {
    this.assertOpen();
    const retryState: NonNullable<AdapterJournalRecord['retryState']> = structuredClone(
      record.retryState ?? {
        read: { count: record.access === 'read' ? record.attempts.filter((attempt) => attempt.method === 'preflight').length : 0 },
        status: { count: record.attempts.filter((attempt) => attempt.method === 'status').length },
      },
    );
    const bucket = retryState[kind];
    const now = this.clock.now();
    const previousCount = bucket.count;
    if (automatic && previousCount >= 1 + record.retry.limit) throw new AdapterServiceError('RETRY_UNSAFE');
    if (bucket.nextAt && now < Date.parse(bucket.nextAt)) throw new AdapterServiceError('RETRY_UNSAFE');
    const delay = record.retry.intervalMs * 2 ** Math.min(previousCount, 52);
    if (!Number.isSafeInteger(delay) || !Number.isSafeInteger(now + delay)) throw new AdapterServiceError('RETRY_UNSAFE');
    bucket.count++;
    bucket.nextAt = new Date(now + delay).toISOString();
    delete bucket.lastCode;
    const reserved = { ...record, retryState, nextAt: bucket.nextAt };
    this.journal.save(reserved);
    return reserved;
  }

  private request(
    record: AdapterJournalRecord,
    connection: AdapterServiceConnection,
    method: 'preflight' | 'execute' | 'status',
    facts?: AdapterFacts,
    secretOverride?: Record<string, string>,
    retryProof?: { details: AdapterTrustedRetryDetails; reply: AdapterReply },
    retryReserved = false,
  ): Promise<AdapterReply> {
    this.assertOpen();
    if (record.access === 'write' && !this.ports.invokeVerified) throw new AdapterServiceError('SERVICE_UNAVAILABLE');
    const generation = this.generation(record.row.key);
    const startedSeq = record.row.seq;
    const operation = connection.preview.manifest.operations.find((op) => op.id === record.row.call.operation)!;
    const request: AdapterRequest = {
      protocol: 1,
      method,
      key: record.row.key,
      operation: operation.id,
      connectionId: record.row.call.connectionId,
      destination: record.destination,
      config: record.config as Json,
      input: record.row.call.input,
      secrets: {},
      ...(record.row.externalId ? { externalId: record.row.externalId } : {}),
      ...(facts ? { facts } : {}),
    };
    const now = this.clock.now();
    const retryState: NonNullable<AdapterJournalRecord['retryState']> = structuredClone(
      record.retryState ?? {
        read: { count: record.access === 'read' ? record.attempts.filter((attempt) => attempt.method === 'preflight').length : 0 },
        status: { count: record.attempts.filter((attempt) => attempt.method === 'status').length },
      },
    );
    const bucket =
      method === 'status' ? retryState.status : record.access === 'read' && method === 'preflight' ? retryState.read : undefined;
    const previousCount = bucket?.count ?? 0;
    const delay = record.retry.intervalMs * 2 ** Math.min(previousCount, 52);
    if (!Number.isSafeInteger(delay) || !Number.isSafeInteger(now + delay)) throw new AdapterServiceError('RETRY_UNSAFE');
    if (bucket && !retryReserved) {
      bucket.count++;
      bucket.nextAt = new Date(now + delay).toISOString();
      delete bucket.lastCode;
    }
    const attemptId = randomUUID();
    // Capture once: the exact same private capability is journaled and passed to transport.
    const ownedInvocation = this.ports.ownedInvocation?.(record.row.context, record.row.call, method);
    let preparedWriteRef: StopRef | undefined;
    const attempt = {
      id: attemptId,
      method,
      startedAt: new Date(now).toISOString(),
      ...(method === 'execute' ? { mayHaveSent: false } : {}),
      ...(ownedInvocation ? { ownedRef: structuredClone(ownedInvocation.prepared.target.ref) } : {}),
    } as AdapterJournalRecord['attempts'][number];
    const next: AdapterJournalRecord = {
      ...record,
      activeAttemptId: attemptId,
      ...(bucket ? { retryState, nextAt: bucket.nextAt } : {}),
      attempts: [...record.attempts, attempt],
    };
    this.journal.save(next);
    let secrets: Promise<Record<string, string>>;
    try {
      this.assertOpen();
      const current = this.journal.get(record.row.key);
      if (this.generation(record.row.key) !== generation || current.row.seq !== startedSeq || current.activeAttemptId !== attemptId)
        throw new AdapterServiceError('STALE');
      secrets = secretOverride ? Promise.resolve(secretOverride) : connection.secrets(method);
    } catch (error) {
      secrets = Promise.reject(error);
    }
    return secrets
      .then((secrets) => {
        this.assertOpen();
        const latest = this.journal.get(record.row.key);
        if (
          this.generation(record.row.key) !== generation ||
          latest.row.seq !== startedSeq ||
          latest.activeAttemptId !== attemptId ||
          latest.row.state === 'blocked' ||
          latest.row.state === 'denied'
        )
          throw new AdapterServiceError('STALE');
        request.secrets = secrets;
        const transport = record.access === 'write' ? this.ports.invokeVerified! : this.runTransport;
        const dispatch = () =>
          transport(
            connection.preview,
            request,
            `adapter:${record.row.key}`,
            (notice) => this.recordEvent(record.row.key, attemptId, notice),
            () => {
              this.assertOpen();
              const current = this.journal.get(record.row.key);
              const currentAttempt = current.attempts.find((item) => item.id === attemptId);
              if (
                this.generation(record.row.key) !== generation ||
                current.row.seq !== startedSeq ||
                !currentAttempt ||
                current.activeAttemptId !== attemptId ||
                currentAttempt.mayHaveSent === true ||
                current.row.state === 'blocked' ||
                current.row.state === 'denied'
              )
                throw new AdapterServiceError('STALE');
              if (connection.repairStatusOnly && method !== 'status') throw new AdapterServiceError('ACCESS');
              if (
                ownedInvocation &&
                canonical(currentAttempt.ownedRef as unknown as Json) !== canonical(ownedInvocation.prepared.target.ref as unknown as Json)
              )
                throw new AdapterServiceError('STALE');
              if (
                preparedWriteRef &&
                canonical(currentAttempt.nativeWriteRef as unknown as Json) !== canonical(preparedWriteRef as unknown as Json)
              )
                throw new AdapterServiceError('STALE');
              if (connection.repairPending && !connection.repairStatusOnly) throw new AdapterServiceError('ACCESS');
              if (
                connection.revoked ||
                !connection.trusted ||
                connection.repairPending ||
                connection.digest !== current.digest ||
                connection.revision !== current.row.call.revision
              )
                throw new AdapterServiceError('STALE');
              if (method === 'execute') {
                if (record.access === 'write') {
                  const decision = this.decision(
                    current.row.context,
                    connection,
                    current.row.call.connectionId,
                    current.row.call.operation,
                    current.row.call.input,
                  );
                  const facts = current.row.facts;
                  this.assertJobTarget(current, connection);
                  if (mayHaveSent(current)) {
                    const contract = this.ports.trustedRetry;
                    if (
                      !retryProof ||
                      !contract ||
                      !contract.allows(retryProof.details) ||
                      retryProof.details.key !== current.row.key ||
                      retryProof.details.connectionId !== current.row.call.connectionId ||
                      retryProof.details.digest !== current.digest ||
                      retryProof.details.destination !== current.destination ||
                      retryProof.details.operation !== current.row.call.operation ||
                      !contract.confirmsAbsent(retryProof.details, retryProof.reply)
                    )
                      throw new AdapterServiceError('RETRY_UNSAFE');
                  }
                  if (!facts || !this.validTradeFacts(current.row.context, connection, current, facts)) {
                    current.row.state = 'blocked';
                    current.row.code = facts ? 'FACTS_MISMATCH' : 'FACTS_REQUIRED';
                    this.journal.save(current);
                    throw new AdapterServiceError('STALE');
                  }
                  const ordinal = nextSendOrdinal(current);
                  if (decision.mode === 'ask') {
                    const purpose = retryProof ? 'retry' : 'send';
                    const fingerprint = consentFingerprint(
                      current,
                      connection,
                      [connection.epoch, decision.epoch],
                      facts,
                      purpose,
                      ordinal,
                    );
                    if (
                      !current.consent?.approved ||
                      current.consent.consumed ||
                      (current.consent.purpose ?? 'send') !== purpose ||
                      current.consent.sendOrdinal !== ordinal ||
                      current.consent.fingerprint !== fingerprint
                    ) {
                      current.row.state = 'ask';
                      current.row.seq++;
                      current.consent = { fingerprint, consumed: false, approved: false, purpose, sendOrdinal: ordinal };
                      current.policyEpoch = [connection.epoch, decision.epoch];
                      current.row.facts = facts;
                      this.journal.save(current);
                      throw new AdapterServiceError('STALE_DECISION');
                    }
                  } else if (retryProof && current.consent?.purpose === 'retry') {
                    const fingerprint = consentFingerprint(
                      current,
                      connection,
                      [connection.epoch, decision.epoch],
                      facts,
                      'retry',
                      ordinal,
                    );
                    if (
                      !current.consent.approved ||
                      current.consent.consumed ||
                      current.consent.sendOrdinal !== ordinal ||
                      current.consent.fingerprint !== fingerprint
                    )
                      throw new AdapterServiceError('STALE_DECISION');
                  }
                  this.ports.authorizeSpawn(record.row.context, record.row.call, connection, { key: record.row.key, method });
                  current.row.state = 'dispatching';
                  currentAttempt.mayHaveSent = true;
                  currentAttempt.sendOrdinal = ordinal;
                  if (current.consent?.approved) current.consent.consumed = true;
                } else {
                  this.decision(
                    current.row.context,
                    connection,
                    current.row.call.connectionId,
                    current.row.call.operation,
                    current.row.call.input,
                  );
                  this.ports.authorizeSpawn(record.row.context, record.row.call, connection, { key: record.row.key, method });
                  currentAttempt.mayHaveSent = true;
                }
              } else this.ports.authorizeSpawn(record.row.context, record.row.call, connection, { key: record.row.key, method });
              currentAttempt.startedAt = new Date().toISOString();
              this.journal.save(current);
            },
            undefined,
            ownedInvocation,
            method === 'execute' && record.access === 'write'
              ? (ref) => {
                  this.assertOpen();
                  const current = this.journal.get(record.row.key);
                  const currentAttempt = current.attempts.find((item) => item.id === attemptId);
                  if (
                    this.generation(record.row.key) !== generation ||
                    current.row.seq !== startedSeq ||
                    current.activeAttemptId !== attemptId ||
                    !currentAttempt ||
                    currentAttempt.mayHaveSent !== false ||
                    currentAttempt.endedAt ||
                    currentAttempt.code ||
                    (currentAttempt.nativeWriteRef &&
                      canonical(currentAttempt.nativeWriteRef as unknown as Json) !== canonical(ref as unknown as Json))
                  )
                    throw new AdapterServiceError('STALE');
                  preparedWriteRef = structuredClone(ref);
                  currentAttempt.nativeWriteRef = structuredClone(ref);
                  this.journal.save(current);
                }
              : undefined,
          );
        return this.ports.withInvocation ? this.ports.withInvocation(record.row.context, record.row.call, method, dispatch) : dispatch();
      })
      .then(
        (reply) => {
          const latest = this.journal.get(record.row.key);
          const currentAttempt = latest.attempts.find((item) => item.id === attemptId);
          if (!currentAttempt || latest.activeAttemptId !== attemptId) return reply;
          const attempt = currentAttempt;
          if (attempt) {
            attempt.endedAt = new Date().toISOString();
            attempt.result = reply.state;
          }
          delete latest.activeAttemptId;
          if (this.generation(record.row.key) !== generation || latest.row.seq !== startedSeq) {
            this.journal.save(latest);
            return reply;
          }
          const currentBucket =
            method === 'status'
              ? latest.retryState?.status
              : record.access === 'read' && method === 'preflight'
                ? latest.retryState?.read
                : undefined;
          if (currentBucket) delete currentBucket.lastCode;
          if (hasUnverifiedStop(latest) && reply.state !== 'succeeded') {
            latest.row.state = 'unknown';
            latest.row.code = 'LOCAL_STOP_UNVERIFIED';
          } else if (reply.state === 'succeeded') this.finalizeSuccess(latest, reply, operation);
          else if (reply.state !== 'ready') this.applyReply(latest, reply);
          this.journal.save(latest);
          if (method === 'status') this.scheduleStatus(latest);
          if (['succeeded', 'rejected', 'denied'].includes(latest.row.state)) this.clearTimers(latest.row.key);
          return reply;
        },
        (error: unknown) => {
          let latest: AdapterJournalRecord;
          try {
            latest = this.journal.get(record.row.key);
          } catch {
            throw error;
          }
          const currentAttempt = latest.attempts.find((item) => item.id === attemptId);
          if (!currentAttempt || latest.activeAttemptId !== attemptId) throw error;
          const attempt = currentAttempt;
          if (attempt) {
            attempt.endedAt = new Date().toISOString();
            attempt.code = safeFailureCode(error);
            if (error instanceof AdapterTransportError && error.ownerDiagnostic) attempt.ownerDiagnostic = error.ownerDiagnostic;
            if (typeof error === 'object' && error !== null && 'localStop' in error)
              attempt.localStop = (error as { localStop: 'unverified' }).localStop;
          }
          delete latest.activeAttemptId;
          if (this.generation(record.row.key) !== generation || latest.row.seq !== startedSeq) {
            this.journal.save(latest);
            throw error;
          }
          if (latest.row.state === 'blocked' || latest.row.state === 'ask' || latest.row.state === 'denied') {
            // A newer synchronous gate decision already owns the row.
          } else if (latest.row.state === 'dispatching' || unresolvedWrite(latest)) {
            latest.row.state = 'unknown';
            latest.row.code = hasUnverifiedStop(latest) ? 'LOCAL_STOP_UNVERIFIED' : 'OUTCOME_UNKNOWN';
          } else {
            latest.row.state = 'failed';
            latest.row.code = attempt?.code ?? 'TRANSPORT';
          }
          const failedBucket =
            method === 'status'
              ? latest.retryState?.status
              : record.access === 'read' && method === 'preflight'
                ? latest.retryState?.read
                : undefined;
          if (failedBucket) failedBucket.lastCode = attempt?.code ?? 'TRANSPORT';
          this.journal.save(latest);
          if (method === 'status') this.scheduleStatus(latest);
          else if (record.access === 'read') this.scheduleRead(latest);
          throw error;
        },
      );
  }

  private finalizeSuccess(
    record: AdapterJournalRecord,
    reply: Extract<AdapterReply, { state: 'succeeded' }>,
    operation: AdapterPreview['manifest']['operations'][number],
  ): void {
    if (reply.externalId && record.row.externalId && reply.externalId !== record.row.externalId) {
      record.row.state = 'blocked';
      record.row.code = 'EVENT_CONFLICT';
      return;
    }
    if (record.events.some((event) => event.externalId && reply.externalId && event.externalId !== reply.externalId)) {
      record.row.state = 'blocked';
      record.row.code = 'EVENT_CONFLICT';
      return;
    }
    try {
      const ids = writeArtifact(this.profileDir, record.row.key, reply.artifacts);
      if (operation.artifacts.some((id) => !ids.includes(id))) throw new Error('ARTIFACT');
      record.row.artifactIds = ids;
      record.row.output = reply.output;
      if (reply.externalId) record.row.externalId = reply.externalId;
      if (reply.url) record.row.url = reply.url;
      record.row.state = 'succeeded';
      delete record.row.code;
    } catch (error) {
      record.row.state = 'blocked';
      record.row.code = error instanceof Error && error.message === 'ARTIFACT_CONFLICT' ? 'ARTIFACT_CONFLICT' : 'ARTIFACT_STORE';
    }
  }

  private schedule(key: string, kind: 'status' | 'read', nextAt?: string): void {
    if (this.lifecycle !== 'open') return;
    const timerKey = `${kind}:${key}`;
    const previous = this.timers.get(timerKey);
    if (previous) this.clock.clearTimeout(previous);
    const when = nextAt ? Date.parse(nextAt) : this.clock.now();
    if (!Number.isFinite(when)) return;
    const timer = this.clock.setTimeout(
      () => {
        this.timers.delete(timerKey);
        if (this.lifecycle !== 'open') return;
        try {
          const task = kind === 'status' ? this.reconcileFromQueue(key) : this.resumeRead(key);
          void task.catch(() => undefined);
        } catch {
          // A stale timer or a corrupt row must not escape the service queue callback.
        }
      },
      Math.max(0, when - this.clock.now()),
    );
    this.timers.set(timerKey, timer);
  }

  private clearTimers(key: string): void {
    for (const kind of ['status', 'read'] as const) {
      const timerKey = `${kind}:${key}`;
      const timer = this.timers.get(timerKey);
      if (timer) this.clock.clearTimeout(timer);
      this.timers.delete(timerKey);
    }
  }

  private scheduleStatus(record: AdapterJournalRecord): void {
    if (this.ports.canResume && !this.ports.canResume(record.row.context)) return;
    if (
      record.access !== 'write' ||
      !record.retry.status ||
      (hasUnverifiedStop(record) && record.row.state === 'succeeded') ||
      !['pending', 'unknown', 'absent'].includes(record.row.state)
    )
      return;
    const count = record.retryState?.status.count ?? record.attempts.filter((attempt) => attempt.method === 'status').length;
    if (count >= 1 + record.retry.limit) return;
    this.schedule(record.row.key, 'status', record.retryState?.status.nextAt ?? record.nextAt);
  }

  private scheduleRead(record: AdapterJournalRecord): void {
    if (this.ports.canResume && !this.ports.canResume(record.row.context)) return;
    if (record.retryState?.read.lastCode === 'STOPPED') return;
    if (record.access !== 'read' || !['queued', 'failed', 'unknown'].includes(record.row.state)) return;
    const latest = record.attempts.at(-1);
    const lastCode = record.retryState?.read.lastCode ?? latest?.code;
    if (record.row.state === 'failed' && !retryableFailureCodes.has(lastCode ?? '')) return;
    const count = record.retryState?.read.count ?? record.attempts.filter((attempt) => attempt.method === 'preflight').length;
    if (count >= 1 + record.retry.limit) return;
    this.schedule(record.row.key, 'read', record.retryState?.read.nextAt ?? record.nextAt);
  }

  private reconcileFromQueue(key: string): Promise<AdapterOperationRow> {
    const record = this.journal.get(key);
    return this.reconcileInternal(record.row.context, key, true);
  }

  private async resumeRead(key: string): Promise<AdapterOperationRow> {
    return this.track(() =>
      this.serialize(key, async () => {
        const record = this.journal.get(key);
        if (record.access !== 'read' || !['queued', 'failed', 'unknown'].includes(record.row.state)) return projectRow(record);
        const nextAt = record.retryState?.read.nextAt ?? record.nextAt;
        if (nextAt && this.clock.now() < Date.parse(nextAt)) return projectRow(record);
        const count = record.retryState?.read.count ?? record.attempts.filter((attempt) => attempt.method === 'preflight').length;
        if (count >= 1 + record.retry.limit) return projectRow(record);
        const generation = this.generation(key);
        const sequence = record.row.seq;
        this.reserveRetry(record, 'read', true);
        try {
          const connection = await this.connection(record.row.context, record.row.call);
          this.assertOpen();
          const current = this.journal.get(key);
          if (
            current.row.seq !== sequence ||
            this.generation(key) !== generation ||
            !['queued', 'failed', 'unknown'].includes(current.row.state)
          )
            return projectRow(current);
          const operation = connection.preview.manifest.operations.find((item) => item.id === record.row.call.operation)!;
          this.decision(record.row.context, connection, record.row.call.connectionId, operation.id, record.row.call.input);
          current.row.seq++;
          current.row.state = 'queued';
          delete current.row.code;
          this.journal.save(current);
          await this.runRecord(current, connection, undefined, false, undefined, undefined, true);
        } catch (error) {
          this.assertOpen();
          const current = this.journal.get(key);
          if (current.row.seq === sequence && this.generation(key) === generation) {
            const code = safeFailureCode(error);
            current.retryState!.read.lastCode = code;
            current.row.code = code;
            current.row.state = retryableFailureCodes.has(code) ? 'failed' : 'blocked';
            this.journal.save(current);
            if (retryableFailureCodes.has(code)) this.scheduleRead(current);
          }
        }
        return projectRow(this.journal.get(key));
      }),
    );
  }

  private recordEvent(key: string, attemptId: string, notice: AdapterNotice): void {
    const record = this.journal.get(key);
    if (record.activeAttemptId !== attemptId || hasUnverifiedStop(record)) return;
    if (notice.key !== key) throw new AdapterServiceError('ACCESS');
    const text = canonical(notice as unknown as Json);
    const old = record.events.find((event) => event.id === notice.id);
    if (old) {
      if (old.canonical !== text) {
        record.row.state = 'blocked';
        record.row.code = 'EVENT_CONFLICT';
        this.journal.save(record);
        throw new AdapterServiceError('ACCESS');
      }
      return;
    }
    record.events.push({
      id: notice.id,
      canonical: text,
      at: new Date().toISOString(),
      kind: notice.kind,
      ...(notice.externalId ? { externalId: notice.externalId } : {}),
      ...(notice.url ? { url: notice.url } : {}),
    });
    if (notice.externalId) {
      if (record.row.externalId && record.row.externalId !== notice.externalId) {
        record.row.state = 'blocked';
        record.row.code = 'EVENT_CONFLICT';
      } else record.row.externalId = notice.externalId;
    }
    if (notice.url) record.row.url = notice.url;
    this.journal.save(record);
  }

  private applyReply(record: AdapterJournalRecord, reply: AdapterReply): void {
    if (reply.externalId && record.row.externalId && reply.externalId !== record.row.externalId) {
      record.row.state = 'blocked';
      record.row.code = 'EVENT_CONFLICT';
      return;
    }
    if (reply.externalId) record.row.externalId = reply.externalId;
    if (reply.url) record.row.url = reply.url;
    if (reply.state === 'succeeded') {
      record.row.state = 'succeeded';
      record.row.output = reply.output;
      return;
    }
    if (reply.state === 'pending' || reply.state === 'rejected') {
      record.row.state = reply.state;
      delete record.row.code;
    } else if (reply.state === 'absent') {
      record.row.state = 'unknown';
      record.row.code = 'OUTCOME_UNKNOWN';
    } else if (reply.state === 'unknown') {
      record.row.state = 'unknown';
      record.row.code = 'OUTCOME_UNKNOWN';
    } else if (reply.state === 'unavailable') {
      record.row.state = 'blocked';
      record.row.code = 'UNAVAILABLE';
    } else {
      record.row.state = 'blocked';
      record.row.code = 'PREFLIGHT';
    }
  }

  private assertNoEquivalentWrite(record: AdapterJournalRecord, connection: AdapterServiceConnection, exceptKey = record.row.key): void {
    const operation = connection.preview.manifest.operations.find((item) => item.id === record.row.call.operation)!;
    const input = canonical(record.row.call.input);
    const conflict = this.journal
      .list()
      .some(
        (candidate) =>
          candidate.row.key !== exceptKey &&
          holdsEquivalent(candidate) &&
          candidate.destination === connection.destination &&
          candidate.capability === operation.capability &&
          canonical(candidate.row.call.input) === input &&
          (!operation.capability.startsWith('generic.') ||
            (candidate.packageId === connection.preview.manifest.id && candidate.row.call.operation === operation.id)),
      );
    if (conflict) throw new AdapterServiceError('CONFLICT');
  }

  private assertJobEntry(context: AdapterContext, call: AdapterCall, probe?: AdapterControlProbe): void {
    try {
      if (probe && (!this.ports.jobTargets?.entry || context.source !== 'owner')) throw new Error('UNAVAILABLE');
      const result = this.ports.jobTargets?.entry?.(context, call, probe) as unknown;
      if (result !== undefined) {
        if (
          result &&
          (typeof result === 'object' || typeof result === 'function') &&
          typeof (result as PromiseLike<unknown>).then === 'function'
        )
          void Promise.resolve(result).catch(() => undefined);
        throw new Error('UNAVAILABLE');
      }
    } catch {
      throw new AdapterServiceError('JOB_TARGET_UNAVAILABLE');
    }
  }

  private jobTarget(
    context: AdapterContext,
    call: AdapterCall,
    connection: AdapterServiceConnection,
    probe?: AdapterControlProbe,
  ): string | null {
    let key: string | null;
    try {
      this.assertJobEntry(context, call, probe);
      key = this.ports.jobTargets ? this.ports.jobTargets.resolve(context, call, connection, probe) : null;
    } catch {
      throw new AdapterServiceError('JOB_TARGET_UNAVAILABLE');
    }
    if (key !== null && (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))) throw new AdapterServiceError('JOB_TARGET_UNAVAILABLE');
    return key;
  }

  private assertJobTarget(record: AdapterJournalRecord, connection: AdapterServiceConnection, creating = false): string | null {
    const key = this.jobTarget(record.row.context, record.row.call, connection, record.controlProbe);
    if (!creating && key !== (record.domainTargetKey ?? null)) throw new AdapterServiceError('JOB_TARGET_UNAVAILABLE');
    if (key === null) return null;
    for (const candidate of this.journal.list()) {
      // A host-qualified provider/account/vacancy target is also held by a known application success.
      // Ordinary successful writes without that private target key keep their existing behavior.
      const applied = candidate.access === 'write' && candidate.row.state === 'succeeded' && !!candidate.domainTargetKey;
      if (candidate.row.key === record.row.key || (!holdsEquivalent(candidate) && !applied)) continue;
      let target: string | null;
      try {
        target = candidate.domainTargetKey ?? this.ports.jobTargets!.legacy(candidate);
      } catch {
        throw new AdapterServiceError('JOB_TARGET_UNAVAILABLE');
      }
      if (target === 'unavailable' || (target !== null && (typeof target !== 'string' || !/^[a-f0-9]{64}$/.test(target))))
        throw new AdapterServiceError('JOB_TARGET_UNAVAILABLE');
      // Only a safe global code leaves this profile-wide scan. Never foreign context, paths or materials.
      if (target === key) throw new AdapterServiceError('JOB_TARGET_CONFLICT');
    }
    return key;
  }

  private async begin(ctx: AdapterContext, call: AdapterCall, controlProbe?: AdapterControlProbe): Promise<AdapterOperationRow> {
    this.assertJobEntry(ctx, call, controlProbe);
    const associated = (record: AdapterJournalRecord) => {
      if (canonical((record.controlProbe ?? null) as never) !== canonical((controlProbe ?? null) as never))
        throw new AdapterServiceError('INTENT_CONFLICT');
    };
    const findIntent = () =>
      this.journal
        .list()
        .find(
          (record) =>
            record.row.context.project === ctx.project &&
            record.row.context.source === ctx.source &&
            record.row.context.principalId === ctx.principalId &&
            record.row.call.intent === call.intent,
        );
    const previous = findIntent();
    if (previous) {
      associated(previous);
      if (canonical(previous.row.call as unknown as Json) !== canonical(call as unknown as Json))
        throw new AdapterServiceError('INTENT_CONFLICT');
      return projectRow(previous);
    }
    const connection = await this.connection(ctx, call);
    this.assertJobEntry(ctx, call, controlProbe);
    const raced = findIntent();
    if (raced) {
      associated(raced);
      if (canonical(raced.row.call as unknown as Json) !== canonical(call as unknown as Json))
        throw new AdapterServiceError('INTENT_CONFLICT');
      return projectRow(raced);
    }
    const operation = connection.preview.manifest.operations.find((op) => op.id === call.operation)!;
    const decision = this.decision(ctx, connection, call.connectionId, operation.id, call.input);
    const access = operation.access;
    const matching = this.journal
      .list()
      .find(
        (record) =>
          holdsEquivalent(record) &&
          record.destination === connection.destination &&
          record.capability === operation.capability &&
          canonical(record.row.call.input) === canonical(call.input) &&
          (!operation.capability.startsWith('generic.') ||
            (record.packageId === connection.preview.manifest.id && record.row.call.operation === operation.id)),
      );
    if (access === 'write' && matching) throw new AdapterServiceError('CONFLICT');
    const key = randomUUID();
    const row: AdapterOperationRow = {
      key,
      seq: 1,
      state: 'queued',
      call,
      context: { ...ctx },
      artifactIds: [],
    };
    const candidate: Omit<AdapterJournalRecord, 'version'> = {
      row,
      inputHash: hash(call.input),
      config: connection.config,
      digest: connection.digest,
      policyEpoch: [connection.epoch, decision.epoch],
      ...(access === 'write'
        ? { consent: { fingerprint: '', consumed: false, approved: false, purpose: 'send' as const, sendOrdinal: 1 } }
        : {}),
      events: [],
      attempts: [],
      ...(controlProbe ? { controlProbe } : {}),
      access,
      destination: connection.destination,
      capability: operation.capability,
      packageId: connection.preview.manifest.id,
      retry: {
        intervalMs: operation.retry.intervalMs,
        limit: operation.retry.limit,
        status: operation.status,
        idempotency: operation.idempotency,
      },
    };
    if (access === 'write') {
      const target = this.assertJobTarget({ version: 1, ...candidate }, connection, true);
      if (controlProbe && target === null) throw new AdapterServiceError('JOB_TARGET_UNAVAILABLE');
      if (target !== null) candidate.domainTargetKey = target;
    }
    const record = this.journal.create(candidate);
    if (access === 'write' && !this.ports.invokeVerified) {
      record.row.state = 'blocked';
      record.row.code = 'STOP_UNVERIFIED';
      this.journal.save(record);
      return projectRow(record);
    }
    try {
      if (access === 'write') {
        const preflight = await this.request(record, connection, 'preflight');
        this.assertOpen();
        const afterPreflight = this.journal.get(key);
        if (afterPreflight.row.seq !== record.row.seq || afterPreflight.row.state !== 'queued') return projectRow(afterPreflight);
        const facts = preflight.state === 'ready' ? preflight.facts : undefined;
        if (!facts || !this.validTradeFacts(ctx, connection, record, facts)) {
          const current = this.journal.get(key);
          current.row.state = 'blocked';
          current.row.code = !facts ? 'FACTS_REQUIRED' : 'FACTS_MISMATCH';
          this.journal.save(current);
          return projectRow(this.journal.get(key));
        }
        const current = this.journal.get(key);
        if (current.row.seq !== record.row.seq || current.row.state !== 'queued') return projectRow(current);
        current.row.facts = facts;
        current.digest = connection.digest;
        current.config = connection.config;
        const currentDecision = this.decision(ctx, connection, call.connectionId, operation.id, call.input);
        current.policyEpoch = [connection.epoch, currentDecision.epoch];
        const fingerprint = consentFingerprint(current, connection, current.policyEpoch, facts, 'send', nextSendOrdinal(current));
        if (currentDecision.mode === 'ask') {
          current.row.state = 'ask';
          current.consent = {
            fingerprint,
            consumed: false,
            approved: false,
            purpose: 'send',
            sendOrdinal: nextSendOrdinal(current),
          };
          this.journal.save(current);
          return projectRow(current);
        }
        this.journal.save(current);
        await this.runRecord(current, connection, facts, true);
      } else {
        await this.runRecord(record, connection);
      }
    } catch {
      // Transport failures are durable operation outcomes, not a lost submit response.
    }
    return projectRow(this.journal.get(key));
  }

  private async runRecord(
    record: AdapterJournalRecord,
    connection: AdapterServiceConnection,
    facts?: AdapterFacts,
    preflighted = false,
    secretOverride?: Record<string, string>,
    retryProof?: { details: AdapterTrustedRetryDetails; reply: AdapterReply },
    retryReserved = false,
  ): Promise<void> {
    const preflight = preflighted
      ? undefined
      : await this.request(record, connection, 'preflight', undefined, undefined, undefined, retryReserved);
    this.assertOpen();
    if (preflight && preflight.state !== 'ready') return;
    const active = this.journal.get(record.row.key);
    if (active.row.seq !== record.row.seq || active.row.state !== 'queued') return;
    const operation = connection.preview.manifest.operations.find((op) => op.id === record.row.call.operation)!;
    if (record.access === 'write') {
      facts ??= preflight?.state === 'ready' ? preflight.facts : undefined;
      if (!facts || !this.validTradeFacts(record.row.context, connection, record, facts)) {
        active.row.state = 'blocked';
        active.row.code = facts ? 'FACTS_MISMATCH' : 'FACTS_REQUIRED';
        this.journal.save(active);
        return;
      }
      active.config = connection.config;
      active.digest = connection.digest;
      active.policyEpoch = [
        connection.epoch,
        this.decision(record.row.context, connection, record.row.call.connectionId, operation.id, record.row.call.input).epoch,
      ];
      active.row.facts = facts;
      this.journal.save(active);
    }
    const current = this.journal.get(record.row.key);
    if (current.row.state === 'ask' && !current.consent?.approved) return;
    if (current.row.seq !== record.row.seq || current.row.state !== 'queued') return;
    await this.request(current, connection, 'execute', facts, secretOverride, retryProof);
  }

  private async performTrustedRetry(
    record: AdapterJournalRecord,
    connection: AdapterServiceConnection,
    facts: AdapterFacts,
    fromAsk: boolean,
  ): Promise<void> {
    const operation = connection.preview.manifest.operations.find((op) => op.id === record.row.call.operation)!;
    const contract = this.ports.trustedRetry;
    const details: AdapterTrustedRetryDetails = {
      connectionId: record.row.call.connectionId,
      packageId: connection.preview.manifest.id,
      digest: record.digest,
      destination: record.destination,
      operation: operation.id,
      key: record.row.key,
    };
    if (
      !this.ports.invokeVerified ||
      !contract ||
      !record.retry.status ||
      !operation.status ||
      operation.idempotency !== 'key' ||
      connection.digest !== record.digest ||
      connection.destination !== record.destination ||
      !contract.allows(details)
    )
      throw new AdapterServiceError('RETRY_UNSAFE');
    const decision = this.decision(record.row.context, connection, record.row.call.connectionId, operation.id, record.row.call.input);
    if (decision.mode === 'forbidden' || (fromAsk && decision.mode !== 'ask') || (!fromAsk && decision.mode !== 'automatic'))
      throw new AdapterServiceError('RETRY_UNSAFE');
    if (!this.validTradeFacts(record.row.context, connection, record, facts)) throw new AdapterServiceError('STALE');
    this.reserveRetry(record, 'status', false);
    const [statusSecrets, executeSecrets] = await Promise.all([connection.secrets('status'), connection.secrets('execute')]);
    this.assertOpen();
    const fresh = this.journal.get(record.row.key);
    if (
      fresh.row.seq !== record.row.seq ||
      !mayHaveSent(fresh) ||
      hasUnverifiedStop(fresh) ||
      fresh.digest !== details.digest ||
      (fromAsk && (!fresh.consent?.approved || fresh.consent.purpose !== 'retry' || fresh.consent.consumed))
    )
      throw new AdapterServiceError('RETRY_UNSAFE');
    const freshDecision = this.decision(fresh.row.context, connection, fresh.row.call.connectionId, operation.id, fresh.row.call.input);
    if (freshDecision.mode !== decision.mode || !this.validTradeFacts(fresh.row.context, connection, fresh, facts))
      throw new AdapterServiceError('STALE');
    fresh.row.facts = facts;
    fresh.policyEpoch = [connection.epoch, freshDecision.epoch];
    this.journal.save(fresh);
    const statusReply = await this.request(fresh, connection, 'status', undefined, statusSecrets, undefined, true);
    if (statusReply.state !== 'absent' || !contract.confirmsAbsent(details, statusReply)) return;
    const afterStatus = this.journal.get(record.row.key);
    if (afterStatus.row.seq !== fresh.row.seq || hasUnverifiedStop(afterStatus) || this.lifecycle !== 'open') return;
    afterStatus.row.state = 'queued';
    afterStatus.row.code = undefined;
    this.journal.save(afterStatus);
    await this.runRecord(afterStatus, connection, facts, true, executeSecrets, { details, reply: statusReply });
  }

  submit(ctx: AdapterContext, call: AdapterCall): Promise<AdapterOperationRow> {
    return this.track(() => this.begin(ctx, parseAdapterCall(call, true)));
  }
  /** Private host-only bootstrap. An installed package or caller-provided field never enables it. */
  submitControlProbe(ctx: AdapterContext, call: AdapterCall, association: AdapterControlProbe): Promise<AdapterOperationRow> {
    return this.track(() => {
      let probe: AdapterControlProbe;
      try {
        probe = parseAdapterControlProbe(association);
      } catch {
        throw new AdapterServiceError('JOB_TARGET_UNAVAILABLE');
      }
      return this.begin(ctx, parseAdapterCall(call, true), probe);
    });
  }

  /** Private coordinator proof. An old intent with any execute attempt is never classified as unissued. */
  hasExecuteAttempt(ctx: AdapterContext, key: string): boolean {
    this.assertOpen();
    const record = this.journal.get(key);
    if (!sameContext(record.row.context, ctx)) throw new AdapterServiceError('ACCESS');
    return record.attempts.some((attempt) => attempt.method === 'execute');
  }
  /** Private local lifecycle observation, distinct from an external outcome or retry grant. */
  readQuiescence(ctx: AdapterContext, key: string) {
    this.assertOpen();
    const record = this.journal.get(key);
    if (!sameContext(record.row.context, ctx) || record.access !== 'read') throw new AdapterServiceError('ACCESS');
    const successfulExecute = [...record.attempts]
      .reverse()
      .find((attempt) => attempt.method === 'execute' && attempt.result === 'succeeded' && attempt.mayHaveSent === true);
    return {
      row: projectRow(record),
      digest: record.digest,
      destination: record.destination,
      config: record.config,
      unissued: !record.attempts.some((attempt) => attempt.method === 'execute'),
      quiet: !record.activeAttemptId && record.attempts.every((attempt) => Boolean(attempt.endedAt) && attempt.localStop !== 'unverified'),
      /** Original successful execute timestamp, never a status/GUI refresh timestamp. */
      executedAt: successfulExecute?.endedAt ?? null,
      executedRef: successfulExecute?.ownedRef ? structuredClone(successfulExecute.ownedRef) : null,
    };
  }
  readIntentQuiescence(ctx: AdapterContext, intent: string) {
    this.assertOpen();
    const record = this.journal.list().find((record) => sameContext(record.row.context, ctx) && record.row.call.intent === intent);
    return record ? this.readQuiescence(ctx, record.row.key) : null;
  }
  /** Private WRITE evidence only. It does not certify external acceptance, account identity or retry safety. */
  readNativeWriteProof(ctx: AdapterContext, key: string) {
    this.assertOpen();
    const record = this.journal.get(key);
    if (canonical(record.row.context as unknown as Json) !== canonical(ctx as unknown as Json) || record.access !== 'write')
      throw new AdapterServiceError('ACCESS');
    const executes = record.attempts.filter((attempt) => attempt.method === 'execute');
    const issued = executes.filter((attempt) => attempt.mayHaveSent === true);
    const last = issued.at(-1);
    return {
      row: projectRow(record),
      digest: record.digest,
      destination: record.destination,
      inputHash: record.inputHash,
      config: record.config,
      controlProbe: record.controlProbe ? structuredClone(record.controlProbe) : null,
      quiet: !record.activeAttemptId && record.attempts.every((attempt) => !!attempt.endedAt && attempt.localStop !== 'unverified'),
      issuedCount: issued.length,
      certain: executes.every((attempt) => typeof attempt.mayHaveSent === 'boolean'),
      executedAt: last?.endedAt ?? null,
      executedRef: last?.nativeWriteRef ? structuredClone(last.nativeWriteRef) : null,
    };
  }
  readIntentNativeWriteProof(ctx: AdapterContext, intent: string) {
    this.assertOpen();
    const record = this.journal
      .list()
      .find(
        (record) =>
          canonical(record.row.context as unknown as Json) === canonical(ctx as unknown as Json) && record.row.call.intent === intent,
      );
    return record ? this.readNativeWriteProof(ctx, record.row.key) : null;
  }
  /** Same policy evaluator as dispatch; this readonly host check never runs an adapter. */
  assertReadAccess(ctx: AdapterContext, binding: AdapterBinding, connection: AdapterServiceConnection): void {
    this.assertOpen();
    const operation = connection.preview.manifest.operations.find((operation) => operation.id === binding.operation);
    if (!operation || operation.access !== 'read') throw new AdapterServiceError('ACCESS');
    if (this.decision(ctx, connection, binding.connectionId, binding.operation, binding.input).mode !== 'automatic')
      throw new AdapterServiceError('POLICY_FORBIDDEN');
  }

  /** Readiness never executes the operation and never grants write authority. */
  preflight(ctx: AdapterContext, binding: AdapterBinding): Promise<AdapterReply> {
    return this.track(async () => {
      binding = parseAdapterCall(binding);
      const connection = await this.connection(ctx, binding);
      this.decision(ctx, connection, binding.connectionId, binding.operation, binding.input);
      const request: AdapterRequest = {
        protocol: 1,
        method: 'preflight',
        key: randomUUID(),
        operation: binding.operation,
        connectionId: binding.connectionId,
        destination: connection.destination,
        config: connection.config,
        input: binding.input,
        secrets: await connection.secrets('preflight'),
      };
      return this.runTransport(
        connection.preview,
        request,
        `adapter-preflight:${request.key}`,
        () => {},
        () => {
          this.assertOpen();
          this.ports.authorizeSpawn(ctx, binding, connection);
          this.decision(ctx, connection, binding.connectionId, binding.operation, binding.input);
        },
      );
    });
  }

  list(ctx: AdapterContext): Promise<AdapterOperationRow[]> {
    return this.track(async () =>
      this.journal
        .list()
        .filter((record) => record.row.context.project === ctx.project && (ctx.source === 'owner' || sameContext(record.row.context, ctx)))
        .map(projectRow),
    );
  }

  get(ctx: AdapterContext, key: string): Promise<AdapterOperationRow> {
    return this.track(async () => {
      const record = this.journal.get(key);
      if (record.row.context.project !== ctx.project || (ctx.source !== 'owner' && !sameContext(record.row.context, ctx)))
        throw new AdapterServiceError('ACCESS');
      return projectRow(record);
    });
  }

  decide(ctx: AdapterContext, key: string, seq: number, approve: boolean): Promise<AdapterOperationRow> {
    return this.track(() =>
      this.serialize(key, async () => {
        if (ctx.source !== 'owner') throw new AdapterServiceError('ACCESS');
        const record = this.journal.get(key);
        if (record.row.context.project !== ctx.project) throw new AdapterServiceError('ACCESS');
        if (record.row.seq !== seq) throw new AdapterServiceError('SEQUENCE');
        if (record.row.state !== 'ask' || !record.consent || record.consent.consumed) throw new AdapterServiceError('STALE_DECISION');
        if (!approve) {
          record.consent.consumed = true;
          record.row.seq++;
          record.row.state = 'denied';
          this.journal.save(record);
          return projectRow(record);
        }
        const generation = this.generation(key);
        const connection = await this.connection(ctx, record.row.call);
        this.assertOpen();
        const afterResolve = this.journal.get(key);
        if (afterResolve.row.seq !== seq || this.generation(key) !== generation || afterResolve.row.state !== 'ask')
          throw new AdapterServiceError('STALE_DECISION');
        this.decision(record.row.context, connection, record.row.call.connectionId, record.row.call.operation, record.row.call.input);
        const preflight = await this.request(record, connection, 'preflight');
        this.assertOpen();
        const facts = preflight.state === 'ready' ? preflight.facts : undefined;
        if (!facts || !this.validTradeFacts(record.row.context, connection, record, facts)) throw new AdapterServiceError('STALE_DECISION');
        const current = this.journal.get(key);
        if (current.row.seq !== seq || this.generation(key) !== generation || current.row.state !== 'ask' || current.consent?.consumed)
          throw new AdapterServiceError('STALE_DECISION');
        const currentDecision = this.decision(
          record.row.context,
          connection,
          record.row.call.connectionId,
          record.row.call.operation,
          record.row.call.input,
        );
        const purpose = current.consent!.purpose ?? 'send';
        const ordinal = nextSendOrdinal(current);
        const fingerprint = consentFingerprint(current, connection, [connection.epoch, currentDecision.epoch], facts, purpose, ordinal);
        if (fingerprint !== current.consent!.fingerprint || connection.digest !== current.digest) {
          current.row.facts = facts;
          current.row.seq++;
          current.consent = { fingerprint, consumed: false, approved: false, purpose, sendOrdinal: ordinal };
          current.policyEpoch = [connection.epoch, currentDecision.epoch];
          this.journal.save(current);
          return projectRow(current);
        }
        current.consent!.approved = true;
        current.consent!.consumed = false;
        current.row.seq++;
        current.row.state = 'queued';
        current.policyEpoch = [connection.epoch, currentDecision.epoch];
        this.journal.save(current);
        try {
          if (purpose === 'retry') await this.performTrustedRetry(current, connection, facts, true);
          else await this.runRecord(current, connection, facts, true);
        } catch {
          // The attempt record below is the durable answer to the owner.
        }
        return projectRow(this.journal.get(key));
      }),
    );
  }

  reconcile(ctx: AdapterContext, key: string): Promise<AdapterOperationRow> {
    return this.reconcileInternal(ctx, key, false);
  }

  private reconcileInternal(ctx: AdapterContext, key: string, automatic: boolean): Promise<AdapterOperationRow> {
    return this.track(() =>
      this.serialize(key, async () => {
        const record = this.journal.get(key);
        if (record.row.context.project !== ctx.project || (ctx.source !== 'owner' && !sameContext(record.row.context, ctx)))
          throw new AdapterServiceError('ACCESS');
        if (!['pending', 'unknown', 'absent'].includes(record.row.state)) return projectRow(record);
        if (!record.retry.status) {
          if (record.access === 'write' && ['pending', 'unknown'].includes(record.row.state) && mayHaveSent(record))
            record.row.state = 'unknown';
          if (!hasUnverifiedStop(record)) record.row.code = 'STATUS_UNAVAILABLE';
          this.journal.save(record);
          return projectRow(record);
        }
        const nextStatusAt = record.retryState?.status.nextAt ?? record.nextAt;
        if (nextStatusAt && this.clock.now() < Date.parse(nextStatusAt)) return projectRow(record);
        const generation = this.generation(key);
        const sequence = record.row.seq;
        const reserved = this.reserveRetry(record, 'status', automatic);
        let connection: AdapterServiceConnection;
        try {
          connection = await this.connection(ctx, record.row.call, record.access === 'write' && mayHaveSent(record), 'status');
        } catch (error) {
          this.assertOpen();
          const current = this.journal.get(key);
          if (
            current.row.seq === sequence &&
            this.generation(key) === generation &&
            ['pending', 'unknown', 'absent'].includes(current.row.state)
          ) {
            const lastCode = safeFailureCode(error);
            current.retryState!.status.lastCode = lastCode;
            if (current.access === 'write' && ['pending', 'unknown'].includes(current.row.state) && mayHaveSent(current))
              current.row.state = 'unknown';
            if (!hasUnverifiedStop(current)) current.row.code = `STATUS_${lastCode}`;
            this.journal.save(current);
            if (retryableFailureCodes.has(lastCode)) this.scheduleStatus(current);
          }
          throw error;
        }
        this.assertOpen();
        const current = this.journal.get(key);
        if (
          current.row.seq !== sequence ||
          this.generation(key) !== generation ||
          !['pending', 'unknown', 'absent'].includes(current.row.state)
        )
          return projectRow(current);
        if (
          connection.repairStatusOnly &&
          (current.access !== 'write' ||
            !mayHaveSent(current) ||
            connection.digest !== current.digest ||
            connection.destination !== current.destination)
        )
          throw new AdapterServiceError('ACCESS');
        const op = connection.preview.manifest.operations.find((x) => x.id === current.row.call.operation)!;
        if (!op.status) {
          if (current.access === 'write' && ['pending', 'unknown'].includes(current.row.state) && mayHaveSent(current))
            current.row.state = 'unknown';
          if (!hasUnverifiedStop(current)) current.row.code = 'STATUS_UNAVAILABLE';
          current.retryState!.status.lastCode = 'STATUS_UNAVAILABLE';
          this.journal.save(current);
          return projectRow(current);
        }
        await this.request(reserved, connection, 'status', undefined, undefined, undefined, true);
        return projectRow(this.journal.get(key));
      }),
    );
  }

  retry(ctx: AdapterContext, key: string, seq: number): Promise<AdapterOperationRow> {
    return this.track(() =>
      this.serialize(key, async () => {
        const record = this.journal.get(key);
        if (ctx.source !== 'owner') throw new AdapterServiceError('ACCESS');
        if (record.row.context.project !== ctx.project) throw new AdapterServiceError('ACCESS');
        if (record.row.seq !== seq) throw new AdapterServiceError('SEQUENCE');
        const possibleWrite = record.access === 'write' && mayHaveSent(record);
        if (!possibleWrite && !['queued', 'failed'].includes(record.row.state)) throw new AdapterServiceError('RETRY_UNSAFE');
        if (hasUnverifiedStop(record)) throw new AdapterServiceError('RETRY_UNSAFE');
        if (possibleWrite && !['unknown', 'pending', 'failed'].includes(record.row.state)) throw new AdapterServiceError('RETRY_UNSAFE');
        let retryReserved = false;
        if (record.access === 'read') {
          const readNextAt = record.retryState?.read.nextAt ?? record.nextAt;
          if (readNextAt && this.clock.now() < Date.parse(readNextAt)) throw new AdapterServiceError('RETRY_UNSAFE');
          this.reserveRetry(record, 'read', false);
          retryReserved = true;
        }
        const generation = this.generation(key);
        const connection = await this.connection(ctx, record.row.call);
        this.assertOpen();
        let current = this.journal.get(key);
        const currentPossibleWrite = current.access === 'write' && mayHaveSent(current);
        if (
          current.row.seq !== seq ||
          this.generation(key) !== generation ||
          (possibleWrite ? !currentPossibleWrite : !['queued', 'failed'].includes(current.row.state))
        )
          throw new AdapterServiceError('SEQUENCE');
        if (hasUnverifiedStop(current)) throw new AdapterServiceError('RETRY_UNSAFE');
        const retryNextAt = current.access === 'read' ? current.retryState?.read.nextAt : current.retryState?.status.nextAt;
        if (!retryReserved && retryNextAt && this.clock.now() < Date.parse(retryNextAt)) throw new AdapterServiceError('RETRY_UNSAFE');
        if (current.access === 'write') this.assertNoEquivalentWrite(current, connection);
        if (possibleWrite) {
          const operation = connection.preview.manifest.operations.find((op) => op.id === current.row.call.operation)!;
          const contract = this.ports.trustedRetry;
          const details: AdapterTrustedRetryDetails = {
            connectionId: current.row.call.connectionId,
            packageId: connection.preview.manifest.id,
            digest: current.digest,
            destination: current.destination,
            operation: operation.id,
            key: current.row.key,
          };
          if (
            !this.ports.invokeVerified ||
            !contract ||
            !current.retry.status ||
            !operation.status ||
            operation.idempotency !== 'key' ||
            connection.digest !== current.digest ||
            connection.destination !== current.destination ||
            !contract.allows(details)
          )
            throw new AdapterServiceError('RETRY_UNSAFE');
          const retrySequence = current.row.seq;
          const retryGeneration = this.generation(key);
          const preflight = await this.request(current, connection, 'preflight');
          this.assertOpen();
          current = this.journal.get(key);
          if (current.row.seq !== retrySequence || this.generation(key) !== retryGeneration || hasUnverifiedStop(current))
            return projectRow(current);
          const facts = preflight.state === 'ready' ? preflight.facts : undefined;
          if (!facts || !this.validTradeFacts(ctx, connection, current, facts)) throw new AdapterServiceError('STALE');
          const decision = this.decision(ctx, connection, current.row.call.connectionId, operation.id, current.row.call.input);
          if (decision.mode === 'ask') {
            const ordinal = nextSendOrdinal(current);
            current.row.seq++;
            current.row.state = 'ask';
            current.row.facts = facts;
            current.policyEpoch = [connection.epoch, decision.epoch];
            current.consent = {
              fingerprint: consentFingerprint(current, connection, current.policyEpoch, facts, 'retry', ordinal),
              consumed: false,
              approved: false,
              purpose: 'retry',
              sendOrdinal: ordinal,
            };
            this.journal.save(current);
            return projectRow(current);
          }
          if (decision.mode !== 'automatic') throw new AdapterServiceError('RETRY_UNSAFE');
          current.row.seq++;
          current.row.state = 'queued';
          current.row.facts = facts;
          current.policyEpoch = [connection.epoch, decision.epoch];
          this.journal.save(current);
          await this.performTrustedRetry(current, connection, facts, false);
          return projectRow(this.journal.get(key));
        }
        if (current.access === 'write') {
          const operation = connection.preview.manifest.operations.find((op) => op.id === current.row.call.operation)!;
          current.row.seq++;
          current.row.state = 'queued';
          current.row.code = undefined;
          this.journal.save(current);
          const reservedSeq = current.row.seq;
          const preflight = await this.request(current, connection, 'preflight');
          this.assertOpen();
          const facts = preflight.state === 'ready' ? preflight.facts : undefined;
          if (!facts || !this.validTradeFacts(ctx, connection, current, facts)) throw new AdapterServiceError('STALE');
          const fresh = this.journal.get(key);
          if (fresh.row.seq !== reservedSeq || fresh.row.state !== 'queued') throw new AdapterServiceError('SEQUENCE');
          const decision = this.decision(ctx, connection, fresh.row.call.connectionId, operation.id, fresh.row.call.input);
          fresh.row.facts = facts;
          fresh.digest = connection.digest;
          fresh.config = connection.config;
          fresh.policyEpoch = [connection.epoch, decision.epoch];
          if (decision.mode === 'ask') {
            fresh.row.state = 'ask';
            fresh.consent = {
              fingerprint: hash({
                key,
                inputHash: fresh.inputHash,
                destination: connection.destination,
                revision: connection.revision,
                epoch: fresh.policyEpoch,
                facts,
              }),
              consumed: false,
              approved: false,
            };
            this.journal.save(fresh);
            return projectRow(fresh);
          }
          fresh.row.state = 'queued';
          this.journal.save(fresh);
          await this.runRecord(fresh, connection, facts, true);
          return projectRow(this.journal.get(key));
        }
        current.row.state = 'queued';
        current.row.seq++;
        this.journal.save(current);
        await this.runRecord(current, connection, undefined, false, undefined, undefined, retryReserved);
        return projectRow(this.journal.get(key));
      }),
    );
  }

  stop(ctx: AdapterContext, key: string, expectedSeq?: number): Promise<AdapterOperationRow> {
    const initial = this.journal.get(key);
    if (initial.row.context.project !== ctx.project || (ctx.source !== 'owner' && !sameContext(initial.row.context, ctx)))
      return Promise.reject(new AdapterServiceError('ACCESS'));
    if (expectedSeq !== undefined && (!Number.isSafeInteger(expectedSeq) || initial.row.seq !== expectedSeq))
      return Promise.reject(new AdapterServiceError('SEQUENCE'));
    this.invalidate(key);
    this.clearTimers(key);
    return this.track(async () => {
      const record = this.journal.get(key);
      if (expectedSeq !== undefined && record.row.seq !== expectedSeq) throw new AdapterServiceError('SEQUENCE');
      const attempt = record.attempts.find((item) => item.id === record.activeAttemptId);
      const issued = mayHaveSent(record);
      if (issued && !['succeeded', 'rejected', 'denied'].includes(record.row.state)) {
        record.row.state = 'unknown';
        record.row.code = this.ports.cancel ? 'OUTCOME_UNKNOWN' : 'LOCAL_STOP_UNVERIFIED';
        if (record.access === 'read' && record.retryState) record.retryState.read.lastCode = 'STOPPED';
        if (attempt && !this.ports.cancel) attempt.localStop = 'unverified';
      } else if (record.row.state === 'queued' || record.row.state === 'ask') {
        record.row.state = 'blocked';
        record.row.code = 'STOPPED_BEFORE_SEND';
      }
      record.row.seq++;
      this.journal.save(record);
      await this.ports.cancel?.(key);
      return projectRow(this.journal.get(key));
    });
  }

  /** Called under recovery's key lock; metadata lookup is not an external retry. */
  private async refreshStatusAvailability(record: AdapterJournalRecord, generation: number): Promise<AdapterJournalRecord | undefined> {
    if (record.access !== 'write' || !['pending', 'unknown'].includes(record.row.state) || !mayHaveSent(record)) return record;
    const key = record.row.key,
      sequence = record.row.seq;
    let code: string | undefined;
    try {
      const connection = await this.connection(record.row.context, record.row.call, true, 'status');
      if (!connection.preview.manifest.operations.find((operation) => operation.id === record.row.call.operation)?.status)
        code = 'STATUS_UNAVAILABLE';
    } catch (error) {
      code = `STATUS_${safeFailureCode(error)}`;
    }
    this.assertOpen();
    const current = this.journal.get(key);
    if (this.generation(key) !== generation || current.row.seq !== sequence || !['pending', 'unknown'].includes(current.row.state))
      return undefined;
    if (code || hasUnverifiedStop(current)) {
      current.row.state = 'unknown';
      current.row.code = hasUnverifiedStop(current) ? 'LOCAL_STOP_UNVERIFIED' : code;
      this.journal.save(current);
    }
    return current;
  }

  /** Rebuilds bounded status/read work from the already scanned durable journal. */
  recover(): Promise<void> {
    return this.track(async () => {
      const snapshots = this.journal.list().map((record) => ({
        key: record.row.key,
        sequence: record.row.seq,
        generation: this.generation(record.row.key),
      }));
      for (const snapshot of snapshots) {
        await this.serialize(snapshot.key, async () => {
          this.assertOpen();
          let record = this.journal.get(snapshot.key);
          if (record.row.seq !== snapshot.sequence || this.generation(snapshot.key) !== snapshot.generation) return;
          if (record.access === 'write') {
            if (!record.retry.status) {
              if (['unknown', 'pending', 'absent'].includes(record.row.state)) {
                if (['pending', 'unknown'].includes(record.row.state) && mayHaveSent(record)) record.row.state = 'unknown';
                if (!hasUnverifiedStop(record)) record.row.code = 'STATUS_UNAVAILABLE';
                this.journal.save(record);
              }
              return;
            }
            const count = record.retryState?.status.count ?? record.attempts.filter((attempt) => attempt.method === 'status').length;
            // Ordinary retries still reserve before resolving. Exhausted work only checks local metadata.
            if (count >= 1 + record.retry.limit) {
              if (!(await this.refreshStatusAvailability(record, snapshot.generation))) return;
              this.assertOpen();
              record = this.journal.get(snapshot.key);
              if (record.row.seq !== snapshot.sequence || this.generation(snapshot.key) !== snapshot.generation) return;
            }
            this.scheduleStatus(record);
          } else {
            this.scheduleRead(record);
          }
        });
      }
    });
  }
}
