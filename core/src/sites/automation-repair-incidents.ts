import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  SiteDriftPorts,
  SiteDriftRef,
  SiteDriftObservation,
  SiteRepairIncident,
  SiteRepairCycleRef,
  SiteRepairCycleSnapshot,
  SiteRepairCheckpointDraft,
  SiteRepairCheckpoint,
  SiteAssignedRepairObservation,
} from '../model/site-automation-repair.js';
import type { SiteTaskClaim } from '../model/site-automation-tasks.js';
import { parseUniqueJson } from '../adapters/manifest.js';
import {
  SiteTaskError,
  siteTaskId,
  siteTaskHash,
  hashSiteTaskValue,
  siteTaskObject,
  siteTaskFail as fail,
} from './automation-task-plan.js';
import { ensureSiteTaskSchema } from './automation-task-schema.js';
import { insertSiteTaskClaim, readSiteTaskInput, readSiteTaskRecord, type ClaimRow } from './automation-task-claims.js';
import {
  ownSiteDriftRef,
  ownSiteRepairCycleRef,
  parseSiteRepairCheckpoint,
  parseSiteDriftObservation,
  siteRepairBaseHash,
  siteRepairBindingHash,
} from './automation-repair-values.js';
type Held = 'unknown' | 'unavailable' | 'not-drift';
type ObserveResult = Readonly<{ state: Held }> | Readonly<{ state: 'drift'; incident: SiteRepairIncident }>;
type ReserveResult =
  | Readonly<{ state: Held; incident: SiteRepairIncident }>
  | Readonly<{ state: 'assigned'; incident: SiteRepairIncident; claim: SiteTaskClaim; dispatch: boolean }>;

