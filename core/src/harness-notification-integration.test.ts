import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { HarnessService } from './harness.js';
import { SqliteBackgroundJournal } from './background/store.js';
import type { ParticipationBlocker } from './model/background.js';

const blocker: ParticipationBlocker = {
  link: { runId: 'synthetic-run', cycle: 1, stageId: 'review', executionId: 'synthetic-execution', attempt: 1 },
  scheduleId: null,
  reason: 'ask',
  bindingDigest: 'a'.repeat(64),
  policyHash: null,
  expiresAt: null,
};
const hash = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function temp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notification-integration-'));
  return root;
}
function cleanup(root: string) {
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(root).startsWith('notification-integration-'));
  fs.rmSync(root, { recursive: true, force: true });
}
function legacy7(root: string) {
  const journal = new SqliteBackgroundJournal(root);
  const request = journal.participation.observe(
    { project: 'synthetic-project', kind: 'graph', id: 'synthetic-run:synthetic-execution' },
    1,
    blocker,
    Date.now(),
  )!;
  journal.close();
  const db = new DatabaseSync(path.join(root, 'background.sqlite'));
  db.exec(`PRAGMA foreign_keys=OFF;BEGIN IMMEDIATE;
    ALTER TABLE participation_deliveries RENAME TO deliveries8;
    CREATE TABLE participation_deliveries(request_id TEXT NOT NULL REFERENCES participation_requests(id),channel TEXT NOT NULL CHECK(channel IN ('center','windows','telegram')),state TEXT NOT NULL CHECK(state='queued'),PRIMARY KEY(request_id,channel));
    INSERT INTO participation_deliveries(request_id,channel,state) SELECT request_id,channel,state FROM deliveries8;
    DROP TABLE deliveries8;DROP TABLE notification_settings;PRAGMA user_version=7;COMMIT;`);
  db.close();
  return request;
}
test('real schema7 copy migrates in the existing journal and preserves requests/deliveries without touching the source', (t) => {
  const root = temp(),
    source = path.join(root, 'source'),
    copy = path.join(root, 'copy');
  fs.mkdirSync(source);
  fs.mkdirSync(copy);
  const request = legacy7(source),
    sourceFile = path.join(source, 'background.sqlite'),
    before = hash(sourceFile);
  fs.copyFileSync(sourceFile, path.join(copy, 'background.sqlite'));
  const journal = new SqliteBackgroundJournal(copy);
  t.after(() => {
    journal.close();
    cleanup(root);
  });
  const raw = (journal as unknown as { db: DatabaseSync }).db;
  assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, 8);
  const restored = journal.participation.list('synthetic-project', Date.now());
  assert.equal(restored.length, 1);
  assert.deepEqual(restored[0].ref, request.ref);
  assert.equal(restored[0].deliveries.length, 3);
  assert.ok(restored[0].deliveries.every((delivery) => delivery.state === 'queued'));
  assert.deepEqual(journal.notifications.settings('synthetic-project'), {
    revision: 0,
    center: true,
    windows: false,
    telegramEnabled: false,
    telegramConnectionId: null,
  });
  assert.equal(hash(sourceFile), before);
});
test('actual journal reopen turns sending into unknown once and never reserves it for retry', (t) => {
  const root = temp();
  let journal = new SqliteBackgroundJournal(root);
  const request = journal.participation.observe(
    { project: 'synthetic-project', kind: 'graph', id: 'synthetic-run:synthetic-execution' },
    1,
    blocker,
    Date.now(),
  )!;
  const config = journal.notifications.configure('synthetic-project', 0, {
    center: true,
    windows: true,
    telegramEnabled: false,
    telegramConnectionId: null,
  });
  assert.ok(journal.notifications.reserve(request.ref, 'windows', config.revision, Date.now()));
  journal.close();
  journal = new SqliteBackgroundJournal(root);
  t.after(() => {
    journal.close();
    cleanup(root);
  });
  const windows = journal.notifications.list('synthetic-project').find((row) => row.channel === 'windows')!;
  assert.equal(windows.state, 'unknown');
  assert.equal(windows.attempt, 1);
  assert.equal(windows.code, 'DELIVERY_INTERRUPTED');
  assert.equal(journal.notifications.reserve(request.ref, 'windows', config.revision, Date.now(), true), null);
});
test('current notification schema corruption and legacy7 graph corruption are refused without repair', (t) => {
  for (const mode of ['notification8', 'graph7'] as const) {
    const parent = temp();
    t.after(() => cleanup(parent));
    const root = path.join(parent, mode);
    fs.mkdirSync(root);
    if (mode === 'graph7') legacy7(root);
    else new SqliteBackgroundJournal(root).close();
    const file = path.join(root, 'background.sqlite'),
      db = new DatabaseSync(file);
    db.exec(mode === 'notification8' ? 'DROP TABLE notification_settings' : 'DROP TABLE graph_page_receipts');
    db.close();
    const before = hash(file);
    assert.throws(
      () => new SqliteBackgroundJournal(root),
      mode === 'notification8' ? /Current notification schema is incomplete/ : /Schema 7 background job queue tables are incomplete/,
    );
    assert.equal(hash(file), before);
  }
});

test('real Harness saves capture row creation and a projection failure cannot erase the authoritative waiting stage', async (t) => {
  const root = temp();
  t.after(() => cleanup(root));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, windowsHide: true, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'README.md'), 'Synthetic observation fixture');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial');
  let projections = 0;
  const service = new HarnessService(path.join(root, 'profile'), process.env, undefined, undefined, undefined, undefined, undefined, () => {
    projections++;
    throw new Error('Synthetic projection unavailable');
  });
  const started = await service.start(project, 'Observe a real owner wait', {
    version: 1,
    name: 'Observed external review',
    stages: [
      {
        id: 'review',
        title: 'Review',
        role: 'reviewer',
        kind: 'external',
        timeoutMs: 1000,
        profile: { model: 'gpt-6.2-astra', effort: 'low', instructions: 'Synthetic fixture', skills: [], tools: [] },
      },
    ],
  });
  let run = await service.get(started.id);
  for (let i = 0; i < 100 && run?.status === 'running'; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    run = await service.get(started.id);
  }
  assert.equal(run?.status, 'waiting');
  assert.equal(run?.storageFault, undefined);
  assert.ok(projections > 0);
  const row = run!.attempts[0].stages[0];
  assert.equal(row.status, 'waiting');
  assert.ok(row.observation?.queuedAt);
  assert.equal(row.observation.complete, true);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'profile', 'harness', 'runs', started.id + '.json'), 'utf8'));
  assert.equal(saved.status, 'waiting');
  assert.equal(saved.attempts[0].stages[0].observation.queuedAt, row.observation.queuedAt);
});
