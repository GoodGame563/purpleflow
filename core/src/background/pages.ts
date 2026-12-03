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
export function createBackgroundPages(db: DatabaseSync, transaction: Transaction, hooks: PageHooks): BackgroundPages {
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
