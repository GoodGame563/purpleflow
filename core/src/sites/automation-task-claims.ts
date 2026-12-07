import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { SiteTaskClaim, SiteTaskIdentity, SiteTaskRef } from '../model/site-automation-tasks.js';
import { parseUniqueJson } from '../adapters/manifest.js';
import {
  compileSiteTask,
  parseSiteTaskInput,
  SiteTaskError,
  hashSiteTaskValue,
  siteTaskFail as fail,
  siteTaskHash,
  siteTaskId,
  siteTaskObject,
  siteTaskRevision,
} from './automation-task-plan.js';

type ClaimRow = { project: string; automation: string; brief_revision: number; request_key: string; run_id: string; payload: string };
function identity(value: unknown): SiteTaskIdentity {
  const row = siteTaskObject(value, [
    'version',
    'kind',
    'projectId',
    'automationId',
    'briefRevision',
    'purpose',
    'requestKey',
    'requestHash',
    'authorityHash',
  ]);
  if (row.version !== 2 || row.kind !== 'site-automation' || row.purpose !== 'create') return fail('INVALID');
  return Object.freeze({
    version: 2,
    kind: 'site-automation',
    projectId: siteTaskId(row.projectId),
    automationId: siteTaskId(row.automationId),
    briefRevision: siteTaskRevision(row.briefRevision),
    purpose: 'create',
    requestKey: siteTaskId(row.requestKey),
    requestHash: siteTaskHash(row.requestHash),
    authorityHash: siteTaskHash(row.authorityHash),
  });
}
const requestHash = (inputHash: string, requestKey: string): string => hashSiteTaskValue({ inputHash, purpose: 'create', requestKey });
function retainedInput(value: unknown) {
  const input = parseSiteTaskInput(value);
  return { input, inputHash: hashSiteTaskValue(input) };
}
function readClaim(row: ClaimRow): SiteTaskClaim {
  try {
    const raw = siteTaskObject(parseUniqueJson(row.payload), ['version', 'input', 'inputHash', 'assignedRunId', 'identity']);
    const plan = retainedInput(raw.input);
    const assigned = identity(raw.identity);
    if (
      raw.version !== 1 ||
      raw.inputHash !== plan.inputHash ||
      raw.assignedRunId !== row.run_id ||
      plan.input.projectId !== row.project ||
      plan.input.automationId !== row.automation ||
      plan.input.briefRevision !== row.brief_revision ||
      assigned.projectId !== row.project ||
      assigned.automationId !== row.automation ||
      assigned.briefRevision !== row.brief_revision ||
      assigned.requestKey !== row.request_key ||
      assigned.requestHash !== requestHash(plan.inputHash, assigned.requestKey)
    )
      return fail('CORRUPT');
    return Object.freeze({
      version: 1,
      input: plan.input,
      inputHash: plan.inputHash,
      assignedRunId: siteTaskId(raw.assignedRunId),
      identity: assigned,
    });
  } catch {
    return fail('CORRUPT');
  }
}

/** Durable one-shot assignment only. Engine execution and terminal evidence belong to the existing host.
 * This first slice intentionally retains unresolved claims; no client or missing RunFile can release one. */
