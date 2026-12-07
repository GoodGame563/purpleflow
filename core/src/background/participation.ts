import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  NeedsParticipation,
  ParticipationBlocker,
  ParticipationChannel,
  ParticipationDecisionRef,
  ParticipationAnswer,
  ParticipationOutcome,
  ParticipationRequestRef,
  ParticipationRequestState,
  ParticipationSource,
  ParticipationStore,
} from '../model/background.js';

/** Persistence projection only: no permissions, source execution, or delivery transport. */

const CHANNELS: ParticipationChannel[] = ['center', 'windows', 'telegram'];
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const MAX_ID_LENGTH = 512;

type Transaction = <T>(work: () => T) => T;
type AssertCurrentGeneration = () => string;

type HeadRow = {
  source_seq: number;
  projection_hash: string;
  current_request_id: string | null;
};

type RequestRow = {
  id: string;
  project: string;
  source_kind: ParticipationSource['kind'];
  source_id: string;
  source_seq: number;
  version: number;
  binding_digest: string;
  blocker_json: string;
  state: ParticipationRequestState;
  created_at: number;
  updated_at: number;
};

type SourceKey = Pick<ParticipationSource, 'project' | 'kind' | 'id'>;

function safeInteger(value: number, label: string, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum) throw new RangeError(`${label} must be a safe integer >= ${minimum}`);
}

function validateId(value: string, label: string): void {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_ID_LENGTH ||
    value.trim() !== value ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`${label} must be a bounded non-empty identifier`);
  }
}

function exactKeys(value: object, keys: string[], label: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError(`${label} contains missing or unknown fields`);
  }
}

