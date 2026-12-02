import type { InstructionAction, InstructionGate, InstructionService } from './instructions.js';
import type { MemoryDependency, MemoryItem, MemoryLabels, MemoryLease, MemoryPage, MemoryRef, ReadWindow } from '../model/memory.js';
import type { MemoryRuntime } from './memory.js';

export interface Job {
  attempt: string;
  project: string;
  reader: string;
  snapshot: string;
  stage: string;
  parentAttempt?: string;
  window: ReadWindow;
  orderLabels: MemoryLabels;
}

export interface SessionRef {
  attempt: string;
  generation: string;
  runtimeId: string;
}

declare const sessionHandleBrand: unique symbol;

/** Broker-minted identity used by callers. Its runtime object has no readable session fields. */
export interface SessionHandle {
  readonly [sessionHandleBrand]: true;
}

export interface StopResult {
  session: SessionRef;
  state: 'confirmed' | 'unknown';
}

export interface StrictPort {
  admit(job: Job): Promise<SessionRef>;
  assertLive(session: SessionRef, action?: InstructionAction): void;
  stop(session: SessionRef): Promise<StopResult>;
}

export interface SessionBroker {
  open(attempt: string): Promise<SessionHandle>;
  delegate(parent: SessionHandle, attempt: string): Promise<SessionHandle>;
  search(session: SessionHandle, query: string, cursor?: string): MemoryPage;
  selected(session: SessionHandle): MemoryItem[];
  labels(session: SessionHandle): MemoryLabels;
  readDerived(session: SessionHandle, labels: MemoryLabels): void;
  authorize(session: SessionHandle, action: InstructionAction): InstructionGate;
  finishLesson(session: SessionHandle, ordinal: number, text: string): MemoryRef;
  invalidate(attempt: string): Promise<StopResult[]>;
}

interface ActiveSession {
  job: Job;
  ref: SessionRef;
  handle: SessionHandle;
  lease: MemoryLease;
  parentAttempt?: string;
  state: 'active' | 'invalidating' | 'unknown' | 'stopped';
  busy: boolean;
  issuedLabels: Map<string, MemoryLabels>;
}

interface PendingAdmission {
  cancelled: boolean;
  parentAttempt?: string;
}

interface OrphanedSession {
  ref: SessionRef;
  parentAttempt?: string;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const clone = <T>(value: T): T => structuredClone(value);
const dependencyKey = (dependency: MemoryDependency) =>
  JSON.stringify(
    dependency.kind === 'external'
      ? ['external', dependency.source, dependency.account, dependency.resource, dependency.version, dependency.hash]
      : ['memory', dependency.source, dependency.kind, dependency.id, dependency.version, dependency.hash],
  );
const labelsKey = (labels: MemoryLabels) =>
  JSON.stringify({
    origin: [...new Set(labels.origin.map(dependencyKey))].sort(),
    requires: [...new Set(labels.requires.map(dependencyKey))].sort(),
  });

function validId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

function validateRef(value: unknown): asserts value is MemoryRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid memory job reference');
  const ref = value as Record<string, unknown>;
  if (
    (ref.kind !== 'entry' && ref.kind !== 'message') ||
    !validId(ref.source) ||
    !validId(ref.id) ||
    !Number.isSafeInteger(ref.version) ||
    Number(ref.version) < 1 ||
    typeof ref.hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(ref.hash)
  )
    throw new Error('Invalid memory job reference');
}

function validateDependency(value: unknown): asserts value is MemoryDependency {
  if (value && typeof value === 'object' && (value as Record<string, unknown>).kind === 'external') {
    const ref = value as Record<string, unknown>;
    if (
      !validId(ref.source) ||
      !validId(ref.account) ||
      !validId(ref.resource) ||
      typeof ref.version !== 'string' ||
      !ref.version ||
      ref.version.length > 256 ||
      typeof ref.hash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(ref.hash)
    )
      throw new Error('Invalid external job dependency');
    return;
  }
  validateRef(value);
}

function validateLabels(value: unknown): asserts value is MemoryLabels {
  if (
    !value ||
    typeof value !== 'object' ||
    !Array.isArray((value as MemoryLabels).origin) ||
    !Array.isArray((value as MemoryLabels).requires)
  ) {
    throw new Error('Invalid job provenance');
  }
  const labels = value as MemoryLabels;
  if (labels.origin.length > 10_000 || labels.requires.length > 10_000) throw new Error('Job provenance is too large');
  for (const dependency of [...labels.origin, ...labels.requires]) validateDependency(dependency);
}

