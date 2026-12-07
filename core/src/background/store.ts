import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  BackgroundBindings,
  BackgroundClaim,
  BackgroundJournal,
  BackgroundPage,
  BackgroundPages,
  BackgroundSchedule,
  ParticipationStore,
  ParticipationRequestRef,
} from '../model/background.js';
import type { SitePageWriter } from '../model/sites.js';
import { assertStoredParticipationBlocker, createParticipationStore, readParticipationRequest } from './participation.js';
import { createBackgroundBindings } from './bindings.js';
import { createBackgroundPages } from './pages.js';
import { dueSlot } from './schedule.js';
import { validatePage } from './import.js';
import { ensureJobQueueSchema, migrateJobQueueSchema5 } from '../sites/queue.js';
import { createSqliteJobSourcePositionReader, createSqliteJobSourceReadGuard } from '../job-search-sources/journal.js';
import {
  createSqliteJobVacancyReader,
  createSqliteJobRetainedReader,
  type RetainedJobScope,
  type RetainedJobRecord,
} from '../job-search-sources/retained.js';
import { projectJobAgentQueue } from '../job-search-sources/agent-queue.js';
import type { HarnessJobSourceAccess } from '../services/harness-job-sources.js';
import { readJobRelease } from './job-release.js';
import {
  assertNotificationSchema,
  migrateNotificationSchema,
  createHarnessNotificationStore,
  type HarnessNotificationStore,
} from './notification-delivery.js';

const MINUTE = 60_000;
const SCHEMA_VERSION = 8;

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

