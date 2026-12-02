import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { BackgroundClaim, BackgroundJournal, BackgroundPage, BackgroundSchedule, ParticipationStore } from '../model/background.js';
import { assertStoredParticipationBlocker, createParticipationStore } from './participation.js';
import { dueSlot } from './schedule.js';
import { validatePage } from './import.js';

const MINUTE = 60_000;
const SCHEMA_VERSION = 3;

function safeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${label} must be a safe integer`);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Record values must be JSON values');
    if (typeof value === 'undefined' || typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
      throw new TypeError('Record values must be JSON values');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function validateSchedule(schedule: BackgroundSchedule): void {
  if (!schedule.id) throw new TypeError('Schedule id is required');
  safeInteger(schedule.revision, 'revision');
  safeInteger(schedule.firstDue, 'firstDue');
  safeInteger(schedule.periodMs, 'periodMs');
  if (schedule.revision < 1 || schedule.firstDue < 0 || schedule.periodMs < MINUTE || schedule.periodMs % MINUTE !== 0) {
    throw new RangeError('Schedule revision, first UTC instant, or minute period is invalid');
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: schedule.timeZone });
  } catch {
    throw new RangeError('Schedule timeZone must be a valid IANA zone');
  }
}

type ScheduleRow = {
  revision: number;
  enabled: number;
  next_due: number;
  period_ms: number;
  active_run_id: string | null;
  pending: number;
  paused: number;
};

export class SqliteBackgroundJournal implements BackgroundJournal {
  private readonly owner: DatabaseSync;
  private readonly db: DatabaseSync;
  private readonly currentGeneration: string;
  readonly participation: ParticipationStore;
  private closed = false;

  constructor(
    private readonly dataDir: string,
    busyTimeoutMs = 1000,
  ) {
    let openedOwner: DatabaseSync | undefined;
    let openedDb: DatabaseSync | undefined;
    let ownerTransactionOpen = false;
    let backgroundTransactionOpen = false;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      openedOwner = new DatabaseSync(path.join(dataDir, 'owner.sqlite'));
      this.owner = openedOwner;
      openedOwner.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyTimeoutMs))}`);
      openedOwner.exec('PRAGMA journal_mode=DELETE');
      openedOwner.exec('BEGIN EXCLUSIVE');
      ownerTransactionOpen = true;

      openedDb = new DatabaseSync(path.join(dataDir, 'background.sqlite'));
      this.db = openedDb;
      this.db.exec('PRAGMA foreign_keys=ON');
      this.db.exec('PRAGMA synchronous=FULL');
      this.db.exec('PRAGMA busy_timeout=5000');
      const currentVersion = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
      if (currentVersion !== 0 && currentVersion !== 1 && currentVersion !== 2 && currentVersion !== SCHEMA_VERSION) {
        throw new Error(`Unsupported background journal schema ${currentVersion}`);
      }
      if (currentVersion === SCHEMA_VERSION) {
        const recoveryRows = this.db
          .prepare("SELECT blocker_json FROM participation_requests WHERE state IN ('applying','uncertain')")
          .all() as { blocker_json: unknown }[];
        for (const row of recoveryRows) assertStoredParticipationBlocker(row.blocker_json);
      }
      this.db.exec('BEGIN IMMEDIATE');
      backgroundTransactionOpen = true;
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS schedules (
          id TEXT PRIMARY KEY, revision INTEGER NOT NULL, enabled INTEGER NOT NULL,
          first_due INTEGER NOT NULL, next_due INTEGER NOT NULL, period_ms INTEGER NOT NULL,
          time_zone TEXT NOT NULL, active_run_id TEXT, pending INTEGER NOT NULL DEFAULT 0,
          paused INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS claims (
          run_id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES schedules(id),
          revision INTEGER NOT NULL, slot INTEGER NOT NULL, generation TEXT NOT NULL,
          outcome TEXT CHECK(outcome IS NULL OR outcome IN ('passed','paused'))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS one_active_claim_per_schedule
          ON claims(schedule_id) WHERE outcome IS NULL;
        CREATE TABLE IF NOT EXISTS streams (
          stream TEXT PRIMARY KEY, cursor TEXT, done INTEGER NOT NULL DEFAULT 0,
          generation TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS records (
          stream TEXT NOT NULL REFERENCES streams(stream), record_id TEXT NOT NULL,
          version TEXT NOT NULL, value_json TEXT NOT NULL,
          PRIMARY KEY(stream, record_id, version)
        );
        CREATE TABLE IF NOT EXISTS import_passes (
          stream TEXT NOT NULL REFERENCES streams(stream), pass_id TEXT NOT NULL,
          done INTEGER NOT NULL DEFAULT 0, owner_run_id TEXT, owner_generation TEXT,
          PRIMARY KEY(stream, pass_id)
        );
        CREATE TABLE IF NOT EXISTS current_imports (
          stream TEXT PRIMARY KEY REFERENCES streams(stream), pass_id TEXT NOT NULL,
          FOREIGN KEY(stream, pass_id) REFERENCES import_passes(stream, pass_id)
        );
        CREATE TABLE IF NOT EXISTS cursor_history (
          stream TEXT NOT NULL, pass_id TEXT NOT NULL, cursor_key TEXT NOT NULL,
          PRIMARY KEY(stream, pass_id, cursor_key),
          FOREIGN KEY(stream, pass_id) REFERENCES import_passes(stream, pass_id)
        );
        CREATE TABLE IF NOT EXISTS page_receipts (
          stream TEXT NOT NULL, pass_id TEXT NOT NULL, previous_key TEXT NOT NULL,
          checkpoint_key TEXT NOT NULL, done INTEGER NOT NULL, records_hash TEXT NOT NULL,
          PRIMARY KEY(stream, pass_id, previous_key),
          FOREIGN KEY(stream, pass_id) REFERENCES import_passes(stream, pass_id)
        );
        CREATE TABLE IF NOT EXISTS participation_requests (
          id TEXT PRIMARY KEY,
          project TEXT NOT NULL, source_kind TEXT NOT NULL CHECK(source_kind IN ('adapter','graph','schedule')),
          source_id TEXT NOT NULL, source_seq INTEGER NOT NULL CHECK(source_seq BETWEEN 0 AND 9007199254740991),
          version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991), binding_digest TEXT NOT NULL,
          blocker_json TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('open','applying','uncertain','resolved','superseded','expired')),
          created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
          updated_at INTEGER NOT NULL CHECK(updated_at BETWEEN 0 AND 9007199254740991),
          UNIQUE(project,source_kind,source_id,source_seq)
        );
        CREATE TABLE IF NOT EXISTS participation_heads (
          project TEXT NOT NULL, source_kind TEXT NOT NULL CHECK(source_kind IN ('adapter','graph','schedule')),
          source_id TEXT NOT NULL, source_seq INTEGER NOT NULL CHECK(source_seq BETWEEN 0 AND 9007199254740991),
          projection_hash TEXT NOT NULL, current_request_id TEXT,
          PRIMARY KEY(project,source_kind,source_id),
          FOREIGN KEY(current_request_id) REFERENCES participation_requests(id) DEFERRABLE INITIALLY DEFERRED
        );
        CREATE TABLE IF NOT EXISTS participation_decisions (
          id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES participation_requests(id), generation TEXT NOT NULL,
          ref_version INTEGER NOT NULL CHECK(ref_version BETWEEN 1 AND 9007199254740991),
          request_version INTEGER NOT NULL CHECK(request_version BETWEEN 2 AND 9007199254740991),
          owner_id TEXT NOT NULL, answer TEXT NOT NULL CHECK(answer IN ('allowOnce','deny','stop','recheck')),
          created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
          outcome TEXT CHECK(outcome IS NULL OR outcome IN ('applied','notApplied','unknown')),
          UNIQUE(request_id,request_version)
        );
        CREATE TABLE IF NOT EXISTS participation_deliveries (
          request_id TEXT NOT NULL REFERENCES participation_requests(id),
          channel TEXT NOT NULL CHECK(channel IN ('center','windows','telegram')),
          state TEXT NOT NULL CHECK(state='queued'),
          PRIMARY KEY(request_id,channel)
        );
        PRAGMA user_version=${SCHEMA_VERSION};
      `);
      if (currentVersion === 1) {
        const columns = this.db.prepare('PRAGMA table_info(import_passes)').all() as { name: string }[];
        if (!columns.some((column) => column.name === 'owner_run_id')) {
          this.db.exec('ALTER TABLE import_passes ADD COLUMN owner_run_id TEXT');
        }
        if (!columns.some((column) => column.name === 'owner_generation')) {
          this.db.exec('ALTER TABLE import_passes ADD COLUMN owner_generation TEXT');
        }
      }
      this.db.exec('COMMIT');
      backgroundTransactionOpen = false;
      this.currentGeneration = randomUUID();
      this.transaction(() => {
        this.db
          .prepare("INSERT INTO metadata(key,value) VALUES('generation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
          .run(this.currentGeneration);
        this.db.prepare('UPDATE streams SET generation=?').run(this.currentGeneration);
        const now = Date.now();
        this.db
          .prepare("UPDATE participation_requests SET state='uncertain',version=version+1,updated_at=? WHERE state='applying'")
          .run(now);
        this.db
          .prepare(
            "UPDATE participation_decisions SET outcome='unknown' WHERE outcome IS NULL AND request_id IN (SELECT id FROM participation_requests WHERE state='uncertain')",
          )
          .run();
      });
      this.participation = createParticipationStore(this.db, this.transaction.bind(this), this.assertCurrentGeneration.bind(this));
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      if (openedDb) {
        if (backgroundTransactionOpen) {
          try {
            openedDb.exec('ROLLBACK');
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        try {
          openedDb.close();
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      if (openedOwner) {
        if (ownerTransactionOpen) {
          try {
            openedOwner.exec('ROLLBACK');
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        try {
          openedOwner.close();
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      if (cleanupErrors.length) {
        throw new AggregateError([error, ...cleanupErrors], 'Background profile initialization failed and cleanup reported errors', {
          cause: error,
        });
      }
      throw error;
    }
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      try {
        this.db.exec('ROLLBACK');
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      if (cleanupErrors.length) {
        throw new AggregateError(cleanupErrors, 'Background transaction failed and rollback failed', { cause: error });
      }
      throw error;
    }
  }

  private assertCurrentGeneration(): string {
    if (this.closed) throw new Error('Background journal is closed');
    const stored = this.db.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string } | undefined;
    if (!stored || stored.value !== this.currentGeneration) throw new Error('Stale background journal generation');
    return this.currentGeneration;
  }

  addSchedule(schedule: BackgroundSchedule): void {
    validateSchedule(schedule);
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO schedules(id,revision,enabled,first_due,next_due,period_ms,time_zone)
        VALUES(?,?,?,?,?,?,?)`,
        )
        .run(
          schedule.id,
          schedule.revision,
          Number(schedule.enabled),
          schedule.firstDue,
          schedule.firstDue,
          schedule.periodMs,
          schedule.timeZone,
        );
    });
  }

  updateSchedule(schedule: BackgroundSchedule): void {
    validateSchedule(schedule);
    this.transaction(() => {
      const row = this.db.prepare('SELECT revision,first_due,period_ms,next_due,pending FROM schedules WHERE id=?').get(schedule.id) as
        { revision: number; first_due: number; period_ms: number; next_due: number; pending: number } | undefined;
      if (!row) throw new Error('Schedule not found');
      if (schedule.revision <= row.revision) throw new Error('Schedule revision must increase');
      const gridChanged = row.first_due !== schedule.firstDue || row.period_ms !== schedule.periodMs;
      let nextDue = row.next_due;
      let pending = schedule.enabled ? row.pending : 0;
      if (gridChanged) {
        const maximum = this.db.prepare('SELECT MAX(slot) AS slot FROM claims WHERE schedule_id=?').get(schedule.id) as {
          slot: number | null;
        };
        if (maximum.slot !== null) nextDue = dueSlot(schedule.firstDue, schedule.periodMs, maximum.slot)?.nextDue ?? schedule.firstDue;
        else nextDue = schedule.firstDue;
        pending = 0;
      }
      this.db
        .prepare(
          `UPDATE schedules SET revision=?,enabled=?,first_due=?,next_due=?,period_ms=?,time_zone=?,pending=?
        WHERE id=?`,
        )
        .run(
          schedule.revision,
          Number(schedule.enabled),
          schedule.firstDue,
          nextDue,
          schedule.periodMs,
          schedule.timeZone,
          pending,
          schedule.id,
        );
    });
  }

  setEnabled(scheduleId: string, enabled: boolean): void {
    this.transaction(() => {
      const result = this.db
        .prepare('UPDATE schedules SET enabled=?,pending=CASE WHEN ?=0 THEN 0 ELSE pending END WHERE id=?')
        .run(Number(enabled), Number(enabled), scheduleId);
      if (!result.changes) throw new Error('Schedule not found');
    });
  }

  resumeSchedule(scheduleId: string, revision: number): void {
    safeInteger(revision, 'revision');
    this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE schedules SET paused=0
          WHERE id=? AND revision=? AND enabled=1 AND paused=1 AND active_run_id IS NULL`,
        )
        .run(scheduleId, revision);
      if (result.changes !== 1) throw new Error('Schedule cannot be resumed at this revision');
    });
  }

  claim(scheduleId: string, now: number, trigger: 'timer' | 'manual'): BackgroundClaim | null {
    safeInteger(now, 'now');
    if (now < 0) throw new RangeError('now must be a UTC millisecond instant');
    return this.transaction(() => {
      const row = this.db
        .prepare('SELECT revision,enabled,next_due,period_ms,active_run_id,pending,paused FROM schedules WHERE id=?')
        .get(scheduleId) as ScheduleRow | undefined;
      if (!row || !row.enabled || row.paused) return null;
      if (row.active_run_id) {
        if (trigger === 'timer' && now >= row.next_due) {
          this.db.prepare('UPDATE schedules SET pending=1 WHERE id=?').run(scheduleId);
        }
        return null;
      }

      let slot: number;
      let nextDue = row.next_due;
      if (trigger === 'manual' || row.pending) {
        const due = dueSlot(row.next_due, row.period_ms, now);
        if (due) ({ slot, nextDue } = due);
        else if (row.pending) {
          slot = row.next_due;
          nextDue = row.next_due + row.period_ms;
          safeInteger(nextDue, 'next due');
        } else slot = now;
      } else {
        const due = dueSlot(row.next_due, row.period_ms, now);
        if (!due) return null;
        ({ slot, nextDue } = due);
      }
      const runId = randomUUID();
      this.db
        .prepare('INSERT INTO claims(run_id,schedule_id,revision,slot,generation) VALUES(?,?,?,?,?)')
        .run(runId, scheduleId, row.revision, slot, this.currentGeneration);
      this.db.prepare('UPDATE schedules SET active_run_id=?,next_due=?,pending=0 WHERE id=?').run(runId, nextDue, scheduleId);
      return { scheduleId, revision: row.revision, runId, slot, generation: this.currentGeneration };
    });
  }

  finish(runId: string, outcome: 'passed' | 'paused'): void {
    this.transaction(() => {
      const claim = this.db
        .prepare(
          `SELECT c.schedule_id,c.outcome,c.generation,s.active_run_id,m.value AS current_generation
          FROM claims c JOIN schedules s ON s.id=c.schedule_id
          JOIN metadata m ON m.key='generation' WHERE c.run_id=?`,
        )
        .get(runId) as
        | { schedule_id: string; outcome: string | null; generation: string; active_run_id: string | null; current_generation: string }
        | undefined;
      if (
        !claim ||
        claim.outcome !== null ||
        claim.active_run_id !== runId ||
        claim.generation !== this.currentGeneration ||
        claim.current_generation !== this.currentGeneration
      ) {
        throw new Error('Active claim not found in the current generation');
      }
      this.db.prepare('UPDATE claims SET outcome=? WHERE run_id=?').run(outcome, runId);
      this.db
        .prepare(
          `UPDATE schedules SET active_run_id=NULL,
        pending=CASE WHEN ?='passed' THEN pending ELSE 0 END,
        paused=CASE WHEN ?='paused' THEN 1 ELSE 0 END
        WHERE id=? AND active_run_id=?`,
        )
        .run(outcome, outcome, claim.schedule_id, runId);
    });
  }

  beginImport(claim: BackgroundClaim, stream: string): { passId: string; cursor: string | null } {
    this.validateStream(stream);
    return this.transaction(() => {
      this.requireCurrentClaim(claim);
      this.db
        .prepare('INSERT OR IGNORE INTO streams(stream,cursor,done,generation) VALUES(?,NULL,0,?)')
        .run(stream, this.currentGeneration);
      const cursor = (this.db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string | null }).cursor;
      const active = this.db
        .prepare(
          `SELECT p.pass_id,p.done,p.owner_run_id,p.owner_generation FROM current_imports c
          JOIN import_passes p ON p.stream=c.stream AND p.pass_id=c.pass_id WHERE c.stream=?`,
        )
        .get(stream) as { pass_id: string; done: number; owner_run_id: string | null; owner_generation: string | null } | undefined;
      if (active && !active.done) {
        if (active.owner_run_id !== claim.runId || active.owner_generation !== claim.generation) {
          throw new Error('Import stream is busy or requires explicit recovery');
        }
        return { passId: active.pass_id, cursor };
      }

      const passId = randomUUID();
      this.db
        .prepare('INSERT INTO import_passes(stream,pass_id,done,owner_run_id,owner_generation) VALUES(?,?,0,?,?)')
        .run(stream, passId, claim.runId, claim.generation);
      this.db
        .prepare(
          `INSERT INTO current_imports(stream,pass_id) VALUES(?,?)
          ON CONFLICT(stream) DO UPDATE SET pass_id=excluded.pass_id`,
        )
        .run(stream, passId);
      this.db.prepare('INSERT INTO cursor_history(stream,pass_id,cursor_key) VALUES(?,?,?)').run(stream, passId, this.cursorKey(cursor));
      this.db.prepare('UPDATE streams SET done=0,generation=? WHERE stream=?').run(this.currentGeneration, stream);
      return { passId, cursor };
    });
  }

  page(claim: BackgroundClaim, stream: string, passId: string, previous: string | null, page: BackgroundPage): number {
    this.validateStream(stream);
    validatePage(page);
    return this.transaction(() => {
      this.requireCurrentClaim(claim);
      const pass = this.db
        .prepare('SELECT done,owner_run_id,owner_generation FROM import_passes WHERE stream=? AND pass_id=?')
        .get(stream, passId) as { done: number; owner_run_id: string | null; owner_generation: string | null } | undefined;
      if (!pass) throw new Error('Import pass does not exist');
      if (pass.owner_run_id !== claim.runId || pass.owner_generation !== claim.generation) {
        throw new Error('Import pass does not belong to this claim and generation');
      }
      const previousKey = this.cursorKey(previous);
      const checkpoint = page.done ? previous : page.nextCursor;
      const checkpointKey = this.cursorKey(checkpoint);
      const recordsHash = createHash('sha256').update(canonicalJson(page.records)).digest('hex');

      const receipt = this.db
        .prepare(
          `SELECT checkpoint_key,done,records_hash FROM page_receipts
          WHERE stream=? AND pass_id=? AND previous_key=?`,
        )
        .get(stream, passId, previousKey) as { checkpoint_key: string; done: number; records_hash: string } | undefined;
      if (receipt) {
        if (receipt.checkpoint_key !== checkpointKey || receipt.done !== Number(page.done) || receipt.records_hash !== recordsHash) {
          throw new Error('Page replay conflicts with its durable receipt');
        }
        this.verifyPageValues(stream, page);
        return 0;
      }
      const currentPass = this.db.prepare('SELECT pass_id FROM current_imports WHERE stream=?').get(stream) as
        { pass_id: string } | undefined;
      if (currentPass?.pass_id !== passId) throw new Error('Import pass is no longer current');
      if (pass.done) throw new Error('Import pass is already complete');
      const state = this.db.prepare('SELECT cursor,done FROM streams WHERE stream=?').get(stream) as
        { cursor: string | null; done: number } | undefined;
      const currentCursor = state?.cursor ?? null;
      if (currentCursor !== previous) throw new Error('Import cursor changed');

      if (!page.done) {
        const loop = this.db
          .prepare('SELECT 1 FROM cursor_history WHERE stream=? AND pass_id=? AND cursor_key=?')
          .get(stream, passId, this.cursorKey(page.nextCursor));
        if (loop) throw new Error('Import cursor loop detected');
      }

      this.db
        .prepare('INSERT OR IGNORE INTO streams(stream,cursor,done,generation) VALUES(?,?,0,?)')
        .run(stream, currentCursor, this.currentGeneration);

      const insert = this.db.prepare('INSERT OR IGNORE INTO records(stream,record_id,version,value_json) VALUES(?,?,?,?)');
      let inserted = 0;
      for (const record of page.records) {
        if (!record.id || !record.version) throw new TypeError('Record id and version are required');
        const value = canonicalJson(record.value);
        const result = insert.run(stream, record.id, record.version, value);
        if (result.changes === 1) inserted++;
        else {
          const existing = this.db
            .prepare('SELECT value_json FROM records WHERE stream=? AND record_id=? AND version=?')
            .get(stream, record.id, record.version) as { value_json: string } | undefined;
          if (!existing || existing.value_json !== value) throw new Error('Conflicting value for an existing record version');
        }
      }
      this.db
        .prepare(
          `INSERT INTO streams(stream,cursor,done,generation) VALUES(?,?,?,?)
        ON CONFLICT(stream) DO UPDATE SET cursor=excluded.cursor,done=excluded.done,generation=excluded.generation`,
        )
        .run(stream, checkpoint, Number(page.done), this.currentGeneration);
      if (!page.done) {
        this.db
          .prepare('INSERT INTO cursor_history(stream,pass_id,cursor_key) VALUES(?,?,?)')
          .run(stream, passId, this.cursorKey(page.nextCursor));
      }
      this.db.prepare('UPDATE import_passes SET done=? WHERE stream=? AND pass_id=?').run(Number(page.done), stream, passId);
      this.db
        .prepare(
          `INSERT INTO page_receipts(stream,pass_id,previous_key,checkpoint_key,done,records_hash)
          VALUES(?,?,?,?,?,?)`,
        )
        .run(stream, passId, previousKey, checkpointKey, Number(page.done), recordsHash);
      return inserted;
    });
  }

  private validateStream(stream: string): void {
    let identifiers: unknown;
    try {
      identifiers = JSON.parse(stream);
    } catch {
      throw new TypeError('Stream key must be canonical JSON');
    }
    if (
      !Array.isArray(identifiers) ||
      identifiers.length !== 4 ||
      identifiers.some((value) => typeof value !== 'string' || value.length === 0) ||
      JSON.stringify(identifiers) !== stream
    ) {
      throw new TypeError('Stream key must canonically encode four identifiers');
    }
  }

  private requireCurrentClaim(claim: BackgroundClaim): void {
    const active = this.db
      .prepare(
        `SELECT c.revision,c.generation,c.outcome,s.active_run_id,m.value AS current_generation
        FROM claims c JOIN schedules s ON s.id=c.schedule_id
        JOIN metadata m ON m.key='generation' WHERE c.run_id=? AND c.schedule_id=?`,
      )
      .get(claim.runId, claim.scheduleId) as
      | { revision: number; generation: string; outcome: string | null; active_run_id: string | null; current_generation: string }
      | undefined;
    if (
      !active ||
      active.outcome !== null ||
      active.active_run_id !== claim.runId ||
      active.revision !== claim.revision ||
      active.generation !== claim.generation ||
      active.generation !== this.currentGeneration ||
      active.current_generation !== this.currentGeneration
    ) {
      throw new Error('Stale background claim or generation');
    }
  }

  private cursorKey(cursor: string | null): string {
    return JSON.stringify(cursor);
  }

  private verifyPageValues(stream: string, page: BackgroundPage): void {
    for (const record of page.records) {
      const value = canonicalJson(record.value);
      const existing = this.db
        .prepare('SELECT value_json FROM records WHERE stream=? AND record_id=? AND version=?')
        .get(stream, record.id, record.version) as { value_json: string } | undefined;
      if (!existing || existing.value_json !== value) throw new Error('Replayed page does not match stored records');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const errors: unknown[] = [];
    try {
      this.db.close();
    } catch (error) {
      errors.push(error);
    }
    try {
      this.owner.exec('ROLLBACK');
    } catch (error) {
      errors.push(error);
    }
    try {
      this.owner.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) {
      throw new AggregateError(errors, 'Background journal close reported errors', { cause: errors[0] });
    }
  }
}
