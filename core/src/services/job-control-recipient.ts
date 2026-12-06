import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canonical } from '../adapters/schema.js';
import type { Json } from '../model/adapters.js';

const stringify = (value: unknown) => canonical(value as Json);
const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
function requireProof(value: unknown): asserts value {
  if (!value) throw new Error('CONTROL_RECIPIENT_UNAVAILABLE');
}
function physical(target: string, directory: boolean) {
  const stat = fs.lstatSync(target);
  requireProof(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1));
  requireProof(path.resolve(fs.realpathSync.native(target)).toLowerCase() === path.resolve(target).toLowerCase());
  return { dev: stat.dev, ino: stat.ino };
}
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  requireProof(!!value && typeof value === 'object' && !Array.isArray(value));
  requireProof(Object.keys(value).sort().join(',') === [...keys].sort().join(','));
}
function timestamp(value: unknown): asserts value is string {
  requireProof(typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
}

/** Host-only independent readback. The caller supplies its provisioned physical recipient,
 * never a path from stdout, an artifact, a renderer or a package response. No repair/writes. */
export function readControlApplyReceipt(root: string, key: string, inputDigest: string, vacancy: { id: string; version: string }) {
  requireProof(/^[a-f0-9]{64}$/.test(inputDigest));
  const rootIdentity = physical(root, true);
  physical(path.join(root, 'acks'), true);
  physical(path.join(root, 'attempts'), true);
  const ackPath = path.join(root, 'acks', hash(key) + '.json');
  const dbPath = path.join(root, 'recipient.sqlite3');
  physical(ackPath, false);
  physical(dbPath, false);
  requireProof(fs.statSync(ackPath).size <= 64 * 1024);
  const raw = fs.readFileSync(ackPath, 'utf8');
  const ack: unknown = JSON.parse(raw);
  exact(ack, ['version', 'key', 'providerId', 'accountId', 'destination', 'vacancy', 'target', 'inputDigest', 'externalId', 'acceptedAt']);
  requireProof(raw === stringify(ack));
  requireProof(ack.version === 1 && ack.key === key && ack.providerId === 'harness-job-control' && ack.accountId === 'control-account');
  requireProof(ack.destination === 'https://control.jobs.harness.invalid/' && stringify(ack.vacancy) === stringify(vacancy));
  const target = ['harness-job-control', 'control-account', vacancy.id];
  requireProof(stringify(ack.target) === stringify({ providerId: target[0], accountId: target[1], vacancyId: target[2] }));
  requireProof(ack.inputDigest === inputDigest && ack.externalId === 'control-app-' + hash(stringify(target)));
  timestamp(ack.acceptedAt);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('BEGIN');
    requireProof(
      db.prepare('PRAGMA user_version').get()?.user_version === 1 && db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok',
    );
    const stored = db.prepare('SELECT target,input_digest,ack_json FROM effects WHERE key=?').get(key);
    requireProof(stored && stored.target === stringify(target) && stored.input_digest === inputDigest && stored.ack_json === raw);
    requireProof(db.prepare('SELECT count(*) AS n FROM effects WHERE target=?').get(stringify(target))?.n === 1);
    const attempts = db
      .prepare(
        'SELECT attempt_id,key,input_digest,vacancy_id,disposition,attempted_at FROM execute_attempts WHERE vacancy_id=? ORDER BY seq',
      )
      .all(vacancy.id);
    const starts = fs
      .readdirSync(path.join(root, 'attempts'))
      .map((name) => {
        requireProof(/^[a-f0-9-]{36}\.json$/.test(name));
        const file = path.join(root, 'attempts', name);
        physical(file, false);
        requireProof(fs.statSync(file).size <= 64 * 1024);
        const text = fs.readFileSync(file, 'utf8');
        const row: unknown = JSON.parse(text);
        exact(row, ['version', 'id', 'key', 'inputDigest', 'vacancyId', 'attemptedAt']);
        requireProof(text === stringify(row) && row.version === 1 && row.id + '.json' === name);
        requireProof(typeof row.key === 'string' && typeof row.inputDigest === 'string' && /^[a-f0-9]{64}$/.test(row.inputDigest));
        requireProof(
          ['control-success', 'control-accepted-then-drop', 'control-status-unavailable', 'control-qualification-probe'].includes(
            String(row.vacancyId),
          ),
        );
        timestamp(row.attemptedAt);
        return row;
      })
      .filter((row) => row.vacancyId === vacancy.id);
    for (const attempt of attempts) {
      requireProof(['accepted', 'replay', 'key-conflict', 'target-conflict', 'not-admitted'].includes(String(attempt.disposition)));
      requireProof(
        starts.some(
          (row) =>
            row.id === attempt.attempt_id &&
            row.key === attempt.key &&
            row.inputDigest === attempt.input_digest &&
            row.vacancyId === attempt.vacancy_id &&
            row.attemptedAt === attempt.attempted_at,
        ),
      );
    }
    const accepted = attempts.filter((row) => row.disposition === 'accepted');
    requireProof(
      accepted.length === 1 && accepted[0].key === key && accepted[0].input_digest === inputDigest && accepted[0].vacancy_id === vacancy.id,
    );
    requireProof(
      starts.filter(
        (row) =>
          row.id === accepted[0].attempt_id &&
          row.key === key &&
          row.inputDigest === inputDigest &&
          row.attemptedAt === accepted[0].attempted_at,
      ).length === 1,
    );
    requireProof(stringify(physical(root, true)) === stringify(rootIdentity));
    return Object.freeze({
      externalId: ack.externalId as string,
      acceptedAt: ack.acceptedAt,
      ackDigest: hash(raw),
      targetAttempts: starts.length,
      keyAttempts: starts.filter((row) => row.key === key).length,
      committedAttempts: attempts.length,
    });
  } finally {
    db.close();
  }
}
