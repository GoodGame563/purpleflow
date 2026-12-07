import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SqliteBackgroundJournal } from './background/store.js';
import { backgroundDigest } from './background/authority.js';
import { canonicalStreamKey } from './background/import.js';
import { jobSourcePageToWire } from './job-search-sources/page.js';
import type { BackgroundClaim, BackgroundSnapshot } from './model/background.js';
import type { Batch, JobPass } from './model/sites.js';

test('job history reads only exact paired receipts across finished claims, a newer stream head and host restart', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-receipt-integration-'));
  let journal = new SqliteBackgroundJournal(dir);
  t.after(() => {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const project = 'D:/synthetic/receipt-project';
  const scope = { sourceId: 'fixture', accountId: 'account', streamId: 'vacancies' };
  const job: JobPass = { projectId: project, scope, ruleVersion: 'v1', rules: [{ id: 'open', kind: 'vacancy', category: 'open' }] };
  const stream = canonicalStreamKey(project, scope.sourceId, scope.accountId, scope.streamId);
  const body = {
    project,
    request: 'Synthetic paired job receipt control',
    baseSha: 'a'.repeat(40),
    workflow: {
      version: 2 as const,
      name: 'Receipt control',
      stages: [
        {
          id: 'read',
          kind: 'program' as const,
          title: 'Read',
          role: 'executor' as const,
          command: 'node',
          args: ['fixture.js'],
          isolation: 'trusted-host' as const,
          timeoutMs: 10000,
          pageImport: { version: 1 as const, ...scope },
        },
      ],
      edges: [],
    },
  };
  const snapshot: BackgroundSnapshot = { ...body, digest: backgroundDigest(body) };
  const schedule = { id: 'receipt-schedule', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' };
  journal.bindings.bind(schedule, null, snapshot);
  const claim = journal.bindings.claimCurrent(schedule.id, 1, 0, 'manual')!;
  journal.bindings.markClaimIssued(claim);
  const opened = journal.pages.openJobPass(claim, 'read', 'first', job);
  const batch: Batch = {
    stream,
    seq: 0,
    items: [{ kind: 'vacancy', id: 'v1', revision: 'r1', fields: { title: 'Engineer' } }],
    next: 'watermark-1',
    coverage: 'partial',
  };
  const db = () => (journal as unknown as { db: DatabaseSync }).db;
  const unchanged = (action: () => void) => {
    const before = db().prepare('SELECT total_changes() AS n').get()?.n;
    const current = db().prepare('SELECT * FROM current_imports').all();
    action();
    assert.equal(db().prepare('SELECT total_changes() AS n').get()?.n, before);
    assert.deepEqual(db().prepare('SELECT * FROM current_imports').all(), current);
  };
  unchanged(() =>
    assert.throws(() => journal.pages.readJobPageReceipt(claim, 'first', 1, opened.passId, null, batch), /receipt is missing/),
  );
  journal.pages.commitJobPage(claim, 'first', 1, opened.passId, null, batch);
  const receipt = journal.pages.readJobPageReceipt(claim, 'first', 1, opened.passId, null, batch);
  unchanged(() => {
    const generic = journal.pages.readPageReceipt as unknown as (...args: unknown[]) => unknown;
    assert.throws(() => generic(claim, 'first', 1, stream, opened.passId, null, jobSourcePageToWire(batch), true), /Job-bound pass/);
  });
  assert.equal(receipt.recordCount, 1);
  assert.equal(receipt.done, false);
  journal.pages.commitJobPage(claim, 'first', 2, opened.passId, 'watermark-1', {
    stream,
    seq: 1,
    items: [],
    next: null,
    coverage: 'partial',
  });
  journal.finish(claim.runId, 'passed');
  unchanged(() => assert.deepEqual(journal.pages.readJobPageReceipt(claim, 'first', 1, opened.passId, null, batch), receipt));
  db().prepare('UPDATE schedules SET active_run_id=? WHERE id=?').run(claim.runId, schedule.id);
  unchanged(() => assert.throws(() => journal.pages.readJobPageReceipt(claim, 'first', 1, opened.passId, null, batch), /Claim state/));
  db().prepare('UPDATE claims SET outcome=NULL WHERE run_id=?').run(claim.runId);
  unchanged(() => assert.throws(() => journal.pages.readJobPageReceipt(claim, 'first', 1, opened.passId, null, batch), /Claim state/));
  db().prepare("UPDATE claims SET outcome='passed' WHERE run_id=?").run(claim.runId);
  db().prepare('UPDATE schedules SET active_run_id=NULL WHERE id=?').run(schedule.id);
  unchanged(() => {
    assert.throws(() => journal.bindings.markClaimIssued(claim), /Claim state/);
    assert.throws(
      () => journal.pages.commitJobPage(claim, 'first', 3, opened.passId, null, { ...batch, seq: 2 }),
      /Stale background claim/,
    );
    const publicCommit = journal.pages.commitJobPage as unknown as (...args: unknown[]) => unknown;
    assert.throws(() => publicCommit(claim, 'first', 1, opened.passId, null, batch, [], true), /Stale background claim/);
  });
  const second = journal.bindings.claimCurrent(schedule.id, 1, 60000, 'manual')!;
  journal.bindings.markClaimIssued(second);
  const newer = journal.pages.openJobPass(second, 'read', 'second', job);
  journal.pages.commitJobPage(second, 'second', 1, newer.passId, 'watermark-1', { ...batch, items: [], next: 'watermark-2' });
  unchanged(() => assert.deepEqual(journal.pages.readJobPageReceipt(claim, 'first', 1, opened.passId, null, batch), receipt));
  for (const [changedClaim, execution, page, pass, previous, changedBatch] of [
    [{ ...claim, slot: claim.slot + 1 }, 'first', 1, opened.passId, null, batch],
    [{ ...claim, generation: 'foreign-generation' }, 'first', 1, opened.passId, null, batch],
    [claim, 'wrong', 1, opened.passId, null, batch],
    [claim, 'first', 3, opened.passId, null, batch],
    [claim, 'first', 1, newer.passId, null, batch],
    [claim, 'first', 1, opened.passId, 'wrong', batch],
    [claim, 'first', 1, opened.passId, null, { ...batch, coverage: 'complete' }],
  ] as [BackgroundClaim, string, number, string, string | null, Batch][]) {
    unchanged(() => assert.throws(() => journal.pages.readJobPageReceipt(changedClaim, execution, page, pass, previous, changedBatch)));
  }
  journal.close();
  journal = new SqliteBackgroundJournal(dir);
  unchanged(() => assert.deepEqual(journal.pages.readJobPageReceipt(claim, 'first', 1, opened.passId, null, batch), receipt));
  db()
    .prepare('UPDATE graph_page_receipts SET receipt_digest=? WHERE run_id=? AND execution_id=? AND page_no=1')
    .run('0'.repeat(64), claim.runId, 'first');
  unchanged(() => assert.throws(() => journal.pages.readJobPageReceipt(claim, 'first', 1, opened.passId, null, batch), /receipt/));
  db()
    .prepare('UPDATE graph_page_receipts SET receipt_digest=? WHERE run_id=? AND execution_id=? AND page_no=1')
    .run(receipt.receiptDigest, claim.runId, 'first');
  // Deliberate external corruption fixture; production keeps foreign-key enforcement enabled.
  db().exec('PRAGMA foreign_keys=OFF');
  db().prepare('DELETE FROM job_batch_receipts WHERE run_id=? AND execution_id=? AND page_no=1').run(claim.runId, 'first');
  db().exec('PRAGMA foreign_keys=ON');
  unchanged(() =>
    assert.throws(() => journal.pages.readJobPageReceipt(claim, 'first', 1, opened.passId, null, batch), /receipt|lineage|history/),
  );
});
