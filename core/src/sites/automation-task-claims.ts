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
import type { SiteDriftPorts, SiteDriftObservation } from '../model/site-automation-repair.js';
import { parseSiteDriftObservation, siteRepairBaseHash, siteRepairBindingHash } from './automation-repair-values.js';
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

export type ClaimRow = {
  project: string;
  automation: string;
  brief_revision: number;
  request_key: string;
  run_id: string;
  payload: string;
  terminal: string | null;
  purpose: string;
  incident_id: string | null;
  cycle: number | null;
  base_hash: string | null;
};
function identity(value: unknown): SiteTaskIdentity {
  const isRepair = value && typeof value === 'object' && (value as { purpose?: unknown }).purpose === 'repair';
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
    ...(isRepair ? ['incidentId', 'cycle', 'basePinHash'] : []),
  ]);
  if (row.version !== 2 || row.kind !== 'site-automation' || (row.purpose !== 'create' && row.purpose !== 'repair')) return fail('INVALID');
  return Object.freeze({
    version: 2,
    kind: 'site-automation',
    projectId: siteTaskId(row.projectId),
    automationId: siteTaskId(row.automationId),
    briefRevision: siteTaskRevision(row.briefRevision),
    purpose: row.purpose,
    requestKey: siteTaskId(row.requestKey),
    requestHash: siteTaskHash(row.requestHash),
    authorityHash: siteTaskHash(row.authorityHash),
    ...(isRepair
      ? { incidentId: siteTaskId(row.incidentId), cycle: siteTaskRevision(row.cycle), basePinHash: siteTaskHash(row.basePinHash) }
      : {}),
  } as SiteTaskIdentity);
}
type RepairAssignment = Readonly<{ incidentId: string; cycle: number; basePinHash: string }>;
const requestHash = (inputHash: string, requestKey: string, repair?: RepairAssignment): string =>
  repair
    ? hashSiteTaskValue({
        inputHash,
        purpose: 'repair',
        requestKey,
        incidentId: repair.incidentId,
        cycle: repair.cycle,
        basePinHash: repair.basePinHash,
      })
    : hashSiteTaskValue({ inputHash, purpose: 'create', requestKey });
