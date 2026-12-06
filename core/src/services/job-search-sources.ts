import { canonicalStreamKey } from '../background/import.js';
import { BackgroundPageError, MAX_WIRE_CURSOR_BYTES } from '../background/pages.js';
import { jobSourcePageDigest, jobSourcePageToWire } from '../job-search-sources/page.js';
import { projectJobQueue, type Event } from '../jobs/matching.js';
import type {
  JobSourceContext,
  JobSourcePage,
  JobSourcePageHandle,
  JobSourcePorts,
  JobVacancyReadPort,
} from '../model/job-search-sources.js';
import type { JobAnalysisVacancy, JobVacancyRef } from '../model/job-search-vacancy.js';
import type { Batch, Item, JobReceipt, SitePageWriter } from '../model/sites.js';

export type PreparedJobSourcePage = JobSourcePageHandle;
const strings = ['url', 'title', 'text', 'company', 'location', 'employment', 'contact', 'updatedAt'];
const fields = new Set([...strings, 'direction', 'confirmed', 'candidates']);
/** Expected provider content failure. Authority, policy and storage failures are not this type. */
export class JobSourceResponseError extends Error {
  readonly code = 'JOB_SOURCE_RESPONSE_INVALID';
  constructor(message = 'JOB_SOURCE_RESPONSE_INVALID') {
    super(message);
    this.name = 'JobSourceResponseError';
  }
}

function exact(value: unknown, keys: string[], label: string): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).length !== keys.length ||
    Object.keys(value).sort().join(',') !== [...keys].sort().join(',')
  )
    throw new TypeError(`${label} contains missing or unknown fields`);
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function validateFilters(context: JobSourceContext): void {
  const filters = context.filters;
  if (!filters || Object.getPrototypeOf(filters) !== Object.prototype) throw new TypeError('Confirmed source filters are required');
  for (const [key, value] of Object.entries(filters)) {
    if (
      !key ||
      key.length > 512 ||
      !(
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value)) ||
        (Array.isArray(value) && value.every((part) => typeof part === 'string'))
      )
    )
      throw new TypeError('Source filters must contain confirmed structured values');
  }
}

function validateProofs(value: unknown): void {
  if (!Array.isArray(value)) throw new TypeError('Source proofs must be arrays');
  for (const proof of value) {
    exact(proof, ['kind', 'evidenceId', 'target'], 'Source proof');
    exact(proof.target, ['scope', 'id'], 'Source proof target');
    exact(proof.target.scope, ['projectId', 'sourceId', 'accountId', 'streamId'], 'Source proof scope');
    // The existing queue validator checks the field values and proof semantics below.
  }
}