function validateJob(value: Job, attempt: string, instructions: InstructionService): Job {
  const job = clone(value);
  if (
    !job ||
    !validId(job.attempt) ||
    job.attempt !== attempt ||
    !validId(job.project) ||
    !validId(job.reader) ||
    !validId(job.snapshot) ||
    !validId(job.stage) ||
    (job.parentAttempt !== undefined && !validId(job.parentAttempt)) ||
    !job.window ||
    typeof job.window !== 'object' ||
    typeof job.window.ownSaved !== 'boolean' ||
    !Array.isArray(job.window.connected) ||
    !Array.isArray(job.window.exact)
  )
    throw new Error('Saved memory job is invalid');
  for (const source of job.window.connected) if (!validId(source)) throw new Error('Saved memory job has an invalid source');
  for (const ref of job.window.exact) validateRef(ref);
  validateLabels(job.orderLabels);
  const snapshot = instructions.getSnapshot(job.snapshot);
  if (snapshot.attempt !== job.attempt || snapshot.project !== job.project || !snapshot.stages.some((stage) => stage.id === job.stage)) {
    throw new Error('Instruction snapshot does not match the saved memory job');
  }
  return job;
}

function validateSessionRef(value: unknown, attempt: string): asserts value is SessionRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Strict port returned an invalid session');
  const ref = value as Record<string, unknown>;
  if (
    Object.keys(ref).some((key) => !['attempt', 'generation', 'runtimeId'].includes(key)) ||
    ref.attempt !== attempt ||
    !validId(ref.generation) ||
    !validId(ref.runtimeId)
  )
    throw new Error('Strict port returned an invalid session');
}

