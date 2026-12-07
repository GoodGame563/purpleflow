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
type SelectedRow = {
  stream: string;
  record_id: string;
  version: string;
  kind: RetainedJobKind;
  invalid: number;
  value_json?: string | null;
};
type SelectedStream = { stream: string; scope: Omit<RetainedJobScope, 'kind'>; kinds: RetainedJobKind[] };
const kinds: readonly RetainedJobKind[] = ['vacancy', 'application', 'recruiter-message', 'mail'];
const stringFields = new Set(['url', 'title', 'text', 'company', 'location', 'employment', 'contact', 'updatedAt']);
// Do not lose a corrupt admission behind another valid observation of the same identity.
const retainedAdmissions = `FROM records r
  JOIN job_event_admissions a ON a.stream=r.stream AND a.record_id=r.record_id AND a.version=r.version
  LEFT JOIN job_batch_receipts br ON br.run_id=a.run_id AND br.execution_id=a.execution_id AND br.page_no=a.page_no
  LEFT JOIN job_passes jp ON jp.run_id=br.run_id AND jp.execution_id=br.execution_id
  LEFT JOIN graph_page_receipts g ON g.run_id=a.run_id AND g.execution_id=a.execution_id AND g.page_no=a.page_no`;
// Explicit ELSE denies NULL/missing evidence. Cursor NULL is a legitimate terminal value.
const invalidAdmission = `MAX(CASE WHEN
  br.run_id IS NOT NULL AND jp.run_id IS NOT NULL AND g.run_id IS NOT NULL
  AND jp.project=$project AND jp.stream=r.stream AND jp.pass_id=br.pass_id
  AND g.stream=r.stream AND g.pass_id=br.pass_id AND g.next_cursor IS br.next_cursor
  AND g.done=(br.next_cursor IS NULL)
  AND typeof(br.batch_digest)='text' AND length(br.batch_digest)=64 AND length(CAST(br.batch_digest AS BLOB))=64
    AND br.batch_digest NOT GLOB '*[^a-f0-9]*'
  AND typeof(g.receipt_digest)='text' AND length(g.receipt_digest)=64 AND length(CAST(g.receipt_digest AS BLOB))=64
    AND g.receipt_digest NOT GLOB '*[^a-f0-9]*'
  AND CASE WHEN json_valid(jp.scope_json) THEN
    json_type(jp.scope_json)='object' AND (SELECT count(*) FROM json_each(jp.scope_json))=3
    AND json_type(jp.scope_json,'$.sourceId')='text' AND json_extract(jp.scope_json,'$.sourceId')=$source
    AND json_type(jp.scope_json,'$.accountId')='text' AND json_extract(jp.scope_json,'$.accountId')=$account
    AND json_type(jp.scope_json,'$.streamId')='text' AND json_extract(jp.scope_json,'$.streamId')=$streamId
    ELSE 0 END
  THEN 0 ELSE 1 END)`;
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
  const streams = new Map<string, SelectedStream>();
  for (const { kind, ...scope } of scopes) {
    const stream = canonicalStreamKey(projectId, scope.sourceId, scope.accountId, scope.streamId);
    const selected = streams.get(stream) ?? { stream, scope, kinds: [] };
    if (!selected.kinds.includes(kind)) selected.kinds.push(kind);
    streams.set(stream, selected);
  }
  guard();
  function query(
    selected: SelectedStream,
    current: boolean,
    refs: readonly (readonly string[])[] | null,
    limit: number,
    body: boolean,
  ): SelectedRow[] {
    guard();
    const rows = db
      .prepare(
        `SELECT r.stream,r.record_id,r.version,json_extract(r.value_json,'$.kind') AS kind,
      ${invalidAdmission} AS invalid
      ${body ? `,CASE WHEN ${invalidAdmission}=0 THEN r.value_json ELSE NULL END AS value_json` : ''}
      ${retainedAdmissions}
      WHERE a.project=$project AND r.stream=$stream
      AND json_type(r.value_json,'$.kind')='text'
      AND json_extract(r.value_json,'$.kind') IN (SELECT value FROM json_each($kinds))
      AND ($current=0 OR EXISTS(SELECT 1 FROM job_event_heads h
        WHERE h.stream=r.stream AND h.record_id=r.record_id AND h.version=r.version))
      AND ($refs IS NULL OR (r.record_id,r.version) IN
        (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each($refs)))
      GROUP BY r.stream,r.record_id,r.version
      ORDER BY r.record_id,r.version LIMIT $limit`,
      )
      .all({
        $project: projectId,
        $stream: selected.stream,
        $source: selected.scope.sourceId,
        $account: selected.scope.accountId,
        $streamId: selected.scope.streamId,
        $kinds: JSON.stringify(selected.kinds),
        $current: Number(current),
        $refs: refs ? JSON.stringify(refs) : null,
        $limit: limit,
      }) as SelectedRow[];
    guard();
    return rows;
  }
  const identities = (rows: readonly SelectedRow[]) =>
    JSON.stringify(rows.map((row) => [row.stream, row.record_id, row.version, row.kind]));
  function metadata(plans: readonly SelectedStream[], current: boolean, refs: readonly (readonly string[])[] | null): SelectedRow[] {
    const selected: SelectedRow[] = [];
    for (const plan of plans) {
      const limit = Math.min(10001 - selected.length, refs ? refs.length + 1 : 10001);
      const rows = query(plan, current, refs, limit, false);
      selected.push(...rows);
      if (selected.length > 10000) throw new Error('JOB_RETAINED_SELECTION_TOO_LARGE');
      for (const row of rows) {
        if (row.invalid !== 0) throw new Error('JOB_RETAINED_RECEIPT_UNAVAILABLE');
        required(row.record_id);
        required(row.version);
        if (row.stream !== plan.stream || !plan.kinds.includes(row.kind)) throw new Error('JOB_RETAINED_CONTENT_INVALID');
      }
    }
    return selected;
  }
  function projectSelected(row: SelectedRow, plan: SelectedStream): RetainedJobRecord {
    if (row.invalid !== 0 || typeof row.value_json !== 'string') throw new Error('JOB_RETAINED_RECEIPT_UNAVAILABLE');
    const value: unknown = JSON.parse(row.value_json);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('JOB_RETAINED_CONTENT_INVALID');
    const facts = value as Record<string, Json>;
    if (facts.kind !== row.kind || !allowed.has(scopeKey({ ...plan.scope, kind: row.kind })))
      throw new Error('JOB_RETAINED_CONTENT_INVALID');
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
    return { reference: { ...plan.scope, kind: row.kind, id: row.record_id, version: row.version }, fields };
  }
  function read(
    plans: readonly SelectedStream[],
    current: boolean,
    refs: readonly (readonly string[])[] | null,
  ): readonly RetainedJobRecord[] {
    // Establish the complete bounded reference set before transferring any body to Core.
    const selected = metadata(plans, current, refs);
    const records: RetainedJobRecord[] = [];
    for (const plan of plans) {
      const expected = selected.filter((row) => row.stream === plan.stream);
      if (!expected.length) continue;
      const pairs = expected.map((row) => [row.record_id, row.version]);
      // Repeat provenance/head checks in the same statement that emits the body; invalid bodies are SQL NULL.
      const rows = query(plan, current, pairs, expected.length + 1, true);
      if (rows.some((row) => row.invalid !== 0)) throw new Error('JOB_RETAINED_RECEIPT_UNAVAILABLE');
      if (identities(rows) !== identities(expected)) throw new Error('JOB_RETAINED_SELECTION_STALE');
      records.push(...rows.map((row) => projectSelected(row, plan)));
    }
    // No shared-DB transaction is introduced. Refuse changes to the complete set, including newly added IDs.
    if (identities(metadata(plans, current, refs)) !== identities(selected)) throw new Error('JOB_RETAINED_SELECTION_STALE');
    guard();
    return freeze(records);
  }
  return Object.freeze({
    listCurrent(): readonly RetainedJobRecord[] {
      guard();
      return read([...streams.values()], true, null);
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
      const records = read([{ ...streams.get(stream)!, kinds: [scope.kind] }], false, [[id, version]]);
      if (records.length > 1) throw new Error('JOB_RETAINED_CONTENT_INVALID');
      return records[0] ?? null;
    },
  });
}
