import type { DatabaseSync } from 'node:sqlite';
import { projectJobQueue, type Event, type Facts, type Manual, type Proof, type Rule, type Target } from '../jobs/matching.js';
import type { RetainedJobRecord } from './retained.js';

const unavailable = (): never => {
  throw new Error('JOB_AGENT_QUEUE_UNAVAILABLE');
};
const key = (scope: Target['scope'], id: string) => JSON.stringify([scope.projectId, scope.sourceId, scope.accountId, scope.streamId, id]);
const text = (value: unknown): string => (typeof value === 'string' && value.length > 0 ? value : unavailable());
const optional = (value: unknown): string | null =>
  value === undefined || value === null ? null : typeof value === 'string' ? value : unavailable();

/** Derive only after the receipt-bound reader has cut the selected source/account/stream/kind set.
 * Foreign proof/manual targets are removed before matching, so they cannot influence a visible status or reason. */
export function projectJobAgentQueue(db: DatabaseSync, projectId: string, records: readonly RetainedJobRecord[]) {
  const visible = new Set(
    records.map(({ reference: ref }) =>
      key({ projectId, sourceId: ref.sourceId, accountId: ref.accountId, streamId: ref.streamId }, ref.id),
    ),
  );
  const kinds = new Set(records.map((record) => record.reference.kind));
  const scopes = [...new Set(records.map(({ reference: ref }) => JSON.stringify([ref.sourceId, ref.accountId, ref.streamId])))].map(
    (row) => JSON.parse(row) as string[],
  );
  const allowedProofs = (value: unknown): Proof[] => {
    if (!Array.isArray(value)) return unavailable();
    return (value as Proof[]).filter((proof) => visible.has(key(proof.target.scope, proof.target.id)));
  };
  const events: Event[] = records.map(({ reference: ref, fields }) => {
    const scope = { projectId, sourceId: ref.sourceId, accountId: ref.accountId, streamId: ref.streamId };
    const direction = fields.direction;
    if (direction !== undefined && !['incoming', 'outgoing', 'unknown'].includes(direction as string)) return unavailable();
    const facts: Facts = {
      kind: ref.kind,
      ...(direction !== undefined ? { direction: direction as 'incoming' | 'outgoing' | 'unknown' } : {}),
      title: optional(fields.title),
      company: optional(fields.company),
      url: optional(fields.url),
      contact: optional(fields.contact),
      updatedAt: optional(fields.updatedAt),
      confirmed: allowedProofs(fields.confirmed),
      candidates: allowedProofs(fields.candidates),
    };
    return { scope, record: { id: ref.id, version: ref.version, value: facts } };
  });
  const ruleRow = db
    .prepare(
      `SELECT r.version,
    CASE WHEN length(CAST(r.rules_json AS BLOB))<=65536 THEN r.rules_json ELSE NULL END AS rules_json
    FROM job_rule_heads h JOIN job_rules r ON r.project=h.project AND r.version=h.version WHERE h.project=?`,
    )
    .get(projectId) as { version: string; rules_json: string | null } | undefined;
  const version = ruleRow ? text(ruleRow.version) : 'unclassified';
  const rules: Rule[] = [];
  if (ruleRow) {
    if (ruleRow.rules_json === null) return unavailable();
    const raw: unknown = JSON.parse(ruleRow.rules_json);
    if (!Array.isArray(raw) || raw.length > 256) return unavailable();
    for (const rule of raw) {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return unavailable();
      if (!kinds.has(rule.kind)) continue;
      const status = optional(rule.status),
        nextStep = optional(rule.nextStep);
      rules.push({
        id: text(rule.id),
        kind: rule.kind,
        category: text(rule.category),
        ...(status !== null ? { status } : {}),
        ...(nextStep !== null ? { nextStep } : {}),
      });
    }
  }
  // Select only commands whose event belongs to an explicitly selected scope. Never materialize neighbouring accounts' bodies.
  const commands = scopes.length
    ? (db
        .prepare(
          `SELECT CASE WHEN length(CAST(m.command_json AS BLOB))<=16384 THEN m.command_json ELSE NULL END AS body
    FROM job_manual m WHERE m.project=$project AND CASE WHEN json_valid(m.command_json) THEN EXISTS (
      SELECT 1 FROM json_each($scopes) s WHERE
      json_extract(m.command_json,'$.event.scope.projectId')=$project AND
      json_extract(m.command_json,'$.event.scope.sourceId')=json_extract(s.value,'$[0]') AND
      json_extract(m.command_json,'$.event.scope.accountId')=json_extract(s.value,'$[1]') AND
      json_extract(m.command_json,'$.event.scope.streamId')=json_extract(s.value,'$[2]')) ELSE 0 END
    ORDER BY m.seq LIMIT 10001`,
        )
        .all({ project: projectId, scopes: JSON.stringify(scopes) }) as { body: string | null }[])
    : [];
  if (commands.length > 10000) return unavailable();
  const versions = new Map(events.map((event) => [key(event.scope, event.record.id), event.record.version]));
  const manual: Manual[] = [];
  for (const command of commands) {
    if (command.body === null) return unavailable();
    const raw = JSON.parse(command.body) as Manual;
    if (
      !raw?.event?.scope ||
      !visible.has(key(raw.event.scope, raw.event.id)) ||
      versions.get(key(raw.event.scope, raw.event.id)) !== raw.version
    )
      continue;
    if (raw.action === 'link' && (!raw.target?.scope || !visible.has(key(raw.target.scope, raw.target.id)))) continue;
    manual.push(raw);
  }
  return { projection: projectJobQueue({ projectId, events, ruleVersion: version, rules, manual }), version, rules };
}
