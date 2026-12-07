import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { JobPassRelease } from '../model/sites.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sha = /^[a-f0-9]{64}$/;
const canonical = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const record = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonical(record[key]))
      .join(',') +
    '}'
  );
};
type PrefixRow = {
  pageNo: number;
  stream: string;
  passId: string;
  previous: string | null;
  next: string | null;
  graphDigest: string;
  done: number;
  records: number;
  inserted: number;
  batchDigest: string;
  coverage: string;
  jobPass: string;
  jobNext: string | null;
  manualDigest: string;
};
export function jobReleasePrefix(db: Pick<DatabaseSync, 'prepare'>, runId: string, executionId: string, passId: string) {
  const rows = db
    .prepare(
      `SELECT g.page_no AS pageNo,g.stream,g.pass_id AS passId,g.previous_cursor AS previous,g.next_cursor AS next,
    g.receipt_digest AS graphDigest,g.done,g.record_count AS records,g.inserted_count AS inserted,
    b.batch_digest AS batchDigest,b.coverage,b.pass_id AS jobPass,b.next_cursor AS jobNext,b.manual_digest AS manualDigest
    FROM graph_page_receipts g LEFT JOIN job_batch_receipts b ON b.run_id=g.run_id AND b.execution_id=g.execution_id AND b.page_no=g.page_no
    WHERE g.run_id=? AND g.execution_id=? ORDER BY g.page_no`,
    )
    .all(runId, executionId) as PrefixRow[];
  const count = Number(
    db.prepare('SELECT count(*) AS n FROM job_batch_receipts WHERE run_id=? AND execution_id=?').get(runId, executionId)?.n,
  );
  if (
    count !== rows.length ||
    rows.some(
      (row, index) =>
        row.pageNo !== index + 1 ||
        row.passId !== passId ||
        row.jobPass !== passId ||
        row.done !== 0 ||
        !row.next ||
        row.jobNext !== row.next ||
        (index > 0 && row.previous !== rows[index - 1].next) ||
        !sha.test(row.graphDigest) ||
        !sha.test(row.batchDigest) ||
        !sha.test(row.manualDigest) ||
        !['partial', 'complete'].includes(row.coverage) ||
        !Number.isSafeInteger(row.records) ||
        row.records < 0 ||
        !Number.isSafeInteger(row.inserted) ||
        row.inserted < 0 ||
        row.inserted > row.records,
    )
  )
    throw new Error('Job release prefix does not have exact paired unfinished receipts');
  return { rows, digest: createHash('sha256').update(canonical(rows)).digest('hex') };
}
export type JobReleaseStamp = JobPassRelease;
export function jobReleaseJson(stamp: JobReleaseStamp): string {
  return canonical({ jobPage: stamp });
}

/** Read-only structural receipt binding. Native/current-page authority is verified by the coordinator before publication. */
export function readJobRelease(
  db: Pick<DatabaseSync, 'prepare'>,
  runId: string,
  executionId: string,
  passId: string,
  generation: string,
  stream: string,
  cursor: string | null,
): JobReleaseStamp | null {
  const row = db
    .prepare('SELECT stream,pass_id,generation,stop_ref_json,cursor,outcome FROM graph_pass_abandonments WHERE run_id=? AND execution_id=?')
    .get(runId, executionId) as
    { stream: string; pass_id: string; generation: string; stop_ref_json: string; cursor: string | null; outcome: string } | undefined;
  if (!row) return null;
  const raw: unknown = JSON.parse(row.stop_ref_json);
  const outer = raw as { jobPage?: unknown };
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).join(',') !== 'jobPage' ||
    !outer.jobPage ||
    typeof outer.jobPage !== 'object' ||
    Array.isArray(outer.jobPage)
  )
    throw new Error('Job release page proof is invalid');
  const stamp = outer.jobPage as JobReleaseStamp;
  const prefix = jobReleasePrefix(db, runId, executionId, passId);
  const ref = stamp.ref;
  if (
    Object.keys(stamp).sort().join(',') !== 'operationKey,outcome,pageNo,prefixDigest,previous,ref' ||
    row.stream !== stream ||
    row.pass_id !== passId ||
    row.generation !== generation ||
    row.cursor !== cursor ||
    row.outcome !== 'abandoned' ||
    !db.prepare('SELECT 1 FROM cursor_history WHERE stream=? AND pass_id=? AND cursor_key=?').get(stream, passId, JSON.stringify(cursor)) ||
    Boolean(db.prepare('SELECT 1 FROM current_imports WHERE stream=? AND pass_id=?').get(stream, passId)) ||
    stamp.pageNo !== prefix.rows.length + 1 ||
    stamp.previous !== cursor ||
    stamp.prefixDigest !== prefix.digest ||
    !['unissued', 'stopped'].includes(stamp.outcome) ||
    (stamp.operationKey !== null && (typeof stamp.operationKey !== 'string' || !uuid.test(stamp.operationKey))) ||
    (stamp.outcome === 'stopped' && (!ref || !stamp.operationKey)) ||
    (ref !== null &&
      (!ref ||
        Object.keys(ref).sort().join(',') !== 'attemptId,ownerId,profileId' ||
        Object.values(ref).some((value) => typeof value !== 'string' || !uuid.test(value)))) ||
    (prefix.rows.length > 0 && prefix.rows.at(-1)!.next !== cursor) ||
    jobReleaseJson(stamp) !== row.stop_ref_json
  )
    throw new Error('Job release page proof conflicts with its exact prefix or binding');
  return stamp;
}
