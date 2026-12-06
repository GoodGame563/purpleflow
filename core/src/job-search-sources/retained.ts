import type { DatabaseSync } from 'node:sqlite';
import { canonicalStreamKey } from '../background/import.js';
import type { JobVacancyReadPort } from '../model/job-search-sources.js';
import type { JobAnalysisVacancy, JobVacancyRef } from '../model/job-search-vacancy.js';

type Row = { stream: string; record_id: string; version: string; value_json: string; scope_json: string };

// Membership in a matching pass receipt, rather than a similar record or queue projection,
// is the authority for both current and historical reads. The DB capability stays in Core.
const admitted = `FROM records r
  JOIN job_event_admissions a ON a.stream=r.stream AND a.record_id=r.record_id AND a.version=r.version
  JOIN job_batch_receipts br ON br.run_id=a.run_id AND br.execution_id=a.execution_id AND br.page_no=a.page_no
  JOIN job_passes jp ON jp.run_id=br.run_id AND jp.execution_id=br.execution_id
    AND jp.pass_id=br.pass_id AND jp.stream=r.stream AND jp.project=a.project
  WHERE a.project=?`;

function required(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('Non-empty project and vacancy identifiers are required');
}

function scopeOf(row: Row, projectId: string): { sourceId: string; accountId: string; streamId: string } {
  const parts: unknown = JSON.parse(row.stream);
  const scope: unknown = JSON.parse(row.scope_json);
  if (!Array.isArray(parts) || parts.length !== 4 || parts.some((part) => typeof part !== 'string' || !part) || parts[0] !== projectId)
    throw new Error('Admitted vacancy has an inconsistent project scope');
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw new Error('Admitted vacancy has no pinned scope');
  const pinned = scope as Record<string, unknown>;
  if (
    Object.keys(pinned).sort().join(',') !== 'accountId,sourceId,streamId' ||
    pinned.sourceId !== parts[1] ||
    pinned.accountId !== parts[2] ||
    pinned.streamId !== parts[3] ||
    canonicalStreamKey(projectId, parts[1], parts[2], parts[3]) !== row.stream
  )
    throw new Error('Admitted vacancy does not match its pinned stream scope');
  return { sourceId: parts[1], accountId: parts[2], streamId: parts[3] };
}

function project(row: Row, projectId: string): JobAnalysisVacancy | null {
  const scope = scopeOf(row, projectId);
  const value: unknown = JSON.parse(row.value_json);
  if (!value || typeof value !== 'object' || Array.isArray(value) || (value as Record<string, unknown>).kind !== 'vacancy') return null;
  const facts = value as Record<string, unknown>;
  const string = (key: string) => {
    const field = facts[key];
    if (field === undefined || field === null) return '';
    if (typeof field !== 'string') throw new Error(`Saved vacancy ${key} is not a string`);
    return field;
  };
  return {
    reference: { sourceId: scope.sourceId, accountId: scope.accountId, id: row.record_id, version: row.version },
    title: string('title'),
    text: string('text'),
    company: string('company'),
    location: string('location'),
    employment: string('employment'),
  };
}

/** Construct only inside trusted Core from the existing journal. No schema writes or collection occur. */
export function createSqliteJobVacancyReader(db: Pick<DatabaseSync, 'prepare'>): JobVacancyReadPort {
  function resolve(rows: Row[], projectId: string): JobAnalysisVacancy[] {
    const seen = new Map<string, { stream: string; vacancy: JobAnalysisVacancy }>();
    for (const row of rows) {
      const vacancy = project(row, projectId);
      if (!vacancy) continue;
      const { sourceId, accountId, id } = vacancy.reference;
      // Even different head versions cannot safely share the abbreviated public identity.
      const identity = JSON.stringify([sourceId, accountId, id]);
      const prior = seen.get(identity);
      if (prior && prior.stream !== row.stream) throw new Error('Vacancy reference is ambiguous between retained streams');
      seen.set(identity, { stream: row.stream, vacancy });
    }
    return [...seen.values()].map(({ vacancy }) => vacancy);
  }
  return {
    async listVacancies(projectId) {
      required(projectId);
      const rows = db
        .prepare(
          `SELECT DISTINCT r.stream,r.record_id,r.version,r.value_json,jp.scope_json ${admitted}
           AND EXISTS(SELECT 1 FROM job_event_heads h WHERE h.stream=r.stream AND h.record_id=r.record_id AND h.version=r.version)
           ORDER BY r.stream,r.record_id,r.version`,
        )
        .all(projectId) as Row[];
      return resolve(rows, projectId);
    },
    async getVacancy(projectId, reference: JobVacancyRef) {
      required(projectId);
      if (!reference || Object.keys(reference).sort().join(',') !== 'accountId,id,sourceId,version')
        throw new TypeError('Exact vacancy reference is required');
      for (const value of Object.values(reference)) required(value);
      const rows = db
        .prepare(
          `SELECT DISTINCT r.stream,r.record_id,r.version,r.value_json,jp.scope_json ${admitted}
           AND r.record_id=? AND r.version=? ORDER BY r.stream`,
        )
        .all(projectId, reference.id, reference.version) as Row[];
      const matching = rows.filter((row) => {
        const scope = scopeOf(row, projectId);
        return scope.sourceId === reference.sourceId && scope.accountId === reference.accountId;
      });
      const result = resolve(matching, projectId);
      if (result.length !== 1) throw new Error('Exact admitted vacancy version is unavailable in this project');
      return result[0];
    },
  };
}
