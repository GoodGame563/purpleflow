import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  BackgroundClaim,
  BackgroundImportCheckpoint,
  BackgroundPages,
  BackgroundPage,
  PageCommitReceipt,
  WirePage,
} from '../model/background.js';
import { canonicalStreamKey } from './import.js';
import type { JobPass, JobReceipt, SitePageWriter } from '../model/sites.js';
import { latestQueueRules, persistQueue, projectStoredQueue, readProjectEvents } from '../sites/queue.js';
import { projectJobQueue } from '../jobs/matching.js';

export const MAX_WIRE_PAGE_BYTES = 1024 * 1024;
export const MAX_WIRE_CURSOR_BYTES = 16 * 1024;

export class BackgroundPageError extends Error {
  constructor(
    readonly code: 'PAGE_RESPONSE_INVALID' | 'PAGE_RESPONSE_TOO_LARGE' | 'PAGE_CURSOR_TOO_LARGE',
    message: string,
  ) {
    super(message);
    this.name = 'BackgroundPageError';
  }
}

type Transaction = <T>(work: () => T) => T;
type PageHooks = {
  validateStream: (stream: string) => void;
  requireCurrentClaim: (claim: BackgroundClaim) => string;
  beginImport: (claim: BackgroundClaim, stream: string) => BackgroundImportCheckpoint;
  page: (claim: BackgroundClaim, stream: string, passId: string, previous: string | null, page: BackgroundPage) => number;
};

type ReceiptRow = {
  stream: string;
  pass_id: string;
  previous_cursor: string | null;
  next_cursor: string | null;
  receipt_digest: string;
  done: number;
  record_count: number;
  inserted_count: number;
};

function exactKeys(value: object, keys: string[], label: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new BackgroundPageError('PAGE_RESPONSE_INVALID', `${label} contains missing or unknown fields`);
  }
}

function invalid(message = 'Page response does not match the page contract'): never {
  throw new BackgroundPageError('PAGE_RESPONSE_INVALID', message);
}

function assertJsonValue(value: unknown, seen: Set<object>): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid();
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) invalid();
    seen.add(value);
    for (let index = 0; index < value.length; index++) {
      if (!(index in value)) invalid();
      assertJsonValue(value[index], seen);
    }
    seen.delete(value);
    return;
  }
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype || seen.has(value)) invalid();
  seen.add(value);
  for (const child of Object.values(value)) assertJsonValue(child, seen);
  seen.delete(value);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

export function validateWirePage(value: unknown): asserts value is WirePage {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) invalid();
  exactKeys(value, ['records', 'nextCursor', 'done'], 'Page response');
  const page = value as Record<string, unknown>;
  if (!Array.isArray(page.records) || typeof page.done !== 'boolean') invalid();
  if (page.nextCursor !== null && typeof page.nextCursor !== 'string') invalid();
  if (typeof page.nextCursor === 'string' && Buffer.byteLength(page.nextCursor, 'utf8') > MAX_WIRE_CURSOR_BYTES) {
    throw new BackgroundPageError('PAGE_CURSOR_TOO_LARGE', 'Page cursor exceeds the supported size');
  }
  if (page.done && page.records.length === 0 && page.nextCursor !== null) invalid('An empty final page cannot advance the cursor');
  if (page.done && page.records.length > 0 && (page.nextCursor === null || page.nextCursor.length === 0)) {
    invalid('A non-empty final page must advance to a new cursor');
  }
  if (!page.done && (page.nextCursor === null || page.nextCursor.length === 0)) invalid('A non-final page must include a cursor');
  const recordKeys = new Set<string>();
  for (const row of page.records) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.getPrototypeOf(row) !== Object.prototype) invalid();
    exactKeys(row, ['id', 'version', 'value'], 'Page record');
    const record = row as Record<string, unknown>;
    if (
      typeof record.id !== 'string' ||
      record.id.length === 0 ||
      record.id.length > 512 ||
      typeof record.version !== 'string' ||
      record.version.length === 0 ||
      record.version.length > 512
    ) {
      invalid('Page record ID and version must be non-empty strings');
    }
    const key = `${record.id.length}:${record.id}${record.version}`;
    if (recordKeys.has(key)) invalid('Page response contains duplicate record IDs and versions');
    recordKeys.add(key);
    assertJsonValue(record.value, new Set());
  }
  if (Buffer.byteLength(canonicalJson(value), 'utf8') > MAX_WIRE_PAGE_BYTES) {
    throw new BackgroundPageError('PAGE_RESPONSE_TOO_LARGE', 'Page response exceeds the supported size');
  }
}

