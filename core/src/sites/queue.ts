import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { projectJobQueue, type Event, type Manual, type Rule } from '../jobs/matching.js';

/** Local, project-scoped queue persistence primitives. The caller must supply the
 * journal transaction so decisions and the page checkpoint share one commit. */
export type QueueInput = Readonly<{
  projectId: string;
  events: readonly Event[];
  ruleVersion: string;
  rules: readonly Rule[];
  manual?: readonly Manual[];
}>;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
    .join(',')}}`;
}

export function ensureJobQueueSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS job_rules(project TEXT NOT NULL,version TEXT NOT NULL,rules_json TEXT NOT NULL,PRIMARY KEY(project,version));
    CREATE TABLE IF NOT EXISTS job_rule_heads(project TEXT PRIMARY KEY,version TEXT NOT NULL,FOREIGN KEY(project,version) REFERENCES job_rules(project,version));
    CREATE TABLE IF NOT EXISTS job_manual(project TEXT NOT NULL,seq INTEGER NOT NULL,command_json TEXT NOT NULL,PRIMARY KEY(project,seq));
    CREATE TABLE IF NOT EXISTS job_decisions(project TEXT NOT NULL,event_key TEXT NOT NULL,version TEXT NOT NULL,rule_version TEXT NOT NULL,projection_digest TEXT NOT NULL,decision_json TEXT NOT NULL,PRIMARY KEY(project,event_key,version,rule_version,projection_digest));
    CREATE TABLE IF NOT EXISTS job_current_decisions(project TEXT NOT NULL,event_key TEXT NOT NULL,version TEXT NOT NULL,rule_version TEXT NOT NULL,projection_digest TEXT NOT NULL,decision_json TEXT NOT NULL,PRIMARY KEY(project,event_key,version));
    CREATE TABLE IF NOT EXISTS job_event_heads(stream TEXT NOT NULL,record_id TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(stream,record_id),FOREIGN KEY(stream,record_id,version) REFERENCES records(stream,record_id,version));
    CREATE TABLE IF NOT EXISTS job_passes(run_id TEXT NOT NULL,execution_id TEXT NOT NULL,stage_id TEXT,stream TEXT NOT NULL,pass_id TEXT NOT NULL,project TEXT NOT NULL,scope_json TEXT NOT NULL,rule_version TEXT NOT NULL,rules_json TEXT NOT NULL,generation TEXT NOT NULL,PRIMARY KEY(run_id,execution_id),UNIQUE(pass_id),FOREIGN KEY(run_id,execution_id,stream) REFERENCES claim_import_passes(run_id,execution_id,stream));
    CREATE TABLE IF NOT EXISTS job_batch_receipts(run_id TEXT NOT NULL,execution_id TEXT NOT NULL,page_no INTEGER NOT NULL,pass_id TEXT NOT NULL,batch_digest TEXT NOT NULL,coverage TEXT NOT NULL CHECK(coverage IN ('partial','complete')),next_cursor TEXT,manual_digest TEXT NOT NULL,PRIMARY KEY(run_id,execution_id,page_no),FOREIGN KEY(run_id,execution_id) REFERENCES job_passes(run_id,execution_id));
    CREATE TABLE IF NOT EXISTS job_event_admissions(project TEXT NOT NULL,stream TEXT NOT NULL,record_id TEXT NOT NULL,version TEXT NOT NULL,run_id TEXT NOT NULL,execution_id TEXT NOT NULL,page_no INTEGER NOT NULL,PRIMARY KEY(stream,record_id,version,run_id,execution_id,page_no),FOREIGN KEY(stream,record_id,version) REFERENCES records(stream,record_id,version),FOREIGN KEY(run_id,execution_id,page_no) REFERENCES job_batch_receipts(run_id,execution_id,page_no));
    CREATE TABLE IF NOT EXISTS job_stream_coverage(stream TEXT PRIMARY KEY,reported_coverage TEXT NOT NULL CHECK(reported_coverage IN ('partial','complete')),pass_terminated INTEGER NOT NULL CHECK(pass_terminated IN (0,1)),confirmed_cursor TEXT,confirmation TEXT NOT NULL CHECK(confirmation='unknown'),run_id TEXT NOT NULL,execution_id TEXT NOT NULL,page_no INTEGER NOT NULL,FOREIGN KEY(run_id,execution_id,page_no) REFERENCES job_batch_receipts(run_id,execution_id,page_no));
    CREATE INDEX IF NOT EXISTS job_admissions_project ON job_event_admissions(project,stream,record_id,version);`);
  if (!columnExists(db, 'job_passes', 'stage_id')) db.exec('ALTER TABLE job_passes ADD COLUMN stage_id TEXT');
  if (!columnExists(db, 'job_batch_receipts', 'manual_digest')) {
    db.exec('ALTER TABLE job_batch_receipts ADD COLUMN manual_digest TEXT');
    const emptyDigest = createHash('sha256').update('[]').digest('hex');
    db.prepare('UPDATE job_batch_receipts SET manual_digest=? WHERE manual_digest IS NULL').run(emptyDigest);
  }
}

