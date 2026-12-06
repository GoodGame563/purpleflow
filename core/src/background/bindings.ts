import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  BackgroundBindings,
  BackgroundClaim,
  BackgroundSchedule,
  BackgroundScheduleState,
  BackgroundSnapshot,
} from '../model/background.js';

type Transaction = <T>(work: () => T) => T;
type AssertCurrentGeneration = () => string;
type ScheduleHooks = {
  insert: (schedule: BackgroundSchedule) => void;
  update: (schedule: BackgroundSchedule, expectedRevision: number) => void;
  claim: (id: string, revision: number, now: number, trigger: 'timer' | 'manual') => BackgroundClaim | null;
};

type SnapshotBody = Omit<BackgroundSnapshot, 'digest'>;
type SnapshotRow = {
  project: string;
  request: string;
  workflow_json: string;
  base_sha: string;
  digest: string;
};

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function safeInteger(value: number, label: string, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum) throw new RangeError(`${label} must be a safe integer >= ${minimum}`);
}

function validId(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    value.trim() !== value ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`${label} must be a bounded non-empty identifier`);
  }
}

function validateScheduleShape(value: BackgroundSchedule): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Schedule must be an object');
  exactKeys(value, ['id', 'revision', 'enabled', 'firstDue', 'periodMs', 'timeZone'], 'Schedule');
  validId(value.id, 'scheduleId');
  safeInteger(value.revision, 'revision', 1);
  safeInteger(value.firstDue, 'firstDue');
  safeInteger(value.periodMs, 'periodMs', 60_000);
  if (value.firstDue < 0 || value.periodMs % 60_000 !== 0) throw new RangeError('Schedule grid is invalid');
  if (typeof value.enabled !== 'boolean') throw new TypeError('Schedule enabled must be boolean');
  if (typeof value.timeZone !== 'string') throw new TypeError('Schedule timeZone must be a string');
  new Intl.DateTimeFormat('en', { timeZone: value.timeZone });
}