export function parseWirePage(stdout: unknown): WirePage {
  if (typeof stdout !== 'string') invalid('Page stdout must be UTF-8 text');
  if (Buffer.byteLength(stdout, 'utf8') > MAX_WIRE_PAGE_BYTES) {
    throw new BackgroundPageError('PAGE_RESPONSE_TOO_LARGE', 'Page response exceeds the supported size');
  }
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    invalid('Page response is not a complete JSON value');
  }
  validateWirePage(value);
  return value;
}

function digestWirePage(wire: WirePage): string {
  return createHash('sha256').update(canonicalJson(wire)).digest('hex');
}

function receipt(row: ReceiptRow, executionId: string, passId: string, pageNo: number): PageCommitReceipt {
  return {
    executionId,
    passId,
    pageNo,
    receiptDigest: row.receipt_digest,
    done: row.done === 1,
    recordCount: row.record_count,
    insertedCount: row.inserted_count,
  };
}

/** Durable page data receipts. They do not prove that the local command stopped. */
export function createBackgroundPages(db: DatabaseSync, transaction: Transaction, hooks: PageHooks): BackgroundPages & SitePageWriter {
  return {
    openPass(claim, executionId, stream) {
      if (typeof executionId !== 'string' || !executionId || executionId.length > 512) invalid('Invalid page execution ID');
      hooks.validateStream(stream);
      return transaction(() => {
        hooks.requireCurrentClaim(claim);
        const bound = db
          .prepare(
            `SELECT b.stream,b.pass_id,b.generation,p.done AS pass_done,p.owner_run_id,p.owner_generation,
                    s.stream AS state_stream,s.cursor,c.pass_id AS current_pass
             FROM claim_import_passes b
             LEFT JOIN import_passes p ON p.stream=b.stream AND p.pass_id=b.pass_id
             LEFT JOIN streams s ON s.stream=b.stream
             LEFT JOIN current_imports c ON c.stream=b.stream
             WHERE b.run_id=? AND b.execution_id=?`,
          )
          .get(claim.runId, executionId) as
          | {
              stream: string;
              pass_id: string;
              generation: string;
              pass_done: number | null;
              owner_run_id: string | null;
              owner_generation: string | null;
              state_stream: string | null;
              cursor: string | null;
              current_pass: string | null;
            }
          | undefined;
        if (bound) {
          if (bound.stream !== stream) throw new Error('Graph execution is already bound to another import stream');
          if (bound.generation !== claim.generation) throw new Error('Import pass belongs to a stale claim generation');
          if (
            (bound.pass_done !== 0 && bound.pass_done !== 1) ||
            bound.owner_run_id !== claim.runId ||
            bound.owner_generation !== claim.generation ||
            bound.state_stream !== stream ||
            (bound.cursor !== null && typeof bound.cursor !== 'string') ||
            (typeof bound.cursor === 'string' && Buffer.byteLength(bound.cursor, 'utf8') > MAX_WIRE_CURSOR_BYTES) ||
            bound.current_pass !== bound.pass_id
          ) {
            throw new Error('Import pass binding is corrupt or no longer current');
          }
          return { passId: bound.pass_id, cursor: bound.cursor };
        }

        const checkpoint = hooks.beginImport(claim, stream);
        const owner = db
          .prepare('SELECT run_id,execution_id,stream,generation FROM claim_import_passes WHERE pass_id=?')
          .get(checkpoint.passId) as { run_id: string; execution_id: string; stream: string; generation: string } | undefined;
        if (owner) throw new Error('Import pass is already bound to another graph execution');
        db.prepare('INSERT INTO claim_import_passes(run_id,execution_id,stream,pass_id,generation) VALUES(?,?,?,?,?)').run(
          claim.runId,
          executionId,
          stream,
          checkpoint.passId,
          claim.generation,
        );
        return checkpoint;
      });
    },

    openJobPass(claim, executionId, job: JobPass) {
      if (typeof executionId !== 'string' || !executionId || executionId.length > 512) invalid('Invalid page execution ID');
      if (
        !job ||
        typeof job.projectId !== 'string' ||
        !job.projectId ||
        typeof job.ruleVersion !== 'string' ||
        !job.ruleVersion ||
        !Array.isArray(job.rules) ||
        !job.scope
      )
        invalid('Invalid job pass context');
      const stream = canonicalStreamKey(job.projectId, job.scope.sourceId, job.scope.accountId, job.scope.streamId);
      hooks.validateStream(stream);
      return transaction(() => {
        hooks.requireCurrentClaim(claim);
        const registered = db
          .prepare(
            `SELECT s.project,s.workflow_json FROM claims c JOIN claim_bindings b ON b.run_id=c.run_id
          JOIN schedule_snapshots s ON s.schedule_id=b.schedule_id AND s.revision=b.revision
          WHERE c.run_id=? AND c.schedule_id=? AND c.revision=? AND c.generation=?`,
          )
          .get(claim.runId, claim.scheduleId, claim.revision, claim.generation) as { project: string; workflow_json: string } | undefined;
        if (!registered || registered.project !== job.projectId)
          throw new Error('Job project is not the registered project for this claim');
        const workflow = JSON.parse(registered.workflow_json) as {
          stages?: { pageImport?: { version: number; sourceId: string; accountId: string; streamId: string } }[];
        };
        if (
          !Array.isArray(workflow.stages) ||
          !workflow.stages.some(
            (stage) =>
              stage.pageImport?.version === 1 &&
              stage.pageImport.sourceId === job.scope.sourceId &&
              stage.pageImport.accountId === job.scope.accountId &&
              stage.pageImport.streamId === job.scope.streamId,
          )
        ) {
          throw new Error('Job source, account, and stream are not registered in the bound graph');
        }
        const rulesJson = canonicalJson(job.rules);
        projectJobQueue({ projectId: job.projectId, events: [], ruleVersion: job.ruleVersion, rules: job.rules, manual: [] });
        const existing = db
          .prepare('SELECT stream,pass_id,scope_json,rule_version,rules_json,generation FROM job_passes WHERE run_id=? AND execution_id=?')
          .get(claim.runId, executionId) as
          { stream: string; pass_id: string; scope_json: string; rule_version: string; rules_json: string; generation: string } | undefined;
        if (existing) {
          if (
            existing.stream !== stream ||
            existing.scope_json !== canonicalJson(job.scope) ||
            existing.rule_version !== job.ruleVersion ||
            existing.rules_json !== rulesJson ||
            existing.generation !== claim.generation
          )
            throw new Error('Job pass binding changed');
          const checkpoint = db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string | null } | undefined;
          return { passId: existing.pass_id, cursor: checkpoint?.cursor ?? null };
        }
        if (db.prepare('SELECT 1 FROM claim_import_passes WHERE run_id=? AND execution_id=?').get(claim.runId, executionId))
          throw new Error('Execution is already bound to a generic import pass');
        const checkpoint = hooks.beginImport(claim, stream);
        const owner = db.prepare('SELECT 1 FROM claim_import_passes WHERE pass_id=?').get(checkpoint.passId);
        if (owner) throw new Error('Import pass is already bound to an execution');
        db.prepare('INSERT INTO claim_import_passes(run_id,execution_id,stream,pass_id,generation) VALUES(?,?,?,?,?)').run(
          claim.runId,
          executionId,
          stream,
          checkpoint.passId,
          claim.generation,
        );
        db.prepare(
          'INSERT INTO job_passes(run_id,execution_id,stream,pass_id,project,scope_json,rule_version,rules_json,generation) VALUES(?,?,?,?,?,?,?,?,?)',
        ).run(
          claim.runId,
          executionId,
          stream,
          checkpoint.passId,
          job.projectId,
          canonicalJson(job.scope),
          job.ruleVersion,
          rulesJson,
          claim.generation,
        );
        return checkpoint;
      });
    },

    commitJobPage(claim, executionId, pageNo, passId, previous, batch, manual = []) {
      if (typeof executionId !== 'string' || !executionId || executionId.length > 512 || typeof passId !== 'string' || !passId)
        invalid('Invalid job page binding');
      if (!Number.isSafeInteger(pageNo) || pageNo < 1 || !batch || batch.seq !== pageNo - 1)
        invalid('Batch sequence must match its page number');
      if (previous !== null && (typeof previous !== 'string' || Buffer.byteLength(previous, 'utf8') > MAX_WIRE_CURSOR_BYTES))
        invalid('Invalid previous page cursor');
      if (!batch || Object.getPrototypeOf(batch) !== Object.prototype) invalid('Invalid job batch');
      exactKeys(batch, ['stream', 'seq', 'next', 'items', 'coverage'], 'Job batch');
      if (
        typeof batch.stream !== 'string' ||
        !batch.stream ||
        !Number.isSafeInteger(batch.seq) ||
        batch.seq < 0 ||
        !Array.isArray(batch.items) ||
        !['partial', 'complete'].includes(batch.coverage) ||
        (batch.next !== null && typeof batch.next !== 'string')
      )
        invalid('Invalid job batch');
      if (batch.next !== null && (!batch.next.length || Buffer.byteLength(batch.next, 'utf8') > MAX_WIRE_CURSOR_BYTES))
        invalid('Invalid next job cursor');
      const itemKeys = new Set<string>();
      const itemIds = new Set<string>();
      const scopeItems = batch.items.map((item) => {
        if (!item || Object.getPrototypeOf(item) !== Object.prototype) invalid('Invalid job item');
        exactKeys(item, ['kind', 'id', 'revision', 'fields'], 'Job item');
        if (
          !item ||
          !['vacancy', 'application', 'recruiter-message', 'mail'].includes(item.kind) ||
          typeof item.id !== 'string' ||
          !item.id ||
          item.id.length > 512 ||
          typeof item.revision !== 'string' ||
          !item.revision ||
          item.revision.length > 512 ||
          !item.fields ||
          typeof item.fields !== 'object' ||
          Array.isArray(item.fields) ||
          Object.getPrototypeOf(item.fields) !== Object.prototype
        )
          invalid('Invalid job item');
        const itemKey = `${item.id.length}:${item.id}${item.revision}`;
        if (itemKeys.has(itemKey)) invalid('Duplicate job item identity and revision');
        if (itemIds.has(item.id)) invalid('A job batch may contain only one revision of an item ID');
        itemKeys.add(itemKey);
        itemIds.add(item.id);
        assertJsonValue(item.fields, new Set());
        return {
          id: item.id,
          version: item.revision,
          value: { ...item.fields, kind: item.kind, confirmed: item.fields.confirmed ?? [], candidates: item.fields.candidates ?? [] },
        };
      });
      const wire: WirePage = { records: scopeItems, nextCursor: batch.next, done: batch.next === null };
      if (Buffer.byteLength(canonicalJson(batch), 'utf8') > MAX_WIRE_PAGE_BYTES)
        throw new BackgroundPageError('PAGE_RESPONSE_TOO_LARGE', 'Job batch exceeds the supported size');
      const digest = createHash('sha256').update(canonicalJson(batch)).digest('hex');
      const wireDigest = digestWirePage(wire);
      return transaction(() => {
        hooks.requireCurrentClaim(claim);
        const binding = db
          .prepare(
            `SELECT p.stream,p.pass_id,p.project,p.scope_json,p.rule_version,p.rules_json,p.generation,c.generation AS claim_generation
          FROM job_passes p JOIN claim_import_passes c ON c.run_id=p.run_id AND c.execution_id=p.execution_id AND c.stream=p.stream AND c.pass_id=p.pass_id
          WHERE p.run_id=? AND p.execution_id=?`,
          )
          .get(claim.runId, executionId) as
          | {
              stream: string;
              pass_id: string;
              project: string;
              scope_json: string;
              rule_version: string;
              rules_json: string;
              generation: string;
              claim_generation: string;
            }
          | undefined;
        if (
          !binding ||
          binding.pass_id !== passId ||
          binding.generation !== claim.generation ||
          binding.claim_generation !== claim.generation
        )
          throw new Error('Job pass is not owned by this current claim');
        const [projectId, sourceId, accountId, streamId] = JSON.parse(binding.stream) as string[];
        if (
          projectId !== binding.project ||
          batch.stream !== binding.stream ||
          canonicalStreamKey(projectId!, sourceId!, accountId!, streamId!) !== batch.stream
        )
          throw new Error('Job batch is bound to another project or stream');
        for (const item of batch.items) {
          const current = db
            .prepare(
              `SELECT r.value_json FROM job_event_heads h JOIN records r ON r.stream=h.stream AND r.record_id=h.record_id AND r.version=h.version WHERE h.stream=? AND h.record_id=?`,
            )
            .get(binding.stream, item.id) as { value_json: string } | undefined;
          if (current) {
            const priorValue = JSON.parse(current.value_json) as { kind?: unknown };
            if (priorValue.kind !== item.kind) throw new Error('Job item kind changed for an existing stream identity');
          }
        }
        const existing = db
          .prepare(
            'SELECT pass_id,batch_digest,coverage,next_cursor FROM job_batch_receipts WHERE run_id=? AND execution_id=? AND page_no=?',
          )
          .get(claim.runId, executionId, pageNo) as
          { pass_id: string; batch_digest: string; coverage: string; next_cursor: string | null } | undefined;
        const graphReceipt = db
          .prepare(
            'SELECT stream,pass_id,previous_cursor,next_cursor,receipt_digest,done,record_count,inserted_count FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no=?',
          )
          .get(claim.runId, executionId, pageNo) as ReceiptRow | undefined;
        if (existing || graphReceipt) {
          if (
            !existing ||
            !graphReceipt ||
            existing.pass_id !== passId ||
            existing.batch_digest !== digest ||
            existing.coverage !== batch.coverage ||
            existing.next_cursor !== batch.next ||
            graphReceipt.pass_id !== passId ||
            graphReceipt.stream !== binding.stream ||
            graphReceipt.previous_cursor !== previous ||
            graphReceipt.receipt_digest !== wireDigest
          )
            throw new Error('Job batch replay conflicts with its durable receipt');
          return {
            state: 'replay',
            executionId,
            passId,
            pageNo,
            receiptDigest: existing.batch_digest,
            coverage: batch.coverage,
            cursor: batch.next,
          } satisfies JobReceipt;
        }
        const prior = db
          .prepare('SELECT next_cursor,done FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no=?')
          .get(claim.runId, executionId, pageNo - 1) as { next_cursor: string | null; done: number } | undefined;
        if ((pageNo === 1 && prior) || (pageNo > 1 && (!prior || prior.done || prior.next_cursor !== previous)))
          throw new Error('Job page number and cursor do not follow the durable checkpoint');
        if (
          db
            .prepare('SELECT 1 FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no>? LIMIT 1')
            .get(claim.runId, executionId, pageNo)
        )
          throw new Error('Cannot insert a job page before a later receipt');
        const insertedCount =
          batch.next === null
            ? hooks.page(claim, binding.stream, passId, previous, { records: wire.records, nextCursor: null, done: true })
            : hooks.page(claim, binding.stream, passId, previous, wire);
        for (const item of batch.items)
          db.prepare(
            `INSERT INTO job_event_heads(stream,record_id,version) VALUES(?,?,?)
          ON CONFLICT(stream,record_id) DO UPDATE SET version=excluded.version`,
          ).run(binding.stream, item.id, item.revision);
        const receiptRow: ReceiptRow = {
          stream: binding.stream,
          pass_id: passId,
          previous_cursor: previous,
          next_cursor: batch.next,
          receipt_digest: digestWirePage(wire),
          done: Number(wire.done),
          record_count: wire.records.length,
          inserted_count: insertedCount,
        };
        db.prepare(
          `INSERT INTO graph_page_receipts(run_id,execution_id,page_no,stream,pass_id,previous_cursor,next_cursor,receipt_digest,done,record_count,inserted_count) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          claim.runId,
          executionId,
          pageNo,
          binding.stream,
          passId,
          previous,
          batch.next,
          receiptRow.receipt_digest,
          Number(wire.done),
          wire.records.length,
          insertedCount,
        );
        db.prepare(
          'INSERT INTO job_batch_receipts(run_id,execution_id,page_no,pass_id,batch_digest,coverage,next_cursor) VALUES(?,?,?,?,?,?,?)',
        ).run(claim.runId, executionId, pageNo, passId, digest, batch.coverage, batch.next);
        const events = readProjectEvents(db, binding.project);
        persistQueue(db, {
          projectId: binding.project,
          events: [...events],
          ruleVersion: binding.rule_version,
          rules: JSON.parse(binding.rules_json),
          manual,
        });
        return {
          state: 'stored',
          executionId,
          passId,
          pageNo,
          receiptDigest: digest,
          coverage: batch.coverage,
          cursor: batch.next,
        } satisfies JobReceipt;
      });
    },

    readJobQueue(projectId) {
      if (typeof projectId !== 'string' || !projectId) throw new TypeError('Project ID is required');
      return transaction(() => {
        if (!db.prepare('SELECT 1 FROM schedule_snapshots WHERE project=? LIMIT 1').get(projectId))
          throw new Error('Queue project is not registered');
        return projectStoredQueue(db, projectId);
      });
    },

    applyJobManual(projectId, commands) {
      if (typeof projectId !== 'string' || !projectId || !Array.isArray(commands)) throw new TypeError('Manual queue context is invalid');
      return transaction(() => {
        if (!db.prepare('SELECT 1 FROM schedule_snapshots WHERE project=? LIMIT 1').get(projectId))
          throw new Error('Queue project is not registered');
        const current = latestQueueRules(db, projectId);
        return persistQueue(db, {
          projectId,
          events: readProjectEvents(db, projectId),
          ruleVersion: current.version,
          rules: current.rules,
          manual: commands,
        });
      });
    },

    commitPage(claim, executionId, pageNo, stream, passId, previous, wire) {
      if (typeof executionId !== 'string' || !executionId || executionId.length > 512) invalid('Invalid page execution ID');
      if (typeof passId !== 'string' || !passId || passId.length > 512) invalid('Invalid import pass ID');
      if (!Number.isSafeInteger(pageNo) || pageNo < 1) invalid('Invalid page number');
      if (previous !== null && (typeof previous !== 'string' || Buffer.byteLength(previous, 'utf8') > MAX_WIRE_CURSOR_BYTES)) {
        invalid('Invalid previous page cursor');
      }
      hooks.validateStream(stream);
      validateWirePage(wire);
      const digest = digestWirePage(wire);
      return transaction(() => {
        hooks.requireCurrentClaim(claim);
        if (db.prepare('SELECT 1 FROM job_passes WHERE run_id=? AND execution_id=?').get(claim.runId, executionId)) {
          throw new Error('Job-bound pass requires the atomic job page writer');
        }
        const owner = db
          .prepare(
            `SELECT generation FROM claim_import_passes
             WHERE run_id=? AND execution_id=? AND stream=? AND pass_id=?`,
          )
          .get(claim.runId, executionId, stream, passId) as { generation: string } | undefined;
        if (!owner || owner.generation !== claim.generation) throw new Error('Page pass is not owned by this claim execution');

        const existing = db
          .prepare(
            `SELECT stream,pass_id,previous_cursor,next_cursor,receipt_digest,done,record_count,inserted_count
             FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no=?`,
          )
          .get(claim.runId, executionId, pageNo) as ReceiptRow | undefined;
        if (existing) {
          if (
            existing.stream !== stream ||
            existing.pass_id !== passId ||
            existing.previous_cursor !== previous ||
            existing.receipt_digest !== digest ||
            existing.done !== Number(wire.done)
          ) {
            throw new Error('Page replay conflicts with its durable receipt');
          }
          return receipt(existing, executionId, passId, pageNo);
        }

        const prior = db
          .prepare(
            `SELECT next_cursor,done FROM graph_page_receipts
             WHERE run_id=? AND execution_id=? AND page_no=?`,
          )
          .get(claim.runId, executionId, pageNo - 1) as { next_cursor: string | null; done: number } | undefined;
        if ((pageNo === 1 && prior) || (pageNo > 1 && (!prior || prior.done || prior.next_cursor !== previous))) {
          throw new Error('Page number and cursor do not follow the durable checkpoint');
        }
        const later = db
          .prepare('SELECT 1 FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no>? LIMIT 1')
          .get(claim.runId, executionId, pageNo);
        if (later) throw new Error('A page cannot be inserted before an existing later receipt');

        let insertedCount: number;
        if (wire.done && wire.records.length > 0) {
          if (wire.nextCursor === previous) invalid('Final page cursor must advance');
          insertedCount = hooks.page(claim, stream, passId, previous, {
            records: wire.records,
            nextCursor: wire.nextCursor,
            done: false,
          });
          insertedCount += hooks.page(claim, stream, passId, wire.nextCursor, { records: [], nextCursor: null, done: true });
        } else {
          insertedCount = hooks.page(claim, stream, passId, previous, {
            records: wire.done ? [] : wire.records,
            nextCursor: wire.done ? null : wire.nextCursor,
            done: wire.done,
          });
        }
        const result = {
          stream,
          pass_id: passId,
          previous_cursor: previous,
          next_cursor: wire.nextCursor,
          receipt_digest: digest,
          done: Number(wire.done),
          record_count: wire.records.length,
          inserted_count: insertedCount,
        } satisfies ReceiptRow;
        db.prepare(
          `INSERT INTO graph_page_receipts(run_id,execution_id,page_no,stream,pass_id,previous_cursor,next_cursor,
             receipt_digest,done,record_count,inserted_count)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          claim.runId,
          executionId,
          pageNo,
          stream,
          passId,
          previous,
          wire.nextCursor,
          digest,
          Number(wire.done),
          wire.records.length,
          insertedCount,
        );
        return receipt(result, executionId, passId, pageNo);
      });
    },
  };
}

export function pageImportStream(project: string, scope: { sourceId: string; accountId: string; streamId: string }): string {
  return canonicalStreamKey(project, scope.sourceId, scope.accountId, scope.streamId);
}