function columnExists(db: DatabaseSync, table: string, name: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((column) => column.name === name);
}

export function digestManualCommands(commands: readonly Manual[]): string {
  return createHash('sha256').update(canonicalJson(commands)).digest('hex');
}

/** Schema 5 had no durable positive receipt membership or explicit current-rule head. */
export function migrateJobQueueSchema5(db: DatabaseSync): void {
  const ambiguous = Number(
    (
      db
        .prepare(
          `SELECT (SELECT count(*) FROM job_event_heads) + (SELECT count(*) FROM job_manual) +
            (SELECT count(*) FROM job_decisions) + (SELECT count(*) FROM job_current_decisions) AS count`,
        )
        .get() as { count: number }
    ).count,
  );
  if (ambiguous !== 0) throw new Error('Schema 5 job history lacks unambiguous receipt membership; explicit repair is required');

  const passes = db
    .prepare(
      `SELECT j.run_id,j.execution_id,j.stage_id,j.project,j.scope_json,s.workflow_json
       FROM job_passes j JOIN claim_bindings b ON b.run_id=j.run_id
       JOIN schedule_snapshots s ON s.schedule_id=b.schedule_id AND s.revision=b.revision
       ORDER BY j.run_id,j.execution_id`,
    )
    .all() as {
    run_id: string;
    execution_id: string;
    stage_id: string | null;
    project: string;
    scope_json: string;
    workflow_json: string;
  }[];
  for (const row of passes) {
    if (row.stage_id) continue;
    const scope = JSON.parse(row.scope_json) as { sourceId?: string; accountId?: string; streamId?: string };
    const workflow = JSON.parse(row.workflow_json) as {
      stages?: { id?: string; pageImport?: { version?: number; sourceId?: string; accountId?: string; streamId?: string } }[];
    };
    const matching = (workflow.stages ?? []).filter(
      (stage) =>
        stage.pageImport?.version === 1 &&
        stage.pageImport.sourceId === scope.sourceId &&
        stage.pageImport.accountId === scope.accountId &&
        stage.pageImport.streamId === scope.streamId,
    );
    if (matching.length !== 1 || typeof matching[0]?.id !== 'string') {
      throw new Error('Schema 5 job execution stage is ambiguous; explicit repair is required');
    }
    db.prepare('UPDATE job_passes SET stage_id=? WHERE run_id=? AND execution_id=?').run(matching[0].id, row.run_id, row.execution_id);
  }

  const projects = db.prepare('SELECT DISTINCT project FROM job_rules ORDER BY project').all() as { project: string }[];
  const latestReceipt = db.prepare(
    `SELECT j.project,j.rule_version FROM job_batch_receipts r JOIN job_passes j ON j.run_id=r.run_id AND j.execution_id=r.execution_id
     WHERE j.project=? ORDER BY r.rowid DESC LIMIT 1`,
  );
  const ruleExists = db.prepare('SELECT 1 FROM job_rules WHERE project=? AND version=?');
  for (const { project } of projects) {
    const current = latestReceipt.get(project) as { project: string; rule_version: string } | undefined;
    if (!current || !ruleExists.get(project, current.rule_version)) {
      throw new Error('Schema 5 current rule version cannot be derived from a committed receipt; explicit repair is required');
    }
    db.prepare('INSERT INTO job_rule_heads(project,version) VALUES(?,?)').run(project, current.rule_version);
  }
  db.prepare(
    `INSERT INTO job_stream_coverage(stream,reported_coverage,pass_terminated,confirmed_cursor,confirmation,run_id,execution_id,page_no)
     SELECT j.stream,r.coverage,CASE WHEN r.next_cursor IS NULL THEN 1 ELSE 0 END,NULL,'unknown',r.run_id,r.execution_id,r.page_no
     FROM job_batch_receipts r JOIN job_passes j ON j.run_id=r.run_id AND j.execution_id=r.execution_id
     WHERE r.rowid=(SELECT MAX(r2.rowid) FROM job_batch_receipts r2 JOIN job_passes j2 ON j2.run_id=r2.run_id AND j2.execution_id=r2.execution_id WHERE j2.stream=j.stream)`,
  ).run();
}