function exactKeys(value: object, keys: string[], label: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError(`${label} contains missing or unknown fields`);
  }
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Snapshot must contain JSON values');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${Array.from({ length: value.length }, (_, index) => {
      if (!(index in value)) throw new TypeError('Snapshot arrays cannot contain empty items');
      return canonicalJson(value[index]);
    }).join(',')}]`;
  }
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('Snapshot must contain plain JSON objects');
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function digest(body: SnapshotBody): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

function validateSnapshot(value: BackgroundSnapshot): { snapshot: BackgroundSnapshot; workflowJson: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Snapshot must be an object');
  exactKeys(value, ['project', 'request', 'workflow', 'baseSha', 'digest'], 'Snapshot');
  if (typeof value.project !== 'string' || value.project.length === 0 || /[\u0000-\u001f\u007f]/u.test(value.project)) {
    throw new TypeError('Snapshot project must be a non-empty path string');
  }
  if (typeof value.request !== 'string' || value.request.length === 0) {
    throw new TypeError('Snapshot request must be non-empty text');
  }
  if (typeof value.baseSha !== 'string' || !SHA_PATTERN.test(value.baseSha)) {
    throw new TypeError('Snapshot baseSha must be a full lowercase Git SHA');
  }
  if (
    !value.workflow ||
    typeof value.workflow !== 'object' ||
    Array.isArray(value.workflow) ||
    value.workflow.version !== 2 ||
    typeof value.workflow.name !== 'string' ||
    !Array.isArray(value.workflow.stages) ||
    !Array.isArray(value.workflow.edges)
  ) {
    throw new TypeError('Snapshot workflow must be a version 2 graph');
  }
  if (typeof value.digest !== 'string' || value.digest.length !== 64 || !HASH_PATTERN.test(value.digest)) {
    throw new TypeError('Snapshot digest must be a lowercase SHA-256 string');
  }
  const body: SnapshotBody = {
    project: value.project,
    request: value.request,
    workflow: value.workflow,
    baseSha: value.baseSha,
  };
  const workflowJson = canonicalJson(body.workflow);
  if (digest(body) !== value.digest) throw new Error('Snapshot digest does not match its content');
  return {
    snapshot: { ...body, workflow: JSON.parse(workflowJson) as BackgroundSnapshot['workflow'], digest: value.digest },
    workflowJson,
  };
}

function readSnapshot(row: SnapshotRow | undefined): BackgroundSnapshot {
  if (!row) throw new Error('Schedule snapshot not found');
  let workflow: unknown;
  try {
    workflow = JSON.parse(row.workflow_json);
  } catch {
    throw new Error('Stored schedule snapshot is corrupt');
  }
  try {
    return validateSnapshot({
      project: row.project,
      request: row.request,
      workflow: workflow as BackgroundSnapshot['workflow'],
      baseSha: row.base_sha,
      digest: row.digest,
    }).snapshot;
  } catch {
    throw new Error('Stored schedule snapshot is corrupt');
  }
}

function validateClaim(value: BackgroundClaim): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected claim must be an object');
  exactKeys(value, ['scheduleId', 'revision', 'runId', 'slot', 'generation'], 'Expected claim');
  validId(value.scheduleId, 'scheduleId');
  validId(value.runId, 'runId');
  validId(value.generation, 'generation');
  safeInteger(value.revision, 'revision', 1);
  safeInteger(value.slot, 'slot');
}

export function createBackgroundBindings(
  db: DatabaseSync,
  transaction: Transaction,
  assertCurrentGeneration: AssertCurrentGeneration,
  hooks: ScheduleHooks,
): BackgroundBindings {
  const claimPhase = (expected: BackgroundClaim, requireCurrent: boolean, receiptOnly = false) => {
    validateClaim(expected);
    const generation = assertCurrentGeneration();
    const row = db
      .prepare(
        `SELECT c.schedule_id,c.revision,c.slot,c.generation,c.outcome,s.active_run_id,b.state,
      b.snapshot_digest,v.project,v.request,v.workflow_json,v.base_sha,v.digest
      FROM claims c JOIN schedules s ON s.id=c.schedule_id
      JOIN claim_bindings b ON b.run_id=c.run_id AND b.schedule_id=c.schedule_id AND b.revision=c.revision
      JOIN schedule_snapshots v ON v.schedule_id=b.schedule_id AND v.revision=b.revision
      WHERE c.run_id=?`,
      )
      .get(expected.runId) as
      | ({
          schedule_id: string;
          revision: number;
          slot: number;
          generation: string;
          outcome: string | null;
          active_run_id: string | null;
          state: string;
          snapshot_digest: string;
        } & SnapshotRow)
      | undefined;
    if (
      !row ||
      row.schedule_id !== expected.scheduleId ||
      row.revision !== expected.revision ||
      row.slot !== expected.slot ||
      row.generation !== expected.generation ||
      (receiptOnly && row.outcome !== null
        ? !['passed', 'paused'].includes(row.outcome) || row.state !== row.outcome || row.active_run_id === expected.runId
        : row.outcome !== null || row.active_run_id !== expected.runId || ['passed', 'paused'].includes(row.state)) ||
      (requireCurrent && expected.generation !== generation) ||
      readSnapshot(row).digest !== row.snapshot_digest ||
      !['claimed', 'running', 'issued', 'waiting', 'passed', 'paused', 'quarantined'].includes(row.state)
    )
      throw new Error('Claim state does not match the exact active binding and generation');
    return row.state as ReturnType<BackgroundBindings['claimState']>;
  };
  const store: BackgroundBindings = {
    readReceiptClaim(expected) {
      transaction(() => {
        claimPhase(expected, false, true);
      });
    },
    claimState(expected) {
      return transaction(() => claimPhase(expected, false));
    },
    markClaimIssued(expected) {
      transaction(() => {
        const state = claimPhase(expected, true);
        if (!['claimed', 'running', 'issued', 'waiting'].includes(state))
          throw new Error('Claim cannot issue from its terminal or quarantined binding');
        const result = db.prepare("UPDATE claim_bindings SET state='issued' WHERE run_id=? AND state=?").run(expected.runId, state);
        if (Number(result.changes) !== 1) throw new Error('Claim state changed before owned target issue');
      });
    },
    bind(schedule, expectedRevision, snapshotInput) {
      validateScheduleShape(schedule);
      const { snapshot, workflowJson } = validateSnapshot(snapshotInput);
      if (expectedRevision !== null) safeInteger(expectedRevision, 'expectedRevision', 1);
      transaction(() => {
        assertCurrentGeneration();
        const row = db.prepare('SELECT revision FROM schedules WHERE id=?').get(schedule.id) as { revision: number } | undefined;
        if (expectedRevision === null) {
          if (row) throw new Error('Schedule already exists');
          if (schedule.revision !== 1) throw new Error('New schedule must start at revision 1');
          hooks.insert(schedule);
        } else {
          if (!row || row.revision !== expectedRevision) throw new Error('Schedule revision changed');
          if (schedule.revision !== expectedRevision + 1) throw new Error('Schedule revision must increase by one');
          hooks.update(schedule, expectedRevision);
        }

        const prior = db
          .prepare('SELECT project FROM schedule_snapshots WHERE schedule_id=? ORDER BY revision DESC LIMIT 1')
          .get(schedule.id) as { project: string } | undefined;
        if (prior && prior.project !== snapshot.project) throw new Error('Schedule project identity is immutable');
        db.prepare(
          `INSERT INTO schedule_snapshots(schedule_id,revision,project,request,workflow_json,base_sha,digest)
           VALUES(?,?,?,?,?,?,?)`,
        ).run(schedule.id, schedule.revision, snapshot.project, snapshot.request, workflowJson, snapshot.baseSha, snapshot.digest);
      });
    },

    states() {
      return transaction(() => {
        assertCurrentGeneration();
        const rows = db
          .prepare(
            `SELECT s.id,s.revision,s.enabled,s.first_due,s.next_due,s.period_ms,s.time_zone,s.active_run_id,s.pending,s.paused,
                    b.reason,
                    CASE WHEN v.digest IS NULL THEN 1 ELSE 0 END AS snapshot_missing
             FROM schedules s
             LEFT JOIN schedule_snapshots v ON v.schedule_id=s.id AND v.revision=s.revision
             LEFT JOIN claim_bindings b ON b.run_id=s.active_run_id
             ORDER BY s.id`,
          )
          .all() as Array<{
          id: string;
          revision: number;
          enabled: number;
          first_due: number;
          next_due: number;
          period_ms: number;
          time_zone: string;
          active_run_id: string | null;
          pending: number;
          paused: number;
          reason: string | null;
          snapshot_missing: number;
        }>;
        return rows.map((row): BackgroundScheduleState => ({
          schedule: {
            id: row.id,
            revision: row.revision,
            enabled: row.enabled === 1,
            firstDue: row.first_due,
            periodMs: row.period_ms,
            timeZone: row.time_zone,
          },
          nextDue: row.next_due,
          activeRunId: row.active_run_id,
          pending: row.pending === 1,
          paused: row.paused === 1,
          reason: row.snapshot_missing === 1 ? 'snapshot_required' : row.reason,
        }));
      });
    },

    snapshot(id, revision) {
      validId(id, 'scheduleId');
      safeInteger(revision, 'revision', 1);
      return transaction(() => {
        assertCurrentGeneration();
        const row = db
          .prepare('SELECT project,request,workflow_json,base_sha,digest FROM schedule_snapshots WHERE schedule_id=? AND revision=?')
          .get(id, revision) as SnapshotRow | undefined;
        return readSnapshot(row);
      });
    },

    activeClaims() {
      return transaction(() => {
        assertCurrentGeneration();
        return db
          .prepare(
            `SELECT c.schedule_id,c.revision,c.run_id,c.slot,c.generation
             FROM claims c JOIN claim_bindings b ON b.run_id=c.run_id
             WHERE c.outcome IS NULL ORDER BY c.slot,c.run_id`,
          )
          .all()
          .map((row) => {
            const value = row as {
              schedule_id: string;
              revision: number;
              run_id: string;
              slot: number;
              generation: string;
            };
            return {
              scheduleId: value.schedule_id,
              revision: value.revision,
              runId: value.run_id,
              slot: value.slot,
              generation: value.generation,
            };
          });
      });
    },

    claimCurrent(id, revision, now, trigger) {
      validId(id, 'scheduleId');
      safeInteger(revision, 'revision', 1);
      safeInteger(now, 'now');
      if (trigger !== 'timer' && trigger !== 'manual') throw new TypeError('Invalid schedule trigger');
      return transaction(() => {
        assertCurrentGeneration();
        const current = db.prepare('SELECT revision,enabled,paused FROM schedules WHERE id=?').get(id) as
          { revision: number; enabled: number; paused: number } | undefined;
        if (!current || current.revision !== revision) throw new Error('Schedule revision changed');
        if (current.enabled !== 1 || current.paused === 1) return null;
        const snapshotRow = db
          .prepare('SELECT project,request,workflow_json,base_sha,digest FROM schedule_snapshots WHERE schedule_id=? AND revision=?')
          .get(id, revision) as SnapshotRow | undefined;
        if (!snapshotRow) return null;
        const verifiedSnapshot = readSnapshot(snapshotRow);
        const claim = hooks.claim(id, revision, now, trigger);
        if (!claim) return null;
        db.prepare(
          `INSERT INTO claim_bindings(run_id,schedule_id,revision,snapshot_digest,state,reason)
           VALUES(?,?,?,?, 'claimed', NULL)`,
        ).run(claim.runId, id, revision, verifiedSnapshot.digest);
        return claim;
      });
    },

    adoptAfterReview(expected) {
      validateClaim(expected);
      return transaction(() => {
        const currentGeneration = assertCurrentGeneration();
        if (expected.generation === currentGeneration) throw new Error('Claim is already in the current generation');
        const row = db
          .prepare(
            `SELECT c.schedule_id,c.revision,c.run_id,c.slot,c.generation,c.outcome,s.active_run_id,
                    b.schedule_id AS binding_schedule_id,b.revision AS binding_revision,b.snapshot_digest,v.digest
             FROM claims c JOIN schedules s ON s.id=c.schedule_id
             JOIN claim_bindings b ON b.run_id=c.run_id
             JOIN schedule_snapshots v ON v.schedule_id=b.schedule_id AND v.revision=b.revision
             WHERE c.run_id=?`,
          )
          .get(expected.runId) as
          | {
              schedule_id: string;
              revision: number;
              run_id: string;
              slot: number;
              generation: string;
              outcome: string | null;
              active_run_id: string | null;
              binding_schedule_id: string;
              binding_revision: number;
              snapshot_digest: string;
              digest: string;
            }
          | undefined;
        if (
          !row ||
          row.run_id !== expected.runId ||
          row.schedule_id !== expected.scheduleId ||
          row.revision !== expected.revision ||
          row.slot !== expected.slot ||
          row.generation !== expected.generation ||
          row.outcome !== null ||
          row.active_run_id !== expected.runId ||
          row.binding_schedule_id !== row.schedule_id ||
          row.binding_revision !== row.revision ||
          row.snapshot_digest !== row.digest
        ) {
          throw new Error('Active claim changed before adoption');
        }
        const snapshotRow = db
          .prepare('SELECT project,request,workflow_json,base_sha,digest FROM schedule_snapshots WHERE schedule_id=? AND revision=?')
          .get(row.binding_schedule_id, row.binding_revision) as SnapshotRow | undefined;
        const verifiedSnapshot = readSnapshot(snapshotRow);
        if (verifiedSnapshot.digest !== row.snapshot_digest) throw new Error('Bound snapshot changed before adoption');
        const unlinked = db
          .prepare(
            `SELECT count(*) AS count FROM import_passes p
             JOIN current_imports c ON c.stream=p.stream AND c.pass_id=p.pass_id
             WHERE p.owner_run_id=? AND p.owner_generation=? AND p.done=0
               AND NOT EXISTS (
                 SELECT 1 FROM claim_import_passes b
                 WHERE b.run_id=? AND b.stream=p.stream AND b.pass_id=p.pass_id AND b.generation=p.owner_generation
               )`,
          )
          .get(expected.runId, expected.generation, expected.runId) as { count: number };
        if (unlinked.count !== 0) throw new Error('Active import passes are not bound to the reviewed claim');

        const activePasses = db
          .prepare(
            `SELECT p.stream,p.pass_id,p.owner_run_id,p.owner_generation,p.done,
                    c.run_id AS binding_run_id,c.execution_id,c.stream AS binding_stream,c.pass_id AS binding_pass_id,
                    c.generation AS binding_generation,
                    j.run_id AS job_run_id,j.execution_id AS job_execution_id,j.stage_id,j.stream AS job_stream,
                    j.pass_id AS job_pass_id,j.project,j.scope_json,j.generation AS job_generation
             FROM import_passes p JOIN current_imports current ON current.stream=p.stream AND current.pass_id=p.pass_id
             LEFT JOIN claim_import_passes c ON c.run_id=? AND c.stream=p.stream AND c.pass_id=p.pass_id
             LEFT JOIN job_passes j ON j.run_id=c.run_id AND j.execution_id=c.execution_id
             WHERE p.owner_run_id=? AND p.owner_generation=? AND p.done=0
             ORDER BY p.stream,p.pass_id`,
          )
          .all(expected.runId, expected.runId, expected.generation) as {
          stream: string;
          pass_id: string;
          owner_run_id: string;
          owner_generation: string;
          done: number;
          binding_run_id: string | null;
          execution_id: string | null;
          binding_stream: string | null;
          binding_pass_id: string | null;
          binding_generation: string | null;
          job_run_id: string | null;
          job_execution_id: string | null;
          stage_id: string | null;
          job_stream: string | null;
          job_pass_id: string | null;
          project: string | null;
          scope_json: string | null;
          job_generation: string | null;
        }[];
        const jobParticipants: { runId: string; executionId: string; stream: string; passId: string }[] = [];
        for (const active of activePasses) {
          if (
            active.done !== 0 ||
            active.owner_run_id !== expected.runId ||
            active.owner_generation !== expected.generation ||
            active.binding_run_id !== expected.runId ||
            active.binding_stream !== active.stream ||
            active.binding_pass_id !== active.pass_id ||
            active.binding_generation !== expected.generation ||
            typeof active.execution_id !== 'string'
          ) {
            throw new Error('Active import pass binding changed before adoption');
          }
          if (active.job_run_id === null) continue;

          let scope: { sourceId?: unknown; accountId?: unknown; streamId?: unknown };
          try {
            scope = JSON.parse(active.scope_json ?? '') as typeof scope;
          } catch {
            throw new Error('Active job pass scope is corrupt before adoption');
          }
          const scopeMatches =
            Boolean(scope && typeof scope === 'object' && !Array.isArray(scope)) &&
            Object.keys(scope).sort().join(',') === 'accountId,sourceId,streamId' &&
            typeof scope.sourceId === 'string' &&
            scope.sourceId.length > 0 &&
            typeof scope.accountId === 'string' &&
            scope.accountId.length > 0 &&
            typeof scope.streamId === 'string' &&
            scope.streamId.length > 0 &&
            canonicalJson(scope) === active.scope_json;
          const stages = verifiedSnapshot.workflow.stages as {
            id?: string;
            pageImport?: { version?: number; sourceId?: string; accountId?: string; streamId?: string };
          }[];
          const stage = stages.find((candidate) => candidate.id === active.stage_id);
          const pageImport = stage?.pageImport;
          if (
            active.job_run_id !== expected.runId ||
            active.job_execution_id !== active.execution_id ||
            active.job_stream !== active.stream ||
            active.job_pass_id !== active.pass_id ||
            active.project !== verifiedSnapshot.project ||
            active.job_generation !== expected.generation ||
            !scopeMatches ||
            !pageImport ||
            pageImport.version !== 1 ||
            scope.sourceId !== pageImport.sourceId ||
            scope.accountId !== pageImport.accountId ||
            scope.streamId !== pageImport.streamId ||
            JSON.stringify([active.project, scope.sourceId, scope.accountId, scope.streamId]) !== active.stream
          ) {
            throw new Error('Active job pass does not match its immutable scope and snapshot before adoption');
          }
          jobParticipants.push({
            runId: active.job_run_id,
            executionId: active.job_execution_id,
            stream: active.job_stream,
            passId: active.job_pass_id,
          });
        }
        db.prepare('UPDATE claims SET generation=? WHERE run_id=? AND generation=? AND outcome IS NULL').run(
          currentGeneration,
          expected.runId,
          expected.generation,
        );
        db.prepare(
          `UPDATE import_passes SET owner_generation=?
           WHERE owner_run_id=? AND owner_generation=? AND done=0
             AND EXISTS (SELECT 1 FROM current_imports c WHERE c.stream=import_passes.stream AND c.pass_id=import_passes.pass_id)`,
        ).run(currentGeneration, expected.runId, expected.generation);
        db.prepare(
          `UPDATE claim_import_passes SET generation=?
           WHERE run_id=? AND generation=? AND EXISTS (
             SELECT 1 FROM import_passes p JOIN current_imports c ON c.stream=p.stream AND c.pass_id=p.pass_id
             WHERE p.stream=claim_import_passes.stream AND p.pass_id=claim_import_passes.pass_id
               AND p.owner_run_id=? AND p.owner_generation=? AND p.done=0
           )`,
        ).run(currentGeneration, expected.runId, expected.generation, expected.runId, currentGeneration);
        db.prepare(
          `UPDATE streams SET generation=? WHERE stream IN
           (SELECT p.stream FROM import_passes p JOIN current_imports c ON c.stream=p.stream AND c.pass_id=p.pass_id
            WHERE p.owner_run_id=? AND p.owner_generation=? AND p.done=0)`,
        ).run(currentGeneration, expected.runId, currentGeneration);

        const adoptJobPass = db.prepare(
          `UPDATE job_passes SET generation=? WHERE run_id=? AND execution_id=? AND stream=? AND pass_id=? AND generation=?`,
        );
        const verifyAdoptedJobPass = db.prepare(
          `SELECT count(*) AS count FROM job_passes j
           JOIN claim_import_passes c ON c.run_id=j.run_id AND c.execution_id=j.execution_id AND c.stream=j.stream AND c.pass_id=j.pass_id
           JOIN import_passes p ON p.stream=j.stream AND p.pass_id=j.pass_id
           JOIN current_imports current ON current.stream=p.stream AND current.pass_id=p.pass_id
           WHERE j.run_id=? AND j.execution_id=? AND j.stream=? AND j.pass_id=? AND j.generation=?
             AND c.generation=? AND p.owner_run_id=? AND p.owner_generation=? AND p.done=0`,
        );
        for (const participant of jobParticipants) {
          const changed = adoptJobPass.run(
            currentGeneration,
            participant.runId,
            participant.executionId,
            participant.stream,
            participant.passId,
            expected.generation,
          );
          if (Number(changed.changes) !== 1) throw new Error('Active job pass changed during reviewed adoption');
          const verified = verifyAdoptedJobPass.get(
            participant.runId,
            participant.executionId,
            participant.stream,
            participant.passId,
            currentGeneration,
            currentGeneration,
            expected.runId,
            currentGeneration,
          ) as { count: number };
          if (Number(verified.count) !== 1) throw new Error('Adopted job pass binding failed verification');
        }
        return { ...expected, generation: currentGeneration };
      });
    },
  };
  return store;
}
