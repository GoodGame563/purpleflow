import type { DatabaseSync } from 'node:sqlite';
import type { ParticipationBlocker, ParticipationChannel, ParticipationRequestRef, ParticipationSource } from '../model/background.js';
import { canonical } from '../adapters/schema.js';
import { assertStoredParticipationBlocker, assertParticipationRequestRef } from './participation.js';

export type NotificationDeliveryState = 'queued' | 'disabled' | 'unconfigured' | 'sending' | 'delivered' | 'failed' | 'unknown';
export type NotificationDeliveryCode = 'CHANNEL_DISABLED' | 'CHANNEL_UNCONFIGURED' | 'DELIVERY_FAILED' | 'DELIVERY_INTERRUPTED' | null;
export type HarnessNotificationConfig = {
  revision: number;
  center: boolean;
  windows: boolean;
  telegramEnabled: boolean;
  /** Existing protected adapter connection; no credentials or destination values in this store. */
  telegramConnectionId: string | null;
};
export type HarnessNotificationDelivery = {
  requestId: string;
  channel: ParticipationChannel;
  state: NotificationDeliveryState;
  attempt: number;
  requestVersion: number | null;
  configRevision: number | null;
  updatedAt: number | null;
  code: NotificationDeliveryCode;
};
export type NotificationDeliveryLease = {
  requestId: string;
  channel: ParticipationChannel;
  attempt: number;
  generation: string;
  requestVersion: number;
  configRevision: number;
};
type Transaction = <T>(work: () => T) => T;
const channels: ParticipationChannel[] = ['center', 'windows', 'telegram'];
const integer = (value: number) => Number.isSafeInteger(value) && value >= 0;
const defaultConfig = (): HarnessNotificationConfig => ({
  revision: 0,
  center: true,
  windows: false,
  telegramEnabled: false,
  telegramConnectionId: null,
});
const validateProject = (project: string) => {
  if (typeof project !== 'string' || !project || project.length > 512 || /[\u0000-\u001f]/u.test(project))
    throw new Error('Invalid notification project');
};
const validateConfig = (value: Omit<HarnessNotificationConfig, 'revision'>) => {
  if (
    !value ||
    Object.keys(value).sort().join(',') !== 'center,telegramConnectionId,telegramEnabled,windows' ||
    typeof value.center !== 'boolean' ||
    typeof value.windows !== 'boolean' ||
    typeof value.telegramEnabled !== 'boolean' ||
    (value.telegramConnectionId !== null &&
      (typeof value.telegramConnectionId !== 'string' || !/^[\w.-]{1,200}$/.test(value.telegramConnectionId)))
  )
    throw new Error('Invalid notification configuration');
};

/** Execute inside the existing background schema transaction. No request/decision row is rewritten. */
export function migrateNotificationSchema(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(participation_deliveries)').all() as { name: string }[];
  if (!columns.length) throw new Error('Participation delivery table is missing');
  if (!columns.some((column) => column.name === 'attempt')) {
    db.exec(`
      ALTER TABLE participation_deliveries RENAME TO participation_deliveries_legacy;
      CREATE TABLE participation_deliveries (
        request_id TEXT NOT NULL REFERENCES participation_requests(id),
        channel TEXT NOT NULL CHECK(channel IN ('center','windows','telegram')),
        state TEXT NOT NULL CHECK(state IN ('queued','disabled','unconfigured','sending','delivered','failed','unknown')),
        attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt >= 0),
        request_version INTEGER, config_revision INTEGER, generation TEXT,
        updated_at INTEGER, code TEXT CHECK(code IS NULL OR code IN ('CHANNEL_DISABLED','CHANNEL_UNCONFIGURED','DELIVERY_FAILED','DELIVERY_INTERRUPTED')),
        PRIMARY KEY(request_id,channel)
      );
      INSERT INTO participation_deliveries(request_id,channel,state) SELECT request_id,channel,state FROM participation_deliveries_legacy;
      DROP TABLE participation_deliveries_legacy;
    `);
  }
  const required = ['request_id', 'channel', 'state', 'attempt', 'request_version', 'config_revision', 'generation', 'updated_at', 'code'];
  const actual = db
    .prepare('PRAGMA table_info(participation_deliveries)')
    .all()
    .map((row) => row.name);
  if (required.some((column) => !actual.includes(column))) throw new Error('Incomplete notification delivery schema');
  db.exec(`CREATE TABLE IF NOT EXISTS notification_settings (
    project TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision > 0), config_json TEXT NOT NULL
  )`);
}