function validateHash(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length !== 64 || !HASH_PATTERN.test(value)) {
    throw new TypeError(`${label} must be a lowercase SHA-256 digest string`);
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function validateSource(source: ParticipationSource): SourceKey {
  if (!source || typeof source !== 'object') throw new TypeError('Source is required');
  exactKeys(source, ['project', 'kind', 'id'], 'Source');
  validateId(source.project, 'project');
  validateId(source.id, 'source id');
  if (!['adapter', 'graph', 'schedule'].includes(source.kind)) throw new TypeError('Unsupported participation source kind');
  return { project: source.project, kind: source.kind, id: source.id };
}

function normalizeBlocker(blocker: ParticipationBlocker | null): ParticipationBlocker | null {
  if (blocker === null) return null;
  if (!blocker || typeof blocker !== 'object') throw new TypeError('Blocker must be an object or null');
  exactKeys(blocker, ['link', 'scheduleId', 'reason', 'bindingDigest', 'policyHash', 'expiresAt'], 'Blocker');
  if (!['ask', 'auth', 'access', 'evidence', 'unknown', 'conflict', 'limit', 'interrupted'].includes(blocker.reason)) {
    throw new TypeError('Unsupported blocker reason');
  }
  validateHash(blocker.bindingDigest, 'bindingDigest');
  if (blocker.policyHash !== null) validateHash(blocker.policyHash, 'policyHash');
  if (blocker.expiresAt !== null) safeInteger(blocker.expiresAt, 'expiresAt');
  if (blocker.scheduleId !== null) validateId(blocker.scheduleId, 'scheduleId');
  let link: ParticipationBlocker['link'] = null;
  if (blocker.link !== null) {
    exactKeys(blocker.link, ['runId', 'cycle', 'stageId', 'executionId', 'attempt'], 'Blocker link');
    validateId(blocker.link.runId, 'runId');
    safeInteger(blocker.link.cycle, 'cycle', 1);
    validateId(blocker.link.stageId, 'stageId');
    validateId(blocker.link.executionId, 'executionId');
    safeInteger(blocker.link.attempt, 'attempt', 1);
    link = {
      runId: blocker.link.runId,
      cycle: blocker.link.cycle,
      stageId: blocker.link.stageId,
      executionId: blocker.link.executionId,
      attempt: blocker.link.attempt,
    };
  }
  return {
    link,
    scheduleId: blocker.scheduleId,
    reason: blocker.reason,
    bindingDigest: blocker.bindingDigest,
    policyHash: blocker.policyHash,
    expiresAt: blocker.expiresAt,
  };
}

function validateRef(ref: ParticipationRequestRef): void {
  if (!ref || typeof ref !== 'object') throw new TypeError('Request reference is required');
  exactKeys(ref, ['id', 'project', 'version', 'sourceSeq', 'bindingDigest'], 'Request reference');
  validateId(ref.id, 'request id');
  validateId(ref.project, 'project');
  safeInteger(ref.version, 'request version', 1);
  safeInteger(ref.sourceSeq, 'source sequence');
  validateHash(ref.bindingDigest, 'bindingDigest');
}
export { validateRef as assertParticipationRequestRef };

function validateNow(now: number): void {
  safeInteger(now, 'now');
}

class ParticipationBlockerCorruptError extends Error {
  readonly code = 'PARTICIPATION_BLOCKER_CORRUPT';

  constructor() {
    super('Stored participation blocker is corrupt');
  }
}

function parseBlocker(json: unknown): ParticipationBlocker {
  try {
    if (typeof json !== 'string') throw new TypeError();
    const parsed: unknown = JSON.parse(json);
    if (parsed === null) throw new TypeError();
    const blocker = normalizeBlocker(parsed as ParticipationBlocker);
    if (blocker === null) throw new TypeError();
    return blocker;
  } catch {
    throw new ParticipationBlockerCorruptError();
  }
}

export function assertStoredParticipationBlocker(json: unknown): void {
  parseBlocker(json);
}

function sourceOf(row: RequestRow): ParticipationSource {
  return { project: row.project, kind: row.source_kind, id: row.source_id };
}

function requestRef(row: RequestRow): ParticipationRequestRef {
  return {
    id: row.id,
    project: row.project,
    version: row.version,
    sourceSeq: row.source_seq,
    bindingDigest: row.binding_digest,
  };
}

function findRequest(db: DatabaseSync, requestId: string): RequestRow | undefined {
  const row = db.prepare('SELECT * FROM participation_requests WHERE id=?').get(requestId) as RequestRow | undefined;
  if (row) parseBlocker(row.blocker_json);
  return row;
}

function deliveries(db: DatabaseSync, requestId: string): NeedsParticipation['deliveries'] {
  const rows = db
    .prepare('SELECT channel, state FROM participation_deliveries WHERE request_id=? ORDER BY channel')
    .all(requestId)
    .map((row) => {
      const value = row as NeedsParticipation['deliveries'][number];
      return { channel: value.channel, state: value.state };
    });
  if (rows.length !== CHANNELS.length || new Set(rows.map((row) => row.channel)).size !== CHANNELS.length) {
    throw new Error('Participation request has incomplete channel projections');
  }
  const byChannel = new Map(rows.map((row) => [row.channel, row.state]));
  return CHANNELS.map((channel) => ({ channel, state: byChannel.get(channel)! }));
}

function decisions(db: DatabaseSync, requestId: string): NeedsParticipation['decisions'] {
  return db
    .prepare(
      'SELECT id, owner_id AS ownerId, answer, created_at AS createdAt, outcome FROM participation_decisions WHERE request_id=? ORDER BY request_version',
    )
    .all(requestId)
    .map((row) => {
      const value = row as NeedsParticipation['decisions'][number];
      return {
        id: value.id,
        ownerId: value.ownerId,
        answer: value.answer,
        createdAt: value.createdAt,
        outcome: value.outcome,
      };
    });
}

function dto(db: DatabaseSync, row: RequestRow): NeedsParticipation {
  return {
    ref: requestRef(row),
    source: sourceOf(row),
    blocker: parseBlocker(row.blocker_json),
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    decisions: decisions(db, row.id),
    deliveries: deliveries(db, row.id),
  };
}

function readExpiredAt(blockerJson: string): number | null {
  return parseBlocker(blockerJson).expiresAt;
}

function expireIfDue(db: DatabaseSync, row: RequestRow, now: number): RequestRow {
  if (row.state !== 'open') return row;
  const expiresAt = readExpiredAt(row.blocker_json);
  if (expiresAt === null || now < expiresAt) return row;
  safeInteger(row.version + 1, 'request version', 1);
  db.prepare("UPDATE participation_requests SET state='expired',version=version+1,updated_at=? WHERE id=? AND state='open'").run(
    now,
    row.id,
  );
  return findRequest(db, row.id)!;
}

function updateState(db: DatabaseSync, row: RequestRow, state: ParticipationRequestState, now: number): void {
  safeInteger(row.version + 1, 'request version', 1);
  db.prepare('UPDATE participation_requests SET state=?,version=version+1,updated_at=? WHERE id=?').run(state, now, row.id);
}

function markPendingDecisionUnknown(db: DatabaseSync, requestId: string): void {
  db.prepare("UPDATE participation_decisions SET outcome='unknown' WHERE request_id=? AND outcome IS NULL").run(requestId);
}

function createRequest(db: DatabaseSync, source: SourceKey, seq: number, blocker: ParticipationBlocker, now: number): RequestRow {
  const row: RequestRow = {
    id: randomUUID(),
    project: source.project,
    source_kind: source.kind,
    source_id: source.id,
    source_seq: seq,
    version: 1,
    binding_digest: blocker.bindingDigest,
    blocker_json: canonicalJson(blocker),
    state: 'open',
    created_at: now,
    updated_at: now,
  };
  db.prepare(
    `INSERT INTO participation_requests(id,project,source_kind,source_id,source_seq,version,binding_digest,blocker_json,state,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    row.id,
    row.project,
    row.source_kind,
    row.source_id,
    row.source_seq,
    row.version,
    row.binding_digest,
    row.blocker_json,
    row.state,
    row.created_at,
    row.updated_at,
  );
  const insertDelivery = db.prepare("INSERT INTO participation_deliveries(request_id,channel,state) VALUES(?,?,'queued')");
  for (const channel of CHANNELS) insertDelivery.run(row.id, channel);
  return row;
}

function setHead(db: DatabaseSync, source: SourceKey, seq: number, projectionHash: string, requestId: string | null): void {
  db.prepare(
    `INSERT INTO participation_heads(project,source_kind,source_id,source_seq,projection_hash,current_request_id)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(project,source_kind,source_id) DO UPDATE SET
       source_seq=excluded.source_seq,projection_hash=excluded.projection_hash,current_request_id=excluded.current_request_id`,
  ).run(source.project, source.kind, source.id, seq, projectionHash, requestId);
}

function assertRefMatches(ref: ParticipationRequestRef, row: RequestRow): void {
  if (
    ref.id !== row.id ||
    ref.project !== row.project ||
    ref.version !== row.version ||
    ref.sourceSeq !== row.source_seq ||
    ref.bindingDigest !== row.binding_digest
  ) {
    throw new Error('Stale participation request reference');
  }
}

function currentHead(db: DatabaseSync, row: RequestRow): HeadRow | undefined {
  return db
    .prepare(
      'SELECT source_seq,projection_hash,current_request_id FROM participation_heads WHERE project=? AND source_kind=? AND source_id=?',
    )
    .get(row.project, row.source_kind, row.source_id) as HeadRow | undefined;
}

function assertExpectedHead(db: DatabaseSync, row: RequestRow): void {
  const head = currentHead(db, row);
  if (!head || head.current_request_id !== row.id || head.source_seq !== row.source_seq) {
    throw new Error('Participation decision no longer matches the current source head');
  }
}

function stateAfterKnownOutcome(
  row: RequestRow,
  answer: ParticipationAnswer,
  outcome: Exclude<ParticipationOutcome, 'unknown'>,
  now: number,
): ParticipationRequestState {
  if (outcome === 'applied' && answer !== 'recheck') return 'resolved';
  const expiresAt = readExpiredAt(row.blocker_json);
  return expiresAt !== null && now >= expiresAt ? 'expired' : 'open';
}

/** Same-owner transaction only. An addressed read may apply the existing expiry transition, never a decision. */
export function readParticipationRequest(db: DatabaseSync, ref: ParticipationRequestRef, now: number): NeedsParticipation | null {
  validateRef(ref);
  validateNow(now);
  const row = db.prepare('SELECT * FROM participation_requests WHERE id=? AND project=?').get(ref.id, ref.project) as
    RequestRow | undefined;
  const matches = (row: RequestRow) =>
    row.id === ref.id &&
    row.project === ref.project &&
    row.version === ref.version &&
    row.source_seq === ref.sourceSeq &&
    row.binding_digest === ref.bindingDigest;
  if (!row || !matches(row)) return null;
  const current = expireIfDue(db, row, now);
  return matches(current) ? dto(db, current) : null;
}

export function createParticipationStore(
  db: DatabaseSync,
  transaction: Transaction,
  assertCurrentGeneration: AssertCurrentGeneration,
): ParticipationStore {
  return {
    observe(sourceInput, seq, blockerInput, now) {
      const source = validateSource(sourceInput);
      safeInteger(seq, 'source sequence');
      validateNow(now);
      const blocker = normalizeBlocker(blockerInput);
      const projectionHash = digest({ source, seq, blocker });
      return transaction(() => {
        assertCurrentGeneration();
        const head = db
          .prepare(
            'SELECT source_seq,projection_hash,current_request_id FROM participation_heads WHERE project=? AND source_kind=? AND source_id=?',
          )
          .get(source.project, source.kind, source.id) as HeadRow | undefined;
        if (head) {
          if (seq < head.source_seq) throw new Error('Stale participation source sequence');
          if (seq === head.source_seq) {
            if (head.projection_hash !== projectionHash) throw new Error('Conflicting participation projection for source sequence');
            if (!head.current_request_id) return null;
            const row = findRequest(db, head.current_request_id);
            if (!row) throw new Error('Participation head references a missing request');
            return dto(db, expireIfDue(db, row, now));
          }
        }

        const previous = head?.current_request_id ? findRequest(db, head.current_request_id) : undefined;
        if (previous) {
          if (previous.state === 'applying') markPendingDecisionUnknown(db, previous.id);
          if (blocker === null && previous.state === 'applying') updateState(db, previous, 'uncertain', now);
          else if (blocker === null && previous.state === 'open') updateState(db, previous, 'resolved', now);
          else if (blocker !== null) updateState(db, previous, 'superseded', now);
        }

        if (blocker === null) {
          setHead(db, source, seq, projectionHash, null);
          return null;
        }

        const next = createRequest(db, source, seq, blocker, now);
        setHead(db, source, seq, projectionHash, next.id);
        return dto(db, expireIfDue(db, next, now));
      });
    },

    list(project, now) {
      validateId(project, 'project');
      validateNow(now);
      return transaction(() => {
        assertCurrentGeneration();
        const rows = db.prepare('SELECT * FROM participation_requests WHERE project=? ORDER BY created_at,id').all(project) as RequestRow[];
        return rows.map((row) => dto(db, expireIfDue(db, row, now)));
      });
    },

    reserve(ref, ownerId, currentPolicyHash, answer, now) {
      validateRef(ref);
      validateId(ownerId, 'ownerId');
      if (currentPolicyHash !== null) validateHash(currentPolicyHash, 'currentPolicyHash');
      if (!['allowOnce', 'deny', 'stop', 'recheck'].includes(answer)) throw new TypeError('Unsupported participation answer');
      validateNow(now);
      let failure: string | undefined;
      const reserved = transaction(() => {
        const generation = assertCurrentGeneration();
        const row = findRequest(db, ref.id);
        if (!row) throw new Error('Participation request not found');
        const due = expireIfDue(db, row, now);
        if (due.state === 'expired') {
          failure = 'Participation request has expired';
          return null;
        }
        assertRefMatches(ref, due);
        if (due.state !== 'open') throw new Error('Participation request is not open');
        const head = currentHead(db, due);
        if (head?.current_request_id !== due.id || head.source_seq !== due.source_seq)
          throw new Error('Participation request is no longer current');
        const blocker = parseBlocker(due.blocker_json);
        if (currentPolicyHash !== blocker.policyHash) throw new Error('Participation policy changed');
        const askAnswer = answer === 'allowOnce' || answer === 'deny' || answer === 'stop' || answer === 'recheck';
        const blockedAnswer = answer === 'stop' || answer === 'recheck';
        if ((blocker.reason === 'ask' && !askAnswer) || (blocker.reason !== 'ask' && !blockedAnswer)) {
          throw new Error('This answer is not allowed for the current blocker');
        }
        if (answer === 'allowOnce' && currentPolicyHash === null) {
          throw new Error('This blocker cannot be approved once');
        }
        const version = due.version + 1;
        safeInteger(version, 'request version', 2);
        const decisionId = randomUUID();
        db.prepare(
          `INSERT INTO participation_decisions(id,request_id,generation,ref_version,request_version,owner_id,answer,created_at,outcome)
           VALUES(?,?,?,?,?,?,?,?,NULL)`,
        ).run(decisionId, due.id, generation, due.version, version, ownerId, answer, now);
        db.prepare(
          "UPDATE participation_requests SET state='applying',version=?,updated_at=? WHERE id=? AND version=? AND state='open'",
        ).run(version, now, due.id, due.version);
        return { requestId: due.id, decisionId, generation, version } satisfies ParticipationDecisionRef;
      });
      if (failure) throw new Error(failure);
      if (!reserved) throw new Error('Participation decision was not reserved');
      return reserved;
    },

    settle(ref, outcome, now) {
      if (!ref || typeof ref !== 'object') throw new TypeError('Decision reference is required');
      exactKeys(ref, ['requestId', 'decisionId', 'generation', 'version'], 'Decision reference');
      validateId(ref.requestId, 'requestId');
      validateId(ref.decisionId, 'decisionId');
      validateId(ref.generation, 'generation');
      safeInteger(ref.version, 'decision version', 2);
      if (!['applied', 'notApplied', 'unknown'].includes(outcome)) throw new TypeError('Unsupported decision outcome');
      validateNow(now);
      transaction(() => {
        const generation = assertCurrentGeneration();
        if (ref.generation !== generation) throw new Error('Stale decision generation');
        const row = findRequest(db, ref.requestId);
        if (!row || row.state !== 'applying' || row.version !== ref.version) throw new Error('Stale participation decision');
        const decision = db
          .prepare(
            'SELECT id,answer FROM participation_decisions WHERE id=? AND request_id=? AND generation=? AND request_version=? AND outcome IS NULL',
          )
          .get(ref.decisionId, row.id, generation, ref.version) as { id: string; answer: ParticipationAnswer } | undefined;
        if (!decision) throw new Error('Stale participation decision');
        assertExpectedHead(db, row);
        db.prepare('UPDATE participation_decisions SET outcome=? WHERE id=?').run(outcome, ref.decisionId);
        const nextState = outcome === 'unknown' ? 'uncertain' : stateAfterKnownOutcome(row, decision.answer, outcome, now);
        updateState(db, row, nextState, now);
      });
    },

    confirm(ref, decisionId, outcome, now) {
      validateRef(ref);
      validateId(decisionId, 'decisionId');
      if (outcome !== 'applied' && outcome !== 'notApplied') throw new TypeError('Confirmation requires a known outcome');
      validateNow(now);
      transaction(() => {
        assertCurrentGeneration();
        const row = findRequest(db, ref.id);
        if (!row) throw new Error('Participation request not found');
        const decision = db
          .prepare(
            `SELECT id,ref_version,request_version,answer,outcome,
              (SELECT max(request_version) FROM participation_decisions WHERE request_id=?) AS latest_version
             FROM participation_decisions WHERE id=? AND request_id=?`,
          )
          .get(row.id, decisionId, row.id) as
          | {
              id: string;
              ref_version: number;
              request_version: number;
              answer: ParticipationAnswer;
              outcome: ParticipationOutcome | null;
              latest_version: number;
            }
          | undefined;
        if (!decision || row.state !== 'uncertain' || decision.outcome !== 'unknown') {
          throw new Error('Stale or non-uncertain participation decision');
        }
        assertRefMatches(ref, row);
        if (
          decision.request_version >= row.version ||
          decision.request_version !== decision.latest_version ||
          decision.ref_version >= decision.request_version
        ) {
          throw new Error('Stale or non-uncertain participation decision');
        }
        assertExpectedHead(db, row);
        const head = currentHead(db, row);
        if (!head) throw new Error('Participation decision has no current source head');
        const state = stateAfterKnownOutcome(row, decision.answer, outcome, now);
        db.prepare("UPDATE participation_decisions SET outcome=? WHERE id=? AND outcome='unknown'").run(outcome, decisionId);
        updateState(db, row, state, now);
      });
    },
  };
}
