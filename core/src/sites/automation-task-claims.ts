import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  SiteTaskClaim,
  SiteTaskIdentity,
  SiteTaskRef,
  SiteTaskHistoryEntry,
  SiteTaskTerminalPorts,
  SiteTaskTerminalRefresh,
  SiteTerminalObservation,
} from '../model/site-automation-tasks.js';
import { parseUniqueJson } from '../adapters/manifest.js';
import { assertSiteTaskSchema, ensureSiteTaskSchema } from './automation-task-schema.js';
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

type ClaimRow = {
  project: string;
  automation: string;
  brief_revision: number;
  request_key: string;
  run_id: string;
  payload: string;
  terminal: string | null;
};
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
function parseTerminal(value: unknown, claim: SiteTaskClaim): SiteTerminalObservation {
  const raw = siteTaskObject(value, ['state', 'assignedRunId', 'identity', 'inputHash', 'runRecordHash', 'outcome']);
  const assigned = identity(raw.identity);
  if (
    raw.state !== 'terminal' ||
    raw.assignedRunId !== claim.assignedRunId ||
    raw.inputHash !== claim.inputHash ||
    JSON.stringify(assigned) !== JSON.stringify(claim.identity)
  )
    return fail('INVALID');
  const outcome = raw.outcome as Record<string, unknown> | null;
  let owned: SiteTerminalObservation['outcome'];
  if (outcome?.kind === 'verified-package') {
    const packageValue = siteTaskObject(outcome, ['kind', 'gitSha', 'directory', 'bundleHash', 'evidenceHash']);
    if (
      typeof packageValue.gitSha !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(packageValue.gitSha) ||
      packageValue.directory !== compileSiteTask(claim.input).directory
    )
      return fail('INVALID');
    owned = Object.freeze({
      kind: 'verified-package',
      gitSha: packageValue.gitSha,
      directory: packageValue.directory as string,
      bundleHash: siteTaskHash(packageValue.bundleHash),
      evidenceHash: siteTaskHash(packageValue.evidenceHash),
    });
  } else {
    const ended = siteTaskObject(outcome, ['kind', 'reason']);
    if (ended.kind !== 'ended-without-package' || !['failed', 'cancelled', 'no-qualified-package'].includes(ended.reason as string))
      return fail('INVALID');
    owned = Object.freeze({ kind: 'ended-without-package', reason: ended.reason as 'failed' | 'cancelled' | 'no-qualified-package' });
  }
  return Object.freeze({
    state: 'terminal',
    assignedRunId: claim.assignedRunId,
    identity: assigned,
    inputHash: claim.inputHash,
    runRecordHash: siteTaskHash(raw.runRecordHash),
    outcome: owned,
  });
}
function readRecord(row: ClaimRow): SiteTaskHistoryEntry {
  const claim = readClaim(row);
  try {
    return Object.freeze({ claim, terminal: row.terminal === null ? null : parseTerminal(parseUniqueJson(row.terminal), claim) });
  } catch {
    return fail('CORRUPT');
  }
}
/** Validate every retained release on the caller's locked handle, then check its exact active hold. */
export function assertSiteTaskEditAllowed(db: DatabaseSync, projectId: string, automationId: string): void {
  let active = false;
  try {
    assertSiteTaskSchema(db);
    const rows = db.prepare('SELECT * FROM site_task_claims WHERE project=? AND automation=?').all(projectId, automationId) as ClaimRow[];
    for (const row of rows) if (readRecord(row).terminal === null) active = true;
  } catch {
    fail('CORRUPT');
  }
  if (active) fail('HELD');
}
function ownedRef(value: unknown): SiteTaskRef {
  const ref = siteTaskObject(value, ['automationId', 'briefRevision', 'requestKey']);
  return Object.freeze({
    automationId: siteTaskId(ref.automationId),
    briefRevision: siteTaskRevision(ref.briefRevision),
    requestKey: siteTaskId(ref.requestKey),
  });
}

