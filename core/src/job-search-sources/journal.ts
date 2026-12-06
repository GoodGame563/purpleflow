import type { DatabaseSync } from 'node:sqlite';
import { canonicalStreamKey } from '../background/import.js';
import type { JobSourceContext, JobSourcePosition } from '../model/job-search-sources.js';

/** Read the next position from the existing journal, never from a provider response.
 * openJobPass/commitJobPage remain responsible for claim ownership and receipt lineage. */
export function createSqliteJobSourcePositionReader(db: Pick<DatabaseSync, 'prepare'>) {
  return (context: JobSourceContext, passId: string, cursor: string | null, issuedPageNo?: number): JobSourcePosition => {
    const { claim, executionId, stageId, job } = context;
    const stream = canonicalStreamKey(job.projectId, job.scope.sourceId, job.scope.accountId, job.scope.streamId);
    const binding = db
      .prepare('SELECT stream,pass_id,stage_id,project FROM job_passes WHERE run_id=? AND execution_id=?')
      .get(claim.runId, executionId) as { stream: string; pass_id: string; stage_id: string; project: string } | undefined;
    if (
      !binding ||
      binding.stream !== stream ||
      binding.pass_id !== passId ||
      binding.stage_id !== stageId ||
      binding.project !== job.projectId
    )
      throw new Error('Job page position is not bound to this execution and scope');
    const receipts = db
      .prepare(
        `SELECT g.page_no,g.stream,g.pass_id,g.previous_cursor,g.next_cursor,g.done,r.next_cursor AS job_next,r.pass_id AS job_pass
         FROM graph_page_receipts g LEFT JOIN job_batch_receipts r
         ON r.run_id=g.run_id AND r.execution_id=g.execution_id AND r.page_no=g.page_no
         WHERE g.run_id=? AND g.execution_id=? ORDER BY g.page_no`,
      )
      .all(claim.runId, executionId) as {
      page_no: number;
      stream: string;
      pass_id: string;
      previous_cursor: string | null;
      next_cursor: string | null;
      done: number;
      job_next: string | null;
      job_pass: string | null;
    }[];
    for (let index = 0; index < receipts.length; index++) {
      const row = receipts[index];
      if (
        row.page_no !== index + 1 ||
        row.stream !== stream ||
        row.pass_id !== passId ||
        row.job_pass !== passId ||
        row.next_cursor !== row.job_next ||
        row.done !== Number(row.next_cursor === null) ||
        (row.done && index < receipts.length - 1) ||
        (index > 0 && row.previous_cursor !== receipts[index - 1].next_cursor)
      )
        throw new Error('Job page position has inconsistent receipt history');
    }
    if (issuedPageNo !== undefined) {
      if (!Number.isSafeInteger(issuedPageNo) || issuedPageNo < 1) throw new Error('Invalid issued job page number');
      const historical = receipts[issuedPageNo - 1];
      if (historical) return { pageNo: historical.page_no, previous: historical.previous_cursor };
      if (issuedPageNo !== receipts.length + 1) throw new Error('Issued job page does not match an exact receipt or the next checkpoint');
    }
    const last = receipts.at(-1);
    if (last?.done) throw new Error('Job pass is terminated; use the existing exact receipt recovery path');
    if (last && last.next_cursor !== cursor) throw new Error('Job page position differs from the durable checkpoint');
    return { pageNo: receipts.length + 1, previous: cursor };
  };
}
