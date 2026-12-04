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
    CREATE TABLE IF NOT EXISTS job_manual(project TEXT NOT NULL,seq INTEGER NOT NULL,command_json TEXT NOT NULL,PRIMARY KEY(project,seq));
    CREATE TABLE IF NOT EXISTS job_decisions(project TEXT NOT NULL,event_key TEXT NOT NULL,version TEXT NOT NULL,rule_version TEXT NOT NULL,projection_digest TEXT NOT NULL,decision_json TEXT NOT NULL,PRIMARY KEY(project,event_key,version,rule_version,projection_digest));
    CREATE TABLE IF NOT EXISTS job_current_decisions(project TEXT NOT NULL,event_key TEXT NOT NULL,version TEXT NOT NULL,rule_version TEXT NOT NULL,projection_digest TEXT NOT NULL,decision_json TEXT NOT NULL,PRIMARY KEY(project,event_key,version));
    CREATE TABLE IF NOT EXISTS job_event_heads(stream TEXT NOT NULL,record_id TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(stream,record_id),FOREIGN KEY(stream,record_id,version) REFERENCES records(stream,record_id,version));
    CREATE TABLE IF NOT EXISTS job_passes(run_id TEXT NOT NULL,execution_id TEXT NOT NULL,stream TEXT NOT NULL,pass_id TEXT NOT NULL,project TEXT NOT NULL,scope_json TEXT NOT NULL,rule_version TEXT NOT NULL,rules_json TEXT NOT NULL,generation TEXT NOT NULL,PRIMARY KEY(run_id,execution_id),UNIQUE(pass_id),FOREIGN KEY(run_id,execution_id,stream) REFERENCES claim_import_passes(run_id,execution_id,stream));
    CREATE TABLE IF NOT EXISTS job_batch_receipts(run_id TEXT NOT NULL,execution_id TEXT NOT NULL,page_no INTEGER NOT NULL,pass_id TEXT NOT NULL,batch_digest TEXT NOT NULL,coverage TEXT NOT NULL CHECK(coverage IN ('partial','complete')),next_cursor TEXT,PRIMARY KEY(run_id,execution_id,page_no),FOREIGN KEY(run_id,execution_id) REFERENCES job_passes(run_id,execution_id));`);
}

export function projectStoredQueue(db: DatabaseSync, projectId: string): ReturnType<typeof projectJobQueue> {
  const events = readProjectEvents(db, projectId);
  const rule = db.prepare('SELECT version,rules_json FROM job_rules WHERE project=? ORDER BY rowid DESC LIMIT 1').get(projectId) as
    { version: string; rules_json: string } | undefined;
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
  const row = db.prepare('SELECT version,rules_json FROM job_rules WHERE project=? ORDER BY rowid DESC LIMIT 1').get(projectId) as
    { version: string; rules_json: string } | undefined;
  return row ? { version: row.version, rules: JSON.parse(row.rules_json) as Rule[] } : { version: 'unclassified', rules: [] };
}

export function readProjectEvents(db: DatabaseSync, projectId: string): Event[] {
  const rows = db
    .prepare(
      `SELECT r.stream,r.record_id,r.version,r.value_json FROM records r
    WHERE r.version=COALESCE((SELECT h.version FROM job_event_heads h WHERE h.stream=r.stream AND h.record_id=r.record_id),
      (SELECT r2.version FROM records r2 WHERE r2.stream=r.stream AND r2.record_id=r.record_id ORDER BY r2.rowid DESC LIMIT 1))
    ORDER BY r.stream,r.record_id`,
    )
    .all() as { stream: string; record_id: string; version: string; value_json: string }[];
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
