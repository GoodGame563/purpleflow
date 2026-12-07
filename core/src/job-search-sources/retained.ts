import type { DatabaseSync } from 'node:sqlite';
import { canonicalStreamKey } from '../background/import.js';
import type { JobVacancyReadPort } from '../model/job-search-sources.js';
import type { JobAnalysisVacancy, JobVacancyRef } from '../model/job-search-vacancy.js';
import type { Json } from '../model/adapters.js';

type Row = { stream: string; record_id: string; version: string; value_json: string; scope_json: string };

// Membership in a matching pass receipt, rather than a similar record or queue projection,
// is the authority for both current and historical reads. The DB capability stays in Core.
const admissionJoins = `FROM records r
  JOIN job_event_admissions a ON a.stream=r.stream AND a.record_id=r.record_id AND a.version=r.version
  JOIN job_batch_receipts br ON br.run_id=a.run_id AND br.execution_id=a.execution_id AND br.page_no=a.page_no
  JOIN job_passes jp ON jp.run_id=br.run_id AND jp.execution_id=br.execution_id
    AND jp.pass_id=br.pass_id AND jp.stream=r.stream AND jp.project=a.project`;
const admitted = `${admissionJoins} WHERE a.project=?`;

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

export type RetainedJobKind = 'vacancy' | 'application' | 'recruiter-message' | 'mail';
export type RetainedJobScope = Readonly<{ sourceId: string; accountId: string; streamId: string; kind: RetainedJobKind }>;
export type RetainedJobReference = RetainedJobScope & Readonly<{ id: string; version: string }>;
export type RetainedJobRecord = Readonly<{ reference: RetainedJobReference; fields: Readonly<Record<string, Json>> }>;
type PairedRow = Row & {
  job_pass: string;
  graph_pass: string | null;
  graph_stream: string | null;
  job_next: string | null;
  graph_next: string | null;
  graph_done: number | null;
  graph_digest: string | null;
  job_digest: string;
};
const kinds: readonly RetainedJobKind[] = ['vacancy', 'application', 'recruiter-message', 'mail'];
const stringFields = new Set(['url', 'title', 'text', 'company', 'location', 'employment', 'contact', 'updatedAt']);
const selectedColumns = `r.stream,r.record_id,r.version,r.value_json,jp.scope_json,br.pass_id AS job_pass,
  br.next_cursor AS job_next,br.batch_digest AS job_digest,g.pass_id AS graph_pass,g.stream AS graph_stream,
  g.next_cursor AS graph_next,g.done AS graph_done,g.receipt_digest AS graph_digest`;
const pairedAdmission = `${admissionJoins} LEFT JOIN graph_page_receipts g
  ON g.run_id=br.run_id AND g.execution_id=br.execution_id AND g.page_no=br.page_no WHERE a.project=? AND r.stream=?`;
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function scopeKey(scope: RetainedJobScope): string {
  return JSON.stringify([scope.sourceId, scope.accountId, scope.streamId, scope.kind]);
}
function closed(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Reflect.ownKeys(value).length !== keys.length ||
    keys.some((key) => {
      const property = Object.getOwnPropertyDescriptor(value, key);
      return !property || !property.enumerable || !Object.hasOwn(property, 'value');
    })
  )
    throw new Error('JOB_RETAINED_SCOPE_INVALID');
}
function parseScope(value: unknown): RetainedJobScope {
  closed(value, ['sourceId', 'accountId', 'streamId', 'kind']);
  if (
    ['sourceId', 'accountId', 'streamId'].some((key) => typeof value[key] !== 'string' || !value[key]) ||
    !kinds.includes(value.kind as RetainedJobKind)
  )
    throw new Error('JOB_RETAINED_SCOPE_INVALID');
  return {
    sourceId: value.sourceId as string,
    accountId: value.accountId as string,
    streamId: value.streamId as string,
    kind: value.kind as RetainedJobKind,
  };
}

/** Historical generic imports can contain extras. Return only matching's canonical proof fields,
 * retaining legal same-project cross-scope references for the later host queue filter. */
function projectProofs(value: unknown, projectId: string, confirmed: boolean): Json[] {
  const invalid = (): never => {
    throw new Error('JOB_RETAINED_CONTENT_INVALID');
  };
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : invalid();
  const string = (value: unknown): string => (typeof value === 'string' && value.length > 0 ? value : invalid());
  if (!Array.isArray(value)) return invalid();
  const proofs = new Map<string, Json>();
  for (const raw of value) {
    const source = record(raw),
      target = record(source.target),
      rawScope = record(target.scope);
    const kind = string(source.kind),
      evidenceId = string(source.evidenceId),
      id = string(target.id),
      scope = {
        projectId: string(rawScope.projectId),
        sourceId: string(rawScope.sourceId),
        accountId: string(rawScope.accountId),
        streamId: string(rawScope.streamId),
      };
    if (scope.projectId !== projectId || !['source-reference', 'thread-hint'].includes(kind) || (confirmed && kind !== 'source-reference'))
      return invalid();
    const targetKey = JSON.stringify([canonicalStreamKey(scope.projectId, scope.sourceId, scope.accountId, scope.streamId), id]);
    proofs.set(JSON.stringify([targetKey, kind, evidenceId]), { target: { scope, id }, kind, evidenceId });
  }
  return [...proofs.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, proof]) => proof);
}

