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
import type { Batch, JobPass, JobReceipt, SiteManual, SitePageWriter } from '../model/sites.js';
import { digestManualCommands, latestQueueRules, persistQueue, projectStoredQueue, readProjectEvents } from '../sites/queue.js';
import { projectJobQueue } from '../jobs/matching.js';
import { jobReleaseJson, jobReleasePrefix, readJobRelease, type JobReleaseStamp } from './job-release.js';

export const MAX_WIRE_PAGE_BYTES = 1024 * 1024;
export const MAX_WIRE_CURSOR_BYTES = 16 * 1024;

export class BackgroundPageError extends Error {
  constructor(
    readonly code: 'PAGE_RESPONSE_INVALID' | 'PAGE_RESPONSE_TOO_LARGE' | 'PAGE_CURSOR_TOO_LARGE' | 'PAGE_RECEIPT_MISSING',
    message: string,
  ) {
    super(message);
    this.name = 'BackgroundPageError';
  }
}

type Transaction = <T>(work: () => T) => T;
type JobPageBinding = { runId: string; executionId: string; stageId: string };
type PageHooks = {
  validateStream: (stream: string) => void;
  requireCurrentClaim: (claim: BackgroundClaim) => string;
  requireReceiptClaim: (claim: BackgroundClaim) => string;
  requireHistoricalReceiptClaim: (claim: BackgroundClaim) => string;
  beginImport: (claim: BackgroundClaim, stream: string) => BackgroundImportCheckpoint;
  beginJobImport: (claim: BackgroundClaim, stream: string, binding: JobPageBinding) => BackgroundImportCheckpoint;
  page: (
    claim: BackgroundClaim,
    stream: string,
    passId: string,
    previous: string | null,
    page: BackgroundPage,
    jobBinding?: JobPageBinding,
  ) => number;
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

type JobCheckpointPass = {
  stream: string;
  pass_id: string;
  done: number;
  owner_run_id: string | null;
  owner_generation: string | null;
  run_id: string | null;
  execution_id: string | null;
  bound_generation: string | null;
  job_run_id: string | null;
  job_execution_id: string | null;
  job_pass_id: string | null;
  stage_id: string | null;
  project: string | null;
  scope_json: string | null;
  job_generation: string | null;
};

/** Prove the receipt chain from the stream origin. Historical replay stops at
 * its completed pass and returns that pass's proven starting cursor; current
 * continuation also requires the latest owner and shared checkpoint to match.
 * Generic passes are deliberately not promotable to job lineage. */
function assertJobCheckpointLineage(
  db: DatabaseSync,
  claim: BackgroundClaim,
  executionId: string,
  stageId: string,
  stream: string,
  job: JobPass,
  replayPassId?: string,
  allowUnfinishedReplay = false,
): string | null {
  const state = db.prepare('SELECT cursor,done FROM streams WHERE stream=?').get(stream) as
    { cursor: string | null; done: number } | undefined;
  const current = db.prepare('SELECT pass_id FROM current_imports WHERE stream=?').get(stream) as { pass_id: string } | undefined;
  const passes = db
    .prepare(
      `SELECT p.stream,p.pass_id,p.done,p.owner_run_id,p.owner_generation,
              c.run_id,c.execution_id,c.generation AS bound_generation,
              j.run_id AS job_run_id,j.execution_id AS job_execution_id,j.pass_id AS job_pass_id,j.stage_id,
              j.project,j.scope_json,j.generation AS job_generation
       FROM import_passes p LEFT JOIN claim_import_passes c ON c.stream=p.stream AND c.pass_id=p.pass_id
       LEFT JOIN job_passes j ON j.run_id=c.run_id AND j.execution_id=c.execution_id
       WHERE p.stream=? ORDER BY p.rowid`,
    )
    .all(stream) as JobCheckpointPass[];

  if (passes.length === 0) {
    if (replayPassId) throw new Error('Completed job replay has no receipt provenance');
    if (state?.cursor != null || current) throw new Error('Job checkpoint has no durable job receipt provenance');
    return null;
  }

  const replayIndex = replayPassId ? passes.findIndex((pass) => pass.pass_id === replayPassId) : -1;
  if (replayPassId && replayIndex < 0) throw new Error('Completed job replay pass is missing from its stream lineage');
  const prefix = replayPassId ? passes.slice(0, replayIndex + 1) : passes;

  let checkpoint: string | null = null;
  let replayStart: string | null = null;
  let latestPass: JobCheckpointPass | undefined;
  let latestReleased = false;
  for (let index = 0; index < prefix.length; index++) {
    const pass = prefix[index]!;
    latestPass = pass;
    if (
      pass.job_run_id === null ||
      pass.run_id === null ||
      pass.execution_id === null ||
      pass.bound_generation === null ||
      pass.job_execution_id !== pass.execution_id ||
      pass.job_run_id !== pass.run_id ||
      pass.owner_run_id !== pass.run_id ||
      pass.owner_generation !== pass.bound_generation ||
      pass.job_generation !== pass.bound_generation ||
      pass.job_pass_id !== pass.pass_id ||
      pass.project !== job.projectId ||
      pass.scope_json !== canonicalJson(job.scope)
    ) {
      throw new Error(
        'A generic import pass cannot be rebound as a job pass because checkpoint provenance is missing or belongs to a different scope',
      );
    }
    if (!pass.stage_id || pass.stage_id !== stageId) {
      throw new Error('Job checkpoint lineage has a missing or different registered stage');
    }
    if (pass.pass_id === replayPassId) replayStart = checkpoint;
    const releaseRow = db
      .prepare('SELECT cursor FROM graph_pass_abandonments WHERE run_id=? AND execution_id=?')
      .get(pass.run_id, pass.execution_id) as { cursor: string | null } | undefined;
    const release = releaseRow
      ? readJobRelease(db, pass.run_id, pass.execution_id, pass.pass_id, pass.bound_generation, stream, releaseRow.cursor)
      : null;
    latestReleased = Boolean(release);

    const receipts = db
      .prepare(
        `SELECT g.page_no,g.stream,g.pass_id,g.previous_cursor,g.next_cursor,g.done,
                r.pass_id AS job_pass_id,r.next_cursor AS job_next_cursor
         FROM graph_page_receipts g LEFT JOIN job_batch_receipts r
           ON r.run_id=g.run_id AND r.execution_id=g.execution_id AND r.page_no=g.page_no
         WHERE g.run_id=? AND g.execution_id=? ORDER BY g.page_no`,
      )
      .all(pass.run_id, pass.execution_id) as {
      page_no: number;
      stream: string;
      pass_id: string;
      previous_cursor: string | null;
      next_cursor: string | null;
      done: number;
      job_pass_id: string | null;
      job_next_cursor: string | null;
    }[];
    const jobReceiptCount = Number(
      (
        db
          .prepare('SELECT count(*) AS count FROM job_batch_receipts WHERE run_id=? AND execution_id=?')
          .get(pass.run_id, pass.execution_id) as { count: number }
      ).count,
    );
    if (jobReceiptCount !== receipts.length) throw new Error('Job checkpoint receipt history is incomplete');

    if (receipts.length === 0) {
      if (release) {
        if (pass.done !== 0 || release.previous !== checkpoint || current?.pass_id === pass.pass_id)
          throw new Error('Empty released job pass conflicts with its confirmed checkpoint');
        continue;
      }
      const active = db
        .prepare('SELECT pass_id,done FROM current_imports JOIN import_passes USING(stream,pass_id) WHERE stream=?')
        .get(stream) as { pass_id: string; done: number } | undefined;
      if (
        replayPassId ||
        index !== prefix.length - 1 ||
        active?.pass_id !== pass.pass_id ||
        active.done !== 0 ||
        pass.run_id !== claim.runId ||
        pass.execution_id !== executionId ||
        pass.bound_generation !== claim.generation
      ) {
        throw new Error('Job checkpoint has no admitted page receipt for its pass');
      }
      continue;
    }

    let lastDone = 0;
    for (let pageIndex = 0; pageIndex < receipts.length; pageIndex++) {
      const receipt = receipts[pageIndex]!;
      if (
        receipt.page_no !== pageIndex + 1 ||
        receipt.stream !== stream ||
        receipt.pass_id !== pass.pass_id ||
        receipt.job_pass_id !== pass.pass_id ||
        receipt.job_next_cursor !== receipt.next_cursor ||
        receipt.previous_cursor !== checkpoint ||
        receipt.done !== Number(receipt.next_cursor === null) ||
        (pageIndex > 0 && lastDone === 1)
      ) {
        throw new Error('Job checkpoint receipt chain is inconsistent');
      }
      checkpoint = receipt.next_cursor ?? receipt.previous_cursor;
      lastDone = receipt.done;
    }
    if (release && (pass.done !== 0 || lastDone !== 0 || release.previous !== checkpoint || current?.pass_id === pass.pass_id))
      throw new Error('Released job pass changed its confirmed prefix or remained current');
    if (
      pass.done !== lastDone ||
      ((replayPassId || index < prefix.length - 1) &&
        lastDone !== 1 &&
        !release &&
        !(allowUnfinishedReplay && pass.pass_id === replayPassId))
    ) {
      throw new Error('Job checkpoint pass termination does not match its receipts');
    }
  }

  if (replayPassId) return replayStart;
  if (latestReleased && latestPass && !current) {
    const head = db.prepare('SELECT pass_id FROM background_stream_heads WHERE stream=?').get(stream) as { pass_id: string } | undefined;
    if (state?.cursor !== checkpoint || state.done !== 0 || head?.pass_id !== latestPass.pass_id)
      throw new Error('Released job stream lost its exact checkpoint or head');
    return checkpoint;
  }
  if (!latestPass || current?.pass_id !== latestPass.pass_id || state?.cursor !== checkpoint || state.done !== latestPass.done) {
    throw new Error('Shared import cursor does not match the admitted job receipt chain');
  }
  return checkpoint;
}

/** A completed execution may be reopened only as a read-only replay handle.
 * Its paired P6/job receipt chain proves the original starting cursor; this
 * does not authorize advancing the stream owned by a later execution. */
function completedReplayCursor(
  db: DatabaseSync,
  claim: BackgroundClaim,
  stageId: string,
  executionId: string,
  stream: string,
  job: JobPass,
  passId: string,
): string | null {
  const binding = db
    .prepare(
      `SELECT c.stream,c.pass_id,c.generation AS bound_generation,j.stage_id,j.project,j.scope_json,
            j.rule_version,j.rules_json,j.generation AS job_generation,p.done,p.owner_run_id,p.owner_generation
     FROM claim_import_passes c JOIN job_passes j USING(run_id,execution_id)
     JOIN import_passes p ON p.stream=c.stream AND p.pass_id=c.pass_id
     WHERE c.run_id=? AND c.execution_id=?`,
    )
    .get(claim.runId, executionId) as
    | {
        stream: string;
        pass_id: string;
        bound_generation: string;
        stage_id: string;
        project: string;
        scope_json: string;
        rule_version: string;
        rules_json: string;
        job_generation: string;
        done: number;
        owner_run_id: string;
        owner_generation: string;
      }
    | undefined;
  if (
    !binding ||
    binding.stream !== stream ||
    binding.pass_id !== passId ||
    binding.stage_id !== stageId ||
    binding.project !== job.projectId ||
    binding.scope_json !== canonicalJson(job.scope) ||
    binding.rule_version !== job.ruleVersion ||
    binding.rules_json !== canonicalJson(job.rules) ||
    binding.bound_generation !== binding.job_generation ||
    binding.owner_run_id !== claim.runId ||
    binding.owner_generation !== binding.job_generation ||
    binding.done !== 1
  )
    throw new Error('Completed job replay binding is inconsistent');

  return assertJobCheckpointLineage(db, claim, executionId, stageId, stream, job, passId);
}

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
  function abandon(
    claim: BackgroundClaim,
    executionId: string,
    stream: string,
    passId: string,
    proof: { stop: Parameters<BackgroundPages['abandonPass']>[4] } | { unissued: () => boolean },
    jobRelease?: { json: string; verify(): void },
    transact: Transaction = transaction,
  ) {
    const stop = 'stop' in proof ? proof.stop : undefined;
    if (
      typeof executionId !== 'string' ||
      !executionId ||
      executionId.length > 512 ||
      typeof passId !== 'string' ||
      !passId ||
      passId.length > 512
    )
      invalid('Invalid abandonment binding');
    hooks.validateStream(stream);
    if (
      'stop' in proof &&
      (!stop ||
        !stop.ref ||
        !stop.owner ||
        typeof stop.owner.lookup !== 'function' ||
        Object.keys(stop.ref).sort().join(',') !== 'attemptId,ownerId,profileId' ||
        Object.values(stop.ref).some(
          (value) => typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value),
        ))
    )
      invalid('Invalid owned stop reference');
    return transact(() => {
      hooks.requireCurrentClaim(claim);
      if (!jobRelease && db.prepare('SELECT 1 FROM job_passes WHERE run_id=? AND execution_id=?').get(claim.runId, executionId))
        throw new Error('Job-bound pass cannot be abandoned through generic path');
      const binding = db
        .prepare(
          `SELECT b.generation,b.stream,b.pass_id,i.done,i.owner_run_id,i.owner_generation,s.cursor,c.pass_id AS current_pass
          FROM claim_import_passes b JOIN import_passes i ON i.stream=b.stream AND i.pass_id=b.pass_id
          JOIN streams s ON s.stream=b.stream LEFT JOIN current_imports c ON c.stream=b.stream
          WHERE b.run_id=? AND b.execution_id=?`,
        )
        .get(claim.runId, executionId) as
        | {
            generation: string;
            stream: string;
            pass_id: string;
            done: number;
            owner_run_id: string;
            owner_generation: string;
            cursor: string | null;
            current_pass: string | null;
          }
        | undefined;
      const old = db
        .prepare('SELECT stop_ref_json,cursor,generation FROM graph_pass_abandonments WHERE run_id=? AND execution_id=?')
        .get(claim.runId, executionId) as { stop_ref_json: string; cursor: string | null; generation: string } | undefined;
      const ref =
        jobRelease?.json ??
        (stop
          ? JSON.stringify({ profileId: stop.ref.profileId, attemptId: stop.ref.attemptId, ownerId: stop.ref.ownerId })
          : JSON.stringify({ unissued: true }));
      const verify = () => {
        if (stop) {
          if (stop.owner.lookup(stop.ref) !== 'verified') throw new Error('Owned stop is unverified');
        } else {
          if (
            !('unissued' in proof) ||
            typeof proof.unissued !== 'function' ||
            proof.unissued() !== true ||
            (!jobRelease && db.prepare('SELECT 1 FROM graph_page_receipts WHERE run_id=? AND execution_id=?').get(claim.runId, executionId))
          )
            throw new Error('Pass is not proven unissued');
        }
        jobRelease?.verify();
      };
      const head = db.prepare('SELECT pass_id FROM background_stream_heads WHERE stream=?').get(stream) as { pass_id: string } | undefined;
      if (!head || head.pass_id !== passId) throw new Error('Abandoned pass changed or a newer pass owns the stream');
      if (
        !binding ||
        binding.generation !== claim.generation ||
        binding.stream !== stream ||
        binding.pass_id !== passId ||
        binding.done !== 0 ||
        binding.owner_run_id !== claim.runId ||
        binding.owner_generation !== claim.generation
      )
        throw new Error('Abandonment does not match current claim and unfinished pass');
      if (old) {
        if (
          old.stop_ref_json !== ref ||
          old.generation !== claim.generation ||
          binding.current_pass !== null ||
          binding.cursor !== old.cursor
        )
          throw new Error('Abandoned pass changed or a newer pass owns the stream');
        verify();
        return { outcome: 'abandoned' as const, cursor: old.cursor };
      }
      if (binding.current_pass !== passId) throw new Error('Abandonment cannot release a different current pass');
      verify();
      db.prepare(
        `INSERT INTO graph_pass_abandonments(run_id,execution_id,stream,pass_id,generation,stop_ref_json,cursor,outcome)
          VALUES(?,?,?,?,?,?,?,'abandoned')`,
      ).run(claim.runId, executionId, stream, passId, claim.generation, ref, binding.cursor);
      const result = db.prepare('DELETE FROM current_imports WHERE stream=? AND pass_id=?').run(stream, passId);
      if (Number(result.changes) !== 1) throw new Error('Current pass changed during abandonment');
      return { outcome: 'abandoned' as const, cursor: binding.cursor };
    });
  }
  function readPageReceipt(
    claim: BackgroundClaim,
    executionId: string,
    pageNo: number,
    stream: string,
    passId: string,
    previous: string | null,
    wire: WirePage,
    jobReceiptVerified = false,
    transact: Transaction = transaction,
  ): PageCommitReceipt | null {
    if (
      typeof executionId !== 'string' ||
      !executionId ||
      executionId.length > 512 ||
      typeof passId !== 'string' ||
      !passId ||
      passId.length > 512 ||
      !Number.isSafeInteger(pageNo) ||
      pageNo < 1
    )
      invalid('Invalid receipt lookup binding');
    if (previous !== null && (typeof previous !== 'string' || Buffer.byteLength(previous, 'utf8') > MAX_WIRE_CURSOR_BYTES))
      invalid('Invalid previous page cursor');
    hooks.validateStream(stream);
    validateWirePage(wire);
    const digest = digestWirePage(wire);
    return transact(() => {
      const currentGeneration = jobReceiptVerified ? hooks.requireHistoricalReceiptClaim(claim) : hooks.requireReceiptClaim(claim);
      if (!jobReceiptVerified && db.prepare('SELECT 1 FROM job_passes WHERE run_id=? AND execution_id=?').get(claim.runId, executionId))
        throw new Error('Job-bound pass requires its job receipt path');
      const binding = db
        .prepare(
          `SELECT b.generation,p.done,p.owner_run_id,p.owner_generation FROM claim_import_passes b
          JOIN import_passes p ON p.stream=b.stream AND p.pass_id=b.pass_id
          WHERE b.run_id=? AND b.execution_id=? AND b.stream=? AND b.pass_id=?`,
        )
        .get(claim.runId, executionId, stream, passId) as
        { generation: string; done: number; owner_run_id: string; owner_generation: string } | undefined;
      if (
        !binding ||
        binding.owner_run_id !== claim.runId ||
        binding.owner_generation !== binding.generation ||
        (binding.done !== 0 && binding.done !== 1)
      )
        throw new Error('Receipt lookup does not match the stable claim execution binding');
      const existing = db
        .prepare(
          `SELECT stream,pass_id,previous_cursor,next_cursor,receipt_digest,done,record_count,inserted_count
          FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no=?`,
        )
        .get(claim.runId, executionId, pageNo) as ReceiptRow | undefined;
      const prefix = db
        .prepare(
          'SELECT page_no,stream,pass_id,previous_cursor,next_cursor,done,record_count,inserted_count,receipt_digest FROM graph_page_receipts WHERE run_id=? AND execution_id=? ORDER BY page_no',
        )
        .all(claim.runId, executionId) as Array<{
        page_no: number;
        stream: string;
        pass_id: string;
        previous_cursor: string | null;
        next_cursor: string | null;
        done: number;
        record_count: number;
        inserted_count: number;
        receipt_digest: string;
      }>;
      if (
        (prefix.length > 0 && prefix.at(-1)!.done !== binding.done) ||
        prefix.some(
          (row, index) =>
            row.page_no !== index + 1 ||
            row.stream !== stream ||
            row.pass_id !== passId ||
            (row.done !== 0 && row.done !== 1) ||
            !Number.isSafeInteger(row.record_count) ||
            row.record_count < 0 ||
            !Number.isSafeInteger(row.inserted_count) ||
            row.inserted_count < 0 ||
            row.inserted_count > row.record_count ||
            !/^[a-f0-9]{64}$/.test(row.receipt_digest) ||
            (row.done === 0 &&
              !db
                .prepare('SELECT 1 FROM cursor_history WHERE stream=? AND pass_id=? AND cursor_key=?')
                .get(stream, passId, JSON.stringify(row.next_cursor))) ||
            (index > 0 && (prefix[index - 1]!.done !== 0 || prefix[index - 1]!.next_cursor !== row.previous_cursor)) ||
            !db
              .prepare('SELECT 1 FROM cursor_history WHERE stream=? AND pass_id=? AND cursor_key=?')
              .get(stream, passId, JSON.stringify(row.previous_cursor)),
        )
      )
        throw new Error('Receipt lookup conflicts with the durable page sequence and cursor history');
      // A graph proof and the lower-level importer receipts describe the same
      // immutable writes. Neither ledger alone can establish a page or absence.
      if (existing || (claim.generation === currentGeneration && binding.generation === currentGeneration && binding.done === 0)) {
        const lower = db
          .prepare('SELECT previous_key,checkpoint_key,done,records_hash FROM page_receipts WHERE stream=? AND pass_id=?')
          .all(stream, passId) as Array<{ previous_key: string; checkpoint_key: string; done: number; records_hash: string }>;
        const expected = new Map<string, { checkpoint: string; done: number; recordsHash?: string }>();
        const history = new Set<string>();
        const emptyHash = createHash('sha256').update('[]').digest('hex');
        const add = (from: string | null, to: string | null, done: number, recordsHash?: string) => {
          const key = JSON.stringify(from);
          if (expected.has(key)) throw new Error('Receipt lookup conflicts with duplicate durable page coordinates');
          expected.set(key, { checkpoint: JSON.stringify(to), done, recordsHash });
          history.add(key);
          if (!done) history.add(JSON.stringify(to));
        };
        for (const row of prefix) {
          const recordsHash =
            row.page_no === pageNo
              ? createHash('sha256').update(canonicalJson(wire.records)).digest('hex')
              : row.record_count === 0
                ? emptyHash
                : undefined;
          if (row.done && row.record_count > 0) {
            add(row.previous_cursor, row.next_cursor, 0, recordsHash);
            add(row.next_cursor, row.next_cursor, 1, emptyHash);
          } else add(row.previous_cursor, row.done ? row.previous_cursor : row.next_cursor, row.done, recordsHash);
        }
        if (prefix.length === 0) history.add(JSON.stringify(previous));
        const durableHistory = db
          .prepare('SELECT cursor_key FROM cursor_history WHERE stream=? AND pass_id=?')
          .all(stream, passId) as Array<{ cursor_key: string }>;
        if (
          lower.length !== expected.size ||
          lower.some((row) => {
            const match = expected.get(row.previous_key);
            return (
              !match ||
              row.checkpoint_key !== match.checkpoint ||
              row.done !== match.done ||
              !/^[a-f0-9]{64}$/.test(row.records_hash) ||
              (match.recordsHash !== undefined && row.records_hash !== match.recordsHash)
            );
          }) ||
          durableHistory.length !== history.size ||
          durableHistory.some((row) => !history.has(row.cursor_key))
        )
          throw new Error('Receipt lookup conflicts with lower-level durable receipt coordinates and cursor history');
      }
      if (!existing) {
        if (claim.generation !== currentGeneration || binding.generation !== currentGeneration)
          throw new Error('Old-generation pass is missing its exact receipt');
        if (binding.done === 0) {
          if (db.prepare('SELECT 1 FROM graph_pass_abandonments WHERE run_id=? AND execution_id=?').get(claim.runId, executionId))
            throw new Error('Receipt lookup cannot revive an abandoned pass');
          const checkpoint = db
            .prepare(
              `SELECT s.cursor,c.pass_id AS current_pass,h.pass_id AS head_pass FROM streams s
              LEFT JOIN current_imports c ON c.stream=s.stream LEFT JOIN background_stream_heads h ON h.stream=s.stream WHERE s.stream=?`,
            )
            .get(stream) as { cursor: string | null; current_pass: string | null; head_pass: string | null } | undefined;
          const last = db
            .prepare(
              'SELECT page_no,next_cursor,done FROM graph_page_receipts WHERE run_id=? AND execution_id=? ORDER BY page_no DESC LIMIT 1',
            )
            .get(claim.runId, executionId) as { page_no: number; next_cursor: string | null; done: number } | undefined;
          if (
            !checkpoint ||
            checkpoint.current_pass !== passId ||
            checkpoint.head_pass !== passId ||
            checkpoint.cursor !== previous ||
            pageNo !== (last ? last.page_no + 1 : 1) ||
            last?.done === 1 ||
            (last && last.next_cursor !== previous) ||
            !db
              .prepare('SELECT 1 FROM cursor_history WHERE stream=? AND pass_id=? AND cursor_key=?')
              .get(stream, passId, JSON.stringify(previous))
          )
            throw new Error('Absent receipt coordinates do not match the next durable checkpoint');
          return null;
        }
        throw new Error('Completed pass is missing its exact final receipt');
      }
      if (
        existing.stream !== stream ||
        existing.pass_id !== passId ||
        existing.previous_cursor !== previous ||
        existing.next_cursor !== wire.nextCursor ||
        existing.receipt_digest !== digest ||
        existing.done !== Number(wire.done) ||
        existing.record_count !== wire.records.length ||
        !Number.isSafeInteger(existing.inserted_count) ||
        existing.inserted_count < 0 ||
        existing.inserted_count > existing.record_count ||
        (wire.done &&
          db
            .prepare('SELECT 1 FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no>?')
            .get(claim.runId, executionId, pageNo))
      )
        throw new Error('Receipt lookup conflicts with the exact committed proof');
      return receipt(existing, executionId, passId, pageNo);
    });
  }

  function commitJobPage(
    claim: BackgroundClaim,
    executionId: string,
    pageNo: number,
    passId: string,
    previous: string | null,
    batch: Batch,
    manual: readonly SiteManual[] = [],
    replayOnly = false,
    transact: Transaction = transaction,
  ): JobReceipt {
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
    return transact(() => {
      if (replayOnly) hooks.requireHistoricalReceiptClaim(claim);
      else hooks.requireCurrentClaim(claim);
      const binding = db
        .prepare(
          `SELECT p.stream,p.pass_id,p.stage_id,p.project,p.scope_json,p.rule_version,p.rules_json,p.generation,c.generation AS claim_generation,
            s.project AS snapshot_project,s.workflow_json,i.done AS pass_done,i.owner_run_id,i.owner_generation
          FROM job_passes p JOIN claim_import_passes c ON c.run_id=p.run_id AND c.execution_id=p.execution_id AND c.stream=p.stream AND c.pass_id=p.pass_id
          JOIN import_passes i ON i.stream=p.stream AND i.pass_id=p.pass_id
          JOIN claim_bindings b ON b.run_id=p.run_id JOIN schedule_snapshots s ON s.schedule_id=b.schedule_id AND s.revision=b.revision
          WHERE p.run_id=? AND p.execution_id=?`,
        )
        .get(claim.runId, executionId) as
        | {
            stream: string;
            pass_id: string;
            stage_id: string;
            project: string;
            scope_json: string;
            rule_version: string;
            rules_json: string;
            generation: string;
            claim_generation: string;
            snapshot_project: string;
            workflow_json: string;
            pass_done: number;
            owner_run_id: string;
            owner_generation: string;
          }
        | undefined;
      if (
        !binding ||
        binding.pass_id !== passId ||
        !binding.stage_id ||
        binding.generation !== binding.claim_generation ||
        binding.owner_generation !== binding.generation ||
        binding.owner_run_id !== claim.runId ||
        (!replayOnly && binding.pass_done !== 1 && binding.generation !== claim.generation) ||
        binding.snapshot_project !== binding.project
      )
        throw new Error('Job pass is not owned by this current claim');
      const boundWorkflow = JSON.parse(binding.workflow_json) as {
        stages?: { id?: string; pageImport?: { version?: number; sourceId?: string; accountId?: string; streamId?: string } }[];
      };
      const [projectId, sourceId, accountId, streamId] = JSON.parse(binding.stream) as string[];
      if (
        !boundWorkflow.stages?.some(
          (stage) =>
            stage.id === binding.stage_id &&
            stage.pageImport?.version === 1 &&
            stage.pageImport.sourceId === sourceId &&
            stage.pageImport.accountId === accountId &&
            stage.pageImport.streamId === streamId,
        ) ||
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
      if (binding.pass_done === 0) {
        const rules = db
          .prepare('SELECT rules_json FROM job_rules WHERE project=? AND version=?')
          .get(binding.project, binding.rule_version) as { rules_json: string } | undefined;
        if (rules && rules.rules_json !== binding.rules_json) throw new Error('Active job rules are inconsistent');
        // Integrity is checked once for both active routes. An older exact
        // retry still compares its original receipt cursor, not today's head.
        const historical =
          replayOnly &&
          Boolean(
            db
              .prepare('SELECT 1 FROM job_batch_receipts WHERE run_id=? AND execution_id=? AND page_no=?')
              .get(claim.runId, executionId, pageNo),
          );
        assertJobCheckpointLineage(
          db,
          claim,
          executionId,
          binding.stage_id,
          binding.stream,
          {
            projectId: binding.project,
            scope: JSON.parse(binding.scope_json),
            ruleVersion: binding.rule_version,
            rules: JSON.parse(binding.rules_json),
          },
          historical ? passId : undefined,
          historical,
        );
      }
      const existing = db
        .prepare(
          'SELECT pass_id,batch_digest,coverage,next_cursor,manual_digest FROM job_batch_receipts WHERE run_id=? AND execution_id=? AND page_no=?',
        )
        .get(claim.runId, executionId, pageNo) as
        { pass_id: string; batch_digest: string; coverage: string; next_cursor: string | null; manual_digest: string } | undefined;
      const graphReceipt = db
        .prepare(
          'SELECT stream,pass_id,previous_cursor,next_cursor,receipt_digest,done,record_count,inserted_count FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no=?',
        )
        .get(claim.runId, executionId, pageNo) as ReceiptRow | undefined;
      if (existing || graphReceipt) {
        if (binding.pass_done === 1) {
          // Current claim authority is checked above. A completed pass keeps
          // its original generation and can only yield its exact old receipt.
          const rules = db
            .prepare('SELECT rules_json FROM job_rules WHERE project=? AND version=?')
            .get(binding.project, binding.rule_version) as { rules_json: string } | undefined;
          if (!rules || rules.rules_json !== binding.rules_json) throw new Error('Completed job replay rules are inconsistent');
          completedReplayCursor(
            db,
            claim,
            binding.stage_id,
            executionId,
            binding.stream,
            {
              projectId: binding.project,
              scope: JSON.parse(binding.scope_json),
              ruleVersion: binding.rule_version,
              rules: JSON.parse(binding.rules_json),
            },
            passId,
          );
        }
        if (
          !existing ||
          !graphReceipt ||
          existing.pass_id !== passId ||
          existing.batch_digest !== digest ||
          existing.coverage !== batch.coverage ||
          existing.next_cursor !== batch.next ||
          existing.manual_digest !== digestManualCommands(manual) ||
          graphReceipt.pass_id !== passId ||
          graphReceipt.stream !== binding.stream ||
          graphReceipt.previous_cursor !== previous ||
          graphReceipt.next_cursor !== batch.next ||
          graphReceipt.done !== Number(wire.done) ||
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
          passTerminated: batch.next === null,
          confirmedFullSync: 'unknown',
          cursor: batch.next,
        } satisfies JobReceipt;
      }
      if (replayOnly) throw new BackgroundPageError('PAGE_RECEIPT_MISSING', 'Exact job page receipt is missing');
      if (binding.generation !== claim.generation) throw new Error('Historical job replay cannot authorize a new page');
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
          ? hooks.page(
              claim,
              binding.stream,
              passId,
              previous,
              { records: wire.records, nextCursor: null, done: true },
              {
                runId: claim.runId,
                executionId,
                stageId: binding.stage_id,
              },
            )
          : hooks.page(claim, binding.stream, passId, previous, wire, {
              runId: claim.runId,
              executionId,
              stageId: binding.stage_id,
            });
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
        'INSERT INTO job_batch_receipts(run_id,execution_id,page_no,pass_id,batch_digest,coverage,next_cursor,manual_digest) VALUES(?,?,?,?,?,?,?,?)',
      ).run(claim.runId, executionId, pageNo, passId, digest, batch.coverage, batch.next, digestManualCommands(manual));
      for (const item of batch.items) {
        db.prepare(
          'INSERT OR IGNORE INTO job_event_admissions(project,stream,record_id,version,run_id,execution_id,page_no) VALUES(?,?,?,?,?,?,?)',
        ).run(binding.project, binding.stream, item.id, item.revision, claim.runId, executionId, pageNo);
        const admitted = db
          .prepare(
            'SELECT 1 FROM job_event_admissions WHERE project=? AND stream=? AND record_id=? AND version=? AND run_id=? AND execution_id=? AND page_no=?',
          )
          .get(binding.project, binding.stream, item.id, item.revision, claim.runId, executionId, pageNo);
        if (!admitted) throw new Error('Job event admission is missing its exact page receipt');
      }
      for (const item of batch.items)
        db.prepare(
          `INSERT INTO job_event_heads(stream,record_id,version) VALUES(?,?,?)
          ON CONFLICT(stream,record_id) DO UPDATE SET version=excluded.version`,
        ).run(binding.stream, item.id, item.revision);
      db.prepare(
        `INSERT INTO job_stream_coverage(stream,reported_coverage,pass_terminated,confirmed_cursor,confirmation,run_id,execution_id,page_no)
           VALUES(?,?,?,NULL,'unknown',?,?,?)
           ON CONFLICT(stream) DO UPDATE SET reported_coverage=excluded.reported_coverage,pass_terminated=excluded.pass_terminated,
             run_id=excluded.run_id,execution_id=excluded.execution_id,page_no=excluded.page_no`,
      ).run(binding.stream, batch.coverage, Number(batch.next === null), claim.runId, executionId, pageNo);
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
        passTerminated: batch.next === null,
        confirmedFullSync: 'unknown',
        cursor: batch.next,
      } satisfies JobReceipt;
    });
  }

  function jobPageReceipt(
    claim: BackgroundClaim,
    executionId: string,
    pageNo: number,
    passId: string,
    previous: string | null,
    batch: Batch,
    transact: Transaction = transaction,
  ): PageCommitReceipt {
    commitJobPage(claim, executionId, pageNo, passId, previous, batch, [], true, transact);
    const wire: WirePage = {
      records: batch.items.map((item) => ({
        id: item.id,
        version: item.revision,
        value: { ...item.fields, kind: item.kind, confirmed: item.fields.confirmed ?? [], candidates: item.fields.candidates ?? [] },
      })),
      nextCursor: batch.next,
      done: batch.next === null,
    };
    const result = readPageReceipt(claim, executionId, pageNo, batch.stream, passId, previous, wire, true, transact);
    if (!result) throw new Error('Exact job page receipt is missing');
    return result;
  }

  function jobReleaseBinding(claim: BackgroundClaim, stageId: string, executionId: string, job: JobPass, passId: string, current: boolean) {
    if (current) hooks.requireCurrentClaim(claim);
    else hooks.requireHistoricalReceiptClaim(claim);
    const bound = db
      .prepare(
        `SELECT j.stream,j.pass_id,j.stage_id,j.project,j.scope_json,j.rule_version,j.rules_json,j.generation,
          s.project AS snapshot_project,s.workflow_json,c.generation AS bound_generation,
          p.owner_run_id,p.owner_generation,p.done AS pass_done FROM job_passes j JOIN claim_bindings b ON b.run_id=j.run_id
          JOIN claim_import_passes c ON c.run_id=j.run_id AND c.execution_id=j.execution_id AND c.stream=j.stream AND c.pass_id=j.pass_id
          JOIN import_passes p ON p.stream=j.stream AND p.pass_id=j.pass_id
          JOIN schedule_snapshots s ON s.schedule_id=b.schedule_id AND s.revision=b.revision
          WHERE j.run_id=? AND j.execution_id=?`,
      )
      .get(claim.runId, executionId) as
      | {
          stream: string;
          pass_id: string;
          stage_id: string;
          project: string;
          scope_json: string;
          rule_version: string;
          rules_json: string;
          generation: string;
          snapshot_project: string;
          workflow_json: string;
          bound_generation: string;
          owner_run_id: string;
          owner_generation: string;
          pass_done: number;
        }
      | undefined;
    const workflow =
      bound &&
      (JSON.parse(bound.workflow_json) as {
        stages?: {
          id: string;
          pageImport?: { sourceId: string; accountId: string; streamId: string; job?: { ruleVersion: string; rules: unknown } };
        }[];
      });
    const source = workflow?.stages?.find((stage) => stage.id === stageId)?.pageImport;
    if (
      !bound ||
      bound.pass_id !== passId ||
      bound.stage_id !== stageId ||
      bound.project !== job.projectId ||
      bound.snapshot_project !== job.projectId ||
      bound.bound_generation !== bound.generation ||
      bound.owner_generation !== bound.generation ||
      bound.owner_run_id !== claim.runId ||
      bound.pass_done !== 0 ||
      (current && bound.generation !== claim.generation) ||
      bound.scope_json !== canonicalJson(job.scope) ||
      bound.rule_version !== job.ruleVersion ||
      bound.rules_json !== canonicalJson(job.rules) ||
      !source?.job ||
      source.sourceId !== job.scope.sourceId ||
      source.accountId !== job.scope.accountId ||
      source.streamId !== job.scope.streamId ||
      source.job.ruleVersion !== job.ruleVersion ||
      canonicalJson(source.job.rules) !== bound.rules_json
    )
      throw new Error('Job release scope does not match the immutable current pass');
    return bound;
  }

  const pages = {
    readJobPassRelease(claim, stageId, executionId, job, passId, prefix) {
      return transaction(() => {
        const bound = jobReleaseBinding(claim, stageId, executionId, job, passId, false);
        const row = db
          .prepare('SELECT cursor FROM graph_pass_abandonments WHERE run_id=? AND execution_id=?')
          .get(claim.runId, executionId) as { cursor: string | null } | undefined;
        if (!row) return null;
        const stamp = readJobRelease(db, claim.runId, executionId, passId, bound.generation, bound.stream, row.cursor);
        if (!stamp || !Array.isArray(prefix) || prefix.length !== stamp.pageNo - 1)
          throw new Error('Job release acknowledgement prefix differs from its stored proof');
        const rows = jobReleasePrefix(db, claim.runId, executionId, passId).rows;
        for (let index = 0; index < prefix.length; index++) {
          const item = prefix[index];
          const receipt = jobPageReceipt(claim, executionId, index + 1, passId, rows[index].previous, item.batch, (work) => work());
          if (receipt.done || canonicalJson(receipt) !== canonicalJson(item.receipt))
            throw new Error('Job release acknowledgement lacks exact paired prefix receipts');
        }
        return stamp;
      });
    },
    abandonJobPass(claim, stageId, executionId, job, passId, proof) {
      return transaction(() => {
        const bound = jobReleaseBinding(claim, stageId, executionId, job, passId, true);
        if (typeof proof.verify !== 'function') throw new Error('Job release verification is unavailable');
        const prefix = jobReleasePrefix(db, claim.runId, executionId, passId);
        if (!Array.isArray(proof.prefix) || proof.prefix.length !== prefix.rows.length || proof.pageNo !== prefix.rows.length + 1)
          throw new Error('Job release page does not follow its exact confirmed prefix');
        for (let index = 0; index < proof.prefix.length; index++) {
          const item = proof.prefix[index];
          const actual = jobPageReceipt(claim, executionId, index + 1, passId, prefix.rows[index].previous, item.batch, (work) => work());
          if (canonicalJson(actual) !== canonicalJson(item.receipt) || actual.done)
            throw new Error('Job release prefix receipt conflicts with its existing paired evidence');
        }
        const stamp: JobReleaseStamp = {
          pageNo: proof.pageNo,
          previous: proof.previous,
          prefixDigest: prefix.digest,
          operationKey: proof.operationKey,
          outcome: proof.stop ? 'stopped' : 'unissued',
          ref: proof.ref,
        };
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if (
          (proof.previous !== null && (typeof proof.previous !== 'string' || Buffer.byteLength(proof.previous) > MAX_WIRE_CURSOR_BYTES)) ||
          (proof.operationKey !== null && (typeof proof.operationKey !== 'string' || !uuid.test(proof.operationKey))) ||
          (proof.ref !== null &&
            (!proof.ref ||
              Object.keys(proof.ref).sort().join(',') !== 'attemptId,ownerId,profileId' ||
              Object.values(proof.ref).some((value) => typeof value !== 'string' || !uuid.test(value)))) ||
          (proof.stop && (!proof.operationKey || canonicalJson(proof.stop.ref) !== canonicalJson(proof.ref)))
        )
          throw new Error('Job release current-page proof is invalid');
        const verify = () => {
          hooks.requireCurrentClaim(claim);
          if (proof.verify() !== true || jobReleasePrefix(db, claim.runId, executionId, passId).digest !== prefix.digest)
            throw new Error('Job release changed before publication');
          const current = db
            .prepare(
              `SELECT s.cursor,c.pass_id AS current_pass,h.pass_id AS head_pass FROM streams s
            LEFT JOIN current_imports c ON c.stream=s.stream LEFT JOIN background_stream_heads h ON h.stream=s.stream WHERE s.stream=?`,
            )
            .get(bound.stream) as { cursor: string | null; current_pass: string | null; head_pass: string } | undefined;
          if (!current || current.cursor !== proof.previous || current.current_pass !== passId || current.head_pass !== passId)
            throw new Error('Job release cannot change a different head or confirmed cursor');
        };
        return abandon(
          claim,
          executionId,
          bound.stream,
          passId,
          proof.stop ? { stop: proof.stop } : { unissued: () => true },
          { json: jobReleaseJson(stamp), verify },
          (work) => work(),
        );
      });
    },
    readPageReceipt(claim, executionId, pageNo, stream, passId, previous, wire) {
      return readPageReceipt(claim, executionId, pageNo, stream, passId, previous, wire);
    },

    abandonPass(claim, executionId, stream, passId, stop) {
      return abandon(claim, executionId, stream, passId, { stop });
    },
    abandonUnissuedPass(claim, executionId, stream, passId, verify) {
      return abandon(claim, executionId, stream, passId, { unissued: verify });
    },
    acknowledgeUnissuedPass(claim, executionId, stream, passId, verify) {
      if (
        typeof executionId !== 'string' ||
        !executionId ||
        executionId.length > 512 ||
        typeof passId !== 'string' ||
        !passId ||
        passId.length > 512
      )
        invalid('Invalid abandonment acknowledgement binding');
      hooks.validateStream(stream);
      return transaction(() => {
        hooks.requireCurrentClaim(claim);
        const old = db
          .prepare(
            `SELECT a.*,b.generation AS binding_generation,
          b.stream AS binding_stream,b.pass_id AS binding_pass,i.done,i.owner_run_id,i.owner_generation
          FROM graph_pass_abandonments a
          JOIN claim_import_passes b ON b.run_id=a.run_id AND b.execution_id=a.execution_id
          JOIN import_passes i ON i.stream=a.stream AND i.pass_id=a.pass_id
          WHERE a.run_id=? AND a.execution_id=?`,
          )
          .get(claim.runId, executionId) as
          | {
              stream: string;
              pass_id: string;
              generation: string;
              stop_ref_json: string;
              cursor: string | null;
              outcome: string;
              binding_generation: string;
              binding_stream: string;
              binding_pass: string;
              done: number;
              owner_run_id: string;
              owner_generation: string;
            }
          | undefined;
        if (!old) return null;
        // Historical proof belongs to its original owner/generation. The new
        // head, cursor and current pass are neither consulted nor modified.
        if (
          old.stream !== stream ||
          old.pass_id !== passId ||
          old.outcome !== 'abandoned' ||
          old.stop_ref_json !== '{"unissued":true}' ||
          old.binding_stream !== stream ||
          old.binding_pass !== passId ||
          old.binding_generation !== old.generation ||
          old.owner_run_id !== claim.runId ||
          old.owner_generation !== old.generation ||
          old.done !== 0 ||
          db.prepare('SELECT 1 FROM job_passes WHERE run_id=? AND execution_id=?').get(claim.runId, executionId) ||
          db.prepare('SELECT 1 FROM graph_page_receipts WHERE run_id=? AND execution_id=?').get(claim.runId, executionId) ||
          !db
            .prepare('SELECT 1 FROM cursor_history WHERE stream=? AND pass_id=? AND cursor_key=?')
            .get(stream, passId, JSON.stringify(old.cursor)) ||
          typeof verify !== 'function' ||
          verify() !== true
        )
          throw new Error('Historical pass is not proven unissued');
        return { outcome: 'abandoned' as const, cursor: old.cursor };
      });
    },
    openPass(claim, executionId, stream) {
      if (typeof executionId !== 'string' || !executionId || executionId.length > 512) invalid('Invalid page execution ID');
      hooks.validateStream(stream);
      return transaction(() => {
        hooks.requireCurrentClaim(claim);
        if (db.prepare('SELECT 1 FROM job_passes WHERE run_id=? AND execution_id=?').get(claim.runId, executionId)) {
          throw new Error('Job-bound pass cannot be reopened through the generic import path');
        }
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

    openJobPass(claim, stageId, executionId, job: JobPass) {
      if (typeof stageId !== 'string' || !stageId || stageId.length > 512) invalid('Invalid job stage ID');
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
      if (
        Object.keys(job.scope).sort().join(',') !== 'accountId,sourceId,streamId' ||
        [job.scope.sourceId, job.scope.accountId, job.scope.streamId].some(
          (value) => typeof value !== 'string' || !value || value.length > 512,
        )
      )
        invalid('Invalid job import scope');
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
          stages?: { id?: string; pageImport?: { version: number; sourceId: string; accountId: string; streamId: string } }[];
        };
        if (
          !Array.isArray(workflow.stages) ||
          !workflow.stages.some(
            (stage) =>
              stage.id === stageId &&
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
        const registeredRules = db
          .prepare('SELECT rules_json FROM job_rules WHERE project=? AND version=?')
          .get(job.projectId, job.ruleVersion) as { rules_json: string } | undefined;
        if (registeredRules && registeredRules.rules_json !== rulesJson) throw new Error('Rule version is immutable');
        const existing = db
          .prepare(
            `SELECT j.stream,j.pass_id,j.stage_id,j.scope_json,j.rule_version,j.rules_json,j.generation,p.done
             FROM job_passes j JOIN import_passes p ON p.stream=j.stream AND p.pass_id=j.pass_id
             WHERE j.run_id=? AND j.execution_id=?`,
          )
          .get(claim.runId, executionId) as
          | {
              stream: string;
              pass_id: string;
              stage_id: string | null;
              scope_json: string;
              rule_version: string;
              rules_json: string;
              generation: string;
              done: number;
            }
          | undefined;
        if (existing) {
          if (
            existing.stream !== stream ||
            existing.stage_id !== stageId ||
            existing.scope_json !== canonicalJson(job.scope) ||
            existing.rule_version !== job.ruleVersion ||
            existing.rules_json !== rulesJson ||
            (existing.done !== 1 && existing.generation !== claim.generation)
          )
            throw new Error('Job pass binding changed');
          const current = db.prepare('SELECT pass_id FROM current_imports WHERE stream=?').get(stream) as { pass_id: string } | undefined;
          if (existing.done === 1 && current?.pass_id !== existing.pass_id) {
            return {
              passId: existing.pass_id,
              cursor: completedReplayCursor(db, claim, stageId, executionId, stream, job, existing.pass_id),
            };
          }
          const lineageCursor = assertJobCheckpointLineage(db, claim, executionId, stageId, stream, job);
          const checkpoint = db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string | null } | undefined;
          const cursor = checkpoint?.cursor ?? null;
          if (current?.pass_id === existing.pass_id && cursor === lineageCursor) {
            return { passId: existing.pass_id, cursor };
          }
          if (existing.done === 1) {
            const firstReceipt = db
              .prepare('SELECT previous_cursor FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no=1')
              .get(claim.runId, executionId) as { previous_cursor: string | null } | undefined;
            if (firstReceipt) return { passId: existing.pass_id, cursor: firstReceipt.previous_cursor };
          }
          if (current?.pass_id !== existing.pass_id || cursor !== lineageCursor) {
            throw new Error('Active job pass checkpoint is not bound to its receipt lineage');
          }
          return { passId: existing.pass_id, cursor };
        }
        if (db.prepare('SELECT 1 FROM claim_import_passes WHERE run_id=? AND execution_id=?').get(claim.runId, executionId))
          throw new Error('Execution is already bound to a generic import pass');
        const lineageCursor = assertJobCheckpointLineage(db, claim, executionId, stageId, stream, job);
        const checkpoint = hooks.beginJobImport(claim, stream, { runId: claim.runId, executionId, stageId });
        if (checkpoint.cursor !== lineageCursor) throw new Error('Job checkpoint changed before its pass was opened');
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
          'INSERT INTO job_passes(run_id,execution_id,stage_id,stream,pass_id,project,scope_json,rule_version,rules_json,generation) VALUES(?,?,?,?,?,?,?,?,?,?)',
        ).run(
          claim.runId,
          executionId,
          stageId,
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

    readJobPageReceipt(claim, executionId, pageNo, passId, previous, batch) {
      return jobPageReceipt(claim, executionId, pageNo, passId, previous, batch);
    },

    commitJobPage(claim, executionId, pageNo, passId, previous, batch, manual = []) {
      return commitJobPage(claim, executionId, pageNo, passId, previous, batch, manual);
    },

    readJobQueue(projectId) {
      if (typeof projectId !== 'string' || !projectId) throw new TypeError('Project ID is required');
      return transaction(() => {
        if (!db.prepare('SELECT 1 FROM schedule_snapshots WHERE project=? LIMIT 1').get(projectId))
          throw new Error('Queue project is not registered');
        return projectStoredQueue(db, projectId);
      });
    },

    readJobCoverage(projectId, scope) {
      if (typeof projectId !== 'string' || !projectId || !scope) throw new TypeError('Coverage context is invalid');
      const stream = canonicalStreamKey(projectId, scope.sourceId, scope.accountId, scope.streamId);
      hooks.validateStream(stream);
      return transaction(() => {
        if (!db.prepare('SELECT 1 FROM schedule_snapshots WHERE project=? LIMIT 1').get(projectId))
          throw new Error('Queue project is not registered');
        const row = db
          .prepare('SELECT reported_coverage,pass_terminated,confirmed_cursor,confirmation FROM job_stream_coverage WHERE stream=?')
          .get(stream) as
          | { reported_coverage: 'partial' | 'complete'; pass_terminated: number; confirmed_cursor: string | null; confirmation: 'unknown' }
          | undefined;
        return row
          ? {
              stream,
              reportedCoverage: row.reported_coverage,
              passTerminated: row.pass_terminated === 1,
              confirmedCursor: row.confirmed_cursor,
              confirmation: 'unknown' as const,
            }
          : null;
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
  } satisfies BackgroundPages & SitePageWriter;
  return pages;
}

export function pageImportStream(project: string, scope: { sourceId: string; accountId: string; streamId: string }): string {
  return canonicalStreamKey(project, scope.sourceId, scope.accountId, scope.streamId);
}
