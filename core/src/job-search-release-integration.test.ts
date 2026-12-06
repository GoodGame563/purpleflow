import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SqliteBackgroundJournal } from './background/store.js';
import { backgroundDigest } from './background/authority.js';
import { canonicalStreamKey } from './background/import.js';
import type { BackgroundSnapshot } from './model/background.js';
import type { Batch, JobPass } from './model/sites.js';

function fixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-release-'));
  let journal = new SqliteBackgroundJournal(dir);
  t.after(() => {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const project = 'D:/synthetic/job-release';
  const scope = { sourceId: 'fixture', accountId: 'account', streamId: 'vacancies' };
  const policy = { ruleVersion: 'v1', rules: [{ id: 'open', kind: 'vacancy' as const, category: 'open' }] };
  const job: JobPass = { projectId: project, scope, ...policy };
  const stream = canonicalStreamKey(project, scope.sourceId, scope.accountId, scope.streamId);
  const body = {
    project,
    request: 'Synthetic page-scoped job release',
    baseSha: 'a'.repeat(40),
    workflow: {
      version: 2 as const,
      name: 'Release control',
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
          pageImport: { version: 1 as const, ...scope, job: policy },
        },
      ],
      edges: [],
    },
  };
  const snapshot: BackgroundSnapshot = { ...body, digest: backgroundDigest(body) };
  const schedule = { id: 'release-schedule', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' };
  journal.bindings.bind(schedule, null, snapshot);
  let claim = journal.bindings.claimCurrent(schedule.id, 1, 0, 'manual')!;
  journal.bindings.markClaimIssued(claim);
  const pass = journal.pages.openJobPass(claim, 'read', 'first', job);
  const batch: Batch = {
    stream,
    seq: 0,
    items: [{ kind: 'vacancy', id: 'v1', revision: 'r1', fields: { title: 'Engineer' } }],
    next: 'watermark-1',
    coverage: 'partial',
  };
  return {
    get journal() {
      return journal;
    },
    reopen() {
      journal.close();
      journal = new SqliteBackgroundJournal(dir);
    },
    db: () => (journal as unknown as { db: DatabaseSync }).db,
    job,
    stream,
    get claim() {
      return claim;
    },
    adopt() {
      claim = journal.bindings.adoptAfterReview(claim);
    },
    pass,
    batch,
    schedule,
  };
}

test('job page release retains committed prefix, is read-only acknowledged after restart and permits the next pass', (t) => {
  const f = fixture(t);
  f.journal.pages.commitJobPage(f.claim, 'first', 1, f.pass.passId, null, f.batch);
  const receipt = f.journal.pages.readJobPageReceipt(f.claim, 'first', 1, f.pass.passId, null, f.batch);
  const prefix = [{ batch: f.batch, receipt }];
  const proof = { pageNo: 2, previous: f.batch.next, operationKey: randomUUID(), ref: null, prefix, verify: () => true };
  assert.throws(() => f.journal.pages.abandonUnissuedPass(f.claim, 'first', f.stream, f.pass.passId, () => true), /Job-bound/);
  assert.deepEqual(f.journal.pages.abandonJobPass(f.claim, 'read', 'first', f.job, f.pass.passId, proof), {
    outcome: 'abandoned',
    cursor: 'watermark-1',
  });
  assert.equal(f.db().prepare('SELECT count(*) AS n FROM current_imports').get()?.n, 0);
  assert.equal(f.journal.pages.readJobQueue(f.job.projectId).cards.length, 1);
  assert.equal(f.journal.pages.readJobCoverage(f.job.projectId, f.job.scope)?.passTerminated, false);
  const stored = JSON.parse(String(f.db().prepare('SELECT stop_ref_json FROM graph_pass_abandonments').get()?.stop_ref_json));
  assert.equal(stored.unissued, undefined);
  assert.equal(stored.jobPage.pageNo, 2);
  f.reopen();
  const before = f.db().prepare('SELECT total_changes() AS n').get()?.n;
  const ack = f.journal.pages.readJobPassRelease(f.claim, 'read', 'first', f.job, f.pass.passId, prefix)!;
  assert.equal(ack.operationKey, proof.operationKey);
  assert.equal(f.db().prepare('SELECT total_changes() AS n').get()?.n, before);
  f.adopt();
  f.journal.finish(f.claim.runId, 'paused');
  f.journal.resumeSchedule(f.schedule.id, 1);
  const second = f.journal.bindings.claimCurrent(f.schedule.id, 1, 60000, 'manual')!;
  f.journal.bindings.markClaimIssued(second);
  const next = f.journal.pages.openJobPass(second, 'read', 'second', f.job);
  assert.equal(next.cursor, 'watermark-1');
  assert.deepEqual(f.journal.pages.readJobPageReceipt(f.claim, 'first', 1, f.pass.passId, null, f.batch), receipt);
  assert.deepEqual(f.journal.pages.readJobPassRelease(f.claim, 'read', 'first', f.job, f.pass.passId, prefix), ack);
  assert.throws(() => f.journal.pages.abandonJobPass(f.claim, 'read', 'first', f.job, f.pass.passId, proof), /claim/i);
  f.journal.pages.commitJobPage(second, 'second', 1, next.passId, 'watermark-1', { ...f.batch, items: [], next: null });
});