/** Use before the generic CREATE IF NOT EXISTS block when opening an already-current schema. */
export function assertNotificationSchema(db: DatabaseSync): void {
  const required = ['request_id', 'channel', 'state', 'attempt', 'request_version', 'config_revision', 'generation', 'updated_at', 'code'];
  const columns = db
    .prepare('PRAGMA table_info(participation_deliveries)')
    .all()
    .map((row) => row.name);
  const settings = db
    .prepare('PRAGMA table_info(notification_settings)')
    .all()
    .map((row) => row.name);
  if (
    required.some((column) => !columns.includes(column)) ||
    ['project', 'revision', 'config_json'].some((column) => !settings.includes(column))
  )
    throw new Error('Current notification schema is incomplete; explicit repair is required');
}

/** Same SQLite connection, transaction and generation as ParticipationStore; delivery has no decision capability. */
export function createHarnessNotificationStore(db: DatabaseSync, transaction: Transaction, assertGeneration: () => string) {
  const settings = (project: string): HarnessNotificationConfig => {
    validateProject(project);
    const row = db.prepare('SELECT revision,config_json FROM notification_settings WHERE project=?').get(project) as
      { revision: number; config_json: string } | undefined;
    if (!row) return defaultConfig();
    const config = JSON.parse(row.config_json) as Omit<HarnessNotificationConfig, 'revision'>;
    validateConfig(config);
    if (!integer(row.revision) || row.revision === 0) throw new Error('Invalid stored notification configuration');
    return { ...config, revision: row.revision };
  };
  const assertRequest = (ref: ParticipationRequestRef, now: number) => {
    validateProject(ref.project);
    const row = db
      .prepare('SELECT project,version,source_seq,binding_digest,state,blocker_json FROM participation_requests WHERE id=?')
      .get(ref.id);
    if (
      !row ||
      row.project !== ref.project ||
      row.version !== ref.version ||
      row.source_seq !== ref.sourceSeq ||
      row.binding_digest !== ref.bindingDigest ||
      row.state !== 'open'
    )
      throw new Error('Stale notification request');
    assertStoredParticipationBlocker(row.blocker_json);
    const { expiresAt } = JSON.parse(row.blocker_json as string) as ParticipationBlocker;
    if (expiresAt !== null && now >= expiresAt) throw new Error('Notification request expired');
  };
  const validateDelivery = (channel: ParticipationChannel, now: number) => {
    if (!channels.includes(channel) || !integer(now)) throw new Error('Invalid notification delivery');
  };
  return {
    settings,
    /** Synchronous source projection seam; observe() immediately follows under the existing single journal owner. */
    projectionSequence(source: ParticipationSource, blocker: ParticipationBlocker | null): number | null {
      assertGeneration();
      const head = db
        .prepare(
          `SELECT h.source_seq,r.blocker_json FROM participation_heads h LEFT JOIN participation_requests r ON r.id=h.current_request_id
        WHERE h.project=? AND h.source_kind=? AND h.source_id=?`,
        )
        .get(source.project, source.kind, source.id) as { source_seq: number; blocker_json: string | null } | undefined;
      if (!head) return blocker === null ? null : 1;
      const previous = head.blocker_json === null ? null : JSON.parse(head.blocker_json);
      if (canonical(previous) === canonical(blocker)) return head.source_seq;
      if (!integer(head.source_seq) || head.source_seq >= Number.MAX_SAFE_INTEGER) throw new Error('Participation sequence exhausted');
      return head.source_seq + 1;
    },
    configure(project: string, expectedRevision: number, config: Omit<HarnessNotificationConfig, 'revision'>): HarnessNotificationConfig {
      validateProject(project);
      validateConfig(config);
      return transaction(() => {
        assertGeneration();
        const previous = settings(project);
        if (previous.revision !== expectedRevision || !integer(expectedRevision) || expectedRevision >= Number.MAX_SAFE_INTEGER)
          throw new Error('Stale notification configuration');
        const revision = previous.revision + 1;
        db.prepare(
          'INSERT INTO notification_settings(project,revision,config_json) VALUES(?,?,?) ON CONFLICT(project) DO UPDATE SET revision=excluded.revision,config_json=excluded.config_json',
        ).run(project, revision, JSON.stringify(config));
        return { ...config, revision };
      });
    },
    list(project: string): HarnessNotificationDelivery[] {
      validateProject(project);
      return db
        .prepare(
          `SELECT d.request_id AS requestId,d.channel,d.state,d.attempt,d.request_version AS requestVersion,
        d.config_revision AS configRevision,d.updated_at AS updatedAt,d.code FROM participation_deliveries d
        JOIN participation_requests r ON r.id=d.request_id WHERE r.project=? ORDER BY d.request_id,d.channel`,
        )
        .all(project) as HarnessNotificationDelivery[];
    },
    /** Closed point projection for the existing dispatcher; no scan, reservation or delivery. */
    delivery(project: string, ref: ParticipationRequestRef, channel: ParticipationChannel): HarnessNotificationDelivery | null {
      validateProject(project);
      assertParticipationRequestRef(ref);
      if (ref.project !== project || !channels.includes(channel)) throw new Error('Invalid notification delivery scope');
      return transaction(() => {
        assertGeneration();
        return (
          (db
            .prepare(
              `SELECT d.request_id AS requestId,d.channel,d.state,d.attempt,d.request_version AS requestVersion,
          d.config_revision AS configRevision,d.updated_at AS updatedAt,d.code FROM participation_deliveries d
          JOIN participation_requests r ON r.id=d.request_id WHERE r.project=? AND r.id=? AND r.version=?
          AND r.source_seq=? AND r.binding_digest=? AND d.channel=?`,
            )
            .get(project, ref.id, ref.version, ref.sourceSeq, ref.bindingDigest, channel) as HarnessNotificationDelivery | undefined) ??
          null
        );
      });
    },
    markUnavailable(
      ref: ParticipationRequestRef,
      channel: ParticipationChannel,
      state: 'disabled' | 'unconfigured',
      revision: number,
      now: number,
    ) {
      validateDelivery(channel, now);
      return transaction(() => {
        assertGeneration();
        assertRequest(ref, now);
        if (settings(ref.project).revision !== revision) throw new Error('Stale notification configuration');
        if (state !== 'disabled' && state !== 'unconfigured') throw new Error('Invalid unavailable channel state');
        db.prepare(
          `UPDATE participation_deliveries SET state=?,code=?,config_revision=?,updated_at=?,request_version=?
          WHERE request_id=? AND channel=? AND state IN ('queued','disabled','unconfigured')`,
        ).run(state, state === 'disabled' ? 'CHANNEL_DISABLED' : 'CHANNEL_UNCONFIGURED', revision, now, ref.version, ref.id, channel);
      });
    },
    reserve(
      ref: ParticipationRequestRef,
      channel: ParticipationChannel,
      revision: number,
      now: number,
      retry = false,
    ): NotificationDeliveryLease | null {
      validateDelivery(channel, now);
      return transaction(() => {
        const generation = assertGeneration();
        assertRequest(ref, now);
        if (settings(ref.project).revision !== revision) throw new Error('Stale notification configuration');
        const row = db
          .prepare('SELECT state,attempt FROM participation_deliveries WHERE request_id=? AND channel=?')
          .get(ref.id, channel) as { state: NotificationDeliveryState; attempt: number } | undefined;
        if (!row) throw new Error('Missing notification delivery');
        if (['sending', 'delivered', 'unknown'].includes(row.state) || (row.state === 'failed' && !retry)) return null;
        if (!integer(row.attempt) || row.attempt >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid notification attempt');
        const attempt = row.attempt + 1;
        db.prepare(
          `UPDATE participation_deliveries SET state='sending',attempt=?,generation=?,request_version=?,config_revision=?,updated_at=?,code=NULL
          WHERE request_id=? AND channel=?`,
        ).run(attempt, generation, ref.version, revision, now, ref.id, channel);
        return { requestId: ref.id, channel, attempt, generation, requestVersion: ref.version, configRevision: revision };
      });
    },
    settle(lease: NotificationDeliveryLease, outcome: 'delivered' | 'failed' | 'unknown', now: number): void {
      validateDelivery(lease.channel, now);
      if (!['delivered', 'failed', 'unknown'].includes(outcome)) throw new Error('Invalid notification outcome');
      transaction(() => {
        if (assertGeneration() !== lease.generation) throw new Error('Notification generation changed');
        const updated = db
          .prepare(
            `UPDATE participation_deliveries SET state=?,code=?,updated_at=?
          WHERE request_id=? AND channel=? AND state='sending' AND attempt=? AND generation=? AND request_version=? AND config_revision=?`,
          )
          .run(
            outcome,
            outcome === 'failed' ? 'DELIVERY_FAILED' : outcome === 'unknown' ? 'DELIVERY_INTERRUPTED' : null,
            now,
            lease.requestId,
            lease.channel,
            lease.attempt,
            lease.generation,
            lease.requestVersion,
            lease.configRevision,
          );
        if (updated.changes !== 1) throw new Error('Stale notification delivery lease');
      });
    },
    recover(now: number): void {
      if (!integer(now)) throw new Error('Invalid notification recovery clock');
      transaction(() => {
        assertGeneration();
        db.prepare(
          "UPDATE participation_deliveries SET state='unknown',code='DELIVERY_INTERRUPTED',updated_at=? WHERE state='sending'",
        ).run(now);
      });
    },
  };
}
export type HarnessNotificationStore = ReturnType<typeof createHarnessNotificationStore>;