export function createSessionBroker(
  memory: MemoryRuntime,
  instructions: InstructionService,
  loadJob: (attempt: string) => Job,
  port?: StrictPort,
): SessionBroker {
  const sessions = new Map<string, ActiveSession>();
  const handles = new WeakMap<object, ActiveSession>();
  const pending = new Map<string, PendingAdmission>();
  const orphaned = new Map<string, OrphanedSession>();

  const unavailable = () => new Error('STRICT_UNAVAILABLE: no trusted P4 session port is configured');
  const bySession = (input: SessionHandle): ActiveSession => {
    if (!input || typeof input !== 'object') throw new Error('Invalid memory session handle');
    const record = handles.get(input as object);
    if (!record || record.state !== 'active' || sessions.get(record.job.attempt) !== record)
      throw new Error('Memory session is invalid, revoked, or stale');
    return record;
  };
  const assertCurrent = (record: ActiveSession, action?: InstructionAction) => {
    if (!port) throw unavailable();
    if (record.state !== 'active' || sessions.get(record.job.attempt) !== record) throw new Error('Memory session is revoked');
    port.assertLive(clone(record.ref), action ? clone(action) : undefined);
    if (record.state !== 'active' || sessions.get(record.job.attempt) !== record)
      throw new Error('Memory session was revoked during validation');
  };
  const withSession = <T>(input: SessionHandle, effect: (record: ActiveSession) => T, action?: InstructionAction): T => {
    const record = bySession(input);
    if (record.busy) throw new Error('Memory session reentry denied');
    record.busy = true;
    try {
      assertCurrent(record, action);
      const value = effect(record);
      assertCurrent(record, action);
      // The final memory check runs after the port callback, so local ACL revocation cannot race the return.
      memory.currentLabels(record.lease);
      if (record.state !== 'active' || sessions.get(record.job.attempt) !== record) throw new Error('Memory session was revoked');
      return value;
    } finally {
      record.busy = false;
    }
  };

  const openAttempt = async (attempt: string, expectedParent?: ActiveSession): Promise<SessionHandle> => {
    if (!port) throw unavailable();
    if (!validId(attempt)) throw new Error('Invalid memory job attempt');
    if (sessions.has(attempt) || pending.has(attempt) || orphaned.has(attempt)) throw new Error('Memory attempt already has a session');
    const pendingAdmission: PendingAdmission = {
      cancelled: false,
      ...(expectedParent ? { parentAttempt: expectedParent.job.attempt } : {}),
    };
    pending.set(attempt, pendingAdmission);
    let ref: SessionRef | undefined;
    try {
      const loaded = clone(loadJob(attempt));
      const job = validateJob(loaded, attempt, instructions);
      if (job.parentAttempt) {
        if (!expectedParent || job.parentAttempt !== expectedParent.job.attempt)
          throw new Error('Child attempt does not match its active parent');
        if (job.reader === expectedParent.job.reader) throw new Error('Child attempt must have a separate memory owner');
        if (job.window.ownSaved || job.window.connected.length) throw new Error('Child memory windows may contain exact refs only');
      } else if (expectedParent) {
        throw new Error('Saved job has no parent binding');
      }
      if (expectedParent) assertCurrent(expectedParent);
      const admitted = await port.admit(clone(job));
      validateSessionRef(admitted, attempt);
      ref = clone(admitted);
      if (pendingAdmission.cancelled) throw new Error('Memory admission was revoked while waiting');
      port.assertLive(clone(ref));
      if (pendingAdmission.cancelled) throw new Error('Memory admission was revoked while waiting');
      if (expectedParent) assertCurrent(expectedParent);
      const lease = memory.openScoped(job.reader, job.attempt, job.window, expectedParent?.lease);
      if (job.orderLabels.origin.length || job.orderLabels.requires.length) {
        const direct = job.orderLabels.requires.filter((dependency): dependency is MemoryRef => dependency.kind !== 'external');
        if (
          !direct.length ||
          direct.some((dependency) => !job.window.exact.some((candidate) => dependencyKey(candidate) === dependencyKey(dependency)))
        ) {
          memory.retire(lease);
          throw new Error('Saved job provenance cannot be verified from its exact memory window');
        }
        memory.readExact(lease, direct);
      }
      const actualLabels = memory.currentLabels(lease);
      if (labelsKey(actualLabels) !== labelsKey(job.orderLabels)) {
        memory.retire(lease);
        throw new Error('Saved job provenance does not match the verified memory selection');
      }
      memory.recordDerivedRead(lease, actualLabels);
      port.assertLive(clone(ref));
      if (pendingAdmission.cancelled) {
        memory.retire(lease);
        throw new Error('Memory admission was revoked before activation');
      }
      const handle = Object.freeze(Object.create(null)) as SessionHandle;
      const record: ActiveSession = {
        job,
        ref,
        handle,
        lease,
        ...(expectedParent ? { parentAttempt: expectedParent.job.attempt } : {}),
        state: 'active',
        busy: false,
        issuedLabels: new Map(),
      };
      handles.set(handle as object, record);
      sessions.set(attempt, record);
      return handle;
    } catch (error) {
      if (ref) {
        let stopped: StopResult | undefined;
        try {
          stopped = await port.stop(clone(ref));
        } catch {
          stopped = undefined;
        }
        if (
          stopped?.state !== 'confirmed' ||
          stopped.session?.attempt !== ref.attempt ||
          stopped.session?.runtimeId !== ref.runtimeId ||
          stopped.session?.generation !== ref.generation
        ) {
          orphaned.set(attempt, { ref, ...(pendingAdmission.parentAttempt ? { parentAttempt: pendingAdmission.parentAttempt } : {}) });
        }
      }
      throw error;
    } finally {
      pending.delete(attempt);
    }
  };

  return {
    open(attempt) {
      return openAttempt(attempt);
    },
    delegate(parentRef, attempt) {
      if (!port) throw unavailable();
      if (!validId(attempt)) throw new Error('Invalid memory job attempt');
      const parent = bySession(parentRef);
      if (parent.busy) throw new Error('Memory session reentry denied');
      parent.busy = true;
      try {
        assertCurrent(parent);
        return openAttempt(attempt, parent).finally(() => {
          parent.busy = false;
        });
      } catch (error) {
        parent.busy = false;
        throw error;
      }
    },
    search(session, query, cursor) {
      if (typeof query !== 'string' || (cursor !== undefined && typeof cursor !== 'string'))
        throw new Error('Invalid memory search request');
      return withSession(session, (record) => memory.select(record.lease, query, cursor));
    },
    selected(session) {
      return withSession(session, (record) => memory.readExact(record.lease, record.job.window.exact));
    },
    labels(session) {
      return withSession(session, (record) => {
        const labels = memory.currentLabels(record.lease);
        const copy = clone(labels);
        record.issuedLabels.set(labelsKey(copy), clone(copy));
        return clone(copy);
      });
    },
    readDerived(session, labels) {
      const record = bySession(session);
      if (record.busy) throw new Error('Memory session reentry denied');
      const capturedLabels = clone(labels);
      validateLabels(capturedLabels);
      withSession(session, (record) => {
        const snapshot = record.issuedLabels.get(labelsKey(capturedLabels));
        if (!snapshot) throw new Error('Derived memory labels were not issued by this session');
        memory.recordDerivedRead(record.lease, clone(snapshot));
      });
    },
    authorize(session, action) {
      const record = bySession(session);
      if (record.busy) throw new Error('Memory session reentry denied');
      const capturedAction = clone(action);
      if (
        !capturedAction ||
        typeof capturedAction !== 'object' ||
        !validId(capturedAction.attempt) ||
        !validId(capturedAction.snapshot) ||
        !validId(capturedAction.stage) ||
        typeof capturedAction.actionId !== 'string' ||
        typeof capturedAction.scope !== 'string'
      )
        throw new Error('Invalid instruction action');
      return withSession(
        session,
        (record) => {
          const captured = capturedAction;
          if (captured.attempt !== record.job.attempt || captured.snapshot !== record.job.snapshot || captured.stage !== record.job.stage)
            return { state: 'unavailable', reason: 'action-does-not-match-saved-job' };
          const gate = instructions.gate(captured);
          if (gate.state !== 'ready') return gate;
          assertCurrent(record, captured);
          memory.currentLabels(record.lease);
          instructions.consume(captured);
          try {
            assertCurrent(record, captured);
            memory.currentLabels(record.lease);
            return { state: 'ready' };
          } catch (error) {
            return { state: 'unavailable', reason: `strict-session-changed-after-gate: ${(error as Error).message}` };
          }
        },
        capturedAction,
      );
    },
    finishLesson(session, ordinal, text) {
      return withSession(session, (record) => memory.appendOwn(record.lease, ordinal, text));
    },
    async invalidate(attempt) {
      if (!validId(attempt)) throw new Error('Invalid memory invalidation attempt');
      const currentAdmission = pending.get(attempt);
      if (currentAdmission) currentAdmission.cancelled = true;
      for (const admission of pending.values()) {
        if (admission.parentAttempt === attempt || (admission.parentAttempt && sessions.get(admission.parentAttempt)?.state !== 'active')) {
          admission.cancelled = true;
        }
      }
      const affected = new Set<string>([attempt]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const [candidate, record] of sessions) {
          if (record.parentAttempt && affected.has(record.parentAttempt) && !affected.has(candidate)) {
            affected.add(candidate);
            changed = true;
          }
        }
        for (const [candidate, admission] of pending) {
          if (admission.parentAttempt && affected.has(admission.parentAttempt) && !affected.has(candidate)) {
            affected.add(candidate);
            admission.cancelled = true;
            changed = true;
          }
        }
        for (const [candidate, orphan] of orphaned) {
          if (orphan.parentAttempt && affected.has(orphan.parentAttempt) && !affected.has(candidate)) {
            affected.add(candidate);
            changed = true;
          }
        }
      }
      const retiring: Array<{ attempt: string; ref: SessionRef; record?: ActiveSession }> = [];
      for (const candidate of affected) {
        const record = sessions.get(candidate);
        if (record && record.state === 'active') {
          record.state = 'invalidating';
          memory.retire(record.lease);
          retiring.push({ attempt: candidate, ref: record.ref, record });
        }
        const orphan = orphaned.get(candidate);
        if (orphan) retiring.push({ attempt: candidate, ref: orphan.ref });
      }
      const results: StopResult[] = [];
      for (const target of retiring) {
        let result: StopResult;
        try {
          if (!port) throw unavailable();
          result = await port.stop(clone(target.ref));
        } catch {
          result = { session: clone(target.ref), state: 'unknown' };
        }
        const matchesExpected =
          result?.session?.attempt === target.ref.attempt &&
          result.session.generation === target.ref.generation &&
          result.session.runtimeId === target.ref.runtimeId;
        const normalized: StopResult = {
          session: clone(target.ref),
          state: matchesExpected && result.state === 'confirmed' ? 'confirmed' : 'unknown',
        };
        if (target.record) {
          target.record.state = normalized.state === 'confirmed' ? 'stopped' : 'unknown';
          if (normalized.state === 'unknown') {
            orphaned.set(target.attempt, {
              ref: clone(target.ref),
              ...(target.record.parentAttempt ? { parentAttempt: target.record.parentAttempt } : {}),
            });
          } else orphaned.delete(target.attempt);
        } else if (orphaned.has(target.attempt)) {
          if (normalized.state === 'confirmed') orphaned.delete(target.attempt);
          else orphaned.set(target.attempt, { ref: clone(target.ref) });
        }
        results.push(normalized);
      }
      return results;
    },
  };
}