/** Durable assignment/history. Only a current authoritative host observation can release a hold. */
export class SiteTaskClaims {
  private readonly db: DatabaseSync;
  constructor(
    dataDir: string,
    private readonly ports: { assertProject(projectId: string): void; terminal?: SiteTaskTerminalPorts },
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
      ensureSiteTaskSchema(this.db);
    } catch {
      this.db.close();
      fail('CORRUPT');
    }
  }
  private assertProject(projectId: string, assertCurrent?: () => void): void {
    try {
      const result: unknown = this.ports.assertProject(projectId);
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => undefined);
        fail('ACCESS');
      }
      const current: unknown = assertCurrent?.();
      if (current !== undefined) {
        void Promise.resolve(current).catch(() => undefined);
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
    assertCurrent?: () => void,
  ): Readonly<{ claim: SiteTaskClaim; dispatch: boolean }> {
    const projectId = siteTaskId(project),
      automationId = siteTaskId(automation);
    siteTaskRevision(expectedBriefRevision);
    const authorityHash = siteTaskHash(authority);
    this.assertProject(projectId, assertCurrent);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT * FROM site_task_claims WHERE project=? AND automation=? AND brief_revision=?')
        .get(projectId, automationId, expectedBriefRevision) as ClaimRow | undefined;
      let claim: SiteTaskClaim;
      if (existing) {
        claim = readRecord(existing).claim;
        if (claim.identity.authorityHash !== authorityHash) fail('ACCESS');
      } else {
        const plan = this.latest(projectId, automationId);
        if (plan.input.briefRevision !== expectedBriefRevision) fail('STALE');
        const history = (
          this.db.prepare('SELECT * FROM site_task_claims WHERE project=? AND automation=?').all(projectId, automationId) as ClaimRow[]
        ).map(readRecord);
        if (history.some((record) => record.terminal === null)) fail('HELD');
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
        this.assertProject(projectId, assertCurrent);
        this.db
          .prepare('INSERT INTO site_task_claims(project,automation,brief_revision,request_key,run_id,payload) VALUES(?,?,?,?,?,?)')
          .run(projectId, automationId, expectedBriefRevision, requestKey, assignedRunId, JSON.stringify(claim));
      }
      this.assertProject(projectId, assertCurrent);
      this.db.exec('COMMIT');
      this.assertProject(projectId, assertCurrent);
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
    const ref = ownedRef(value);
    this.assertProject(projectId);
    const claim = this.exact(projectId, ref)?.claim ?? null;
    this.assertProject(projectId);
    return claim;
  }
  private exact(projectId: string, ref: SiteTaskRef): SiteTaskHistoryEntry | null {
    const row = this.db
      .prepare('SELECT * FROM site_task_claims WHERE project=? AND automation=? AND request_key=?')
      .get(projectId, ref.automationId, ref.requestKey) as ClaimRow | undefined;
    if (!row) {
      if (this.db.prepare('SELECT 1 FROM site_task_claims WHERE project=? AND automation=? LIMIT 1').get(projectId, ref.automationId))
        fail('STALE');
      return null;
    }
    if (row.brief_revision !== ref.briefRevision) fail('STALE');
    return readRecord(row);
  }
  history(project: string, automation: string): readonly SiteTaskHistoryEntry[] {
    const projectId = siteTaskId(project),
      automationId = siteTaskId(automation);
    this.assertProject(projectId);
    const rows = this.db
      .prepare('SELECT * FROM site_task_claims WHERE project=? AND automation=? ORDER BY brief_revision,request_key')
      .all(projectId, automationId) as ClaimRow[];
    const result = Object.freeze(rows.map(readRecord));
    this.assertProject(projectId);
    return result;
  }
  async refreshTerminal(project: string, value: SiteTaskRef, currentTerminal?: SiteTaskTerminalPorts): Promise<SiteTaskTerminalRefresh> {
    const projectId = siteTaskId(project),
      ref = ownedRef(value);
    this.assertProject(projectId);
    const initial = this.exact(projectId, ref) ?? fail('STALE');
    this.assertProject(projectId);
    if (initial.terminal) return Object.freeze({ state: 'terminal', claim: initial.claim, observation: initial.terminal });
    const terminal = currentTerminal ?? this.ports.terminal;
    if (!terminal) return Object.freeze({ state: 'unavailable', claim: initial.claim });
    let inspected: unknown;
    try {
      inspected = await terminal.inspectTerminal(initial.claim);
    } catch {
      inspected = { state: 'unknown' };
    }
    this.assertProject(projectId);
    let observation: SiteTerminalObservation;
    try {
      observation = parseTerminal(inspected, initial.claim);
    } catch {
      let state: 'running' | 'unknown' | 'unavailable' = 'unknown';
      try {
        const held = siteTaskObject(inspected, ['state']);
        if (held.state === 'running' || held.state === 'unavailable') state = held.state;
      } catch {
        /* Invalid host data is an unknown outcome, never a release. */
      }
      this.assertProject(projectId);
      const current = this.exact(projectId, ref) ?? fail('STALE');
      this.assertProject(projectId);
      if (current.terminal) return Object.freeze({ state: 'terminal', claim: current.claim, observation: current.terminal });
      if (JSON.stringify(current.claim) !== JSON.stringify(initial.claim)) fail('STALE');
      return Object.freeze({ state, claim: current.claim });
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.exact(projectId, ref) ?? fail('STALE');
      if (current.terminal) {
        this.db.exec('COMMIT');
        this.assertProject(projectId);
        return Object.freeze({ state: 'terminal', claim: current.claim, observation: current.terminal });
      }
      if (JSON.stringify(current.claim) !== JSON.stringify(initial.claim)) fail('STALE');
      this.assertProject(projectId);
      try {
        const result: unknown = terminal.assertTerminalCurrent(current.claim, observation);
        if (result !== undefined) {
          void Promise.resolve(result).catch(() => undefined);
          fail('ACCESS');
        }
      } catch {
        fail('ACCESS');
      }
      const changed = this.db
        .prepare('UPDATE site_task_claims SET terminal=? WHERE project=? AND automation=? AND request_key=? AND terminal IS NULL')
        .run(JSON.stringify(observation), projectId, ref.automationId, ref.requestKey);
      if (Number(changed.changes) !== 1) fail('STALE');
      this.assertProject(projectId);
      this.db.exec('COMMIT');
      this.assertProject(projectId);
      return Object.freeze({ state: 'terminal', claim: current.claim, observation });
    } catch (error) {
      try {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
      } catch {
        /* Preserve bounded failure. */
      }
      if (error instanceof SiteTaskError) throw error;
      return fail('CORRUPT');
    }
  }
  assertAssigned(project: string, run: string, value: SiteTaskIdentity, currentAuthority: string): void {
    const projectId = siteTaskId(project),
      runId = siteTaskId(run),
      assigned = identity(value),
      authorityHash = siteTaskHash(currentAuthority);
    this.assertProject(projectId);
    if (assigned.projectId !== projectId || assigned.authorityHash !== authorityHash) fail('ACCESS');
    const row = this.db
      .prepare('SELECT * FROM site_task_claims WHERE project=? AND automation=? AND request_key=?')
      .get(projectId, assigned.automationId, assigned.requestKey) as ClaimRow | undefined;
    if (!row) fail('STALE');
    const record = readRecord(row!);
    if (record.terminal) fail('STALE');
    const claim = record.claim;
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