export function projectStoredQueue(db: DatabaseSync, projectId: string): ReturnType<typeof projectJobQueue> {
  const events = readProjectEvents(db, projectId);
  const rule = db
    .prepare(
      'SELECT r.version,r.rules_json FROM job_rule_heads h JOIN job_rules r ON r.project=h.project AND r.version=h.version WHERE h.project=?',
    )
    .get(projectId) as { version: string; rules_json: string } | undefined;
  const manual = (
    db.prepare('SELECT command_json FROM job_manual WHERE project=? ORDER BY seq').all(projectId) as { command_json: string }[]
  ).map((row) => JSON.parse(row.command_json) as Manual);
  return projectJobQueue({
    projectId,
    events,
    ruleVersion: rule?.version ?? 'unclassified',
    rules: rule ? (JSON.parse(rule.rules_json) as Rule[]) : [],
    manual,
  });
}

export function latestQueueRules(db: DatabaseSync, projectId: string): { version: string; rules: Rule[] } {
  const row = db
    .prepare(
      'SELECT r.version,r.rules_json FROM job_rule_heads h JOIN job_rules r ON r.project=h.project AND r.version=h.version WHERE h.project=?',
    )
    .get(projectId) as { version: string; rules_json: string } | undefined;
  return row ? { version: row.version, rules: JSON.parse(row.rules_json) as Rule[] } : { version: 'unclassified', rules: [] };
}