function normalizePage(response: unknown, context: JobSourceContext, prepared: PreparedJobSourcePage): Batch {
  exact(response, ['items', 'next', 'coverage'], 'Source page');
  const page = response as unknown as JobSourcePage;
  if (!Array.isArray(page.items) || !['partial', 'complete'].includes(page.coverage)) throw new TypeError('Invalid source page schema');
  if (
    page.next !== null &&
    (typeof page.next !== 'string' ||
      !page.next ||
      Buffer.byteLength(page.next, 'utf8') > MAX_WIRE_CURSOR_BYTES ||
      page.next === prepared.previous)
  )
    throw new TypeError('Source page cursor must advance within the supported size');
  // SitePageWriter intentionally retains the previous cursor on next:null. A source must
  // first emit its final watermark as next, even when that advancing page has no items.
  if (page.next === null && page.items.length !== 0) throw new TypeError('Save the final source watermark before an empty terminal page');

  const ids = new Set<string>();
  const events: Event[] = page.items.map((raw: unknown) => {
    exact(raw, ['kind', 'id', 'revision', 'fields'], 'Source item');
    if (typeof raw.kind !== 'string' || !['vacancy', 'application', 'recruiter-message', 'mail'].includes(raw.kind))
      throw new TypeError('Unsupported source item kind');
    if (typeof raw.id !== 'string' || !raw.id || typeof raw.revision !== 'string' || !raw.revision)
      throw new TypeError('Source item needs a stable external identity and revision');
    const item = raw as unknown as Item;
    if (!item.fields || Object.getPrototypeOf(item.fields) !== Object.prototype) throw new TypeError('Invalid source item fields');
    if (Object.keys(item.fields).some((key) => !fields.has(key))) throw new TypeError('Source item contains unsupported fields');
    for (const key of strings) {
      if (item.fields[key] !== undefined && item.fields[key] !== null && typeof item.fields[key] !== 'string')
        throw new TypeError(`Source item ${key} must be a string or unknown`);
    }
    for (const key of ['confirmed', 'candidates']) {
      if (item.fields[key] !== undefined) validateProofs(item.fields[key]);
    }
    if (ids.has(item.id)) throw new TypeError('Source page contains duplicate item identities');
    ids.add(item.id);
    return {
      scope: { projectId: context.job.projectId, ...context.job.scope },
      record: {
        id: item.id,
        version: item.revision,
        value: {
          ...item.fields,
          kind: item.kind,
          confirmed: item.fields.confirmed ?? [],
          candidates: item.fields.candidates ?? [],
        } as Event['record']['value'],
      },
    };
  });
  // Reuse the journal wire and queue validators before asking the trusted source to
  // verify a proof. Provider references are data, never permission to join arbitrary rows.
  jobSourcePageToWire(page);
  projectJobQueue({ projectId: context.job.projectId, events, ruleVersion: context.job.ruleVersion, rules: context.job.rules, manual: [] });
  return {
    stream: canonicalStreamKey(context.job.projectId, context.job.scope.sourceId, context.job.scope.accountId, context.job.scope.streamId),
    seq: prepared.pageNo - 1,
    items: page.items,
    next: page.next,
    coverage: page.coverage,
  };
}

/** Canonical data-only validation, also used before the graph saves a completion candidate.
 * It reads/writes no journal and cannot acquire publication or reference authority. */
export function validateJobSourcePage(response: unknown, context: JobSourceContext, prepared: PreparedJobSourcePage): Batch {
  // Invalid trusted policy/context remains an integrity error, outside the content-error boundary.
  projectJobQueue({
    projectId: context.job.projectId,
    events: [],
    ruleVersion: context.job.ruleVersion,
    rules: context.job.rules,
    manual: [],
  });
  try {
    return normalizePage(response, context, prepared);
  } catch (error) {
    if (error instanceof TypeError || (error instanceof BackgroundPageError && error.code !== 'PAGE_RECEIPT_MISSING'))
      throw new JobSourceResponseError(error.message);
    throw error;
  }
}

/** One-page handler called only by the existing Core owner. It does not schedule, launch
 * an agent, resolve an adapter, authorize an effect, or own a second vacancy store. */
export class JobSearchSourcesService implements JobVacancyReadPort {
  private readonly prepared = new WeakMap<PreparedJobSourcePage, JobSourceContext>();
  private readonly reads = new Map<string, Promise<JobReceipt>>();

  constructor(
    private readonly writer: Pick<SitePageWriter, 'openJobPass' | 'commitJobPage'>,
    private readonly reader: JobVacancyReadPort,
    private readonly ports: JobSourcePorts,
  ) {}

  listVacancies(projectId: string): Promise<JobAnalysisVacancy[]> {
    return this.reader.listVacancies(projectId);
  }
  getVacancy(projectId: string, reference: JobVacancyRef): Promise<JobAnalysisVacancy> {
    return this.reader.getVacancy(projectId, reference);
  }