/** Host-only, captured stream capability. Does not mint public refs, disclose an owner workspace or authorize collection. */
export function createSqliteJobRetainedReader(
  db: Pick<DatabaseSync, 'prepare'>,
  selection: Readonly<{ projectId: string; scopes: readonly RetainedJobScope[] }>,
  assertCurrent: () => void,
) {
  const guard = () => {
    try {
      const result: unknown = assertCurrent();
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => undefined);
        throw new Error('JOB_RETAINED_AUTHORITY');
      }
    } catch {
      throw new Error('JOB_RETAINED_AUTHORITY');
    }
  };
  guard();
  closed(selection, ['projectId', 'scopes']);
  required(selection.projectId);
  if (
    !Array.isArray(selection.scopes) ||
    selection.scopes.length > 64 ||
    Object.getPrototypeOf(selection.scopes) !== Array.prototype ||
    Reflect.ownKeys(selection.scopes).length !== selection.scopes.length + 1 ||
    Array.from({ length: selection.scopes.length }, (_, index) => {
      const property = Object.getOwnPropertyDescriptor(selection.scopes, String(index));
      return !property || !property.enumerable || !Object.hasOwn(property, 'value');
    }).some(Boolean)
  )
    throw new Error('JOB_RETAINED_SCOPE_INVALID');
  const projectId = selection.projectId,
    scopes = freeze(selection.scopes.map(parseScope)),
    allowed = new Set(scopes.map(scopeKey));
  const streams = new Set(scopes.map((scope) => canonicalStreamKey(projectId, scope.sourceId, scope.accountId, scope.streamId)));
  guard();
  function resolve(rows: PairedRow[]): RetainedJobRecord[] {
    const records = new Map<string, RetainedJobRecord>();
    for (const row of rows) {
      const pinned = scopeOf(row, projectId),
        value: unknown = JSON.parse(row.value_json);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('JOB_RETAINED_CONTENT_INVALID');
      const facts = value as Record<string, Json>,
        kind = facts.kind as RetainedJobKind;
      if (!allowed.has(scopeKey({ ...pinned, kind }))) continue;
      if (
        row.graph_stream !== row.stream ||
        row.graph_pass !== row.job_pass ||
        row.graph_next !== row.job_next ||
        row.graph_done !== Number(row.job_next === null) ||
        !row.graph_digest ||
        !/^[a-f0-9]{64}$/.test(row.graph_digest) ||
        !/^[a-f0-9]{64}$/.test(row.job_digest)
      )
        throw new Error('JOB_RETAINED_RECEIPT_UNAVAILABLE');
      const fields: Record<string, Json> = {};
      for (const [key, field] of Object.entries(facts)) {
        if (key === 'kind') continue;
        if (stringFields.has(key)) {
          if (field !== null && typeof field !== 'string') throw new Error('JOB_RETAINED_CONTENT_INVALID');
        } else if (key === 'direction') {
          if (typeof field !== 'string' || !['incoming', 'outgoing', 'unknown'].includes(field))
            throw new Error('JOB_RETAINED_CONTENT_INVALID');
        } else if (key === 'confirmed' || key === 'candidates') {
          fields[key] = projectProofs(field, projectId, key === 'confirmed');
          continue;
        } else throw new Error('JOB_RETAINED_CONTENT_INVALID');
        fields[key] = field;
      }
      required(row.record_id);
      required(row.version);
      const reference = { ...pinned, kind, id: row.record_id, version: row.version },
        key = JSON.stringify(reference),
        record = { reference, fields };
      const previous = records.get(key);
      if (previous && JSON.stringify(previous) !== JSON.stringify(record)) throw new Error('JOB_RETAINED_CONTENT_INVALID');
      records.set(key, record);
      // The response limit is unique granted identities/versions, not receipt observations or other kinds.
      // Every selected admission above is still checked, even after its record was already projected.
      if (records.size > 10000) throw new Error('JOB_RETAINED_SELECTION_TOO_LARGE');
    }
    return freeze([...records.values()]);
  }
  return Object.freeze({
    listCurrent(): readonly RetainedJobRecord[] {
      guard();
      const records: RetainedJobRecord[] = [];
      for (const stream of streams) {
        const rows = db
          .prepare(
            `SELECT DISTINCT ${selectedColumns} ${pairedAdmission}
          AND EXISTS(SELECT 1 FROM job_event_heads h WHERE h.stream=r.stream AND h.record_id=r.record_id AND h.version=r.version)
          ORDER BY r.record_id,r.version`,
          )
          .all(projectId, stream) as PairedRow[];
        records.push(...resolve(rows));
        if (records.length > 10000) throw new Error('JOB_RETAINED_SELECTION_TOO_LARGE');
      }
      guard();
      return freeze(records);
    },
    get(reference: RetainedJobReference): RetainedJobRecord | null {
      guard();
      closed(reference, ['sourceId', 'accountId', 'streamId', 'kind', 'id', 'version']);
      const { id, version, ...scope } = reference;
      parseScope(scope);
      required(id);
      required(version);
      if (!allowed.has(scopeKey(scope))) {
        guard();
        return null;
      }
      const stream = canonicalStreamKey(projectId, scope.sourceId, scope.accountId, scope.streamId);
      const rows = db
        .prepare(
          `SELECT DISTINCT ${selectedColumns} ${pairedAdmission} AND r.record_id=? AND r.version=?
        ORDER BY r.stream`,
        )
        .all(projectId, stream, id, version) as PairedRow[];
      const records = resolve(rows).filter((row) => scopeKey(row.reference) === scopeKey(scope));
      if (records.length > 1) throw new Error('JOB_RETAINED_CONTENT_INVALID');
      guard();
      return records[0] ?? null;
    },
  });
}