export function readProjectEvents(db: DatabaseSync, projectId: string): Event[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT r.stream,r.record_id,r.version,r.value_json FROM job_event_heads h
    JOIN records r ON r.stream=h.stream AND r.record_id=h.record_id AND r.version=h.version
    JOIN job_event_admissions a ON a.stream=h.stream AND a.record_id=h.record_id AND a.version=h.version
    JOIN job_batch_receipts br ON br.run_id=a.run_id AND br.execution_id=a.execution_id AND br.page_no=a.page_no
    WHERE a.project=? ORDER BY r.stream,r.record_id`,
    )
    .all(projectId) as { stream: string; record_id: string; version: string; value_json: string }[];
  const events: Event[] = [];
  for (const row of rows) {
    let parts: unknown;
    try {
      parts = JSON.parse(row.stream);
    } catch {
      continue;
    }
    if (!Array.isArray(parts) || parts.length !== 4 || parts[0] !== projectId) continue;
    const [scopeProject, sourceId, accountId, streamId] = parts;
    const value = JSON.parse(row.value_json) as Event['record']['value'];
    if (!value || !['vacancy', 'application', 'recruiter-message', 'mail'].includes(value.kind)) continue;
    events.push({
      scope: {
        projectId: scopeProject as string,
        sourceId: sourceId as string,
        accountId: accountId as string,
        streamId: streamId as string,
      },
      record: { id: row.record_id, version: row.version, value },
    });
  }
  return events;
}

export function persistQueue(db: DatabaseSync, input: QueueInput): ReturnType<typeof projectJobQueue> {
  const manualBySeq = new Map<number, Manual>();
  const prior = db.prepare('SELECT command_json FROM job_manual WHERE project=? ORDER BY seq').all(input.projectId) as {
    command_json: string;
  }[];
  for (const row of prior) {
    const command = JSON.parse(row.command_json) as Manual;
    manualBySeq.set(command.seq, command);
  }
  for (const command of input.manual ?? []) {
    const previous = manualBySeq.get(command.seq);
    if (previous && canonicalJson(previous) !== canonicalJson(command)) throw new Error('Manual command sequence conflicts');
    manualBySeq.set(command.seq, command);
  }
  const manual = [...manualBySeq.values()].sort((left, right) => left.seq - right.seq);
  const projection = projectJobQueue({ ...input, manual });
  const rulesJson = canonicalJson(input.rules);
  const old = db.prepare('SELECT rules_json FROM job_rules WHERE project=? AND version=?').get(input.projectId, input.ruleVersion) as
    { rules_json: string } | undefined;
  if (old && old.rules_json !== rulesJson) throw new Error('Rule version is immutable');
  db.prepare('INSERT OR IGNORE INTO job_rules(project,version,rules_json) VALUES(?,?,?)').run(
    input.projectId,
    input.ruleVersion,
    rulesJson,
  );
  db.prepare('INSERT INTO job_rule_heads(project,version) VALUES(?,?) ON CONFLICT(project) DO UPDATE SET version=excluded.version').run(
    input.projectId,
    input.ruleVersion,
  );
  for (const command of input.manual ?? []) {
    const json = canonicalJson(command);
    const existing = db.prepare('SELECT command_json FROM job_manual WHERE project=? AND seq=?').get(input.projectId, command.seq) as
      { command_json: string } | undefined;
    if (existing && existing.command_json !== json) throw new Error('Manual command sequence conflicts');
    db.prepare('INSERT OR IGNORE INTO job_manual(project,seq,command_json) VALUES(?,?,?)').run(input.projectId, command.seq, json);
  }
  const projectionDigest = createHash('sha256')
    .update(canonicalJson({ events: input.events, ruleVersion: input.ruleVersion, rules: input.rules, manual }))
    .digest('hex');
  db.prepare('DELETE FROM job_current_decisions WHERE project=?').run(input.projectId);
  for (const decision of projection.decisions) {
    const key = JSON.stringify([
      decision.event.scope.sourceId,
      decision.event.scope.accountId,
      decision.event.scope.streamId,
      decision.event.record.id,
    ]);
    const json = canonicalJson(decision);
    db.prepare(
      'INSERT OR IGNORE INTO job_decisions(project,event_key,version,rule_version,projection_digest,decision_json) VALUES(?,?,?,?,?,?)',
    ).run(input.projectId, key, decision.version, input.ruleVersion, projectionDigest, json);
    db.prepare(
      `INSERT INTO job_current_decisions(project,event_key,version,rule_version,projection_digest,decision_json) VALUES(?,?,?,?,?,?)
      ON CONFLICT(project,event_key,version) DO UPDATE SET rule_version=excluded.rule_version,projection_digest=excluded.projection_digest,decision_json=excluded.decision_json`,
    ).run(input.projectId, key, decision.version, input.ruleVersion, projectionDigest, json);
  }
  return projection;
}
