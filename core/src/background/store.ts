import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { BackgroundClaim, BackgroundJournal, BackgroundPage, BackgroundSchedule } from '../model/background.js';
import { dueSlot } from './schedule.js';
import { validatePage } from './import.js';

const MINUTE = 60_000;
const SCHEMA_VERSION = 1;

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
  private closed = false;

  constructor(
    private readonly dataDir: string,
    busyTimeoutMs = 1000,
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.owner = new DatabaseSync(path.join(dataDir, 'owner.sqlite'));
    this.owner.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyTimeoutMs))}; PRAGMA journal_mode=DELETE;`);
    try {
      this.owner.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      this.owner.close();
      throw new Error('Background profile already has an owner', { cause: error });
    }

    let openedDb: DatabaseSync | undefined;
    try {
      openedDb = new DatabaseSync(path.join(dataDir, 'background.sqlite'));
      this.db = openedDb;
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
      const currentVersion = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
      if (currentVersion !== 0 && currentVersion !== SCHEMA_VERSION) {
        throw new Error(`Unsupported background journal schema ${currentVersion}`);
      }
      this.db.exec('BEGIN IMMEDIATE');
      try {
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
        PRAGMA user_version=${SCHEMA_VERSION};
        `);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      this.currentGeneration = randomUUID();
      this.transaction(() => {
        this.db
          .prepare("INSERT INTO metadata(key,value) VALUES('generation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
          .run(this.currentGeneration);
        this.db.prepare('UPDATE streams SET generation=?').run(this.currentGeneration);
      });
    } catch (error) {
      openedDb?.close();
      try {
        this.owner.exec('ROLLBACK');
      } catch {
        // Closing the owner connection releases any transaction left by a failed initialization.
      }
      this.owner.close();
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
      this.db.exec('ROLLBACK');
      throw error;
    }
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
      const row = this.db.prepare('SELECT revision,active_run_id FROM schedules WHERE id=?').get(schedule.id) as
        { revision: number; active_run_id: string | null } | undefined;
      if (!row) throw new Error('Schedule not found');
      if (schedule.revision <= row.revision) throw new Error('Schedule revision must increase');
      if (row.active_run_id)
        this.db.prepare("UPDATE claims SET outcome='paused' WHERE run_id=? AND outcome IS NULL").run(row.active_run_id);
      this.db
        .prepare(
          `UPDATE schedules SET revision=?,enabled=?,first_due=?,next_due=?,period_ms=?,time_zone=?,
        active_run_id=NULL,pending=0,paused=0 WHERE id=?`,
        )
        .run(
          schedule.revision,
          Number(schedule.enabled),
          schedule.firstDue,
          schedule.firstDue,
          schedule.periodMs,
          schedule.timeZone,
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
      const claim = this.db.prepare('SELECT schedule_id,outcome FROM claims WHERE run_id=?').get(runId) as
        { schedule_id: string; outcome: string | null } | undefined;
      if (!claim || claim.outcome !== null) throw new Error('Active claim not found');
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

  page(claim: BackgroundClaim, stream: string, previous: string | null, page: BackgroundPage): number {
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
    validatePage(page);
    return this.transaction(() => {
      const active = this.db
        .prepare(
          `SELECT c.revision,c.generation,c.outcome,s.active_run_id,s.revision AS current_revision
        FROM claims c JOIN schedules s ON s.id=c.schedule_id WHERE c.run_id=? AND c.schedule_id=?`,
        )
        .get(claim.runId, claim.scheduleId) as
        | { revision: number; generation: string; outcome: string | null; active_run_id: string | null; current_revision: number }
        | undefined;
      const generation = this.db.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string };
      if (
        !active ||
        active.outcome !== null ||
        active.active_run_id !== claim.runId ||
        active.revision !== claim.revision ||
        active.current_revision !== claim.revision ||
        active.generation !== claim.generation ||
        generation.value !== claim.generation
      ) {
        throw new Error('Stale background claim or generation');
      }
      const state = this.db.prepare('SELECT cursor,done FROM streams WHERE stream=?').get(stream) as
        { cursor: string | null; done: number } | undefined;
      const currentCursor = state?.cursor ?? null;
      if (currentCursor !== previous) {
        if (currentCursor === page.nextCursor && state?.done === Number(page.done)) {
          this.verifyPageValues(stream, page);
          return 0;
        }
        throw new Error('Import cursor changed');
      }
      if (state?.done) throw new Error('Import stream is already complete');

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
        .run(stream, page.nextCursor, Number(page.done), this.currentGeneration);
      return inserted;
    });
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
    try {
      this.db.close();
    } finally {
      try {
        this.owner.exec('ROLLBACK');
      } catch {
        // Closing the owner connection also releases a transaction already rolled back by SQLite.
      }
      this.owner.close();
    }
  }
}
