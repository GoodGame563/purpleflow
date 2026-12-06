import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { NeedsParticipation, ParticipationLink, ParticipationRequestRef, ParticipationStore } from '../model/background.js';
import { parseSiteScript } from './script.js';

export type SiteCheckpointRef = Readonly<{ automationId: string; checkpointId: string; expectedRevision: number }>;
/** Private runtime input, never a renderer claim about session, rights, or page state. */
export interface SiteHaltPins {
  briefRevision: number;
  sourceId: string;
  sourceRevision: string;
  connectionId: string;
  connectionRevision: string;
  connectionEpoch: number;
  packageDigest: string;
  origin: string;
  providerId: string;
  accountRef: string;
  authBindingGeneration: number;
  scriptSource: string;
  scriptDigest: string;
  step: number;
  issuedOperationKey: string | null;
  link: ParticipationLink;
  scheduleId: string | null;
  policyHash: string | null;
}
export interface SiteHaltCheckpoint {
  projectId: string;
  ref: SiteCheckpointRef;
  sourceSeq: number;
  bindingDigest: string;
  pins: SiteHaltPins;
  issuedOperationKeys: string[];
  reason: 'login' | 'otp' | 'captcha';
}
type OpenResult = 'opened' | 'unavailable' | 'unknown';
type CheckResult = 'waiting' | 'unavailable' | 'unknown';
/** These optional reference-only callbacks confer no resume/execute authority. */
export interface SiteManualHost {
  openManual(projectId: string, ref: SiteCheckpointRef): Promise<OpenResult>;
  recheckManual(projectId: string, ref: SiteCheckpointRef): Promise<CheckResult>;
}
export class SiteHandoffError extends Error {
  constructor(readonly code: 'INVALID' | 'ACCESS' | 'STALE' | 'CORRUPT' | 'UNAVAILABLE' | 'MANUAL_WAITING') {
    super(code);
    this.name = 'SiteHandoffError';
  }
}
const fail = (code: SiteHandoffError['code']): never => {
  throw new SiteHandoffError(code);
};
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,511}$/.test(value)) return fail('INVALID');
  return value;
}
function integer(value: unknown, min = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < min) return fail('INVALID');
  return value as number;
}
function hash(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) return fail('INVALID');
  return value;
}
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('INVALID');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key))) return fail('INVALID');
  return row;
}
function parsePins(input: unknown): { pins: SiteHaltPins; reason: SiteHaltCheckpoint['reason'] } {
  const row = object(input, [
    'briefRevision',
    'sourceId',
    'sourceRevision',
    'connectionId',
    'connectionRevision',
    'connectionEpoch',
    'packageDigest',
    'origin',
    'providerId',
    'accountRef',
    'authBindingGeneration',
    'scriptSource',
    'scriptDigest',
    'step',
    'issuedOperationKey',
    'link',
    'scheduleId',
    'policyHash',
  ]);
  if (typeof row.scriptSource !== 'string') return fail('INVALID');
  const parsed = parseSiteScript(row.scriptSource);
  const step = integer(row.step);
  if (!parsed.ok || digest(row.scriptSource) !== hash(row.scriptDigest)) return fail('INVALID');
  const halt = parsed.script.steps[step];
  if (!halt || halt.kind !== 'halt' || !['login', 'otp', 'captcha'].includes(halt.reason)) return fail('INVALID');
  if (typeof row.origin !== 'string') return fail('INVALID');
  let origin: URL;
  try {
    origin = new URL(row.origin);
  } catch {
    return fail('INVALID');
  }
  if (
    origin.origin !== row.origin ||
    origin.username ||
    origin.password ||
    (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && origin.port))
  )
    return fail('INVALID');
  const link = object(row.link, ['runId', 'cycle', 'stageId', 'executionId', 'attempt']);
  return {
    pins: {
      briefRevision: integer(row.briefRevision, 1),
      sourceId: id(row.sourceId),
      sourceRevision: id(row.sourceRevision),
      connectionId: id(row.connectionId),
      connectionRevision: id(row.connectionRevision),
      connectionEpoch: integer(row.connectionEpoch, 1),
      packageDigest: hash(row.packageDigest),
      origin: origin.origin,
      providerId: id(row.providerId),
      accountRef: id(row.accountRef),
      authBindingGeneration: integer(row.authBindingGeneration, 1),
      scriptSource: row.scriptSource,
      scriptDigest: hash(row.scriptDigest),
      step,
      issuedOperationKey: row.issuedOperationKey === null ? null : id(row.issuedOperationKey),
      link: {
        runId: id(link.runId),
        cycle: integer(link.cycle, 1),
        stageId: id(link.stageId),
        executionId: id(link.executionId),
        attempt: integer(link.attempt, 1),
      },
      scheduleId: row.scheduleId === null ? null : id(row.scheduleId),
      policyHash: row.policyHash === null ? null : hash(row.policyHash),
    },
    reason: halt.reason as SiteHaltCheckpoint['reason'],
  };
}
function parseRef(value: unknown): SiteCheckpointRef {
  const row = object(value, ['automationId', 'checkpointId', 'expectedRevision']);
  return Object.freeze({
    automationId: id(row.automationId),
    checkpointId: id(row.checkpointId),
    expectedRevision: integer(row.expectedRevision, 1),
  });
}
const bindingHash = (project: string, ref: SiteCheckpointRef, pins: SiteHaltPins, issuedOperationKeys?: string[]) =>
  digest(
    JSON.stringify([
      project,
      ref.automationId,
      ref.checkpointId,
      ref.expectedRevision,
      pins,
      ...(issuedOperationKeys ? [issuedOperationKeys] : []),
    ]),
  );