export class SiteTaskClaims {
  private readonly db: DatabaseSync;
  constructor(
    dataDir: string,
    private readonly ports: { assertProject(projectId: string): void },
  ) {
    const filename = path.join(dataDir, 'site-automations.sqlite');
    if (!fs.existsSync(filename)) throw new SiteTaskError('CORRUPT');
    try {
      this.db = new DatabaseSync(filename);
    } catch {
      throw new SiteTaskError('CORRUPT');
    }
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
      if (Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version) !== 1) fail('CORRUPT');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const tables = this.db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((row) => row.name);
        if (!tables.includes('site_briefs')) fail('CORRUPT');
        if (tables.includes('site_task_schema') !== tables.includes('site_task_claims')) fail('CORRUPT');
        if (!tables.includes('site_task_schema'))
          this.db.exec(`
          CREATE TABLE site_task_schema(version INTEGER NOT NULL PRIMARY KEY);
          INSERT INTO site_task_schema(version) VALUES(1);
          CREATE TABLE site_task_claims(
            project TEXT NOT NULL,automation TEXT NOT NULL,brief_revision INTEGER NOT NULL,
            request_key TEXT NOT NULL,run_id TEXT NOT NULL UNIQUE,payload TEXT NOT NULL,
            PRIMARY KEY(project,automation),UNIQUE(project,request_key));`);
        const versions = this.db.prepare('SELECT version FROM site_task_schema').all();
        if (versions.length !== 1 || versions[0].version !== 1) fail('CORRUPT');
        const columns = this.db.prepare('PRAGMA table_info(site_task_claims)').all();
        const expected = [
          ['project', 'TEXT', 1],
          ['automation', 'TEXT', 2],
          ['brief_revision', 'INTEGER', 0],
          ['request_key', 'TEXT', 0],
          ['run_id', 'TEXT', 0],
          ['payload', 'TEXT', 0],
        ];
        if (
          columns.length !== expected.length ||
          columns.some((column, index) => {
            const [name, type, pk] = expected[index];
            return (
              column.name !== name ||
              String(column.type).toUpperCase() !== type ||
              column.notnull !== 1 ||
              column.pk !== pk ||
              column.dflt_value !== null
            );
          })
        )
          fail('CORRUPT');
        const unique = this.db
          .prepare('PRAGMA index_list(site_task_claims)')
          .all()
          .filter((index) => index.unique === 1 && index.partial === 0)
          .map((index) =>
            this.db
              .prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
              .all(index.name)
              .map((column) => column.name),
          );
        for (const required of [['project', 'automation'], ['run_id'], ['project', 'request_key']])
          if (!unique.some((columns) => JSON.stringify(columns) === JSON.stringify(required))) fail('CORRUPT');
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    } catch {
      this.db.close();
      fail('CORRUPT');
    }
  }
  private assertProject(projectId: string): void {
    try {
      const result: unknown = this.ports.assertProject(projectId);
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => undefined);
        fail('ACCESS');
      }
    } catch {
      fail('ACCESS');
    }
  }
  private latest(projectId: string, automationId: string) {
    const row = this.db
      .prepare('SELECT revision,payload FROM site_briefs WHERE project=? AND id=? ORDER BY revision DESC LIMIT 1')
      .get(projectId, automationId) as { revision: number; payload: string } | undefined;
    if (!row) return fail('STALE');
    try {
      const brief = siteTaskObject(parseUniqueJson(row.payload), [
        'id',
        'projectId',
        'revision',
        'url',
        'goal',
        'operations',
        'createdAt',
        'task',
        'package',
        'connectionId',
        'incidentId',
      ]);
      if (brief.id !== automationId || brief.projectId !== projectId || brief.revision !== row.revision) return fail('CORRUPT');
      return retainedInput({
        version: 1,
        projectId,
        automationId,
        briefRevision: row.revision,
        url: brief.url,
        goal: brief.goal,
        operations: brief.operations,
      });
    } catch {
      return fail('CORRUPT');
    }
  }
  reserve(
    project: string,
    automation: string,
    expectedBriefRevision: number,
    authority: string,
  ): Readonly<{ claim: SiteTaskClaim; dispatch: boolean }> {
    const projectId = siteTaskId(project),
      automationId = siteTaskId(automation);
    siteTaskRevision(expectedBriefRevision);
    const authorityHash = siteTaskHash(authority);
    this.assertProject(projectId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const plan = this.latest(projectId, automationId);
      if (plan.input.briefRevision !== expectedBriefRevision) fail('STALE');
      const existing = this.db.prepare('SELECT * FROM site_task_claims WHERE project=? AND automation=?').get(projectId, automationId) as
        ClaimRow | undefined;
      let claim: SiteTaskClaim;
      if (existing) {
        claim = readClaim(existing);
        if (claim.inputHash !== plan.inputHash) fail('HELD');
        if (claim.identity.authorityHash !== authorityHash) fail('ACCESS');
      } else {
        // Check the exact package mapping before assigning any request/run ID.
        compileSiteTask(plan.input);
        const requestKey = randomUUID(),
          assignedRunId = randomUUID();
        const assigned = identity({
          version: 2,
          kind: 'site-automation',
          projectId,
          automationId,
          briefRevision: expectedBriefRevision,
          purpose: 'create',
          requestKey,
          requestHash: requestHash(plan.inputHash, requestKey),
          authorityHash,
        });
        claim = Object.freeze({ version: 1, input: plan.input, inputHash: plan.inputHash, assignedRunId, identity: assigned });
        this.assertProject(projectId);
        this.db
          .prepare('INSERT INTO site_task_claims(project,automation,brief_revision,request_key,run_id,payload) VALUES(?,?,?,?,?,?)')
          .run(projectId, automationId, expectedBriefRevision, requestKey, assignedRunId, JSON.stringify(claim));
      }
      this.assertProject(projectId);
      this.db.exec('COMMIT');
      this.assertProject(projectId);
      return Object.freeze({ claim, dispatch: !existing });
    } catch (error) {
      try {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
      } catch {
        /* Preserve a bounded failure if SQLite is no longer usable. */
      }
      if (error instanceof SiteTaskError) throw error;
      return fail('CORRUPT');
    }
  }
  read(project: string, value: SiteTaskRef): SiteTaskClaim | null {
    const projectId = siteTaskId(project);
    const ref = siteTaskObject(value, ['automationId', 'briefRevision', 'requestKey']);
    const automationId = siteTaskId(ref.automationId),
      revision = siteTaskRevision(ref.briefRevision),
      requestKey = siteTaskId(ref.requestKey);
    this.assertProject(projectId);
    const row = this.db.prepare('SELECT * FROM site_task_claims WHERE project=? AND automation=?').get(projectId, automationId) as
      ClaimRow | undefined;
    const claim = row ? readClaim(row) : null;
    if (claim && (claim.input.briefRevision !== revision || claim.identity.requestKey !== requestKey)) fail('STALE');
    this.assertProject(projectId);
    return claim;
  }
  assertAssigned(project: string, run: string, value: SiteTaskIdentity, currentAuthority: string): void {
    const projectId = siteTaskId(project),
      runId = siteTaskId(run),
      assigned = identity(value),
      authorityHash = siteTaskHash(currentAuthority);
    this.assertProject(projectId);
    if (assigned.projectId !== projectId || assigned.authorityHash !== authorityHash) fail('ACCESS');
    const row = this.db.prepare('SELECT * FROM site_task_claims WHERE project=? AND automation=?').get(projectId, assigned.automationId) as
      ClaimRow | undefined;
    if (!row) fail('STALE');
    const claim = readClaim(row!);
    if (claim.assignedRunId !== runId || JSON.stringify(claim.identity) !== JSON.stringify(assigned)) fail('STALE');
    const latest = this.latest(projectId, assigned.automationId);
    if (latest.inputHash !== claim.inputHash) fail('STALE');
    compileSiteTask(claim.input);
    this.assertProject(projectId);
  }
  close(): void {
    this.db.close();
  }
}