test('job release rejects missing or conflicting prefix, active dispatch, callback races and stale generation without publication', (t) => {
  const f = fixture(t);
  f.journal.pages.commitJobPage(f.claim, 'first', 1, f.pass.passId, null, f.batch);
  const receipt = f.journal.pages.readJobPageReceipt(f.claim, 'first', 1, f.pass.passId, null, f.batch);
  const proof = {
    pageNo: 2,
    previous: f.batch.next,
    operationKey: randomUUID(),
    ref: null,
    prefix: [{ batch: f.batch, receipt }],
    verify: () => true,
  };
  const release = (changed: typeof proof = proof) =>
    f.journal.pages.abandonJobPass(f.claim, 'read', 'first', f.job, f.pass.passId, changed);
  const unchanged = (work: () => unknown) => {
    const cursor = f.db().prepare('SELECT * FROM streams').all();
    assert.throws(work);
    assert.deepEqual(f.db().prepare('SELECT * FROM streams').all(), cursor);
    assert.equal(f.db().prepare('SELECT count(*) AS n FROM graph_pass_abandonments').get()?.n, 0);
    assert.equal(f.db().prepare('SELECT count(*) AS n FROM current_imports').get()?.n, 1);
  };
  unchanged(() => release({ ...proof, prefix: [] }));
  unchanged(() => release({ ...proof, prefix: [{ batch: { ...f.batch, items: [] }, receipt }] }));
  unchanged(() => release({ ...proof, previous: 'other' }));
  unchanged(() => release({ ...proof, verify: () => false }));
  unchanged(() =>
    release({
      ...proof,
      verify: () => {
        f.db().prepare('UPDATE streams SET cursor=? WHERE stream=?').run('raced', f.stream);
        return true;
      },
    }),
  );
  unchanged(() => f.journal.pages.abandonJobPass({ ...f.claim, generation: randomUUID() }, 'read', 'first', f.job, f.pass.passId, proof));
  // Deliberate external corruption; production retains foreign-key enforcement.
  f.db().exec('PRAGMA foreign_keys=OFF');
  f.db().prepare('DELETE FROM job_batch_receipts WHERE run_id=?').run(f.claim.runId);
  f.db().exec('PRAGMA foreign_keys=ON');
  unchanged(() => release());
});

test('empty job pass release is page-scoped and is not promoted to complete coverage', (t) => {
  const f = fixture(t);
  f.journal.pages.abandonJobPass(f.claim, 'read', 'first', f.job, f.pass.passId, {
    pageNo: 1,
    previous: null,
    operationKey: null,
    ref: null,
    prefix: [],
    verify: () => true,
  });
  f.reopen();
  assert.equal(f.journal.pages.readJobPassRelease(f.claim, 'read', 'first', f.job, f.pass.passId, [])?.outcome, 'unissued');
  assert.equal(f.db().prepare('SELECT done FROM import_passes WHERE pass_id=?').get(f.pass.passId)?.done, 0);
  f.adopt();
  f.journal.finish(f.claim.runId, 'paused');
  f.journal.resumeSchedule(f.schedule.id, 1);
  const second = f.journal.bindings.claimCurrent(f.schedule.id, 1, 60000, 'manual')!;
  f.journal.bindings.markClaimIssued(second);
  assert.equal(f.journal.pages.openJobPass(second, 'read', 'second', f.job).cursor, null);
});