function parseCheckpoint(payload: string): SiteHaltCheckpoint {
  try {
    const parsed: unknown = JSON.parse(payload);
    const hasLineage = Boolean(parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'issuedOperationKeys'));
    const row = object(parsed, [
      'projectId',
      'ref',
      'sourceSeq',
      'bindingDigest',
      'pins',
      'reason',
      ...(hasLineage ? ['issuedOperationKeys'] : []),
    ]);
    const projectId = id(row.projectId),
      ref = parseRef(row.ref),
      { pins, reason } = parsePins(row.pins);
    const issuedOperationKeys = hasLineage ? row.issuedOperationKeys : pins.issuedOperationKey ? [pins.issuedOperationKey] : [];
    if (
      !Array.isArray(issuedOperationKeys) ||
      issuedOperationKeys.some((key) => id(key) !== key) ||
      new Set(issuedOperationKeys).size !== issuedOperationKeys.length ||
      (pins.issuedOperationKey !== null && !issuedOperationKeys.includes(pins.issuedOperationKey))
    )
      return fail('CORRUPT');
    if (
      row.sourceSeq !== ref.expectedRevision ||
      row.reason !== reason ||
      row.bindingDigest !== bindingHash(projectId, ref, pins, hasLineage ? issuedOperationKeys : undefined)
    )
      return fail('CORRUPT');
    return {
      projectId,
      ref,
      sourceSeq: ref.expectedRevision,
      bindingDigest: row.bindingDigest as string,
      pins,
      issuedOperationKeys,
      reason,
    };
  } catch {
    return fail('CORRUPT');
  }
}