  preparePage(input: JobSourceContext, issuedPageNo?: number): PreparedJobSourcePage {
    // Freeze a private copy: neither caller nor provider may mutate scope/filters across await.
    const context = freeze(structuredClone(input));
    validateFilters(context);
    this.ports.assertReadable(context);
    const opened = this.writer.openJobPass(context.claim, context.stageId, context.executionId, context.job);
    const position = this.ports.position(context, opened.passId, opened.cursor, issuedPageNo);
    if (
      !Number.isSafeInteger(position.pageNo) ||
      position.pageNo < 1 ||
      (issuedPageNo === undefined ? position.previous !== opened.cursor : position.pageNo !== issuedPageNo) ||
      (position.previous !== null &&
        (typeof position.previous !== 'string' || Buffer.byteLength(position.previous, 'utf8') > MAX_WIRE_CURSOR_BYTES))
    )
      throw new Error('Source position must be the authoritative journal checkpoint');
    const prepared = Object.freeze({ passId: opened.passId, ...position });
    this.prepared.set(prepared, context);
    return prepared;
  }

  async collectPage(prepared: PreparedJobSourcePage): Promise<JobReceipt> {
    const context = this.context(prepared);
    this.assertNextRead(context, prepared);
    const key = JSON.stringify([context.claim.runId, context.claim.generation, context.executionId, prepared.passId, prepared.pageNo]);
    const active = this.reads.get(key);
    if (active) return active;
    // Register the in-flight read before entering provider code, including synchronous re-entry.
    const work = Promise.resolve().then(async () => {
      this.assertNextRead(context, prepared);
      const response = await this.ports.readPage(context, { filters: context.filters, cursor: prepared.previous });
      return this.commitPage(prepared, response);
    });
    this.reads.set(key, work);
    try {
      return await work;
    } finally {
      if (this.reads.get(key) === work) this.reads.delete(key);
    }
  }

  /** Private Core replay seam: reuse the exact prepared issued page and retained response.
   * Persistent issued-command recovery belongs to 02/05; this token is not an IPC DTO. */
  commitPage(prepared: PreparedJobSourcePage, response: unknown): JobReceipt {
    const context = this.context(prepared);
    this.ports.assertReadable(context);
    // Seal the content checked by the owner so the exact digest reaches the writer unchanged.
    const batch = this.validateResponse(context, prepared, response);
    const state = this.ports.readState(context, prepared);
    if (state === 'next') this.ports.assertCompletedPage(context, prepared, jobSourcePageDigest(batch));
    else if (state !== 'committed') throw new Error('Job page publication authority is unavailable');
    this.ports.assertReadable(context);
    return this.writer.commitJobPage(context.claim, context.executionId, prepared.pageNo, prepared.passId, prepared.previous, batch);
  }

  /** Content validation only. A supplied tuple here cannot acquire a prepared handle or publication authority. */
  validateResponse(context: JobSourceContext, prepared: PreparedJobSourcePage, response: unknown): Batch {
    const batch = freeze(structuredClone(validateJobSourcePage(response, context, prepared)));
    for (const item of batch.items) {
      for (const proof of (item.fields.confirmed as Event['record']['value']['confirmed'] | undefined) ?? []) {
        const source = freeze({
          scope: { projectId: context.job.projectId, ...context.job.scope },
          kind: item.kind as Event['record']['value']['kind'],
          id: item.id,
          revision: item.revision,
        });
        if (!this.ports.verifyReference(context, source, proof))
          throw new JobSourceResponseError('Source reference lacks permitted-source evidence for this exact record');
      }
    }
    return batch;
  }

  private context(prepared: PreparedJobSourcePage): JobSourceContext {
    const context = this.prepared.get(prepared);
    if (!context) throw new Error('Source page handle was not prepared by this Core owner');
    return context;
  }

  private assertNextRead(context: JobSourceContext, prepared: PreparedJobSourcePage): void {
    this.ports.assertReadable(context);
    if (this.ports.readState(context, prepared) !== 'next')
      throw new Error('Job page is already committed; use exact commit-only replay without source collection');
    // Reuse the journal's complete snapshot/stage/rules/lineage validation as well as
    // its pre-read state projection. This only reopens the existing execution's pass.
    const opened = this.writer.openJobPass(context.claim, context.stageId, context.executionId, context.job);
    if (opened.passId !== prepared.passId || opened.cursor !== prepared.previous) throw new Error('Source page changed after preparation');
    this.ports.assertIssuedPage(context, prepared);
  }
}