function graphExecutionKey(runId: string, executionId: string): string {
  return JSON.stringify([runId, executionId]);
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
  readonly notifications: HarnessNotificationStore;
  readonly bindings: BackgroundBindings;
  readonly pages: BackgroundPages & SitePageWriter;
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
      if (
        currentVersion !== 0 &&
        currentVersion !== 1 &&
        currentVersion !== 2 &&
        currentVersion !== 3 &&
        currentVersion !== 4 &&
        currentVersion !== 5 &&
        currentVersion !== 6 &&
        currentVersion !== 7 &&
        currentVersion !== SCHEMA_VERSION
      ) {
        throw new Error(`Unsupported background journal schema ${currentVersion}`);
      }
      if (
        currentVersion === 3 ||
        currentVersion === 4 ||
        currentVersion === 5 ||
        currentVersion === 6 ||
        currentVersion === 7 ||
        currentVersion === SCHEMA_VERSION
      ) {
        const recoveryRows = this.db
          .prepare("SELECT blocker_json FROM participation_requests WHERE state IN ('applying','uncertain')")
          .all() as { blocker_json: unknown }[];
        for (const row of recoveryRows) assertStoredParticipationBlocker(row.blocker_json);
      }
      this.db.exec('BEGIN IMMEDIATE');
      backgroundTransactionOpen = true;
      if (currentVersion === SCHEMA_VERSION) assertNotificationSchema(this.db);
      if (
        (currentVersion === 6 || currentVersion === 7 || currentVersion === SCHEMA_VERSION) &&
        [
          'schedule_snapshots',
          'claim_bindings',
          'claim_import_passes',
          'graph_page_receipts',
          'job_rules',
          'job_manual',
          'job_decisions',
          'job_current_decisions',
          'job_event_heads',
          'job_passes',
          'job_batch_receipts',
          'job_rule_heads',
          'job_event_admissions',
          'job_stream_coverage',
        ].some((table) => !this.hasTable(table))
      ) {
        throw new Error(`Schema ${currentVersion} background job queue tables are incomplete; explicit repair is required`);
      }
      if (
        currentVersion === 5 &&
        ['job_rules', 'job_manual', 'job_decisions', 'job_current_decisions', 'job_event_heads', 'job_passes', 'job_batch_receipts'].some(
          (table) => !this.hasTable(table),
        )
      ) {
        throw new Error('Schema 5 background job queue tables are incomplete; explicit repair is required');
      }
      if (
        currentVersion === 4 &&
        ['schedule_snapshots', 'claim_bindings', 'claim_import_passes', 'graph_page_receipts'].some((table) => !this.hasTable(table))
      ) {
        throw new Error('Schema 4 background import tables are incomplete; explicit repair is required');
      }
      if (currentVersion === SCHEMA_VERSION && (!this.hasTable('graph_pass_abandonments') || !this.hasTable('background_stream_heads')))
        throw new Error('Schema 7 background abandonment table is incomplete');
      if (this.hasTable('claim_import_passes')) this.assertNoDuplicateGraphExecutions();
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
        CREATE TABLE IF NOT EXISTS schedule_snapshots (
          schedule_id TEXT NOT NULL REFERENCES schedules(id), revision INTEGER NOT NULL,
          project TEXT NOT NULL, request TEXT NOT NULL, workflow_json TEXT NOT NULL,
          base_sha TEXT NOT NULL, digest TEXT NOT NULL,
          PRIMARY KEY(schedule_id,revision)
        );
        CREATE TABLE IF NOT EXISTS claim_bindings (
          run_id TEXT PRIMARY KEY REFERENCES claims(run_id), schedule_id TEXT NOT NULL,
          revision INTEGER NOT NULL, snapshot_digest TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('claimed','running','issued','waiting','passed','paused','quarantined')),
          reason TEXT,
          FOREIGN KEY(schedule_id,revision) REFERENCES schedule_snapshots(schedule_id,revision)
        );
        CREATE TABLE IF NOT EXISTS claim_import_passes (
          run_id TEXT NOT NULL REFERENCES claims(run_id), execution_id TEXT NOT NULL,
          stream TEXT NOT NULL, pass_id TEXT NOT NULL, generation TEXT NOT NULL,
          PRIMARY KEY(run_id,execution_id,stream),
          FOREIGN KEY(stream,pass_id) REFERENCES import_passes(stream,pass_id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS one_graph_execution_per_import_pass ON claim_import_passes(pass_id);
        CREATE UNIQUE INDEX IF NOT EXISTS one_stream_per_graph_execution ON claim_import_passes(run_id,execution_id);
        CREATE TABLE IF NOT EXISTS graph_page_receipts (
          run_id TEXT NOT NULL REFERENCES claims(run_id), execution_id TEXT NOT NULL,
          page_no INTEGER NOT NULL CHECK(page_no>=1), stream TEXT NOT NULL, pass_id TEXT NOT NULL,
          previous_cursor TEXT, next_cursor TEXT, receipt_digest TEXT NOT NULL,
          done INTEGER NOT NULL CHECK(done IN (0,1)), record_count INTEGER NOT NULL CHECK(record_count>=0),
          inserted_count INTEGER NOT NULL CHECK(inserted_count>=0),
          PRIMARY KEY(run_id,execution_id,page_no),
          FOREIGN KEY(stream,pass_id) REFERENCES import_passes(stream,pass_id)
        );
        CREATE TABLE IF NOT EXISTS background_stream_heads (
          stream TEXT PRIMARY KEY REFERENCES streams(stream), pass_id TEXT NOT NULL,
          FOREIGN KEY(stream,pass_id) REFERENCES import_passes(stream,pass_id)
        );
        CREATE TABLE IF NOT EXISTS graph_pass_abandonments (
          run_id TEXT NOT NULL, execution_id TEXT NOT NULL, stream TEXT NOT NULL, pass_id TEXT NOT NULL,
          generation TEXT NOT NULL, stop_ref_json TEXT NOT NULL, cursor TEXT,
          outcome TEXT NOT NULL CHECK(outcome='abandoned'),
          PRIMARY KEY(run_id,execution_id),
          FOREIGN KEY(run_id,execution_id,stream) REFERENCES claim_import_passes(run_id,execution_id,stream),
          FOREIGN KEY(stream,pass_id) REFERENCES import_passes(stream,pass_id)
        );
        PRAGMA user_version=${SCHEMA_VERSION};
      `);
      ensureJobQueueSchema(this.db);
      if (currentVersion < SCHEMA_VERSION) migrateNotificationSchema(this.db);
      if (currentVersion === 5) migrateJobQueueSchema5(this.db);
      if (currentVersion === 1) {
        const columns = this.db.prepare('PRAGMA table_info(import_passes)').all() as { name: string }[];
        if (!columns.some((column) => column.name === 'owner_run_id')) {
          this.db.exec('ALTER TABLE import_passes ADD COLUMN owner_run_id TEXT');
        }
        if (!columns.some((column) => column.name === 'owner_generation')) {
          this.db.exec('ALTER TABLE import_passes ADD COLUMN owner_generation TEXT');
        }
      }
      if (currentVersion < 7)
        this.db.exec('INSERT OR IGNORE INTO background_stream_heads(stream,pass_id) SELECT stream,pass_id FROM current_imports');
      this.assertGraphAbandonments();
      this.assertGraphImportBindings();
      this.assertBackgroundStreamHeads();
      this.assertJobQueueBindings();
      this.assertUniqueIndex('one_graph_execution_per_import_pass', ['pass_id']);
      this.assertUniqueIndex('one_stream_per_graph_execution', ['run_id', 'execution_id']);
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
      this.notifications = createHarnessNotificationStore(this.db, this.transaction.bind(this), this.assertCurrentGeneration.bind(this));
      this.notifications.recover(Date.now());
      this.bindings = createBackgroundBindings(this.db, this.transaction.bind(this), this.assertCurrentGeneration.bind(this), {
        insert: (schedule) => this.insertScheduleRow(schedule),
        update: (schedule, expectedRevision) => this.updateScheduleRow(schedule, expectedRevision),
        claim: (id, revision, now, trigger) => this.claimRow(id, revision, now, trigger),
      });
      // Pages already hold the journal transaction. Reuse the exact claimState
      // verifier without opening a nested BEGIN IMMEDIATE; expose only its read.
      const receiptBindings = createBackgroundBindings(this.db, (work) => work(), this.assertCurrentGeneration.bind(this), {
        insert: (schedule) => this.insertScheduleRow(schedule),
        update: (schedule, expectedRevision) => this.updateScheduleRow(schedule, expectedRevision),
        claim: (id, revision, now, trigger) => this.claimRow(id, revision, now, trigger),
      });
      this.pages = createBackgroundPages(this.db, this.transaction.bind(this), {
        validateStream: this.validateStream.bind(this),
        requireCurrentClaim: this.requireBoundCurrentClaim.bind(this),
        requireReceiptClaim: (claim) => {
          receiptBindings.claimState(claim);
          return this.currentGeneration;
        },
        requireHistoricalReceiptClaim: (claim) => {
          receiptBindings.readReceiptClaim!(claim);
          return this.currentGeneration;
        },
        beginImport: (claim, stream) => this.beginImportInTransaction(claim, stream),
        beginJobImport: (claim, stream, binding) => this.beginJobImportInTransaction(claim, stream, binding),
        page: (claim, stream, passId, previous, page, jobBinding) =>
          this.pageInTransaction(claim, stream, passId, previous, page, jobBinding),
      });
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

  /** Private notification dispatcher read, using the same generation, expiry and DTO as ParticipationStore. */
  notificationRequest(project: string, ref: ParticipationRequestRef, now: number) {
    if (ref?.project !== project) throw new Error('Notification request scope changed');
    return this.transaction(() => {
      this.assertCurrentGeneration();
      return readParticipationRequest(this.db, ref, now);
    });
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

  /** Private narrow readers over this same owned database; no DB handle crosses Core. */
  jobAgentAccess(projectId: string, scopes: readonly RetainedJobScope[], assertCurrent: () => void) {
    const assert = () => {
      this.assertCurrentGeneration();
      const result = assertCurrent() as unknown;
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => undefined);
        throw new Error('JOB_AGENT_SCOPE_UNAVAILABLE');
      }
    };
    assert();
    const retained = createSqliteJobRetainedReader(this.db, { projectId, scopes }, assert);
    return {
      retained,
      queue: (records: readonly RetainedJobRecord[]) => {
        assert();
        const value = projectJobAgentQueue(this.db, projectId, records);
        assert();
        return value;
      },
    };
  }

  /** Private narrow readers over this same owned database; no DB handle crosses Core. */
  jobSourceAccess(): HarnessJobSourceAccess {
    this.assertCurrentGeneration();
    const position = createSqliteJobSourcePositionReader(this.db);
    const readState = createSqliteJobSourceReadGuard(this.db);
    const reader = createSqliteJobVacancyReader(this.db);
    return {
      writer: this.pages,
      position: (...args) => {
        this.assertCurrentGeneration();
        return position(...args);
      },
      readState: (...args) => {
        this.assertCurrentGeneration();
        return readState(...args);
      },
      reader: {
        listVacancies: async (...args) => {
          this.assertCurrentGeneration();
          const value = await reader.listVacancies(...args);
          this.assertCurrentGeneration();
          return value;
        },
        getVacancy: async (...args) => {
          this.assertCurrentGeneration();
          const value = await reader.getVacancy(...args);
          this.assertCurrentGeneration();
          return value;
        },
      },
    };
  }

  private hasTable(table: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
  }

  private assertNoDuplicateGraphExecutions(): void {
    const duplicate = this.db
      .prepare(
        `SELECT run_id,execution_id FROM claim_import_passes
         GROUP BY run_id,execution_id HAVING COUNT(*)>1 LIMIT 1`,
      )
      .get() as { run_id: string; execution_id: string } | undefined;
    if (duplicate) throw new Error('Duplicate graph execution page bindings require explicit repair');
  }

  private assertUniqueIndex(name: string, columns: string[]): void {
    const indexes = this.db.prepare("PRAGMA index_list('claim_import_passes')").all() as {
      name: string;
      unique: number;
      partial: number;
    }[];
    const index = indexes.find((row) => row.name === name);
    if (!index || index.unique !== 1 || index.partial !== 0) {
      throw new Error(`Background index ${name} is missing or incompatible`);
    }
    const details = this.db.prepare(`PRAGMA index_info('${name}')`).all() as { seqno: number; name: string | null }[];
    const actual = details.sort((left, right) => left.seqno - right.seqno).map((column) => column.name);
    if (actual.length !== columns.length || actual.some((column, i) => column !== columns[i])) {
      throw new Error(`Background index ${name} has incompatible columns`);
    }
  }

  private assertBackgroundStreamHeads(): void {
    if (this.db.prepare("PRAGMA foreign_key_check('background_stream_heads')").all().length)
      throw new Error('Background stream head foreign key is corrupt');
    if (
      this.db
        .prepare(
          'SELECT 1 FROM current_imports c LEFT JOIN background_stream_heads h ON h.stream=c.stream WHERE h.pass_id IS NULL OR h.pass_id<>c.pass_id LIMIT 1',
        )
        .get()
    )
      throw new Error('Current import has no matching stream head');
    const rows = this.db
      .prepare(
        `SELECT h.stream,h.pass_id,s.cursor,p.done,p.owner_run_id,p.owner_generation,c.pass_id AS current_pass,a.pass_id AS abandoned_pass
      FROM background_stream_heads h JOIN streams s ON s.stream=h.stream
      JOIN import_passes p ON p.stream=h.stream AND p.pass_id=h.pass_id
      LEFT JOIN current_imports c ON c.stream=h.stream
      LEFT JOIN graph_pass_abandonments a ON a.stream=h.stream AND a.pass_id=h.pass_id`,
      )
      .all() as Array<{
      stream: string;
      pass_id: string;
      cursor: string | null;
      done: number;
      current_pass: string | null;
      abandoned_pass: string | null;
      owner_run_id: string | null;
      owner_generation: string | null;
    }>;
    for (const row of rows) {
      this.validateStream(row.stream);
      if (
        (row.done !== 0 && row.done !== 1) ||
        (row.current_pass !== null && row.current_pass !== row.pass_id) ||
        (row.current_pass === null && row.abandoned_pass !== row.pass_id) ||
        (row.cursor !== null && (typeof row.cursor !== 'string' || Buffer.byteLength(row.cursor, 'utf8') > 16384))
      )
        throw new Error('Background stream head is not its current or abandoned pass');
      // Legacy schema1 unresolved passes have no owner/checkpoint proof. Preserve read-only history;
      // beginImport/page continue to reject adoption or writes from any fresh claim.
      if (
        row.done === 0 &&
        row.owner_run_id === null &&
        row.owner_generation === null &&
        !this.db.prepare('SELECT 1 FROM claim_import_passes WHERE stream=? AND pass_id=?').get(row.stream, row.pass_id)
      )
        continue;
      if (row.current_pass !== null) {
        const last = this.db
          .prepare(
            'SELECT previous_cursor,next_cursor,done FROM graph_page_receipts WHERE stream=? AND pass_id=? ORDER BY page_no DESC LIMIT 1',
          )
          .get(row.stream, row.pass_id) as { previous_cursor: string | null; next_cursor: string | null; done: number } | undefined;
        if (last) {
          if (row.cursor !== (last.done === 1 ? (last.next_cursor ?? last.previous_cursor) : last.next_cursor))
            throw new Error('Current stream cursor does not match its head receipt');
        } else if (
          !this.db
            .prepare('SELECT 1 FROM cursor_history WHERE stream=? AND pass_id=? AND cursor_key=?')
            .get(row.stream, row.pass_id, JSON.stringify(row.cursor))
        )
          throw new Error('Current stream cursor is not a recorded checkpoint of its head');
      }
    }
  }

  private assertGraphAbandonments(): void {
    if (this.db.prepare("PRAGMA foreign_key_check('graph_pass_abandonments')").all().length)
      throw new Error('Abandoned pass foreign key is corrupt');
    const rows = this.db
      .prepare(
        `SELECT a.*,p.generation AS binding_generation,p.pass_id AS binding_pass,p.stream AS binding_stream,
      i.done,i.owner_run_id,i.owner_generation,c.pass_id AS current_pass,h.pass_id AS head_pass,s.cursor AS stream_cursor
      FROM graph_pass_abandonments a LEFT JOIN claim_import_passes p ON p.run_id=a.run_id AND p.execution_id=a.execution_id
      LEFT JOIN import_passes i ON i.stream=a.stream AND i.pass_id=a.pass_id
      LEFT JOIN current_imports c ON c.stream=a.stream
      LEFT JOIN background_stream_heads h ON h.stream=a.stream LEFT JOIN streams s ON s.stream=a.stream`,
      )
      .all() as Array<{
      run_id: string;
      execution_id: string;
      stream: string;
      pass_id: string;
      generation: string;
      stop_ref_json: string;
      cursor: string | null;
      outcome: string;
      binding_generation: string;
      binding_pass: string;
      binding_stream: string;
      done: number;
      owner_run_id: string;
      owner_generation: string;
      current_pass: string | null;
      head_pass: string | null;
      stream_cursor: string | null;
    }>;
    for (const row of rows) {
      let ref: Record<string, unknown>;
      try {
        ref = JSON.parse(row.stop_ref_json);
      } catch {
        throw new Error('Abandoned stop reference is corrupt');
      }
      const job = this.db.prepare('SELECT 1 FROM job_passes WHERE run_id=? AND execution_id=?').get(row.run_id, row.execution_id);
      const jobStamp =
        ref && Object.keys(ref).join(',') === 'jobPage'
          ? readJobRelease(this.db, row.run_id, row.execution_id, row.pass_id, row.generation, row.stream, row.cursor)
          : null;
      if (Boolean(job) !== Boolean(jobStamp)) throw new Error('Job release lacks its exact page and paired prefix proof');
      const unissued = !jobStamp && !!ref && row.stop_ref_json === '{"unissued":true}';
      if (
        !jobStamp &&
        !unissued &&
        (!ref ||
          Object.keys(ref).sort().join(',') !== 'attemptId,ownerId,profileId' ||
          Object.values(ref).some(
            (value) =>
              typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value),
          ) ||
          JSON.stringify({ profileId: ref.profileId, attemptId: ref.attemptId, ownerId: ref.ownerId }) !== row.stop_ref_json)
      )
        throw new Error('Abandoned stop reference is corrupt');
      const last = this.db
        .prepare('SELECT next_cursor,done FROM graph_page_receipts WHERE run_id=? AND execution_id=? ORDER BY page_no DESC LIMIT 1')
        .get(row.run_id, row.execution_id) as { next_cursor: string | null; done: number } | undefined;
      const cursorKey = JSON.stringify(row.cursor);
      if (
        row.outcome !== 'abandoned' ||
        row.binding_generation !== row.generation ||
        row.binding_pass !== row.pass_id ||
        row.binding_stream !== row.stream ||
        row.done !== 0 ||
        row.owner_run_id !== row.run_id ||
        row.owner_generation !== row.generation ||
        row.current_pass === row.pass_id ||
        !row.head_pass ||
        (row.head_pass === row.pass_id && row.stream_cursor !== row.cursor) ||
        (row.cursor !== null && (typeof row.cursor !== 'string' || Buffer.byteLength(row.cursor, 'utf8') > 16384)) ||
        last?.done === 1 ||
        (unissued && !!last) ||
        (last && last.next_cursor !== row.cursor) ||
        !this.db
          .prepare('SELECT 1 FROM cursor_history WHERE stream=? AND pass_id=? AND cursor_key=?')
          .get(row.stream, row.pass_id, cursorKey)
      )
        throw new Error('Abandoned unfinished pass binding or cursor is corrupt');
      this.validateStream(row.stream);
    }
  }

  private assertGraphImportBindings(): void {
    const bindingViolations = this.db.prepare("PRAGMA foreign_key_check('claim_import_passes')").all();
    const receiptViolations = this.db.prepare("PRAGMA foreign_key_check('graph_page_receipts')").all();
    if (bindingViolations.length || receiptViolations.length) {
      throw new Error('Background import bindings contain broken foreign-key references');
    }

    const passes = this.db
      .prepare(
        `SELECT p.run_id,p.execution_id,p.stream,p.pass_id,p.generation,
                i.done AS pass_done,i.owner_run_id,i.owner_generation,
                c.generation AS claim_generation,b.run_id AS binding_run,a.run_id AS abandoned_run
         FROM claim_import_passes p
         LEFT JOIN import_passes i ON i.stream=p.stream AND i.pass_id=p.pass_id
         LEFT JOIN claims c ON c.run_id=p.run_id
         LEFT JOIN claim_bindings b ON b.run_id=p.run_id
         LEFT JOIN graph_pass_abandonments a ON a.run_id=p.run_id AND a.execution_id=p.execution_id
         ORDER BY p.run_id,p.execution_id`,
      )
      .all() as {
      run_id: string;
      execution_id: string;
      stream: string;
      pass_id: string;
      generation: string;
      pass_done: number | null;
      owner_run_id: string | null;
      owner_generation: string | null;
      claim_generation: string | null;
      binding_run: string | null;
      abandoned_run: string | null;
    }[];
    const boundExecutions = new Set<string>();
    const passBindings = new Map<string, (typeof passes)[number]>();
    for (const row of passes) {
      const key = graphExecutionKey(row.run_id, row.execution_id);
      if (boundExecutions.has(key)) throw new Error('Duplicate graph execution page bindings require explicit repair');
      boundExecutions.add(key);
      if (
        typeof row.run_id !== 'string' ||
        !row.run_id ||
        row.run_id.length > 512 ||
        typeof row.execution_id !== 'string' ||
        !row.execution_id ||
        row.execution_id.length > 512 ||
        typeof row.pass_id !== 'string' ||
        !row.pass_id ||
        row.pass_id.length > 512 ||
        typeof row.generation !== 'string' ||
        !row.generation ||
        typeof row.stream !== 'string' ||
        row.stream.length > 4096 ||
        (row.pass_done !== 0 && row.pass_done !== 1) ||
        typeof row.owner_run_id !== 'string' ||
        typeof row.owner_generation !== 'string' ||
        typeof row.claim_generation !== 'string' ||
        typeof row.binding_run !== 'string' ||
        row.owner_run_id !== row.run_id ||
        row.owner_generation !== row.generation ||
        (row.pass_done === 0 && row.claim_generation !== row.generation && row.abandoned_run !== row.run_id) ||
        row.binding_run !== row.run_id
      ) {
        throw new Error('Graph execution page binding is incomplete or inconsistent');
      }
      this.validateStream(row.stream);
      passBindings.set(graphExecutionKey(row.run_id, row.execution_id), row);
    }

    const receiptRows = this.db
      .prepare(
        `SELECT r.run_id,r.execution_id,r.page_no,r.stream,r.pass_id,r.previous_cursor,r.next_cursor,
                r.receipt_digest,r.done,r.record_count,r.inserted_count,
                p.run_id AS binding_run,p.stream AS binding_stream,p.pass_id AS binding_pass,
                i.done AS pass_done
         FROM graph_page_receipts r
         LEFT JOIN claim_import_passes p ON p.run_id=r.run_id AND p.execution_id=r.execution_id
         LEFT JOIN import_passes i ON i.stream=r.stream AND i.pass_id=r.pass_id
         ORDER BY r.run_id,r.execution_id,r.page_no`,
      )
      .all() as {
      run_id: string;
      execution_id: string;
      page_no: number;
      stream: string;
      pass_id: string;
      previous_cursor: string | null;
      next_cursor: string | null;
      receipt_digest: string;
      done: number;
      record_count: number;
      inserted_count: number;
      binding_run: string | null;
      binding_stream: string | null;
      binding_pass: string | null;
      pass_done: number | null;
    }[];
    const lastByExecution = new Map<string, (typeof receiptRows)[number]>();
    for (const row of receiptRows) {
      const key = graphExecutionKey(row.run_id, row.execution_id);
      const binding = passBindings.get(key);
      const previous = lastByExecution.get(key);
      if (
        !binding ||
        row.binding_run !== row.run_id ||
        row.binding_stream !== binding.stream ||
        row.binding_pass !== binding.pass_id ||
        row.stream !== binding.stream ||
        row.pass_id !== binding.pass_id ||
        (row.pass_done !== 0 && row.pass_done !== 1) ||
        !Number.isSafeInteger(row.page_no) ||
        row.page_no < 1 ||
        !Number.isSafeInteger(row.record_count) ||
        row.record_count < 0 ||
        !Number.isSafeInteger(row.inserted_count) ||
        row.inserted_count < 0 ||
        row.inserted_count > row.record_count ||
        (row.previous_cursor !== null && typeof row.previous_cursor !== 'string') ||
        (row.next_cursor !== null && typeof row.next_cursor !== 'string') ||
        (typeof row.previous_cursor === 'string' && Buffer.byteLength(row.previous_cursor, 'utf8') > 16 * 1024) ||
        (typeof row.next_cursor === 'string' && Buffer.byteLength(row.next_cursor, 'utf8') > 16 * 1024) ||
        (row.done !== 0 && row.done !== 1) ||
        typeof row.receipt_digest !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(row.receipt_digest) ||
        (previous && (previous.done === 1 || row.page_no !== previous.page_no + 1 || row.previous_cursor !== previous.next_cursor)) ||
        (!previous && row.page_no !== 1)
      ) {
        throw new Error('Graph page receipt does not match its execution binding');
      }
      this.validateStream(row.stream);
      lastByExecution.set(key, row);
    }
    for (const [key, pass] of passBindings) {
      const lastReceipt = lastByExecution.get(key);
      if ((pass.pass_done === 1) !== (lastReceipt?.done === 1)) {
        throw new Error('Graph import pass completion does not match its page receipts');
      }
      if (lastReceipt?.done === 1 && lastReceipt.pass_done !== 1) {
        throw new Error('Terminal graph page receipt is not reflected in its import pass');
      }
    }
  }

  private assertJobQueueBindings(): void {
    const violations = [
      ...this.db.prepare("PRAGMA foreign_key_check('job_passes')").all(),
      ...this.db.prepare("PRAGMA foreign_key_check('job_batch_receipts')").all(),
      ...this.db.prepare("PRAGMA foreign_key_check('job_event_heads')").all(),
      ...this.db.prepare("PRAGMA foreign_key_check('job_event_admissions')").all(),
      ...this.db.prepare("PRAGMA foreign_key_check('job_rule_heads')").all(),
      ...this.db.prepare("PRAGMA foreign_key_check('job_stream_coverage')").all(),
    ];
    if (violations.length) throw new Error('Stored job queue has broken background bindings');
    const passes = this.db
      .prepare(
        `SELECT j.run_id,j.execution_id,j.stage_id,j.stream,j.pass_id,j.project,j.scope_json,j.rule_version,j.rules_json,j.generation,
      c.generation AS bound_generation,c.pass_id AS bound_pass_id,i.owner_run_id,i.owner_generation,s.project AS snapshot_project,s.digest AS snapshot_digest,b.snapshot_digest AS bound_snapshot_digest,s.workflow_json
      FROM job_passes j LEFT JOIN claim_import_passes c ON c.run_id=j.run_id AND c.execution_id=j.execution_id AND c.stream=j.stream
      LEFT JOIN import_passes i ON i.stream=j.stream AND i.pass_id=j.pass_id
      LEFT JOIN claim_bindings b ON b.run_id=j.run_id
      LEFT JOIN schedule_snapshots s ON s.schedule_id=b.schedule_id AND s.revision=b.revision
      ORDER BY j.run_id,j.execution_id`,
      )
      .all() as {
      run_id: string;
      execution_id: string;
      stage_id: string | null;
      stream: string;
      pass_id: string;
      project: string;
      scope_json: string;
      rule_version: string;
      rules_json: string;
      generation: string;
      bound_generation: string | null;
      bound_pass_id: string | null;
      owner_run_id: string | null;
      owner_generation: string | null;
      snapshot_project: string | null;
      snapshot_digest: string | null;
      bound_snapshot_digest: string | null;
      workflow_json: string | null;
    }[];
    for (const row of passes) {
      let scope: unknown;
      let rules: unknown;
      let workflow: {
        stages?: { id?: string; pageImport?: { version?: number; sourceId?: string; accountId?: string; streamId?: string } }[];
      };
      try {
        scope = JSON.parse(row.scope_json);
        rules = JSON.parse(row.rules_json);
        workflow = JSON.parse(row.workflow_json ?? '') as typeof workflow;
      } catch {
        throw new Error('Stored job pass context is corrupt');
      }
      const value = scope as { sourceId?: unknown; accountId?: unknown; streamId?: unknown } | null;
      const stages = workflow && typeof workflow === 'object' ? workflow.stages : undefined;
      const scopeMatches = Boolean(
        value &&
        Object.keys(value).sort().join(',') === 'accountId,sourceId,streamId' &&
        typeof value.sourceId === 'string' &&
        value.sourceId &&
        typeof value.accountId === 'string' &&
        value.accountId &&
        typeof value.streamId === 'string' &&
        value.streamId &&
        canonicalJson([row.project, value.sourceId, value.accountId, value.streamId]) === row.stream,
      );
      const registered =
        Array.isArray(stages) &&
        stages.some(
          (stage) =>
            stage.id === row.stage_id &&
            stage.pageImport?.version === 1 &&
            stage.pageImport.sourceId === value?.sourceId &&
            stage.pageImport.accountId === value?.accountId &&
            stage.pageImport.streamId === value?.streamId,
        );
      if (
        !row.run_id ||
        !row.execution_id ||
        !row.pass_id ||
        !row.stage_id ||
        row.pass_id !== row.bound_pass_id ||
        !row.rule_version ||
        row.project !== row.snapshot_project ||
        row.snapshot_digest !== row.bound_snapshot_digest ||
        !scopeMatches ||
        !registered ||
        !Array.isArray(rules) ||
        row.bound_generation !== row.generation ||
        row.owner_run_id !== row.run_id ||
        row.owner_generation !== row.generation
      ) {
        throw new Error('Stored job pass does not match its registered project, scope, or generation');
      }
      this.validateStream(row.stream);
    }
    const receipts = this.db
      .prepare(
        `SELECT j.stream,j.pass_id AS job_pass,r.pass_id,r.page_no,r.batch_digest,r.coverage,r.next_cursor,r.manual_digest,
      g.stream AS graph_stream,g.pass_id AS graph_pass,g.page_no AS graph_page,g.next_cursor AS graph_cursor,g.done
      FROM job_batch_receipts r LEFT JOIN job_passes j ON j.run_id=r.run_id AND j.execution_id=r.execution_id
      LEFT JOIN graph_page_receipts g ON g.run_id=r.run_id AND g.execution_id=r.execution_id AND g.page_no=r.page_no
      ORDER BY r.run_id,r.execution_id,r.page_no`,
      )
      .all() as {
      stream: string | null;
      job_pass: string | null;
      pass_id: string;
      page_no: number;
      batch_digest: string;
      coverage: string;
      next_cursor: string | null;
      manual_digest: string | null;
      graph_stream: string | null;
      graph_pass: string | null;
      graph_page: number | null;
      graph_cursor: string | null;
      done: number | null;
    }[];
    for (const row of receipts) {
      if (
        row.stream === null ||
        row.job_pass !== row.pass_id ||
        row.graph_stream !== row.stream ||
        row.graph_pass !== row.pass_id ||
        row.graph_page !== row.page_no ||
        row.graph_cursor !== row.next_cursor ||
        row.done !== Number(row.next_cursor === null) ||
        !/^[a-f0-9]{64}$/u.test(row.batch_digest) ||
        !row.manual_digest ||
        !/^[a-f0-9]{64}$/u.test(row.manual_digest) ||
        !['partial', 'complete'].includes(row.coverage)
      ) {
        throw new Error('Stored job receipt does not match its graph page receipt');
      }
    }

    const admissions = this.db
      .prepare(
        `SELECT a.project,a.stream,a.record_id,a.version,a.run_id,a.execution_id,a.page_no,
          j.project AS job_project,j.stream AS job_stream,r.pass_id AS receipt_pass,g.stream AS graph_stream,g.pass_id AS graph_pass
         FROM job_event_admissions a LEFT JOIN job_passes j ON j.run_id=a.run_id AND j.execution_id=a.execution_id
         LEFT JOIN job_batch_receipts r ON r.run_id=a.run_id AND r.execution_id=a.execution_id AND r.page_no=a.page_no
         LEFT JOIN graph_page_receipts g ON g.run_id=a.run_id AND g.execution_id=a.execution_id AND g.page_no=a.page_no
         ORDER BY a.project,a.stream,a.record_id,a.version,a.run_id,a.execution_id,a.page_no`,
      )
      .all() as {
      project: string;
      stream: string;
      record_id: string;
      version: string;
      job_project: string | null;
      job_stream: string | null;
      receipt_pass: string | null;
      graph_stream: string | null;
      graph_pass: string | null;
    }[];
    for (const row of admissions) {
      if (
        !row.project ||
        row.job_project !== row.project ||
        row.job_stream !== row.stream ||
        !row.receipt_pass ||
        row.graph_stream !== row.stream ||
        row.graph_pass !== row.receipt_pass
      ) {
        throw new Error('Stored job event admission is not bound to its page receipt');
      }
      this.validateStream(row.stream);
      const streamParts = JSON.parse(row.stream) as unknown[];
      if (streamParts[0] !== row.project) throw new Error('Stored job event admission project does not match its stream');
    }
    const orphanHeads = this.db
      .prepare(
        `SELECT h.stream,h.record_id,h.version FROM job_event_heads h LEFT JOIN job_event_admissions a
         ON a.stream=h.stream AND a.record_id=h.record_id AND a.version=h.version
         WHERE a.stream IS NULL LIMIT 1`,
      )
      .get();
    if (orphanHeads) throw new Error('Stored job event head has no positive receipt admission');
    const orphanRules = this.db
      .prepare(
        'SELECT h.project,h.version FROM job_rule_heads h LEFT JOIN job_rules r ON r.project=h.project AND r.version=h.version WHERE r.version IS NULL LIMIT 1',
      )
      .get();
    const missingRuleHead = this.db
      .prepare('SELECT project FROM job_rules GROUP BY project EXCEPT SELECT project FROM job_rule_heads LIMIT 1')
      .get();
    if (orphanRules || missingRuleHead) throw new Error('Stored current job rules have no immutable definition or explicit selection');
    const badCoverage = this.db
      .prepare(
        `SELECT c.stream FROM job_stream_coverage c LEFT JOIN job_batch_receipts r
         ON r.run_id=c.run_id AND r.execution_id=c.execution_id AND r.page_no=c.page_no
         LEFT JOIN job_passes j ON j.run_id=c.run_id AND j.execution_id=c.execution_id
         WHERE c.confirmation<>'unknown' OR c.confirmed_cursor IS NOT NULL OR r.run_id IS NULL OR j.stream<>c.stream OR
           r.coverage<>c.reported_coverage OR c.pass_terminated<>CASE WHEN r.next_cursor IS NULL THEN 1 ELSE 0 END LIMIT 1`,
      )
      .get();
    if (badCoverage) throw new Error('Stored job coverage is not bound to an unconfirmed batch receipt');
  }

  private insertScheduleRow(schedule: BackgroundSchedule): void {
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
  }

  private updateScheduleRow(schedule: BackgroundSchedule, expectedRevision?: number): void {
    const row = this.db.prepare('SELECT revision,first_due,period_ms,next_due,pending FROM schedules WHERE id=?').get(schedule.id) as
      { revision: number; first_due: number; period_ms: number; next_due: number; pending: number } | undefined;
    if (!row) throw new Error('Schedule not found');
    if (expectedRevision !== undefined && row.revision !== expectedRevision) throw new Error('Schedule revision changed');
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
  }

  private claimRow(scheduleId: string, revision: number, now: number, trigger: 'timer' | 'manual'): BackgroundClaim | null {
    safeInteger(now, 'now');
    if (now < 0) throw new RangeError('now must be a UTC millisecond instant');
    const row = this.db
      .prepare('SELECT revision,enabled,next_due,period_ms,active_run_id,pending,paused FROM schedules WHERE id=?')
      .get(scheduleId) as ScheduleRow | undefined;
    if (!row || row.revision !== revision || !row.enabled || row.paused) return null;
    if (row.active_run_id) {
      if (trigger === 'timer' && now >= row.next_due) this.db.prepare('UPDATE schedules SET pending=1 WHERE id=?').run(scheduleId);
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
  }

  addSchedule(schedule: BackgroundSchedule): void {
    validateSchedule(schedule);
    this.transaction(() => {
      this.insertScheduleRow(schedule);
    });
  }

  updateSchedule(schedule: BackgroundSchedule): void {
    validateSchedule(schedule);
    this.transaction(() => {
      this.updateScheduleRow(schedule);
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

  pauseSchedule(scheduleId: string, revision: number): void {
    safeInteger(revision, 'revision');
    this.transaction(() => {
      this.assertCurrentGeneration();
      const result = this.db
        .prepare('UPDATE schedules SET paused=1 WHERE id=? AND revision=? AND active_run_id IS NULL')
        .run(scheduleId, revision);
      if (Number(result.changes) !== 1) throw new Error('Schedule cannot be paused at this revision or while active');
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
      const current = this.db.prepare('SELECT revision FROM schedules WHERE id=?').get(scheduleId) as { revision: number } | undefined;
      if (!current) return null;
      return this.claimRow(scheduleId, current.revision, now, trigger);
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
      this.db.prepare('UPDATE claim_bindings SET state=? WHERE run_id=?').run(outcome, runId);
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
    return this.transaction(() => this.beginImportInTransaction(claim, stream));
  }

  private beginImportInTransaction(claim: BackgroundClaim, stream: string): { passId: string; cursor: string | null } {
    this.requireCurrentClaim(claim);
    if (this.db.prepare('SELECT 1 FROM job_passes WHERE stream=? LIMIT 1').get(stream)) {
      throw new Error('Job-bound stream cannot be opened through the generic import path');
    }
    this.db.prepare('INSERT OR IGNORE INTO streams(stream,cursor,done,generation) VALUES(?,NULL,0,?)').run(stream, this.currentGeneration);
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
    this.db
      .prepare('INSERT INTO background_stream_heads(stream,pass_id) VALUES(?,?) ON CONFLICT(stream) DO UPDATE SET pass_id=excluded.pass_id')
      .run(stream, passId);
    this.db.prepare('INSERT INTO cursor_history(stream,pass_id,cursor_key) VALUES(?,?,?)').run(stream, passId, this.cursorKey(cursor));
    this.db.prepare('UPDATE streams SET done=0,generation=? WHERE stream=?').run(this.currentGeneration, stream);
    return { passId, cursor };
  }

  private beginJobImportInTransaction(
    claim: BackgroundClaim,
    stream: string,
    binding: { runId: string; executionId: string; stageId: string },
  ): { passId: string; cursor: string | null } {
    this.requireCurrentClaim(claim);
    if (binding.runId !== claim.runId) throw new Error('Job import execution is not bound to this claim');
    const active = this.db
      .prepare(
        `SELECT p.pass_id,p.done FROM current_imports c JOIN import_passes p ON p.stream=c.stream AND p.pass_id=c.pass_id
         WHERE c.stream=?`,
      )
      .get(stream) as { pass_id: string; done: number } | undefined;
    if (active && active.done === 0 && !this.db.prepare('SELECT 1 FROM job_passes WHERE pass_id=?').get(active.pass_id)) {
      throw new Error('A generic import pass cannot be rebound as a job pass');
    }
    const cursor =
      (this.db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string | null } | undefined)?.cursor ?? null;
    if (active && active.done === 0) return { passId: active.pass_id, cursor };
    const passId = randomUUID();
    this.db.prepare('INSERT OR IGNORE INTO streams(stream,cursor,done,generation) VALUES(?,NULL,0,?)').run(stream, this.currentGeneration);
    this.db
      .prepare('INSERT INTO import_passes(stream,pass_id,done,owner_run_id,owner_generation) VALUES(?,?,0,?,?)')
      .run(stream, passId, claim.runId, claim.generation);
    this.db
      .prepare('INSERT INTO current_imports(stream,pass_id) VALUES(?,?) ON CONFLICT(stream) DO UPDATE SET pass_id=excluded.pass_id')
      .run(stream, passId);
    this.db
      .prepare('INSERT INTO background_stream_heads(stream,pass_id) VALUES(?,?) ON CONFLICT(stream) DO UPDATE SET pass_id=excluded.pass_id')
      .run(stream, passId);
    this.db.prepare('INSERT INTO cursor_history(stream,pass_id,cursor_key) VALUES(?,?,?)').run(stream, passId, this.cursorKey(cursor));
    this.db.prepare('UPDATE streams SET done=0,generation=? WHERE stream=?').run(this.currentGeneration, stream);
    return { passId, cursor };
  }

  page(claim: BackgroundClaim, stream: string, passId: string, previous: string | null, page: BackgroundPage): number {
    this.validateStream(stream);
    validatePage(page);
    return this.transaction(() => this.pageInTransaction(claim, stream, passId, previous, page));
  }

  private pageInTransaction(
    claim: BackgroundClaim,
    stream: string,
    passId: string,
    previous: string | null,
    page: BackgroundPage,
    jobBinding?: { runId: string; executionId: string; stageId: string },
  ): number {
    this.requireCurrentClaim(claim);
    const exactJobPass = this.db
      .prepare('SELECT run_id,execution_id,stage_id,stream,pass_id,generation FROM job_passes WHERE pass_id=?')
      .get(passId) as
      { run_id: string; execution_id: string; stage_id: string | null; stream: string; pass_id: string; generation: string } | undefined;
    const reservedStream = this.db.prepare('SELECT 1 FROM job_passes WHERE stream=? LIMIT 1').get(stream);
    if (exactJobPass || reservedStream) {
      if (
        !jobBinding ||
        !exactJobPass ||
        jobBinding.runId !== claim.runId ||
        exactJobPass.run_id !== jobBinding.runId ||
        exactJobPass.execution_id !== jobBinding.executionId ||
        exactJobPass.stage_id !== jobBinding.stageId ||
        exactJobPass.stream !== stream ||
        exactJobPass.pass_id !== passId ||
        exactJobPass.generation !== claim.generation
      ) {
        throw new Error('Job-bound import requires its domain transaction participant');
      }
    } else if (jobBinding) {
      throw new Error('Job transaction participant has no durable job pass binding');
    }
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

  private requireBoundCurrentClaim(claim: BackgroundClaim): string {
    this.requireCurrentClaim(claim);
    const binding = this.db
      .prepare(
        `SELECT b.snapshot_digest,v.digest,v.project,v.request,v.workflow_json,v.base_sha FROM claim_bindings b
         JOIN schedule_snapshots v ON v.schedule_id=b.schedule_id AND v.revision=b.revision
         WHERE b.run_id=? AND b.schedule_id=? AND b.revision=?`,
      )
      .get(claim.runId, claim.scheduleId, claim.revision) as
      { snapshot_digest: string; digest: string; project: string; request: string; workflow_json: string; base_sha: string } | undefined;
    if (!binding) throw new Error('Page import requires a verified bound claim');
    let workflow: unknown;
    try {
      workflow = JSON.parse(binding.workflow_json);
    } catch {
      throw new Error('Page import claim snapshot is corrupt');
    }
    const snapshotDigest = createHash('sha256')
      .update(canonicalJson({ project: binding.project, request: binding.request, workflow, baseSha: binding.base_sha }))
      .digest('hex');
    if (binding.digest !== snapshotDigest || binding.snapshot_digest !== snapshotDigest) {
      throw new Error('Page import requires a verified bound claim');
    }
    return snapshotDigest;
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