/** Resume positions in the existing site profile. External effects and consent remain in their original journals. */
export class SiteHandoffCheckpoints {
  private readonly db: DatabaseSync;
  constructor(
    dataDir: string,
    private readonly assertCurrentProject: (projectId: string) => void,
  ) {
    const file = path.join(dataDir, 'site-automations.sqlite');
    if (!fs.existsSync(file)) throw new SiteHandoffError('UNAVAILABLE');
    this.db = new DatabaseSync(file);
    try {
      const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      if (version !== 1 || !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='site_briefs' AND type='table'").get()) fail('CORRUPT');
      this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS site_handoff_checkpoints(project TEXT NOT NULL,automation TEXT NOT NULL,checkpoint_id TEXT NOT NULL,revision INTEGER NOT NULL,execution_id TEXT NOT NULL,script_digest TEXT NOT NULL,step INTEGER NOT NULL,payload TEXT NOT NULL,
        PRIMARY KEY(project,automation,checkpoint_id), UNIQUE(project,automation,revision), UNIQUE(project,automation,execution_id,script_digest,step));`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private guard(projectId: string): void {
    try {
      const value: unknown = this.assertCurrentProject(projectId);
      if (value !== undefined) {
        void Promise.resolve(value).catch(() => undefined);
        fail('ACCESS');
      }
    } catch {
      fail('ACCESS');
    }
  }
  private head(projectId: string, automationId: string): SiteHaltCheckpoint | null {
    const rows = this.db
      .prepare(
        'SELECT checkpoint_id,revision,execution_id,script_digest,step,payload FROM site_handoff_checkpoints WHERE project=? AND automation=? ORDER BY revision',
      )
      .all(projectId, automationId) as {
      checkpoint_id: string;
      revision: number;
      execution_id: string;
      script_digest: string;
      step: number;
      payload: string;
    }[];
    let head: SiteHaltCheckpoint | null = null;
    const issued = new Set<string>();
    for (const row of rows) {
      const checkpoint = parseCheckpoint(row.payload);
      if (
        checkpoint.projectId !== projectId ||
        checkpoint.ref.automationId !== automationId ||
        checkpoint.ref.checkpointId !== row.checkpoint_id ||
        checkpoint.ref.expectedRevision !== row.revision ||
        checkpoint.pins.link.executionId !== row.execution_id ||
        checkpoint.pins.scriptDigest !== row.script_digest ||
        checkpoint.pins.step !== row.step
      )
        return fail('CORRUPT');
      this.assertBrief(projectId, automationId, checkpoint.pins.briefRevision, false);
      for (const key of checkpoint.issuedOperationKeys) issued.add(key);
      head = checkpoint;
    }
    // Historical records each retain their own verified binding. Enrich the read only;
    // rewriting the head binding would conflict with its existing participation request.
    return head ? { ...head, issuedOperationKeys: [...issued] } : null;
  }
  private assertBrief(projectId: string, automationId: string, revision: number, current = true): void {
    const row = (
      current
        ? this.db
            .prepare('SELECT revision,payload FROM site_briefs WHERE project=? AND id=? ORDER BY revision DESC LIMIT 1')
            .get(projectId, automationId)
        : this.db
            .prepare('SELECT revision,payload FROM site_briefs WHERE project=? AND id=? AND revision=?')
            .get(projectId, automationId, revision)
    ) as { revision: number; payload: string } | undefined;
    if (!row || row.revision !== revision) return fail(current ? 'STALE' : 'CORRUPT');
    let brief: Record<string, unknown>;
    try {
      brief = JSON.parse(row.payload) as Record<string, unknown>;
    } catch {
      return fail('CORRUPT');
    }
    if (!brief || brief.id !== automationId || brief.projectId !== projectId || brief.revision !== revision) fail('CORRUPT');
  }
  commitHalt(projectId: string, automationId: string, expectedRevision: number, input: SiteHaltPins): SiteHaltCheckpoint {
    id(projectId);
    id(automationId);
    integer(expectedRevision);
    this.guard(projectId);
    const { pins, reason } = parsePins(input);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.head(projectId, automationId);
      this.assertBrief(projectId, automationId, pins.briefRevision);
      if (current && expectedRevision <= current.ref.expectedRevision && JSON.stringify(current.pins) === JSON.stringify(pins)) {
        this.guard(projectId);
        this.db.exec('COMMIT');
        return current;
      }
      if ((current?.ref.expectedRevision ?? 0) !== expectedRevision) fail('STALE');
      const prior = this.db
        .prepare(
          'SELECT checkpoint_id FROM site_handoff_checkpoints WHERE project=? AND automation=? AND execution_id=? AND script_digest=? AND step=?',
        )
        .get(projectId, automationId, pins.link.executionId, pins.scriptDigest, pins.step) as { checkpoint_id: string } | undefined;
      if (prior && prior.checkpoint_id !== current?.ref.checkpointId) fail('STALE');
      if (prior && current?.pins.issuedOperationKey && pins.issuedOperationKey !== current.pins.issuedOperationKey) fail('STALE');
      const ref = Object.freeze({
        automationId,
        checkpointId: prior?.checkpoint_id ?? randomUUID(),
        expectedRevision: integer(expectedRevision + 1, 1),
      });
      const issuedOperationKeys = [
        ...new Set([...(current?.issuedOperationKeys ?? []), ...(pins.issuedOperationKey ? [pins.issuedOperationKey] : [])]),
      ];
      const checkpoint: SiteHaltCheckpoint = {
        projectId,
        ref,
        sourceSeq: ref.expectedRevision,
        bindingDigest: bindingHash(projectId, ref, pins, issuedOperationKeys),
        pins,
        issuedOperationKeys,
        reason,
      };
      this.guard(projectId);
      this.db
        .prepare(
          `INSERT INTO site_handoff_checkpoints(project,automation,checkpoint_id,revision,execution_id,script_digest,step,payload) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(project,automation,checkpoint_id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload`,
        )
        .run(
          projectId,
          automationId,
          ref.checkpointId,
          ref.expectedRevision,
          pins.link.executionId,
          pins.scriptDigest,
          pins.step,
          JSON.stringify(checkpoint),
        );
      this.guard(projectId);
      this.db.exec('COMMIT');
      return checkpoint;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  current(projectId: string, value: SiteCheckpointRef): SiteHaltCheckpoint {
    id(projectId);
    const ref = parseRef(value);
    this.guard(projectId);
    const current = this.head(projectId, ref.automationId);
    if (!current || current.ref.checkpointId !== ref.checkpointId || current.ref.expectedRevision !== ref.expectedRevision)
      return fail('STALE');
    this.assertBrief(projectId, ref.automationId, current.pins.briefRevision);
    this.guard(projectId);
    return current;
  }
  recoverHalt(
    projectId: string,
    automationId: string,
    input: { executionId: string; scriptDigest: string; step: number },
  ): SiteHaltCheckpoint {
    id(projectId);
    id(automationId);
    this.guard(projectId);
    const stable = object(input, ['executionId', 'scriptDigest', 'step']);
    const row = this.db
      .prepare(
        'SELECT checkpoint_id,revision FROM site_handoff_checkpoints WHERE project=? AND automation=? AND execution_id=? AND script_digest=? AND step=?',
      )
      .get(projectId, automationId, id(stable.executionId), hash(stable.scriptDigest), integer(stable.step)) as
      { checkpoint_id: string; revision: number } | undefined;
    if (!row) return fail('STALE');
    return this.current(projectId, { automationId, checkpointId: row.checkpoint_id, expectedRevision: row.revision });
  }
  close(): void {
    this.db.close();
  }
}

/** Project a committed, current halt. A crash before observe is recovered by projecting the same CAS reference. */
export function observeHalt(
  checkpoints: SiteHandoffCheckpoints,
  projectId: string,
  ref: SiteCheckpointRef,
  store: ParticipationStore,
  now: number,
): NeedsParticipation {
  const checkpoint = checkpoints.current(projectId, ref);
  return store.observe(
    { project: projectId, kind: 'adapter', id: `site-handoff:${digest(checkpoint.ref.automationId)}` },
    checkpoint.sourceSeq,
    {
      reason: 'auth',
      bindingDigest: checkpoint.bindingDigest,
      link: checkpoint.pins.link,
      scheduleId: checkpoint.pins.scheduleId,
      policyHash: checkpoint.pins.policyHash,
      expiresAt: null,
    },
    now,
  )!;
}
const sameRequest = (a: ParticipationRequestRef, b: ParticipationRequestRef) =>
  a.id === b.id && a.project === b.project && a.version === b.version && a.sourceSeq === b.sourceSeq && a.bindingDigest === b.bindingDigest;
function ownRequest(value: ParticipationRequestRef): ParticipationRequestRef {
  const row = object(value, ['id', 'project', 'version', 'sourceSeq', 'bindingDigest']);
  return Object.freeze({
    id: id(row.id),
    project: id(row.project),
    version: integer(row.version, 1),
    sourceSeq: integer(row.sourceSeq),
    bindingDigest: hash(row.bindingDigest),
  });
}

export class SiteAutomationHandoff {
  constructor(
    private readonly checkpoints: SiteHandoffCheckpoints,
    private readonly participation: ParticipationStore,
    private readonly host?: SiteManualHost,
  ) {}
  view(projectId: string, ref: SiteCheckpointRef, now: number) {
    const checkpoint = this.checkpoints.current(projectId, ref);
    const request = observeHalt(this.checkpoints, projectId, ref, this.participation, now);
    return {
      ref: checkpoint.ref,
      reason: checkpoint.reason,
      request,
      program: 'held' as const,
      resume: 'unavailable' as const,
      manualSession: this.host ? ('not-opened' as const) : ('unavailable' as const),
    };
  }
  assertProgramMayContinue(projectId: string, ref: SiteCheckpointRef): never {
    this.checkpoints.current(projectId, ref);
    return fail('MANUAL_WAITING');
  }
  private validRequest(projectId: string, ref: SiteCheckpointRef, expected: ParticipationRequestRef, now: number): boolean {
    const request = observeHalt(this.checkpoints, projectId, ref, this.participation, now);
    return request.state === 'open' && sameRequest(request.ref, expected);
  }
  async openManual(projectId: string, ref: SiteCheckpointRef, request: ParticipationRequestRef, now: number): Promise<OpenResult> {
    try {
      const ownedRef = parseRef(ref),
        ownedRequest = ownRequest(request);
      if (!this.validRequest(projectId, ownedRef, ownedRequest, now)) return 'unknown';
      if (!this.host) return 'unavailable';
      const result = await this.host.openManual(projectId, ownedRef);
      if (!this.validRequest(projectId, ownedRef, ownedRequest, now)) return 'unknown';
      return ['opened', 'unavailable', 'unknown'].includes(result) ? result : 'unknown';
    } catch {
      return 'unknown';
    }
  }
  async recheckManual(projectId: string, ref: SiteCheckpointRef, request: ParticipationRequestRef, now: number): Promise<CheckResult> {
    try {
      const ownedRef = parseRef(ref),
        ownedRequest = ownRequest(request);
      if (!this.validRequest(projectId, ownedRef, ownedRequest, now)) return 'unknown';
      if (!this.host) return 'unavailable';
      const result = await this.host.recheckManual(projectId, ownedRef);
      if (!this.validRequest(projectId, ownedRef, ownedRequest, now)) return 'unknown';
      return ['waiting', 'unavailable', 'unknown'].includes(result) ? result : 'unknown';
    } catch {
      return 'unknown';
    }
  }
}