/** Incident/cycle-1 metadata only. Uses one owned SQLite transaction for claim+cycle, no activation/runtime. */
export class SiteRepairIncidents {
  private readonly db: DatabaseSync;
  constructor(
    dataDir: string,
    private readonly ports: { assertProject(projectId: string): void; drift?: SiteDriftPorts },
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
      throw new SiteTaskError('CORRUPT');
    }
  }
  private guard(project: string): void {
    try {
      const result: unknown = this.ports.assertProject(project);
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => undefined);
        fail('ACCESS');
      }
    } catch {
      fail('ACCESS');
    }
  }
  private current(observation: SiteDriftObservation): void {
    try {
      if (!this.ports.drift) fail('ACCESS');
      const result: unknown = this.ports.drift!.assertDriftCurrent(observation);
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => undefined);
        fail('ACCESS');
      }
    } catch {
      fail('ACCESS');
    }
  }
  private async inspect(project: string, ref: SiteDriftRef): Promise<SiteDriftObservation | Held> {
    if (!this.ports.drift) return 'unavailable';
    let raw: unknown;
    try {
      raw = await this.ports.drift.inspectDrift(project, ref);
    } catch {
      return 'unknown';
    }
    try {
      const observation = parseSiteDriftObservation(raw);
      if (
        observation.projectId !== project ||
        observation.automationId !== ref.automationId ||
        JSON.stringify(observation.link) !== JSON.stringify(ref.link)
      )
        return 'unknown';
      return observation;
    } catch {
      try {
        const held = siteTaskObject(raw, ['state']);
        return held.state === 'unavailable' || held.state === 'not-drift' ? held.state : 'unknown';
      } catch {
        return 'unknown';
      }
    }
  }
  private view(project: string, id: string): SiteRepairIncident {
    try {
      const row = this.db.prepare('SELECT * FROM site_repair_incidents WHERE project=? AND id=?').get(project, id);
      if (!row) return fail('STALE');
      if (typeof row.payload !== 'string' || row.state !== 'open') return fail('CORRUPT');
      const initial = parseSiteDriftObservation(parseUniqueJson(row.payload));
      if (
        initial.projectId !== project ||
        initial.automationId !== row.automation ||
        initial.connectionId !== row.connection ||
        initial.operationId !== row.operation ||
        siteRepairBaseHash(initial) !== row.base_hash
      )
        return fail('CORRUPT');
      const events = this.db
        .prepare('SELECT event_key,payload FROM site_repair_events WHERE project=? AND incident_id=? ORDER BY rowid')
        .all(project, id);
      if (!events.length) return fail('CORRUPT');
      const observations = events.map((event) => {
        if (typeof event.payload !== 'string') return fail('CORRUPT');
        const value = parseSiteDriftObservation(parseUniqueJson(event.payload));
        if (hashSiteTaskValue(value) !== event.event_key || siteRepairBindingHash(value) !== siteRepairBindingHash(initial))
          return fail('CORRUPT');
        return value;
      });
      if (JSON.stringify(observations[0]) !== JSON.stringify(initial)) return fail('CORRUPT');
      const selected =
        row.current_event_key === null ? null : observations.find((value) => hashSiteTaskValue(value) === row.current_event_key);
      if (
        !Number.isSafeInteger(row.observation_revision) ||
        (row.observation_revision as number) < 0 ||
        (row.current_event_key === null ? row.observation_revision !== 0 : !selected || (row.observation_revision as number) < 1)
      )
        fail('CORRUPT');
      const cycles = this.db.prepare('SELECT * FROM site_repair_cycles WHERE project=? AND incident_id=? ORDER BY cycle').all(project, id);
      if (cycles.length > 1 || cycles.some((cycle) => cycle.cycle !== 1)) return fail('CORRUPT');
      let claim: SiteTaskClaim | null = null;
      if (cycles.length) {
        const cycle = cycles[0],
          stored = this.db.prepare('SELECT * FROM site_task_claims WHERE project=? AND request_key=?').get(project, cycle.request_key) as
            ClaimRow | undefined;
        if (!stored) return fail('CORRUPT');
        claim = readSiteTaskRecord(stored).claim;
        const assigned = claim.identity,
          event = observations.find((value) => hashSiteTaskValue(value) === cycle.event_key);
        if (
          assigned.purpose !== 'repair' ||
          assigned.incidentId !== id ||
          assigned.cycle !== 1 ||
          assigned.basePinHash !== row.base_hash ||
          assigned.automationId !== row.automation ||
          !event ||
          event.authorityHash !== assigned.authorityHash ||
          event.briefRevision !== assigned.briefRevision
        )
          return fail('CORRUPT');
      }
      return Object.freeze({
        id,
        projectId: project,
        automationId: initial.automationId,
        connectionId: initial.connectionId,
        operationId: initial.operationId,
        base: initial.base,
        state: 'open',
        cycle: 1,
        observations: Object.freeze(observations),
        current: selected ? Object.freeze({ observation: selected, revision: row.observation_revision as number }) : null,
        claim,
      });
    } catch (error) {
      if (error instanceof SiteTaskError && error.code === 'STALE') throw error;
      return fail('CORRUPT');
    }
  }
  private snapshot<T>(read: () => T): T {
    // Keep incident/event/cycle/claim joins on one SQLite snapshot across processes.
    if (this.db.isTransaction) return read();
    this.db.exec('BEGIN');
    try {
      const result = read();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
      } catch {
        /* Preserve bounded failure. */
      }
      throw error;
    }
  }
  read(projectId: string, incidentId: string): SiteRepairIncident {
    const project = siteTaskId(projectId),
      id = siteTaskId(incidentId);
    this.guard(project);
    const result = this.snapshot(() => this.view(project, id));
    this.guard(project);
    return result;
  }
  history(projectId: string, automationId: string): readonly SiteRepairIncident[] {
    const project = siteTaskId(projectId),
      automation = siteTaskId(automationId);
    this.guard(project);
    const result = this.snapshot(() => {
      const rows = this.db
        .prepare('SELECT id FROM site_repair_incidents WHERE project=? AND automation=? ORDER BY rowid')
        .all(project, automation);
      return Object.freeze(rows.map((row) => this.view(project, siteTaskId(row.id))));
    });
    this.guard(project);
    return result;
  }
  private event(project: string, id: string, observation: SiteDriftObservation): string {
    const key = hashSiteTaskValue(observation),
      payload = JSON.stringify(observation);
    const existing = this.db
      .prepare('SELECT payload FROM site_repair_events WHERE project=? AND incident_id=? AND event_key=?')
      .get(project, id, key);
    if (existing) {
      if (existing.payload !== payload) fail('CORRUPT');
    } else
      this.db
        .prepare('INSERT INTO site_repair_events(project,incident_id,event_key,payload) VALUES(?,?,?,?)')
        .run(project, id, key, payload);
    return key;
  }
  private select(project: string, id: string, eventKey: string): void {
    const row = this.db
      .prepare('SELECT current_event_key,observation_revision FROM site_repair_incidents WHERE project=? AND id=?')
      .get(project, id);
    if (!row) return fail('CORRUPT');
    if (!Number.isSafeInteger(row.observation_revision) || (row.observation_revision as number) < 0) fail('CORRUPT');
    if (row.current_event_key === eventKey) return;
    if ((row.observation_revision as number) >= Number.MAX_SAFE_INTEGER) fail('CORRUPT');
    const changed = this.db
      .prepare(
        `UPDATE site_repair_incidents SET current_event_key=?,observation_revision=observation_revision+1
      WHERE project=? AND id=? AND current_event_key IS ? AND observation_revision=?`,
      )
      .run(eventKey, project, id, row.current_event_key!, row.observation_revision!);
    if (changed.changes !== 1) fail('STALE');
  }
  private rollback(error: unknown): never {
    try {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
    } catch {
      /* Preserve bounded failure. */
    }
    if (error instanceof SiteTaskError) throw error;
    return fail('CORRUPT');
  }
  async observeDrift(projectId: string, value: SiteDriftRef): Promise<ObserveResult> {
    const project = siteTaskId(projectId),
      ref = ownSiteDriftRef(value);
    this.guard(project);
    const observed = await this.inspect(project, ref);
    this.guard(project);
    if (typeof observed === 'string') return Object.freeze({ state: observed });
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const input = readSiteTaskInput(this.db, project, ref.automationId, observed.briefRevision);
      if (!input.input.operations.some((operation) => operation.id === observed.operationId)) fail('STALE');
      const existing = this.db
        .prepare('SELECT id FROM site_repair_incidents WHERE project=? AND automation=? AND operation=?')
        .get(project, ref.automationId, observed.operationId);
      const id = existing ? siteTaskId(existing.id) : randomUUID();
      const previous = existing ? this.view(project, id) : null;
      if (previous && siteRepairBindingHash(previous.observations[0]) !== siteRepairBindingHash(observed)) fail('STALE');
      this.guard(project);
      this.current(observed);
      if (!existing)
        this.db
          .prepare(
            'INSERT INTO site_repair_incidents(project,id,automation,connection,operation,base_hash,state,payload) VALUES(?,?,?,?,?,?,?,?)',
          )
          .run(
            project,
            id,
            ref.automationId,
            observed.connectionId,
            observed.operationId,
            siteRepairBaseHash(observed),
            'open',
            JSON.stringify(observed),
          );
      const eventKey = this.event(project, id, observed);
      if (!previous?.claim) this.select(project, id, eventKey);
      this.current(observed);
      this.guard(project);
      this.db.exec('COMMIT');
      return Object.freeze({ state: 'drift', incident: this.read(project, id) });
    } catch (error) {
      return this.rollback(error);
    }
  }
  private discovered(project: string, id: string, state: Held): ReserveResult {
    const incident = this.read(project, id);
    return incident.claim
      ? Object.freeze({ state: 'assigned', incident, claim: incident.claim, dispatch: false })
      : Object.freeze({ state, incident });
  }
  async reserveRepair(projectId: string, incidentId: string, expectedCycle: number): Promise<ReserveResult> {
    const project = siteTaskId(projectId),
      id = siteTaskId(incidentId);
    if (expectedCycle !== 1) fail('STALE');
    const initial = this.read(project, id);
    if (initial.claim) return Object.freeze({ state: 'assigned', incident: initial, claim: initial.claim, dispatch: false });
    if (!initial.current) return Object.freeze({ state: 'unknown', incident: initial });
    const first = initial.observations[0],
      selected = initial.current.observation,
      ref = ownSiteDriftRef({ automationId: initial.automationId, link: selected.link });
    const observed = await this.inspect(project, ref);
    this.guard(project);
    if (typeof observed === 'string') return this.discovered(project, id, observed);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.view(project, id);
      if (current.claim) {
        this.db.exec('COMMIT');
        return this.discovered(project, id, 'unknown');
      }
      if (
        !current.current ||
        current.current.revision !== initial.current.revision ||
        hashSiteTaskValue(current.current.observation) !== hashSiteTaskValue(selected)
      )
        fail('STALE');
      if (siteRepairBindingHash(first) !== siteRepairBindingHash(observed)) fail('STALE');
      const rows = this.db
        .prepare('SELECT * FROM site_task_claims WHERE project=? AND automation=?')
        .all(project, current.automationId) as ClaimRow[];
      if (rows.map(readSiteTaskRecord).some((record) => record.terminal === null)) fail('HELD');
      if (
        this.db
          .prepare(
            `SELECT 1 FROM site_repair_cycles c JOIN site_repair_incidents i ON i.project=c.project AND i.id=c.incident_id
        WHERE i.project=? AND i.automation=? AND i.id<>? LIMIT 1`,
          )
          .get(project, current.automationId, id)
      )
        fail('HELD');
      const input = readSiteTaskInput(this.db, project, current.automationId, observed.briefRevision);
      this.guard(project);
      this.current(observed);
      const eventKey = this.event(project, id, observed);
      this.select(project, id, eventKey);
      const claim = insertSiteTaskClaim(this.db, input.input, siteTaskHash(observed.authorityHash), {
        incidentId: id,
        cycle: 1,
        basePinHash: siteRepairBaseHash(observed),
      });
      this.current(observed);
      this.db
        .prepare('INSERT INTO site_repair_cycles(project,incident_id,cycle,request_key,event_key) VALUES(?,?,?,?,?)')
        .run(project, id, 1, claim.identity.requestKey, eventKey);
      this.current(observed);
      this.guard(project);
      this.db.exec('COMMIT');
      const incident = this.read(project, id);
      return Object.freeze({ state: 'assigned', incident, claim, dispatch: true });
    } catch (error) {
      return this.rollback(error);
    }
  }
  private cycleSnapshot(project: string, key: SiteRepairCycleRef): SiteRepairCycleSnapshot {
    const incident = this.view(project, key.incidentId);
    const cycle = this.db
      .prepare('SELECT * FROM site_repair_cycles WHERE project=? AND incident_id=? AND cycle=?')
      .get(project, key.incidentId, key.cycle);
    if (!cycle || cycle.request_key !== key.requestKey || !incident.claim || incident.claim.identity.requestKey !== key.requestKey)
      return fail('STALE');
    const row = this.db.prepare('SELECT * FROM site_task_claims WHERE project=? AND request_key=?').get(project, key.requestKey) as
      ClaimRow | undefined;
    if (!row) return fail('STALE');
    const record = readSiteTaskRecord(row);
    if (
      record.claim.identity.purpose !== 'repair' ||
      record.claim.identity.incidentId !== key.incidentId ||
      record.claim.identity.cycle !== key.cycle
    )
      return fail('STALE');
    const binding = Object.freeze({
      projectId: project,
      key,
      automationId: incident.automationId,
      connectionId: incident.connectionId,
      operationId: incident.operationId,
      base: incident.base,
      claim: record.claim,
      terminal: record.terminal,
    });
    try {
      if (cycle.checkpoint !== null && typeof cycle.checkpoint !== 'string') return fail('CORRUPT');
      return Object.freeze({
        binding,
        checkpoint: cycle.checkpoint === null ? null : parseSiteRepairCheckpoint(parseUniqueJson(cycle.checkpoint as string), binding),
      });
    } catch {
      return fail('CORRUPT');
    }
  }
  readCycle(projectId: string, value: SiteRepairCycleRef): SiteRepairCycleSnapshot {
    const project = siteTaskId(projectId),
      key = ownSiteRepairCycleRef(value);
    this.guard(project);
    const result = this.snapshot(() => this.cycleSnapshot(project, key));
    this.guard(project);
    return result;
  }
  /** Read-only host input from the issued cycle, never from the latest poll selector. */
  readAssignedObservation(projectId: string, value: SiteRepairCycleRef): SiteAssignedRepairObservation | null {
    const project = siteTaskId(projectId),
      key = ownSiteRepairCycleRef(value);
    this.guard(project);
    const result = this.snapshot(() => {
      const incident = this.view(project, key.incidentId);
      const cycle = this.db
        .prepare('SELECT event_key,request_key FROM site_repair_cycles WHERE project=? AND incident_id=? AND cycle=?')
        .get(project, key.incidentId, key.cycle);
      if (!cycle) return null;
      if (cycle.request_key !== key.requestKey) return fail('STALE');
      const { binding } = this.cycleSnapshot(project, key);
      const eventKey = siteTaskHash(cycle.event_key),
        observation = incident.observations.find((value) => hashSiteTaskValue(value) === eventKey),
        identity = binding.claim.identity;
      if (
        !observation ||
        identity.purpose !== 'repair' ||
        observation.projectId !== project ||
        observation.automationId !== binding.automationId ||
        observation.connectionId !== binding.connectionId ||
        observation.operationId !== binding.operationId ||
        observation.briefRevision !== identity.briefRevision ||
        observation.authorityHash !== identity.authorityHash ||
        siteRepairBaseHash(observation) !== identity.basePinHash
      )
        return fail('CORRUPT');
      return Object.freeze({ eventKey, observation });
    });
    this.guard(project);
    return result;
  }
  /** Same-handle reference/progress CAS only. It never grants rights or executes a trust action. */
  checkpoint(
    projectId: string,
    value: SiteRepairCycleRef,
    expectedRevision: number,
    draft: SiteRepairCheckpointDraft,
    assertCurrent: () => void,
  ): Readonly<{ checkpoint: SiteRepairCheckpoint; changed: boolean }> {
    const project = siteTaskId(projectId),
      key = ownSiteRepairCycleRef(value);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return fail('INVALID');
    const owned = structuredClone(draft);
    const guard = () => {
      this.guard(project);
      try {
        const result: unknown = assertCurrent();
        if (result !== undefined) {
          void Promise.resolve(result).catch(() => undefined);
          fail('ACCESS');
        }
      } catch {
        fail('ACCESS');
      }
    };
    guard();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.cycleSnapshot(project, key),
        previous = current.checkpoint;
      const previousRaw = this.db
        .prepare('SELECT checkpoint FROM site_repair_cycles WHERE project=? AND incident_id=? AND cycle=? AND request_key=?')
        .get(project, key.incidentId, key.cycle, key.requestKey)?.checkpoint;
      const next = parseSiteRepairCheckpoint({ ...owned, version: 1, revision: (previous?.revision ?? 0) + 1 }, current.binding);
      const immutable = (value: SiteRepairCheckpoint) =>
        hashSiteTaskValue({
          bindingHash: value.bindingHash,
          boundsHash: value.boundsHash,
          repairRef: value.repairRef,
          probeId: value.probeId,
        });
      if (previous && immutable(previous) !== immutable(next)) fail('STALE');
      if (previous && previous.receiptId !== null && previous.receiptId !== next.receiptId) fail('STALE');
      if ((previous?.revision ?? 0) !== expectedRevision) {
        if (!previous) return fail('STALE');
        guard();
        this.db.exec('COMMIT');
        guard();
        return Object.freeze({ checkpoint: previous, changed: false });
      }
      if (previous) {
        const transitions: Record<SiteRepairCheckpoint['phase'], readonly SiteRepairCheckpoint['phase'][]> = {
          prepared: ['activate-issued', 'probe-ready', 'settled'],
          'activate-issued': ['probe-ready', 'settled'],
          'probe-ready': ['probe-issued', 'settled'],
          'probe-issued': ['settled'],
          settled: [],
        };
        if (previous.phase === next.phase && previous.receiptId === next.receiptId) {
          guard();
          this.db.exec('COMMIT');
          guard();
          return Object.freeze({ checkpoint: previous, changed: false });
        }
        if (!transitions[previous.phase].includes(next.phase)) fail('STALE');
      } else if (next.phase !== 'prepared' || next.receiptId !== null) fail('INVALID');
      guard();
      const updated = this.db
        .prepare(
          'UPDATE site_repair_cycles SET checkpoint=? WHERE project=? AND incident_id=? AND cycle=? AND request_key=? AND checkpoint IS ?',
        )
        .run(JSON.stringify(next), project, key.incidentId, key.cycle, key.requestKey, previousRaw ?? null);
      if (updated.changes !== 1) fail('STALE');
      guard();
      this.db.exec('COMMIT');
      guard();
      return Object.freeze({ checkpoint: next, changed: true });
    } catch (error) {
      return this.rollback(error);
    }
  }
  close(): void {
    this.db.close();
  }
}