function retainedInput(value: unknown) {
  const input = parseSiteTaskInput(value);
  return { input, inputHash: hashSiteTaskValue(input) };
}
export function readSiteTaskInput(db: DatabaseSync, projectId: string, automationId: string, revision?: number) {
  const row =
    revision === undefined
      ? db
          .prepare('SELECT revision,payload FROM site_briefs WHERE project=? AND id=? ORDER BY revision DESC LIMIT 1')
          .get(projectId, automationId)
      : db
          .prepare('SELECT revision,payload FROM site_briefs WHERE project=? AND id=? AND revision=?')
          .get(projectId, automationId, revision);
  if (!row) return fail('STALE');
  try {
    if (typeof row.payload !== 'string') return fail('CORRUPT');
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
      assigned.requestHash !== requestHash(plan.inputHash, assigned.requestKey, assigned.purpose === 'repair' ? assigned : undefined) ||
      row.purpose !== assigned.purpose ||
      (assigned.purpose === 'create'
        ? row.incident_id !== null || row.cycle !== null || row.base_hash !== null
        : row.incident_id !== assigned.incidentId || row.cycle !== assigned.cycle || row.base_hash !== assigned.basePinHash)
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
export function readSiteTaskRecord(row: ClaimRow): SiteTaskHistoryEntry {
  const claim = readClaim(row);
  try {
    return Object.freeze({ claim, terminal: row.terminal === null ? null : parseTerminal(parseUniqueJson(row.terminal), claim) });
  } catch {
    return fail('CORRUPT');
  }
}
const readRecord = readSiteTaskRecord;
/** Validate every retained release on the caller's locked handle, then check its exact active hold. */
export function assertSiteTaskEditAllowed(db: DatabaseSync, projectId: string, automationId: string): void {
  let active = false;
  try {
    assertSiteTaskSchema(db);
    const rows = db.prepare('SELECT * FROM site_task_claims WHERE project=? AND automation=?').all(projectId, automationId) as ClaimRow[];
    for (const row of rows) if (readSiteTaskRecord(row).terminal === null) active = true;
  } catch {
    fail('CORRUPT');
  }
  if (active) fail('HELD');
}
/** Private same-handle primitive; the caller owns the transaction and its current authority guards. */
export function insertSiteTaskClaim(db: DatabaseSync, value: unknown, authority: string, repair?: RepairAssignment): SiteTaskClaim {
  if (!db.isTransaction) fail('INVALID');
  const plan = compileSiteTask(value),
    requestKey = randomUUID(),
    assignedRunId = randomUUID();
  const assigned = identity({
    version: 2,
    kind: 'site-automation',
    projectId: plan.input.projectId,
    automationId: plan.input.automationId,
    briefRevision: plan.input.briefRevision,
    purpose: repair ? 'repair' : 'create',
    requestKey,
    requestHash: requestHash(plan.inputHash, requestKey, repair),
    authorityHash: siteTaskHash(authority),
    ...(repair ?? {}),
  });
  const claim: SiteTaskClaim = Object.freeze({
    version: 1,
    input: plan.input,
    inputHash: plan.inputHash,
    assignedRunId,
    identity: assigned,
  });
  db.prepare(
    'INSERT INTO site_task_claims(project,automation,brief_revision,request_key,run_id,payload,purpose,incident_id,cycle,base_hash) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run(
    plan.input.projectId,
    plan.input.automationId,
    plan.input.briefRevision,
    requestKey,
    assignedRunId,
    JSON.stringify(claim),
    assigned.purpose,
    assigned.purpose === 'repair' ? assigned.incidentId : null,
    assigned.purpose === 'repair' ? assigned.cycle : null,
    assigned.purpose === 'repair' ? assigned.basePinHash : null,
  );
  return claim;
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
    private readonly ports: {
      assertProject(projectId: string): void;
      terminal?: SiteTaskTerminalPorts;
      repair?: Pick<SiteDriftPorts, 'assertDriftCurrent'>;
    },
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
    return readSiteTaskInput(this.db, projectId, automationId);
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
        .prepare("SELECT * FROM site_task_claims WHERE project=? AND automation=? AND brief_revision=? AND purpose='create'")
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
        // All incidents in the first repair slice are unresolved, including coding-terminal cycles.
        if (this.db.prepare('SELECT 1 FROM site_repair_incidents WHERE project=? AND automation=? LIMIT 1').get(projectId, automationId))
          fail('HELD');
        this.assertProject(projectId, assertCurrent);
        claim = insertSiteTaskClaim(this.db, plan.input, authorityHash);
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
  private repairObservation(
    projectId: string,
    assigned: Extract<SiteTaskIdentity, { purpose: 'repair' }>,
    expected: SiteTaskClaim,
  ): SiteDriftObservation {
    // One statement observes the exact active claim and its cycle/evidence at the same SQLite snapshot.
    const row = this.db
      .prepare(
        `SELECT c.*,i.automation AS repair_automation,i.state AS repair_state,i.base_hash AS repair_base,
      i.connection AS repair_connection,i.operation AS repair_operation,i.payload AS repair_initial,
      y.event_key AS repair_event,e.payload AS repair_observation
      FROM site_task_claims c
      JOIN site_repair_cycles y ON y.project=c.project AND y.incident_id=c.incident_id AND y.cycle=c.cycle AND y.request_key=c.request_key
      JOIN site_repair_incidents i ON i.project=c.project AND i.id=c.incident_id
      JOIN site_repair_events e ON e.project=c.project AND e.incident_id=c.incident_id AND e.event_key=y.event_key
      WHERE c.project=? AND c.automation=? AND c.request_key=?`,
      )
      .get(projectId, assigned.automationId, assigned.requestKey);
    if (!row) return fail('STALE');
    const fresh = readRecord(row as unknown as ClaimRow);
    if (
      fresh.terminal ||
      JSON.stringify(fresh.claim) !== JSON.stringify(expected) ||
      row.repair_automation !== assigned.automationId ||
      row.repair_state !== 'open' ||
      row.repair_base !== assigned.basePinHash
    )
      return fail('STALE');
    if (typeof row.repair_observation !== 'string' || typeof row.repair_initial !== 'string') return fail('CORRUPT');
    const observation = parseSiteDriftObservation(parseUniqueJson(row.repair_observation));
    const initial = parseSiteDriftObservation(parseUniqueJson(row.repair_initial));
    if (
      observation.projectId !== projectId ||
      observation.automationId !== assigned.automationId ||
      observation.briefRevision !== assigned.briefRevision ||
      observation.authorityHash !== assigned.authorityHash ||
      siteRepairBaseHash(observation) !== assigned.basePinHash ||
      observation.connectionId !== row.repair_connection ||
      observation.operationId !== row.repair_operation ||
      hashSiteTaskValue(observation) !== row.repair_event ||
      siteRepairBindingHash(initial) !== siteRepairBindingHash(observation)
    )
      return fail('CORRUPT');
    return observation;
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
    const latest =
      assigned.purpose === 'create'
        ? this.latest(projectId, assigned.automationId)
        : readSiteTaskInput(this.db, projectId, assigned.automationId, assigned.briefRevision);
    if (latest.inputHash !== claim.inputHash) fail('STALE');
    compileSiteTask(claim.input);
    if (assigned.purpose === 'repair') {
      const observation = this.repairObservation(projectId, assigned, claim);
      try {
        if (!this.ports.repair) fail('ACCESS');
        const result: unknown = this.ports.repair!.assertDriftCurrent(observation);
        if (result !== undefined) {
          void Promise.resolve(result).catch(() => undefined);
          fail('ACCESS');
        }
      } catch {
        fail('ACCESS');
      }
      this.assertProject(projectId);
      if (JSON.stringify(this.repairObservation(projectId, assigned, claim)) !== JSON.stringify(observation)) fail('STALE');
      return;
    }
    this.assertProject(projectId);
  }
  close(): void {
    this.db.close();
  }
}
