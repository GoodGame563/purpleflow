import type { DatabaseSync } from 'node:sqlite';
import { canonicalStreamKey } from '../background/import.js';
import type { JobSourceContext, JobSourcePageHandle, JobSourcePosition } from '../model/job-search-sources.js';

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

/** Authoritative pre-read check, separate from connection permissions. The existing graph
 * owner additionally checks its durable per-page issued command through assertIssuedPage. */
export function createSqliteJobSourceReadGuard(db: Pick<DatabaseSync, 'prepare'>) {
  const position = createSqliteJobSourcePositionReader(db);
  return (context: JobSourceContext, page: JobSourcePageHandle): 'next' | 'committed' => {
    const { claim, executionId, stageId, job } = context;
    let active:
      | {
          schedule_id: string;
          revision: number;
          slot: number;
          generation: string;
          outcome: string | null;
          active_run_id: string | null;
          current_generation: string;
          state: string;
          enabled: number;
          paused: number;
          project: string;
          digest: string;
          snapshot_digest: string;
        }
      | undefined;
    try {
      active = db
        .prepare(
          `SELECT c.schedule_id,c.revision,c.slot,c.generation,c.outcome,s.active_run_id,s.enabled,s.paused,
           m.value AS current_generation,b.state,b.snapshot_digest,v.project,v.digest
         FROM claims c JOIN schedules s ON s.id=c.schedule_id JOIN metadata m ON m.key='generation'
         JOIN claim_bindings b ON b.run_id=c.run_id AND b.schedule_id=c.schedule_id AND b.revision=c.revision
         JOIN schedule_snapshots v ON v.schedule_id=b.schedule_id AND v.revision=b.revision
         WHERE c.run_id=?`,
        )
        .get(claim.runId) as typeof active;
    } catch (cause) {
      throw new Error('Current job claim authority is unavailable', { cause });
    }
    if (
      !active ||
      active.schedule_id !== claim.scheduleId ||
      active.revision !== claim.revision ||
      active.slot !== claim.slot ||
      active.generation !== claim.generation ||
      active.current_generation !== claim.generation ||
      active.outcome !== null ||
      active.active_run_id !== claim.runId ||
      active.project !== job.projectId ||
      active.snapshot_digest !== active.digest
    )
      throw new Error('Stale background claim or generation before source read');

    const stream = canonicalStreamKey(job.projectId, job.scope.sourceId, job.scope.accountId, job.scope.streamId);
    const bound = db
      .prepare(
        `SELECT j.generation,j.stage_id,j.scope_json,c.generation AS bound_generation,
         i.done,i.owner_run_id,i.owner_generation,s.cursor,s.done AS stream_done,s.generation AS stream_generation,
         current.pass_id AS current_pass,head.pass_id AS head_pass
       FROM job_passes j JOIN claim_import_passes c ON c.run_id=j.run_id AND c.execution_id=j.execution_id
         AND c.stream=j.stream AND c.pass_id=j.pass_id
       JOIN import_passes i ON i.stream=j.stream AND i.pass_id=j.pass_id JOIN streams s ON s.stream=j.stream
       LEFT JOIN current_imports current ON current.stream=j.stream LEFT JOIN background_stream_heads head ON head.stream=j.stream
       WHERE j.run_id=? AND j.execution_id=? AND j.pass_id=? AND j.stream=? AND j.project=?`,
      )
      .get(claim.runId, executionId, page.passId, stream, job.projectId) as
      | {
          generation: string;
          stage_id: string;
          scope_json: string;
          bound_generation: string;
          done: number;
          owner_run_id: string;
          owner_generation: string;
          cursor: string | null;
          stream_done: number;
          stream_generation: string;
          current_pass: string | null;
          head_pass: string | null;
        }
      | undefined;
    if (!bound || bound.stage_id !== stageId) throw new Error('Source read is not bound to this exact execution and pass');
    const scope = JSON.parse(bound.scope_json) as Record<string, unknown>;
    if (scope.sourceId !== job.scope.sourceId || scope.accountId !== job.scope.accountId || scope.streamId !== job.scope.streamId)
      throw new Error('Source read scope differs from its pinned job pass');
    const exact = position(context, page.passId, bound.cursor, page.pageNo);
    if (exact.previous !== page.previous) throw new Error('Issued source page differs from its durable checkpoint');
    const accepted = db
      .prepare('SELECT 1 FROM job_batch_receipts WHERE run_id=? AND execution_id=? AND page_no=? AND pass_id=?')
      .get(claim.runId, executionId, page.pageNo, page.passId);
    if (accepted) return 'committed';
    if (
      active.state !== 'issued' ||
      active.enabled !== 1 ||
      active.paused !== 0 ||
      bound.done !== 0 ||
      bound.stream_done !== 0 ||
      bound.generation !== claim.generation ||
      bound.bound_generation !== claim.generation ||
      bound.owner_generation !== claim.generation ||
      bound.stream_generation !== claim.generation ||
      bound.owner_run_id !== claim.runId ||
      bound.current_pass !== page.passId ||
      bound.head_pass !== page.passId ||
      bound.cursor !== page.previous
    )
      throw new Error('Source page has no current issued claim and pass ownership');
    return 'next';
  };
}
