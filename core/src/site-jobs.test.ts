import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { SqliteBackgroundJournal } from './background/store.js';
import { canonicalStreamKey } from './background/import.js';
import type { Batch, JobPass, SiteManual, SiteScope } from './model/sites.js';
import type { BackgroundClaim, BackgroundSchedule, BackgroundSnapshot } from './model/background.js';

const journals: SqliteBackgroundJournal[] = [];
const dirs: string[] = [];
const projectId = 'C:/synthetic/project';
const scope: SiteScope = { sourceId: 'site', accountId: 'synthetic', streamId: 'jobs' };
const stream = canonicalStreamKey(projectId, scope.sourceId, scope.accountId, scope.streamId);
const rulesV1 = [{ id: 'vacancy-open', kind: 'vacancy' as const, category: 'open', status: 'new', nextStep: 'review' }];
const rulesV2 = [{ id: 'vacancy-open', kind: 'vacancy' as const, category: 'open', status: 'reviewed', nextStep: 'reply' }];
const pass = (rules = rulesV1, ruleVersion = 'rules-1', streamScope = scope): JobPass => ({
  projectId,
  scope: streamScope,
  ruleVersion,
  rules,
});
const vacancy = (id = 'vac-1', revision = 'r1') => ({
  kind: 'vacancy',
  id,
  revision,
  fields: { title: 'Synthetic engineer', company: 'Example Co' },
});
const message = (id = 'msg-1', revision = 'r1') => ({
  kind: 'recruiter-message',
  id,
  revision,
  fields: {
    direction: 'incoming',
    confirmed: [{ target: { scope: { projectId, ...scope }, id: 'vac-1' }, kind: 'source-reference', evidenceId: 'synthetic-proof' }],
    candidates: [],
  },
});

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
    .join(',')}}`;
}

function snapshot(project = projectId, pageScopes: SiteScope[] = [scope]): BackgroundSnapshot {
  const body = {
    project,
    request: 'Persist only synthetic job results',
    workflow: {
      version: 2,
      name: 'Synthetic job import',
      stages: pageScopes.map((pageScope, index) => ({
        id: index === 0 ? 'import' : `import-${index}`,
        title: 'Import',
        role: 'executor',
        kind: 'program',
        command: 'node',
        args: ['fixture.js'],
        isolation: 'project-only',
        timeoutMs: 10000,
        pageImport: { version: 1, sourceId: pageScope.sourceId, accountId: pageScope.accountId, streamId: pageScope.streamId },
      })),
      edges: [],
    },
    baseSha: 'a'.repeat(40),
  };
  return { ...body, digest: createHash('sha256').update(canonicalJson(body)).digest('hex') } as BackgroundSnapshot;
}

function fixture(project = projectId, pageScopes: SiteScope[] = [scope]): { journal: SqliteBackgroundJournal; claim: BackgroundClaim } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-site-jobs-'));
  dirs.push(dir);
  const journal = new SqliteBackgroundJournal(dir);
  journals.push(journal);
  const schedule: BackgroundSchedule = {
    id: 'site-jobs-schedule',
    revision: 1,
    enabled: true,
    firstDue: 60_000,
    periodMs: 60_000,
    timeZone: 'UTC',
  };
  journal.bindings.bind(schedule, null, snapshot(project, pageScopes));
  const claim = journal.bindings.claimCurrent(schedule.id, schedule.revision, 660_001, 'manual');
  assert.ok(claim);
  return { journal, claim };
}

function dbOf(journal: SqliteBackgroundJournal): DatabaseSync {
  return (journal as unknown as { db: DatabaseSync }).db;
}

function reopen(journal: SqliteBackgroundJournal): SqliteBackgroundJournal {
  const dir = (journal as unknown as { dataDir: string }).dataDir;
  journal.close();
  const value = new SqliteBackgroundJournal(dir);
  journals.push(value);
  return value;
}

function saveChildEvidence(
  name: string,
  child: { pid: number | undefined; started: string; ended: string; code: number | null; signal: NodeJS.Signals | null; args: string[] },
  stdout: Buffer,
  stderr: Buffer,
): void {
  const root = process.env.HARNESS_SITE_EVIDENCE_DIR;
  if (!root) return;
  const outPath = path.join(root, `${name}.stdout`);
  const errPath = path.join(root, `${name}.stderr`);
  fs.writeFileSync(outPath, stdout);
  fs.writeFileSync(errPath, stderr);
  const metadata = [
    `pid=${child.pid ?? 'unknown'}`,
    `utc_started=${child.started}`,
    `utc_ended=${child.ended}`,
    `exe=${process.execPath}`,
    `cwd=${process.cwd()}`,
    `argv=${JSON.stringify(child.args)}`,
    `exit=${child.code ?? 'null'}`,
    `signal=${child.signal ?? 'none'}`,
    `stdout_bytes=${stdout.byteLength}`,
    `stdout_sha256=${createHash('sha256').update(stdout).digest('hex')}`,
    `stderr_bytes=${stderr.byteLength}`,
    `stderr_sha256=${createHash('sha256').update(stderr).digest('hex')}`,
  ];
  fs.writeFileSync(path.join(root, `${name}.metadata`), `${metadata.join('\n')}\n`, 'utf8');
}

function makeSqliteImage(sourcePath: string, imagePath: string, name: string): void {
  const source = `import {DatabaseSync} from 'node:sqlite'; const db=new DatabaseSync(${JSON.stringify(sourcePath)}); db.exec("VACUUM INTO '"+${JSON.stringify(imagePath)}.replaceAll("'","''")+"'"); db.close();`;
  const args = ['--input-type=module', '-e', source];
  const started = new Date().toISOString();
  const child = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 });
  saveChildEvidence(
    name,
    {
      pid: child.pid,
      started,
      ended: new Date().toISOString(),
      code: child.status,
      signal: child.signal,
      args,
    },
    Buffer.from(child.stdout ?? ''),
    Buffer.from(child.stderr ?? ''),
  );
  assert.equal(child.status, 0, child.stderr);
}

afterEach(() => {
  for (const journal of journals.splice(0)) journal.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test('SOL negative: low-level journal.page must reject a job-bound pass', () => {
  const { journal, claim } = fixture();
  const opened = journal.pages.openJobPass(claim, 'import', 'review-bypass', pass());
  const before = {
    records: dbOf(journal).prepare('SELECT count(*) AS n FROM records').get()?.n,
    graph: dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n,
    batches: dbOf(journal).prepare('SELECT count(*) AS n FROM job_batch_receipts').get()?.n,
    decisions: dbOf(journal).prepare('SELECT count(*) AS n FROM job_decisions').get()?.n,
    heads: dbOf(journal).prepare('SELECT count(*) AS n FROM job_event_heads').get()?.n,
    cursor: dbOf(journal).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor,
  };
  assert.throws(
    () =>
      journal.page(claim, stream, opened.passId, null, {
        records: [{ id: 'bypass-vac', version: 'r1', value: { kind: 'vacancy', title: 'Injected' } }],
        nextCursor: 'bypassed',
        done: false,
      }),
    /job|domain/i,
  );
  assert.throws(
    () => journal.pages.commitPage(claim, 'review-bypass', 1, stream, opened.passId, null, { records: [], nextCursor: 'x', done: false }),
    /Job-bound pass/i,
  );
  assert.throws(() => journal.pages.openPass(claim, 'review-bypass', stream), /Job-bound pass/i);
  assert.throws(() => journal.beginImport(claim, stream), /Job-bound stream/i);
  assert.deepEqual(
    {
      records: dbOf(journal).prepare('SELECT count(*) AS n FROM records').get()?.n,
      graph: dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n,
      batches: dbOf(journal).prepare('SELECT count(*) AS n FROM job_batch_receipts').get()?.n,
      decisions: dbOf(journal).prepare('SELECT count(*) AS n FROM job_decisions').get()?.n,
      heads: dbOf(journal).prepare('SELECT count(*) AS n FROM job_event_heads').get()?.n,
      cursor: dbOf(journal).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor,
    },
    before,
  );
});

test('a generic import pass on a registered source cannot be rebound as a job pass', () => {
  const { journal, claim } = fixture();
  const generic = journal.pages.openPass(claim, 'generic-before-job', stream);
  journal.pages.commitPage(claim, 'generic-before-job', 1, stream, generic.passId, null, {
    records: [
      {
        id: 'generic-vacancy',
        version: 'r1',
        value: { kind: 'vacancy', title: 'Unadmitted synthetic event', confirmed: [], candidates: [] },
      },
    ],
    nextCursor: 'generic-cursor',
    done: false,
  });
  const before = {
    records: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM records').get()?.n),
    receipts: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n),
    jobs: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_passes').get()?.n),
    cursor: (dbOf(journal).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor,
  };
  assert.throws(() => journal.pages.openJobPass(claim, 'import', 'attempt-conversion', pass()), /generic import pass cannot be rebound/i);
  assert.deepEqual(
    {
      records: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM records').get()?.n),
      receipts: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n),
      jobs: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_passes').get()?.n),
      cursor: (dbOf(journal).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor,
    },
    before,
  );
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 0);
});

test('reviewed P6 adoption advances an active job pass in the same generation', () => {
  const { journal, claim } = fixture();
  const opened = journal.pages.openJobPass(claim, 'import', 'adopted-job-run', pass());
  const first: Batch = { stream, seq: 0, next: 'adoption-cursor-1', items: [vacancy()], coverage: 'partial' };
  journal.pages.commitJobPage(claim, 'adopted-job-run', 1, opened.passId, null, first);

  const recovered = reopen(journal);
  const adopted = recovered.bindings.adoptAfterReview(claim);
  const next: Batch = { stream, seq: 1, next: 'adoption-cursor-2', items: [], coverage: 'partial' };
  assert.throws(
    () => recovered.pages.commitJobPage(claim, 'adopted-job-run', 2, opened.passId, 'adoption-cursor-1', next),
    /stale|generation/i,
  );
  assert.equal(recovered.pages.commitJobPage(adopted, 'adopted-job-run', 2, opened.passId, 'adoption-cursor-1', next).state, 'stored');
  assert.equal(
    (dbOf(recovered).prepare('SELECT generation FROM job_passes WHERE pass_id=?').get(opened.passId) as { generation: string }).generation,
    adopted.generation,
  );
  assert.equal(Number(dbOf(recovered).prepare('SELECT count(*) AS n FROM graph_page_receipts WHERE run_id=?').get(claim.runId)?.n), 2);
  assert.equal(Number(dbOf(recovered).prepare('SELECT count(*) AS n FROM job_batch_receipts WHERE run_id=?').get(claim.runId)?.n), 2);

  const reopened = reopen(recovered);
  assert.equal(reopened.pages.readJobQueue(projectId).cards.length, 1);
  assert.equal(
    (dbOf(reopened).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor,
    'adoption-cursor-2',
  );
  assert.equal(Number(dbOf(reopened).prepare('SELECT count(*) AS n FROM graph_page_receipts WHERE run_id=?').get(claim.runId)?.n), 2);
  assert.equal(Number(dbOf(reopened).prepare('SELECT count(*) AS n FROM job_batch_receipts WHERE run_id=?').get(claim.runId)?.n), 2);
});

test('job generation adoption rolls back every P6 and job binding on SQLite abort', () => {
  const secondScope: SiteScope = { ...scope, streamId: 'other-jobs' };
  const secondStream = canonicalStreamKey(projectId, secondScope.sourceId, secondScope.accountId, secondScope.streamId);
  const { journal, claim } = fixture(projectId, [scope, secondScope]);
  const completed = journal.pages.openJobPass(claim, 'import', 'completed-before-adoption', pass());
  journal.pages.commitJobPage(claim, 'completed-before-adoption', 1, completed.passId, null, {
    stream,
    seq: 0,
    next: null,
    items: [vacancy()],
    coverage: 'partial',
  });
  const generic = journal.pages.openPass(claim, 'generic-concurrent-participant', secondStream);
  journal.pages.commitPage(claim, 'generic-concurrent-participant', 1, secondStream, generic.passId, null, {
    records: [],
    nextCursor: 'generic-active-cursor',
    done: false,
  });
  const active = journal.pages.openJobPass(claim, 'import', 'active-before-adoption', pass());
  journal.pages.commitJobPage(claim, 'active-before-adoption', 1, active.passId, null, {
    stream,
    seq: 0,
    next: 'active-job-cursor',
    items: [],
    coverage: 'partial',
  });

  const recovered = reopen(journal);
  const db = dbOf(recovered);
  const capture = () => ({
    claim: db.prepare('SELECT generation,outcome FROM claims WHERE run_id=?').get(claim.runId),
    schedule: db.prepare('SELECT active_run_id,next_due,pending,paused FROM schedules WHERE id=?').get(claim.scheduleId),
    imports: db.prepare('SELECT stream,pass_id,done,owner_run_id,owner_generation FROM import_passes ORDER BY stream,pass_id').all(),
    current: db.prepare('SELECT stream,pass_id FROM current_imports ORDER BY stream').all(),
    bindings: db.prepare('SELECT run_id,execution_id,stream,pass_id,generation FROM claim_import_passes ORDER BY stream').all(),
    jobs: db.prepare('SELECT run_id,execution_id,stream,pass_id,generation FROM job_passes ORDER BY execution_id').all(),
    streams: db.prepare('SELECT stream,cursor,done,generation FROM streams ORDER BY stream').all(),
    receipts: db.prepare('SELECT run_id,execution_id,page_no,pass_id FROM graph_page_receipts ORDER BY execution_id,page_no').all(),
    jobReceipts: db.prepare('SELECT run_id,execution_id,page_no,pass_id FROM job_batch_receipts ORDER BY execution_id,page_no').all(),
  });
  const before = capture();
  assert.throws(() => recovered.bindings.adoptAfterReview({ ...claim, runId: 'forged-claim' }), /claim changed/i);
  assert.deepEqual(capture(), before, 'wrong reviewed claim is refused without logical changes');
  db.exec(`CREATE TRIGGER abort_job_generation BEFORE UPDATE OF generation ON job_passes
    BEGIN SELECT RAISE(ABORT,'controlled job adoption abort'); END`);
  assert.throws(() => recovered.bindings.adoptAfterReview(claim), /controlled job adoption abort/);
  assert.deepEqual(capture(), before, 'SQLite abort rolls all reviewed-adoption tables back');

  db.exec('DROP TRIGGER abort_job_generation');
  const adopted = recovered.bindings.adoptAfterReview(claim);
  assert.equal(
    (db.prepare('SELECT generation FROM job_passes WHERE pass_id=?').get(active.passId) as { generation: string }).generation,
    adopted.generation,
  );
  assert.equal(
    (db.prepare('SELECT generation FROM job_passes WHERE pass_id=?').get(completed.passId) as { generation: string }).generation,
    claim.generation,
    'completed historical job passes retain their original generation',
  );
  assert.equal(
    (db.prepare('SELECT generation FROM claim_import_passes WHERE pass_id=?').get(generic.passId) as { generation: string }).generation,
    adopted.generation,
    'generic P6 participant still adopts without acquiring job state',
  );
  const next: Batch = { stream, seq: 1, next: 'active-job-cursor-2', items: [], coverage: 'partial' };
  assert.equal(
    recovered.pages.commitJobPage(adopted, 'active-before-adoption', 2, active.passId, 'active-job-cursor', next).state,
    'stored',
  );
});

test('a job pass remains openable after reviewed adoption and restart before its next page', () => {
  const { journal, claim } = fixture();
  const opened = journal.pages.openJobPass(claim, 'import', 'adopted-before-page-run', pass());
  journal.pages.commitJobPage(claim, 'adopted-before-page-run', 1, opened.passId, null, {
    stream,
    seq: 0,
    next: 'restart-adoption-cursor',
    items: [vacancy()],
    coverage: 'partial',
  });

  const recovered = reopen(journal);
  const adopted = recovered.bindings.adoptAfterReview(claim);
  const reopened = reopen(recovered);
  assert.throws(
    () =>
      reopened.pages.commitJobPage(adopted, 'adopted-before-page-run', 2, opened.passId, 'restart-adoption-cursor', {
        stream,
        seq: 1,
        next: null,
        items: [],
        coverage: 'partial',
      }),
    /stale|generation/i,
  );
  const currentClaim = reopened.bindings.adoptAfterReview(adopted);
  const next: Batch = { stream, seq: 1, next: null, items: [], coverage: 'partial' };
  assert.equal(
    reopened.pages.commitJobPage(currentClaim, 'adopted-before-page-run', 2, opened.passId, 'restart-adoption-cursor', next).state,
    'stored',
  );
  assert.equal(reopened.pages.readJobQueue(projectId).cards.length, 1);
});

test('a completed generic checkpoint cannot seed a first job pass without job provenance', () => {
  const { journal, claim } = fixture();
  const generic = journal.pages.openPass(claim, 'completed-generic-before-job', stream);
  journal.pages.commitPage(claim, 'completed-generic-before-job', 1, stream, generic.passId, null, {
    records: [{ id: 'early-generic-vacancy', version: 'r1', value: { kind: 'vacancy', title: 'Unadmitted early vacancy' } }],
    nextCursor: 'after-generic-only-work',
    done: true,
  });
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 0);
  const before = {
    cursor: (dbOf(journal).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor,
    current: (dbOf(journal).prepare('SELECT pass_id FROM current_imports WHERE stream=?').get(stream) as { pass_id: string }).pass_id,
    passes: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_passes').get()?.n),
    jobReceipts: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_batch_receipts').get()?.n),
    records: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM records').get()?.n),
    graphReceipts: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n),
  };
  assert.throws(
    () => journal.pages.openJobPass(claim, 'import', 'first-job-after-generic', pass()),
    /checkpoint provenance|generic checkpoint/i,
  );
  assert.deepEqual(
    {
      cursor: (dbOf(journal).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor,
      current: (dbOf(journal).prepare('SELECT pass_id FROM current_imports WHERE stream=?').get(stream) as { pass_id: string }).pass_id,
      passes: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_passes').get()?.n),
      jobReceipts: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_batch_receipts').get()?.n),
      records: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM records').get()?.n),
      graphReceipts: Number(dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n),
    },
    before,
  );
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 0);
});

test('SOL negative: generic records must not appear in the admitted job queue', () => {
  const { journal, claim } = fixture();
  const generic = canonicalStreamKey(projectId, 'unregistered', 'arbitrary-account', 'arbitrary-stream');
  const opened = journal.pages.openPass(claim, 'generic-event', generic);
  journal.pages.commitPage(claim, 'generic-event', 1, generic, opened.passId, null, {
    records: [{ id: 'injected', version: 'r1', value: { kind: 'vacancy', title: 'Generic injection' } }],
    nextCursor: 'generic-cursor',
    done: false,
  });
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 0);
});

test('SOL negative: revisiting immutable rule version must update the current rule projection', () => {
  const { journal, claim } = fixture();
  for (const [executionId, rules, ruleVersion] of [
    ['rules-one', rulesV1, 'rules-1'],
    ['rules-two', rulesV2, 'rules-2'],
    ['rules-one-again', rulesV1, 'rules-1'],
  ] as const) {
    const opened = journal.pages.openJobPass(claim, 'import', executionId, pass(rules, ruleVersion));
    journal.pages.commitJobPage(claim, executionId, 1, opened.passId, null, {
      stream,
      seq: 0,
      next: null,
      items: executionId === 'rules-one' ? [vacancy()] : [],
      coverage: 'partial',
    });
  }
  assert.equal(journal.pages.readJobQueue(projectId).cards[0]?.status, 'new');
  const selection = dbOf(journal).prepare('SELECT version FROM job_rule_heads WHERE project=?').get(projectId) as { version: string };
  assert.equal(selection.version, 'rules-1');
  const history = dbOf(journal).prepare('SELECT version FROM job_rules WHERE project=? ORDER BY version').all(projectId) as {
    version: string;
  }[];
  assert.deepEqual(
    history.map((row) => row.version),
    ['rules-1', 'rules-2'],
  );
  assert.throws(
    () => journal.pages.openJobPass(claim, 'import', 'rules-version-conflict', pass(rulesV2, 'rules-1')),
    /Rule version is immutable/i,
  );
  assert.equal(
    (dbOf(journal).prepare('SELECT version FROM job_rule_heads WHERE project=?').get(projectId) as { version: string }).version,
    'rules-1',
  );
  const v2 = journal.pages.openJobPass(claim, 'import', 'rules-two', pass(rulesV2, 'rules-2'));
  assert.equal(
    journal.pages.commitJobPage(claim, 'rules-two', 1, v2.passId, null, {
      stream,
      seq: 0,
      next: null,
      items: [],
      coverage: 'partial',
    }).state,
    'replay',
  );
  assert.equal(journal.pages.readJobQueue(projectId).cards[0]?.status, 'new', 'replay of old V2 receipt cannot move the current pointer');
});

test('job batches, checkpoint, receipt, rule history, and queue projection commit and replay together', () => {
  const { journal, claim } = fixture();
  const pages = journal.pages;
  const opened = pages.openJobPass(claim, 'import', 'execution-a', pass());
  const batch: Batch = { stream, seq: 0, next: 'cursor-1', items: [vacancy()], coverage: 'partial' };
  const stored = pages.commitJobPage(claim, 'execution-a', 1, opened.passId, null, batch);
  assert.equal(stored.state, 'stored');
  assert.equal(pages.commitJobPage(claim, 'execution-a', 1, opened.passId, null, batch).state, 'replay');
  assert.throws(
    () =>
      pages.commitJobPage(claim, 'execution-a', 1, opened.passId, null, {
        ...batch,
        items: [vacancy('vac-1', 'r1'), message('msg-1', 'r1')].map((item) =>
          item.kind === 'vacancy' ? { ...item, fields: { title: 'Changed replay payload' } } : item,
        ),
      }),
    /replay conflicts/i,
  );
  assert.throws(
    () => pages.commitJobPage(claim, 'execution-a', 1, opened.passId, null, { ...batch, next: 'cursor-other' }),
    /replay conflicts/,
  );
  assert.throws(
    () => pages.commitJobPage(claim, 'execution-a', 1, opened.passId, null, { ...batch, coverage: 'complete' }),
    /replay conflicts/,
  );
  assert.throws(
    () =>
      pages.commitJobPage(claim, 'execution-a', 3, opened.passId, 'cursor-1', {
        stream,
        seq: 2,
        next: 'skipped-cursor',
        items: [],
        coverage: 'partial',
      }),
    /do not follow/i,
  );
  assert.throws(
    () =>
      pages.commitPage(claim, 'execution-a', 1, stream, opened.passId, null, { records: [], nextCursor: 'generic-cursor', done: false }),
    /Job-bound pass/,
  );
  assert.equal((dbOf(journal).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor, 'cursor-1');
  assert.equal(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n), 1);
  assert.equal(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_decisions').get()?.n), 1);
  assert.equal(pages.readJobQueue(projectId).cards[0]?.title, 'Synthetic engineer');
  assert.deepEqual(pages.readJobCoverage(projectId, scope), {
    stream,
    reportedCoverage: 'partial',
    passTerminated: false,
    confirmedCursor: null,
    confirmation: 'unknown',
  });

  assert.throws(
    () =>
      pages.commitJobPage(claim, 'execution-a', 2, opened.passId, 'cursor-1', {
        stream,
        seq: 1,
        next: 'cursor-invalid',
        items: [{ kind: 'application', id: 'vac-1', revision: 'r2', fields: {} }],
        coverage: 'partial',
      }),
    /kind changed/,
  );

  const manualUnlink: SiteManual = {
    seq: 1,
    event: { scope: { projectId, ...scope }, id: 'msg-1' },
    version: 'r1',
    reason: 'Owner separated this message',
    action: 'unlink',
  };
  const second: Batch = { stream, seq: 1, next: null, items: [vacancy('vac-1', 'r2'), message()], coverage: 'partial' };
  const terminal = pages.commitJobPage(claim, 'execution-a', 2, opened.passId, 'cursor-1', second, [manualUnlink]);
  assert.equal(terminal.state, 'stored');
  assert.equal(terminal.cursor, null);
  assert.equal(terminal.passTerminated, true);
  assert.equal(terminal.confirmedFullSync, 'unknown');
  assert.equal(pages.commitJobPage(claim, 'execution-a', 2, opened.passId, 'cursor-1', second, [manualUnlink]).state, 'replay');
  assert.throws(
    () =>
      pages.commitJobPage(claim, 'execution-a', 2, opened.passId, 'cursor-1', second, [{ ...manualUnlink, reason: 'Changed on replay' }]),
    /replay conflicts/,
  );
  assert.equal(
    (dbOf(journal).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor,
    'cursor-1',
    'partial terminal page preserves the last proven cursor',
  );
  assert.equal(
    (dbOf(journal).prepare('SELECT done FROM streams WHERE stream=?').get(stream) as { done: number }).done,
    1,
    'transport pass termination remains separate',
  );
  assert.equal(pages.readJobQueue(projectId).cards[0]?.messages.length, 0);
  assert.deepEqual(pages.readJobCoverage(projectId, scope), {
    stream,
    reportedCoverage: 'partial',
    passTerminated: true,
    confirmedCursor: null,
    confirmation: 'unknown',
  });

  const manualRelink: SiteManual = {
    ...manualUnlink,
    seq: 2,
    reason: 'Owner restored the evidence link',
    action: 'link',
    target: { scope: { projectId, ...scope }, id: 'vac-1' },
  };
  pages.applyJobManual(projectId, [manualRelink]);
  assert.equal(pages.readJobQueue(projectId).cards[0]?.messages.length, 1);
  assert.equal(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_manual').get()?.n), 2);

  const nextPass = pages.openJobPass(claim, 'import', 'execution-b', pass(rulesV2, 'rules-2'));
  assert.equal(nextPass.cursor, 'cursor-1');
  pages.commitJobPage(claim, 'execution-b', 1, nextPass.passId, 'cursor-1', { stream, seq: 0, next: null, items: [], coverage: 'partial' });
  assert.equal(pages.readJobQueue(projectId).cards[0]?.status, 'reviewed');
  assert.equal(Number(dbOf(journal).prepare('SELECT count(DISTINCT rule_version) AS n FROM job_decisions').get()?.n), 2);
  assert.ok(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_current_decisions').get()?.n) >= 2);
  const currentDecisionRows = dbOf(journal)
    .prepare('SELECT event_key,version FROM job_current_decisions WHERE project=?')
    .all(projectId) as { event_key: string; version: string }[];
  const currentVacancy = currentDecisionRows.find((row) => (JSON.parse(row.event_key) as string[])[3] === 'vac-1');
  assert.equal(currentVacancy?.version, 'r2', 'old revisions remain in history but not in current decisions');

  const replayOldV1 = pages.commitJobPage(claim, 'execution-a', 1, opened.passId, null, batch);
  assert.equal(replayOldV1.state, 'replay');
  assert.equal(
    (dbOf(journal).prepare('SELECT version FROM job_rule_heads WHERE project=?').get(projectId) as { version: string }).version,
    'rules-2',
  );

  const reopened = reopen(journal);
  assert.equal(reopened.pages.readJobQueue(projectId).cards[0]?.status, 'reviewed');
  assert.equal((dbOf(reopened).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor, 'cursor-1');
  assert.throws(() => reopened.pages.openJobPass(claim, 'import', 'stale-after-restore', pass()), /stale|generation/i);
});

test('equal pageImport tuples cannot transfer checkpoints across registered stages', () => {
  const { journal, claim } = fixture(projectId, [scope, scope]);
  const first = journal.pages.openJobPass(claim, 'import', 'stage-a-run', pass());
  const firstPage: Batch = { stream, seq: 0, next: 'stage-a-cursor', items: [], coverage: 'partial' };
  journal.pages.commitJobPage(claim, 'stage-a-run', 1, first.passId, null, firstPage);
  const terminal: Batch = { stream, seq: 1, next: null, items: [], coverage: 'partial' };
  journal.pages.commitJobPage(claim, 'stage-a-run', 2, first.passId, 'stage-a-cursor', terminal);
  const capture = (source = journal) => {
    const db = dbOf(source);
    return {
      streams: db.prepare('SELECT stream,cursor,done FROM streams ORDER BY stream').all(),
      imports: db.prepare('SELECT stream,pass_id,done FROM import_passes ORDER BY stream,pass_id').all(),
      current: db.prepare('SELECT stream,pass_id FROM current_imports ORDER BY stream').all(),
      bindings: db.prepare('SELECT run_id,execution_id,stream,pass_id,generation FROM claim_import_passes ORDER BY execution_id').all(),
      jobs: db.prepare('SELECT run_id,execution_id,stage_id,stream,pass_id,generation FROM job_passes ORDER BY execution_id').all(),
      graph: db
        .prepare(
          'SELECT run_id,execution_id,page_no,pass_id,previous_cursor,next_cursor,done FROM graph_page_receipts ORDER BY execution_id,page_no',
        )
        .all(),
      batches: db
        .prepare('SELECT run_id,execution_id,page_no,pass_id,next_cursor FROM job_batch_receipts ORDER BY execution_id,page_no')
        .all(),
    };
  };
  const before = capture();
  assert.throws(() => journal.pages.openJobPass(claim, 'import-1', 'stage-b-run', pass()), /stage|lineage/i);
  assert.deepEqual(capture(), before, 'refusal leaves cursor, ownership and receipt history unchanged');
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 0);
  const restarted = reopen(journal);
  assert.deepEqual(capture(restarted), before, 'restart preserves refused handoff state');
  const recoveredClaim = restarted.bindings.adoptAfterReview(claim);
  const sameStage = restarted.pages.openJobPass(recoveredClaim, 'import', 'stage-a-next-run', pass());
  assert.equal(sameStage.cursor, 'stage-a-cursor', 'same-stage execution inherits the last proven partial cursor');
});

test('completed historical pass reopens only for exact replay while successor owns continuation', () => {
  const { journal, claim } = fixture();
  const first = journal.pages.openJobPass(claim, 'import', 'history-a', pass());
  const aFirst: Batch = { stream, seq: 0, next: 'history-cursor-1', items: [vacancy()], coverage: 'partial' };
  const aTerminal: Batch = { stream, seq: 1, next: null, items: [], coverage: 'partial' };
  journal.pages.commitJobPage(claim, 'history-a', 1, first.passId, null, aFirst);
  journal.pages.commitJobPage(claim, 'history-a', 2, first.passId, 'history-cursor-1', aTerminal);
  const successor = journal.pages.openJobPass(claim, 'import', 'history-b', pass(rulesV2, 'rules-2'));
  assert.equal(successor.cursor, 'history-cursor-1');
  const beforeAReplay = dbOf(journal).prepare('SELECT * FROM graph_page_receipts ORDER BY execution_id,page_no').all();
  const historicalA = journal.pages.openJobPass(claim, 'import', 'history-a', pass());
  assert.deepEqual(historicalA, { passId: first.passId, cursor: null });
  assert.equal(journal.pages.commitJobPage(claim, 'history-a', 1, historicalA.passId, null, aFirst).state, 'replay');
  assert.equal(journal.pages.commitJobPage(claim, 'history-a', 2, historicalA.passId, 'history-cursor-1', aTerminal).state, 'replay');
  assert.deepEqual(dbOf(journal).prepare('SELECT * FROM graph_page_receipts ORDER BY execution_id,page_no').all(), beforeAReplay);

  const bFirst: Batch = { stream, seq: 0, next: 'history-b-cursor', items: [], coverage: 'partial' };
  journal.pages.commitJobPage(claim, 'history-b', 1, successor.passId, 'history-cursor-1', bFirst);
  const captureLiveState = () => ({
    streams: dbOf(journal).prepare('SELECT * FROM streams ORDER BY stream').all(),
    imports: dbOf(journal).prepare('SELECT * FROM import_passes ORDER BY stream,pass_id').all(),
    current: dbOf(journal).prepare('SELECT * FROM current_imports ORDER BY stream').all(),
    bindings: dbOf(journal).prepare('SELECT * FROM claim_import_passes ORDER BY execution_id').all(),
    jobs: dbOf(journal).prepare('SELECT * FROM job_passes ORDER BY execution_id').all(),
    graph: dbOf(journal).prepare('SELECT * FROM graph_page_receipts ORDER BY execution_id,page_no').all(),
    batches: dbOf(journal).prepare('SELECT * FROM job_batch_receipts ORDER BY execution_id,page_no').all(),
    queue: journal.pages.readJobQueue(projectId),
  });
  const afterBReceipt = captureLiveState();
  const historicalAfterB = journal.pages.openJobPass(claim, 'import', 'history-a', pass());
  assert.deepEqual(historicalAfterB, { passId: first.passId, cursor: null });
  assert.equal(journal.pages.commitJobPage(claim, 'history-a', 2, historicalAfterB.passId, 'history-cursor-1', aTerminal).state, 'replay');
  assert.throws(
    () =>
      journal.pages.commitJobPage(claim, 'history-a', 2, historicalAfterB.passId, 'history-cursor-1', { ...aTerminal, next: 'altered' }),
    /replay conflicts/i,
  );
  assert.throws(
    () =>
      journal.pages.commitJobPage(claim, 'history-a', 2, historicalAfterB.passId, 'history-cursor-1', {
        ...aTerminal,
        coverage: 'complete',
      }),
    /replay conflicts/i,
  );
  assert.throws(
    () => journal.pages.commitJobPage(claim, 'history-a', 3, historicalAfterB.passId, null, { ...aTerminal, seq: 2 }),
    /page|receipt|replay/i,
  );
  const changedManual: SiteManual = {
    seq: 1,
    event: { scope: { projectId, ...scope }, id: 'msg-1' },
    version: 'r1',
    reason: 'Changed replay command',
    action: 'unlink',
  };
  assert.throws(
    () => journal.pages.commitJobPage(claim, 'history-a', 2, historicalAfterB.passId, 'history-cursor-1', aTerminal, [changedManual]),
    /replay conflicts/i,
  );
  assert.throws(
    () => journal.pages.commitJobPage(claim, 'history-a', 2, successor.passId, 'history-cursor-1', aTerminal),
    /claim|binding|replay|execution/i,
  );
  assert.deepEqual(captureLiveState(), afterBReceipt, 'historical denials and replay preserve B and the database');
  const bNext: Batch = { stream, seq: 1, next: null, items: [], coverage: 'partial' };
  assert.equal(journal.pages.commitJobPage(claim, 'history-b', 2, successor.passId, 'history-b-cursor', bNext).state, 'stored');
  assert.equal(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts WHERE execution_id=?').get('history-b')?.n), 2);
});

test('registered project and source account stream bindings fence imports and queue reads', () => {
  const otherAccount: SiteScope = { ...scope, accountId: 'second-account' };
  const otherStream: SiteScope = { ...scope, streamId: 'jobs-second' };
  const { journal, claim } = fixture(projectId, [scope, otherAccount, otherStream]);
  const wrongProject = { ...pass(), projectId: 'C:/synthetic/other-project' };
  assert.throws(() => journal.pages.openJobPass(claim, 'import', 'wrong-project', wrongProject), /registered project/);
  assert.throws(
    () => journal.pages.openJobPass(claim, 'import', 'wrong-account', { ...pass(), scope: { ...scope, accountId: 'other-account' } }),
    /not registered/,
  );
  assert.throws(() => journal.pages.readJobQueue('C:/synthetic/other-project'), /not registered/);
  const opened = journal.pages.openJobPass(claim, 'import', 'execution-bound', pass());
  assert.throws(
    () =>
      journal.pages.commitJobPage(claim, 'execution-bound', 1, opened.passId, null, {
        stream: canonicalStreamKey(projectId, scope.sourceId, 'other-account', scope.streamId),
        seq: 0,
        next: null,
        items: [vacancy()],
        coverage: 'partial',
      }),
    /another project or stream/,
  );
  journal.pages.commitJobPage(claim, 'execution-bound', 1, opened.passId, null, {
    stream,
    seq: 0,
    next: null,
    items: [vacancy()],
    coverage: 'partial',
  });
  const secondStream = canonicalStreamKey(projectId, otherAccount.sourceId, otherAccount.accountId, otherAccount.streamId);
  const secondPass = journal.pages.openJobPass(claim, 'import-1', 'second-account-run', pass(rulesV1, 'rules-1', otherAccount));
  journal.pages.commitJobPage(claim, 'second-account-run', 1, secondPass.passId, null, {
    stream: secondStream,
    seq: 0,
    next: null,
    items: [vacancy()],
    coverage: 'partial',
  });
  const thirdPass = journal.pages.openJobPass(claim, 'import-2', 'second-stream-run', pass(rulesV1, 'rules-1', otherStream));
  journal.pages.commitJobPage(claim, 'second-stream-run', 1, thirdPass.passId, null, {
    stream: canonicalStreamKey(projectId, scope.sourceId, scope.accountId, otherStream.streamId),
    seq: 0,
    next: null,
    items: [vacancy()],
    coverage: 'partial',
  });
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 3, 'same record IDs remain distinct across accounts and streams');
});

test('persisted queue refreshes an older recruiter thread and keeps ambiguous application manual history', () => {
  const { journal, claim } = fixture();
  const pages = journal.pages;
  const opened = pages.openJobPass(claim, 'import', 'thread-refresh', pass());
  const target = (id: string) => ({ scope: { projectId, ...scope }, id });
  const oldMessage = {
    ...message('thread-1', 'r1'),
    fields: {
      direction: 'incoming',
      updatedAt: '2026-12-01T10:00:00.000Z',
      confirmed: [{ target: target('vac-1'), kind: 'source-reference', evidenceId: 'thread-proof' }],
      candidates: [],
    },
  };
  const first: Batch = { stream, seq: 0, next: 'cursor-1', items: [vacancy('vac-1'), vacancy('vac-2'), oldMessage], coverage: 'partial' };
  pages.commitJobPage(claim, 'thread-refresh', 1, opened.passId, null, first);
  assert.equal(
    pages.readJobQueue(projectId).cards.find((card) => card.target.id === 'vac-1')?.messages[0]?.updatedAt,
    '2026-12-01T10:00:00.000Z',
  );

  const updatedMessage = {
    ...message('thread-1', 'r2'),
    fields: {
      direction: 'incoming',
      updatedAt: '2026-12-03T10:00:00.000Z',
      confirmed: [{ target: target('vac-1'), kind: 'source-reference', evidenceId: 'thread-proof' }],
      candidates: [],
    },
  };
  const ambiguous = {
    kind: 'application',
    id: 'application-1',
    revision: 'r1',
    fields: {
      confirmed: [
        { target: target('vac-1'), kind: 'source-reference', evidenceId: 'application-proof-1' },
        { target: target('vac-2'), kind: 'source-reference', evidenceId: 'application-proof-2' },
      ],
      candidates: [],
    },
  };
  const second: Batch = { stream, seq: 1, next: null, items: [updatedMessage, ambiguous], coverage: 'partial' };
  pages.commitJobPage(claim, 'thread-refresh', 2, opened.passId, 'cursor-1', second);

  const refreshed = pages.readJobQueue(projectId);
  const card = refreshed.cards.find((entry) => entry.target.id === 'vac-1')!;
  assert.equal(card.messages[0]?.version, 'r2');
  assert.equal(card.messages[0]?.updatedAt, '2026-12-03T10:00:00.000Z');
  const ambiguity = refreshed.decisions.find((entry) => entry.event.record.id === 'application-1')!;
  assert.equal(ambiguity.linkReason, 'ambiguous');
  assert.equal(ambiguity.linkedTo, null);
  assert.deepEqual(
    ambiguity.candidates.map((proof) => proof.target.id),
    ['vac-1', 'vac-2'],
  );

  const event = { scope: { projectId, ...scope }, id: 'application-1' };
  pages.applyJobManual(projectId, [
    { seq: 1, event, version: 'r1', reason: 'Owner resolved the two source links', action: 'link', target: target('vac-2') },
  ]);
  const linked = pages.readJobQueue(projectId).decisions.find((entry) => entry.event.record.id === 'application-1')!;
  assert.equal(linked.linkReason, 'manual');
  assert.equal(linked.linkedTo?.id, 'vac-2');
  pages.applyJobManual(projectId, [{ seq: 2, event, version: 'r1', reason: 'Owner removed the manual link', action: 'unlink' }]);
  const unlinked = pages.readJobQueue(projectId).decisions.find((entry) => entry.event.record.id === 'application-1')!;
  assert.equal(unlinked.linkReason, 'manual-unlink');
  assert.equal(unlinked.linkedTo, null);
  assert.equal(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_manual WHERE project=?').get(projectId)?.n), 2);
});

test('generic records stay outside positive job membership through refresh, manual change, and restart', () => {
  const { journal, claim } = fixture();
  const unregistered = canonicalStreamKey(projectId, 'unregistered-source', 'other-account', 'other-stream');
  const generic = journal.pages.openPass(claim, 'generic-job-shaped-record', unregistered);
  journal.pages.commitPage(claim, 'generic-job-shaped-record', 1, unregistered, generic.passId, null, {
    records: [{ id: 'generic-vacancy', version: 'v1', value: { kind: 'vacancy', title: 'Never admitted' } }],
    nextCursor: 'generic-cursor',
    done: false,
  });
  journal.pages.commitPage(claim, 'generic-job-shaped-record', 2, unregistered, generic.passId, 'generic-cursor', {
    records: [],
    nextCursor: null,
    done: true,
  });
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 0);

  const opened = journal.pages.openJobPass(claim, 'import', 'positive-job-run', pass());
  const admitted: Batch = { stream, seq: 0, next: 'job-cursor', items: [vacancy()], coverage: 'complete' };
  assert.equal(opened.cursor, null);
  const result = journal.pages.commitJobPage(claim, 'positive-job-run', 1, opened.passId, opened.cursor, admitted);
  assert.equal(result.coverage, 'complete', 'producer declaration remains visible');
  assert.equal(result.passTerminated, false, 'a reported complete page does not end a paginated pass');
  assert.equal(result.confirmedFullSync, 'unknown', 'no independent full-sync proof exists');
  assert.deepEqual(journal.pages.readJobCoverage(projectId, scope), {
    stream,
    reportedCoverage: 'complete',
    passTerminated: false,
    confirmedCursor: null,
    confirmation: 'unknown',
  });
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 1);

  const protectedFacts = {
    eventHeads: dbOf(journal).prepare('SELECT stream,record_id,version FROM job_event_heads ORDER BY stream,record_id').all(),
    rules: dbOf(journal).prepare('SELECT project,version,rules_json FROM job_rules ORDER BY project,version').all(),
    ruleHeads: dbOf(journal).prepare('SELECT project,version FROM job_rule_heads ORDER BY project').all(),
    decisions: dbOf(journal)
      .prepare(
        'SELECT project,event_key,version,rule_version,projection_digest,decision_json FROM job_decisions ORDER BY project,event_key,version,rule_version,projection_digest',
      )
      .all(),
    graphReceipts: dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get(),
    jobReceipts: dbOf(journal).prepare('SELECT count(*) AS n FROM job_batch_receipts').get(),
  };
  assert.throws(() => journal.pages.openPass(claim, 'generic-after-job', stream), /Job-bound stream/i);
  assert.throws(
    () =>
      journal.page(claim, stream, opened.passId, 'job-cursor', {
        records: [{ id: 'vac-1', version: 'r2', value: { kind: 'vacancy', title: 'Generic shadow', confirmed: [], candidates: [] } }],
        nextCursor: 'generic-shadow-cursor',
        done: false,
      }),
    /job|domain/i,
  );
  assert.throws(
    () =>
      journal.page(claim, stream, opened.passId, 'job-cursor', {
        records: [
          { id: 'vac-1', version: 'r1', value: { kind: 'vacancy', title: 'Conflicting generic bytes', confirmed: [], candidates: [] } },
        ],
        nextCursor: 'generic-conflict-cursor',
        done: false,
      }),
    /job|domain/i,
  );
  assert.deepEqual(
    {
      eventHeads: dbOf(journal).prepare('SELECT stream,record_id,version FROM job_event_heads ORDER BY stream,record_id').all(),
      rules: dbOf(journal).prepare('SELECT project,version,rules_json FROM job_rules ORDER BY project,version').all(),
      ruleHeads: dbOf(journal).prepare('SELECT project,version FROM job_rule_heads ORDER BY project').all(),
      decisions: dbOf(journal)
        .prepare(
          'SELECT project,event_key,version,rule_version,projection_digest,decision_json FROM job_decisions ORDER BY project,event_key,version,rule_version,projection_digest',
        )
        .all(),
      graphReceipts: dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get(),
      jobReceipts: dbOf(journal).prepare('SELECT count(*) AS n FROM job_batch_receipts').get(),
    },
    protectedFacts,
  );

  const conflict = { ...vacancy(), fields: { title: 'Changed bytes', company: 'Example Co' } };
  assert.throws(
    () =>
      journal.pages.commitJobPage(claim, 'positive-job-run', 2, opened.passId, 'job-cursor', {
        stream,
        seq: 1,
        next: 'next-cursor',
        items: [conflict],
        coverage: 'partial',
      }),
    /conflicting value/i,
  );
  assert.throws(() => journal.beginImport(claim, stream), /Job-bound stream/i);
  assert.equal(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM records WHERE stream=?').get(stream)?.n), 1);
  assert.equal(
    Number(
      dbOf(journal)
        .prepare('SELECT count(*) AS n FROM graph_page_receipts WHERE run_id=? AND execution_id=?')
        .get(claim.runId, 'positive-job-run')?.n,
    ),
    1,
  );
  assert.equal(
    Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_event_admissions WHERE record_id=?').get('generic-vacancy')?.n),
    0,
  );
  assert.equal(journal.pages.readJobQueue(projectId).cards[0]?.title, 'Synthetic engineer');

  const manualUnlink: SiteManual = {
    seq: 1,
    event: { scope: { projectId, ...scope }, id: 'vac-1' },
    version: 'r1',
    reason: 'Synthetic manual review',
    action: 'unlink',
  };
  journal.pages.applyJobManual(projectId, [manualUnlink]);
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 1);
  const reopened = reopen(journal);
  assert.equal(reopened.pages.readJobQueue(projectId).cards.length, 1);
  assert.equal(reopened.pages.readJobQueue(projectId).cards[0]?.title, 'Synthetic engineer');
});

test('job stage, execution, project, account, and stream remain distinct', () => {
  const { journal, claim } = fixture(projectId, [scope, scope]);
  const opened = journal.pages.openJobPass(claim, 'import', 'one-execution', pass());
  assert.throws(() => journal.pages.openJobPass(claim, 'import-1', 'one-execution', pass()), /binding changed/i);
  assert.throws(
    () =>
      journal.pages.commitJobPage(claim, 'another-execution', 1, opened.passId, null, {
        stream,
        seq: 0,
        next: null,
        items: [vacancy()],
        coverage: 'partial',
      }),
    /not owned/i,
  );
  assert.equal(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n), 0);
});

test('two projects in one journal keep rule pointers and manual history isolated', () => {
  const { journal, claim } = fixture();
  const projectB = 'C:/synthetic/project-b';
  const scheduleB: BackgroundSchedule = {
    id: 'site-jobs-schedule-b',
    revision: 1,
    enabled: true,
    firstDue: 60_000,
    periodMs: 60_000,
    timeZone: 'UTC',
  };
  journal.bindings.bind(scheduleB, null, snapshot(projectB));
  const claimB = journal.bindings.claimCurrent(scheduleB.id, 1, 660_001, 'manual');
  assert.ok(claimB);
  const openedA = journal.pages.openJobPass(claim, 'import', 'project-a-run', pass());
  const openedB = journal.pages.openJobPass(claimB, 'import', 'project-b-run', { ...pass(), projectId: projectB });
  const streamB = canonicalStreamKey(projectB, scope.sourceId, scope.accountId, scope.streamId);
  journal.pages.commitJobPage(claim, 'project-a-run', 1, openedA.passId, null, {
    stream,
    seq: 0,
    next: null,
    items: [vacancy()],
    coverage: 'partial',
  });
  journal.pages.commitJobPage(claimB, 'project-b-run', 1, openedB.passId, null, {
    stream: streamB,
    seq: 0,
    next: null,
    items: [vacancy()],
    coverage: 'partial',
  });
  const rulesB = [{ ...rulesV2[0]!, id: 'project-b-rule' }];
  const nextB = journal.pages.openJobPass(claimB, 'import', 'project-b-rules', { ...pass(rulesB, 'rules-b'), projectId: projectB });
  journal.pages.commitJobPage(claimB, 'project-b-rules', 1, nextB.passId, null, {
    stream: streamB,
    seq: 0,
    next: null,
    items: [],
    coverage: 'partial',
  });
  const manual: SiteManual = {
    seq: 1,
    event: { scope: { projectId, ...scope }, id: 'vac-1' },
    version: 'r1',
    reason: 'Only project A',
    action: 'unlink',
  };
  journal.pages.applyJobManual(projectId, [manual]);
  assert.throws(() => journal.pages.applyJobManual(projectB, [manual]), /different project/i);
  assert.equal(journal.pages.readJobQueue(projectId).cards[0]?.status, 'new');
  assert.equal(journal.pages.readJobQueue(projectB).cards[0]?.status, 'reviewed');
  assert.equal(
    (dbOf(journal).prepare('SELECT version FROM job_rule_heads WHERE project=?').get(projectB) as { version: string }).version,
    'rules-b',
  );
  assert.equal(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_manual WHERE project=?').get(projectB)?.n), 0);
  assert.throws(() => journal.pages.readJobQueue('C:/synthetic/unregistered'), /not registered/i);
});

test('one journal owner serializes job commits and stale claim cannot resume after handoff', () => {
  const { journal, claim } = fixture();
  const opened = journal.pages.openJobPass(claim, 'import', 'exclusive-owner-run', pass());
  const dir = (journal as unknown as { dataDir: string }).dataDir;
  assert.throws(() => new SqliteBackgroundJournal(dir, 25), /locked|busy/i);
  const batch: Batch = { stream, seq: 0, next: null, items: [vacancy()], coverage: 'partial' };
  assert.equal(journal.pages.commitJobPage(claim, 'exclusive-owner-run', 1, opened.passId, null, batch).state, 'stored');
  assert.equal(journal.pages.commitJobPage(claim, 'exclusive-owner-run', 1, opened.passId, null, batch).state, 'replay');
  assert.throws(
    () => journal.pages.commitJobPage(claim, 'exclusive-owner-run', 1, opened.passId, null, { ...batch, next: 'new-cursor' }),
    /replay conflicts/i,
  );
  journal.finish(claim.runId, 'passed');
  const fresh = journal.bindings.claimCurrent('site-jobs-schedule', 1, 720_001, 'manual');
  assert.ok(fresh);
  assert.throws(() => journal.pages.openJobPass(claim, 'import', 'stale-claim', pass()), /stale|generation/i);
});

test('constraint failure rolls back records, queue history, receipt, and cursor before exact retry', () => {
  const { journal, claim } = fixture();
  const opened = journal.pages.openJobPass(claim, 'import', 'execution-rollback', pass());
  const batch: Batch = { stream, seq: 0, next: 'cursor-rollback', items: [vacancy()], coverage: 'partial' };
  const db = dbOf(journal);
  db.exec(`CREATE TRIGGER reject_job_receipt BEFORE INSERT ON job_batch_receipts BEGIN SELECT RAISE(ABORT,'controlled abort'); END`);
  assert.throws(() => journal.pages.commitJobPage(claim, 'execution-rollback', 1, opened.passId, null, batch), /controlled abort/);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM records').get()?.n), 0);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n), 0);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM job_batch_receipts').get()?.n), 0);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM job_event_admissions').get()?.n), 0);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM job_event_heads').get()?.n), 0);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM job_decisions').get()?.n), 0);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM job_rule_heads').get()?.n), 0);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM job_stream_coverage').get()?.n), 0);
  assert.equal((db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string | null }).cursor, null);
  db.exec('DROP TRIGGER reject_job_receipt');
  assert.equal(journal.pages.commitJobPage(claim, 'execution-rollback', 1, opened.passId, null, batch).state, 'stored');
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 1);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM job_event_admissions').get()?.n), 1);
});

test('controlled child death before commit leaves nothing; death after commit preserves one receipt', async () => {
  const dirBefore = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-site-crash-before-'));
  const dirAfter = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-site-crash-after-'));
  dirs.push(dirBefore, dirAfter);
  const storeUrl = new URL('./background/store.ts', import.meta.url).href;
  const streamText = JSON.stringify(stream);
  const runChild = (dir: string, before: boolean, signalFile: string) => {
    const source = `
      import { createHash } from 'node:crypto';
      import fs from 'node:fs';
      import { SqliteBackgroundJournal } from ${JSON.stringify(storeUrl)};
      const dir=${JSON.stringify(dir)}; const project=${JSON.stringify(projectId)}; const source='site'; const account='synthetic'; const streamId='jobs';
      const stable=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(stable).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}';
      const body={project,request:'Persist only synthetic job results',workflow:{version:2,name:'Synthetic job import',stages:[{id:'import',title:'Import',role:'executor',kind:'program',command:'node',args:['fixture.js'],isolation:'project-only',timeoutMs:10000,pageImport:{version:1,sourceId:source,accountId:account,streamId}}],edges:[]},baseSha:'${'a'.repeat(40)}'};
      const journal=new SqliteBackgroundJournal(dir); const schedule={id:'crash-schedule',revision:1,enabled:true,firstDue:60000,periodMs:60000,timeZone:'UTC'};
      journal.bindings.bind(schedule,null,{...body,digest:createHash('sha256').update(stable(body)).digest('hex')});
      const claim=journal.bindings.claimCurrent(schedule.id,schedule.revision,660001,'manual');
      const job={projectId:project,scope:{sourceId:source,accountId:account,streamId},ruleVersion:'rules-1',rules:[{id:'vacancy',kind:'vacancy',category:'open'}]};
      const opened=journal.pages.openJobPass(claim,'import','crash-execution',job);
      const batch={stream:JSON.stringify([project,source,account,streamId]),seq:0,next:'crash-cursor',items:[{kind:'vacancy',id:'crash-vacancy',revision:'r1',fields:{title:'Synthetic'}}],coverage:'partial'};
      if (${before}) { journal.db.function('signal_before_commit',()=>{fs.writeFileSync(${JSON.stringify(signalFile)},'entered'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000); return 1;}); journal.db.exec('CREATE TRIGGER signal_receipt BEFORE INSERT ON job_batch_receipts BEGIN SELECT signal_before_commit(); END'); }
      try { journal.pages.commitJobPage(claim,'crash-execution',1,opened.passId,null,batch); }
      catch (error) { if (!${before}) throw error; process.exit(74); }
      process.exit(73);`;
    return { source, args: ['--import', 'tsx', '--input-type=module', '-e', source] };
  };
  const beforeSignal = path.join(dirBefore, 'transaction-open.signal');
  const beforeSource = runChild(dirBefore, true, beforeSignal);
  const beforeStarted = new Date().toISOString();
  const before = spawn(process.execPath, beforeSource.args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const beforeOut: Buffer[] = [];
  const beforeErr: Buffer[] = [];
  before.stdout?.on('data', (value: Buffer) => beforeOut.push(Buffer.from(value)));
  before.stderr?.on('data', (value: Buffer) => beforeErr.push(Buffer.from(value)));
  const beforeExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    before.once('exit', (code, signal) => resolve({ code, signal })),
  );
  for (let attempt = 0; attempt < 500 && !fs.existsSync(beforeSignal); attempt++)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  assert.ok(fs.existsSync(beforeSignal), 'child reached the in-transaction trigger');
  before.kill('SIGKILL');
  const terminated = await beforeExit;
  saveChildEvidence(
    'crash-before-commit',
    {
      pid: before.pid,
      started: beforeStarted,
      ended: new Date().toISOString(),
      code: terminated.code,
      signal: terminated.signal,
      args: beforeSource.args,
    },
    Buffer.concat(beforeOut),
    Buffer.concat(beforeErr),
  );
  assert.ok(terminated.signal || terminated.code !== 73, 'child terminated before commit');
  const beforeJournal = new SqliteBackgroundJournal(dirBefore);
  journals.push(beforeJournal);
  assert.equal(Number(dbOf(beforeJournal).prepare('SELECT count(*) AS n FROM records').get()?.n), 0);
  assert.equal(Number(dbOf(beforeJournal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n), 0);
  assert.equal(Number(dbOf(beforeJournal).prepare('SELECT count(*) AS n FROM job_batch_receipts').get()?.n), 0);
  assert.equal(Number(dbOf(beforeJournal).prepare('SELECT count(*) AS n FROM job_event_admissions').get()?.n), 0);
  assert.equal(Number(dbOf(beforeJournal).prepare('SELECT count(*) AS n FROM job_event_heads').get()?.n), 0);
  assert.equal(Number(dbOf(beforeJournal).prepare('SELECT count(*) AS n FROM job_decisions').get()?.n), 0);
  assert.equal(Number(dbOf(beforeJournal).prepare('SELECT count(*) AS n FROM job_rule_heads').get()?.n), 0);
  assert.equal(dbOf(beforeJournal).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, null);
  beforeJournal.close();

  const afterSource = runChild(dirAfter, false, 'unused.signal');
  const afterStarted = new Date().toISOString();
  const after = spawnSync(process.execPath, afterSource.args, { encoding: 'utf8', timeout: 20_000 });
  saveChildEvidence(
    'crash-after-commit',
    {
      pid: after.pid,
      started: afterStarted,
      ended: new Date().toISOString(),
      code: after.status,
      signal: after.signal,
      args: afterSource.args,
    },
    Buffer.from(after.stdout ?? ''),
    Buffer.from(after.stderr ?? ''),
  );
  assert.equal(after.status, 73, after.stderr);
  const afterJournal = new SqliteBackgroundJournal(dirAfter);
  journals.push(afterJournal);
  assert.equal(Number(dbOf(afterJournal).prepare('SELECT count(*) AS n FROM records').get()?.n), 1);
  assert.equal(Number(dbOf(afterJournal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n), 1);
  assert.equal(Number(dbOf(afterJournal).prepare('SELECT count(*) AS n FROM job_batch_receipts').get()?.n), 1);
  assert.equal(Number(dbOf(afterJournal).prepare('SELECT count(*) AS n FROM job_event_admissions').get()?.n), 1);
  assert.equal(Number(dbOf(afterJournal).prepare('SELECT count(*) AS n FROM job_event_heads').get()?.n), 1);
  assert.equal(Number(dbOf(afterJournal).prepare('SELECT count(*) AS n FROM job_decisions').get()?.n), 1);
  assert.equal(Number(dbOf(afterJournal).prepare('SELECT count(*) AS n FROM job_rule_heads').get()?.n), 1);
  assert.equal(dbOf(afterJournal).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, 'crash-cursor');
  assert.equal(afterJournal.pages.readJobCoverage(projectId, scope)?.confirmation, 'unknown');
  assert.equal(afterJournal.pages.readJobQueue(projectId).cards[0]?.target.id, 'crash-vacancy');
  assert.equal(JSON.parse(streamText), stream);
});

test('schema 4 migration adds only queue tables and retains background records', () => {
  const { journal, claim } = fixture();
  const genericStream = JSON.stringify([projectId, 'legacy-source', 'legacy-account', 'legacy-stream']);
  const opened = journal.pages.openPass(claim, 'legacy-execution', genericStream);
  journal.pages.commitPage(claim, 'legacy-execution', 1, genericStream, opened.passId, null, {
    records: [{ id: 'legacy', version: 'v1', value: { title: 'keep' } }],
    nextCursor: 'legacy-cursor',
    done: false,
  });
  const dir = (journal as unknown as { dataDir: string }).dataDir;
  journal.close();
  const raw = new DatabaseSync(path.join(dir, 'background.sqlite'));
  try {
    for (const table of [
      'job_event_admissions',
      'job_stream_coverage',
      'job_rule_heads',
      'job_current_decisions',
      'job_decisions',
      'job_event_heads',
      'job_batch_receipts',
      'job_manual',
      'job_rules',
      'job_passes',
    ])
      raw.exec(`DROP TABLE ${table}`);
    raw.exec('PRAGMA user_version=4');
  } finally {
    raw.close();
  }
  const migrated = new SqliteBackgroundJournal(dir);
  journals.push(migrated);
  assert.equal(Number(dbOf(migrated).prepare('PRAGMA user_version').get()?.user_version), 7);
  assert.equal(
    (dbOf(migrated).prepare('SELECT record_id FROM records WHERE stream=?').get(genericStream) as { record_id: string }).record_id,
    'legacy',
  );
  assert.equal(
    (dbOf(migrated).prepare('SELECT version FROM records WHERE stream=?').get(genericStream) as { version: string }).version,
    'v1',
  );
  assert.equal(migrated.pages.readJobQueue(projectId).cards.length, 0);
});

test('ambiguous schema 5 job history is refused without relabeling rows or advancing the version', () => {
  const { journal, claim } = fixture();
  const opened = journal.pages.openJobPass(claim, 'import', 'legacy-schema-five', pass());
  journal.pages.commitJobPage(claim, 'legacy-schema-five', 1, opened.passId, null, {
    stream,
    seq: 0,
    next: null,
    items: [vacancy()],
    coverage: 'partial',
  });
  const dir = (journal as unknown as { dataDir: string }).dataDir;
  journal.close();
  const file = path.join(dir, 'background.sqlite');
  const raw = new DatabaseSync(file);
  raw.exec('DROP TABLE job_event_admissions; DROP TABLE job_stream_coverage; DROP TABLE job_rule_heads; PRAGMA user_version=5;');
  raw.close();
  const before = new DatabaseSync(file, { readOnly: true });
  const rowsBefore = {
    heads: before.prepare('SELECT stream,record_id,version FROM job_event_heads').all(),
    receipts: before.prepare('SELECT run_id,execution_id,page_no,batch_digest,coverage FROM job_batch_receipts').all(),
    decisions: before.prepare('SELECT project,event_key,version,rule_version,decision_json FROM job_decisions').all(),
  };
  before.close();
  assert.throws(() => new SqliteBackgroundJournal(dir), /lacks unambiguous receipt membership/i);
  const verify = new DatabaseSync(file, { readOnly: true });
  assert.equal(Number(verify.prepare('PRAGMA user_version').get()?.user_version), 5);
  assert.deepEqual(verify.prepare('SELECT stream,record_id,version FROM job_event_heads').all(), rowsBefore.heads);
  assert.deepEqual(
    verify.prepare('SELECT run_id,execution_id,page_no,batch_digest,coverage FROM job_batch_receipts').all(),
    rowsBefore.receipts,
  );
  assert.deepEqual(
    verify.prepare('SELECT project,event_key,version,rule_version,decision_json FROM job_decisions').all(),
    rowsBefore.decisions,
  );
  assert.equal(Number(verify.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='job_event_admissions'").get()?.n), 0);
  verify.close();
});

test('accepted schema 4 database migrates after SQLite image restore and keeps background behavior', () => {
  const assetPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/site-jobs-schema4.json');
  const assetFile = fs.readFileSync(assetPath);
  assert.equal(assetFile.byteLength, 13_274);
  assert.equal(createHash('sha256').update(assetFile).digest('hex'), '47022820ec53d7daa05ab8406add3c7fc37f809573bd75037c78d9cc760098bd');
  const assetText = assetFile.toString('utf8');
  const asset = JSON.parse(assetText) as {
    formatVersion: number;
    origin: { commit: string; tree: string; storeBlob: string; storeSha256: string; archiveSha256: string; archiveBytes: number };
    generator: {
      scriptSha256: string;
      source: string;
      command: string[];
      nodeVersion: string;
      tsxVersion: string;
      sqliteVersion: string;
      vacuumScriptSha256: string;
      vacuumScript: string;
      vacuumCommand: string[];
    };
    image: {
      encoding: string;
      gzipSha256: string;
      gzipBytes: number;
      base64: string;
      sha256: string;
      bytes: number;
      catalogSha256: string;
      userVersion: number;
      integrity: string;
      foreignKeyErrors: number;
    };
    seed: {
      claim: BackgroundClaim;
      passId: string;
      project: string;
      stream: string;
      scheduleId: string;
      executionId: string;
      pageNo: number;
      recordId: string;
      recordVersion: string;
      cursor: string;
      participationKind: string;
      participationSourceId: string;
      participationSeq: number;
      participationRequestId: string;
    };
  };
  const decode = (candidate: typeof asset): Buffer => {
    assert.equal(candidate.formatVersion, 1);
    assert.deepEqual(candidate.origin, {
      commit: '4ae96d764b32603c1dd2242fa9037919addccf96',
      tree: '129c5725bbb8a2e3bccb31a1c4eb72a118b93a1c',
      storeBlob: 'd47972f1d8cbf4647c5a33b12bebd74da8630327',
      storeSha256: 'b4ad46c85f73e5d55c635f74dc8fca9a698212b178439174eb949417db38012f',
      archiveSha256: '7c003e80858345424817993e0633a7b6acb42f1aae71da38aa7d1035df23a1a4'.toUpperCase(),
      archiveBytes: 3_000_320,
    });
    assert.equal(
      candidate.generator.command.join(' '),
      'node --import tsx seed-schema4.mjs <private-profile-dir> <accepted-core-src>/core/src/background/store.ts',
    );
    assert.equal(candidate.generator.scriptSha256.toLowerCase(), '21e61fe1b374d977637657720ccbd67429da43edab1a6f35a006b5f2be22e65e');
    assert.equal(
      createHash('sha256').update(candidate.generator.source, 'utf8').digest('hex'),
      candidate.generator.scriptSha256.toLowerCase(),
    );
    assert.deepEqual(
      [candidate.generator.nodeVersion, candidate.generator.tsxVersion, candidate.generator.sqliteVersion],
      ['v22.23.5', '4.23.15', '3.54.1'],
    );
    assert.deepEqual(candidate.generator.vacuumCommand, ['node', 'vacuum-image.mjs', '<closed-background.sqlite>', '<image.sqlite>']);
    assert.equal(
      createHash('sha256').update(candidate.generator.vacuumScript, 'utf8').digest('hex'),
      candidate.generator.vacuumScriptSha256.toLowerCase(),
    );
    assert.equal(candidate.image.encoding, 'gzip+base64');
    const compressed = Buffer.from(candidate.image.base64, 'base64');
    assert.equal(compressed.toString('base64'), candidate.image.base64, 'fixture base64 is canonical');
    assert.equal(compressed.byteLength, candidate.image.gzipBytes);
    assert.equal(createHash('sha256').update(compressed).digest('hex'), candidate.image.gzipSha256);
    const bytes = gunzipSync(compressed, { maxOutputLength: 200_000 });
    assert.equal(bytes.byteLength, candidate.image.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), candidate.image.sha256);
    assert.equal(candidate.image.sha256, 'dfefff274f5bc677ecb4482ba5e8498c5e76f60be69d62f0b4f3ed8e38bb452a');
    assert.equal(candidate.image.catalogSha256, 'fe7d09d93b718bfb4c39f21fddc8520355bcbca78230ad1c3e4988f291084238');
    assert.equal(candidate.image.bytes, 176_128);
    assert.equal(candidate.image.userVersion, 4);
    return bytes;
  };
  const imageBytes = decode(asset);
  assert.throws(() => decode({ ...asset, origin: { ...asset.origin, storeBlob: '0'.repeat(40) } }), /deep-equal|storeBlob/);
  const changedBase64 = `${asset.image.base64.slice(0, 100)}${asset.image.base64[100] === 'A' ? 'B' : 'A'}${asset.image.base64.slice(101)}`;
  assert.throws(() => decode({ ...asset, image: { ...asset.image, base64: changedBase64 } }));

  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-site-v4-image-'));
  const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-site-v4-restore-'));
  dirs.push(imageDir, restoreDir);
  const imagePath = path.join(imageDir, 'background.sqlite');
  fs.writeFileSync(imagePath, imageBytes);
  const imageDb = new DatabaseSync(imagePath, { readOnly: true });
  assert.equal((imageDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
  assert.deepEqual(imageDb.prepare('PRAGMA foreign_key_check').all(), []);
  const catalog = imageDb
    .prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type COLLATE BINARY,name COLLATE BINARY,tbl_name COLLATE BINARY')
    .all();
  assert.equal(createHash('sha256').update(JSON.stringify(catalog), 'utf8').digest('hex'), asset.image.catalogSha256);
  assert.equal(Number(imageDb.prepare('PRAGMA user_version').get()?.user_version), asset.image.userVersion);
  const seeded = asset.seed;
  const boundClaim = imageDb
    .prepare(
      `SELECT c.run_id,c.schedule_id,c.revision,c.slot,c.generation,c.outcome,b.snapshot_digest,b.state
     FROM claims c JOIN claim_bindings b ON b.run_id=c.run_id WHERE c.run_id=?`,
    )
    .get(seeded.claim.runId) as
    | {
        run_id: string;
        schedule_id: string;
        revision: number;
        slot: number;
        generation: string;
        outcome: string;
        snapshot_digest: string;
        state: string;
      }
    | undefined;
  assert.ok(boundClaim);
  assert.deepEqual(
    { ...boundClaim },
    {
      run_id: seeded.claim.runId,
      schedule_id: seeded.claim.scheduleId,
      revision: seeded.claim.revision,
      slot: seeded.claim.slot,
      generation: seeded.claim.generation,
      outcome: 'passed',
      snapshot_digest: '226afc068a44038ad9b03ec62a01a3fbe190255c10dd25835fef4ec5a91430d8',
      state: 'passed',
    },
  );
  assert.equal(
    imageDb.prepare('SELECT project FROM schedule_snapshots WHERE schedule_id=? AND revision=?').get(seeded.scheduleId, 1)?.project,
    seeded.project,
  );
  assert.equal(
    imageDb.prepare('SELECT cursor FROM streams WHERE stream=? AND generation=?').get(seeded.stream, seeded.claim.generation)?.cursor,
    seeded.cursor,
  );
  assert.equal(
    Number(
      imageDb
        .prepare(
          'SELECT count(*) AS n FROM claim_import_passes WHERE run_id=? AND execution_id=? AND stream=? AND pass_id=? AND generation=?',
        )
        .get(seeded.claim.runId, seeded.executionId, seeded.stream, seeded.passId, seeded.claim.generation)?.n,
    ),
    1,
  );
  assert.equal(
    Number(
      imageDb
        .prepare(
          'SELECT count(*) AS n FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no=? AND stream=? AND pass_id=? AND next_cursor=?',
        )
        .get(seeded.claim.runId, seeded.executionId, seeded.pageNo, seeded.stream, seeded.passId, seeded.cursor)?.n,
    ),
    1,
  );
  assert.equal(
    (
      imageDb
        .prepare('SELECT value_json FROM records WHERE stream=? AND record_id=? AND version=?')
        .get(seeded.stream, seeded.recordId, seeded.recordVersion) as { value_json: string }
    ).value_json,
    '{"kind":"synthetic","retained":true}',
  );
  const blocker = imageDb
    .prepare('SELECT id,project,source_kind,source_id,source_seq,state,blocker_json FROM participation_requests WHERE id=?')
    .get(seeded.participationRequestId) as
    | { id: string; project: string; source_kind: string; source_id: string; source_seq: number; state: string; blocker_json: string }
    | undefined;
  assert.ok(blocker);
  assert.equal(blocker.project, seeded.project);
  assert.equal(blocker.source_kind, seeded.participationKind);
  assert.equal(blocker.source_id, seeded.participationSourceId);
  assert.equal(blocker.source_seq, seeded.participationSeq);
  assert.equal(blocker.state, 'open');
  assert.deepEqual(JSON.parse(blocker.blocker_json), {
    bindingDigest: 'b'.repeat(64),
    expiresAt: 1_000_000,
    link: { attempt: 1, cycle: 1, executionId: seeded.executionId, runId: seeded.claim.runId, stageId: 'legacy-import' },
    policyHash: 'c'.repeat(64),
    reason: 'ask',
    scheduleId: seeded.scheduleId,
  });
  imageDb.close();
  const evidenceRoot = process.env.HARNESS_SITE_EVIDENCE_DIR;
  if (evidenceRoot) {
    fs.writeFileSync(
      path.join(evidenceRoot, 'accepted-v4-source.json'),
      `${JSON.stringify({ ...asset.origin, generatorScriptSha256: asset.generator.scriptSha256, imageSha256: asset.image.sha256, catalogSha256: asset.image.catalogSha256 }, null, 2)}\n`,
    );
    fs.copyFileSync(imagePath, path.join(evidenceRoot, 'accepted-v4-schema4.sqlite'));
  }
  fs.copyFileSync(imagePath, path.join(restoreDir, 'background.sqlite'));
  const migrated = new SqliteBackgroundJournal(restoreDir);
  journals.push(migrated);
  assert.equal(Number(dbOf(migrated).prepare('PRAGMA user_version').get()?.user_version), 7);
  const migratedGeneration = (dbOf(migrated).prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value;
  assert.notEqual(migratedGeneration, seeded.claim.generation, 'migration rotates away from the fixture generation');
  migrated.close();
  const restored = new SqliteBackgroundJournal(restoreDir);
  journals.push(restored);
  const reopenedGeneration = (dbOf(restored).prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value;
  assert.notEqual(reopenedGeneration, migratedGeneration, 'reopening restores another current generation');
  assert.equal(Number(dbOf(restored).prepare('PRAGMA user_version').get()?.user_version), 7);
  assert.equal(dbOf(restored).prepare('SELECT cursor FROM streams WHERE stream=?').get(seeded.stream)?.cursor, 'legacy-cursor');
  assert.equal(
    (
      dbOf(restored).prepare('SELECT value_json FROM records WHERE stream=? AND record_id=?').get(seeded.stream, 'legacy-record') as {
        value_json: string;
      }
    ).value_json,
    '{"kind":"synthetic","retained":true}',
  );
  assert.equal(
    Number(dbOf(restored).prepare('SELECT count(*) AS n FROM graph_page_receipts WHERE run_id=?').get(seeded.claim.runId)?.n),
    1,
  );
  assert.equal(restored.bindings.snapshot(seeded.scheduleId, 1).project, seeded.project);
  assert.equal(restored.participation.list(seeded.project, 660003).length, 1);
  assert.throws(
    () =>
      restored.pages.commitPage(seeded.claim, 'legacy-execution', 2, seeded.stream, seeded.passId, 'legacy-cursor', {
        records: [],
        nextCursor: null,
        done: true,
      }),
    /stale|generation/i,
  );
  const fresh = restored.bindings.claimCurrent(seeded.scheduleId, 1, 720_001, 'manual');
  assert.ok(fresh, 'a fresh claim can be issued after the SQLite image restore');
  const importPassCount = Number(dbOf(restored).prepare('SELECT count(*) AS n FROM import_passes').get()?.n);
  assert.throws(
    () => restored.pages.openPass({ ...fresh, generation: seeded.claim.generation }, 'stale-generation-probe', seeded.stream),
    /generation/i,
  );
  assert.equal(
    Number(dbOf(restored).prepare('SELECT count(*) AS n FROM import_passes').get()?.n),
    importPassCount,
    'stale current-claim forgery is refused before mutation',
  );
  const freshPass = restored.pages.openPass(
    fresh,
    'fresh-generation-probe',
    JSON.stringify([seeded.project, 'legacy-source', 'legacy-account', 'fresh-stream']),
  );
  assert.ok(freshPass.passId, 'the current claim can open an import pass after restore');
  assert.equal(fs.readFileSync(assetPath).equals(assetFile), true, 'restoration leaves the shared fixture bytes unchanged');
});

test('populated current job queue survives SQLite image export and restore', () => {
  const { journal, claim } = fixture();
  const first = journal.pages.openJobPass(claim, 'import', 'image-original-run', pass());
  const firstPage: Batch = { stream, seq: 0, next: 'image-cursor', items: [vacancy(), message()], coverage: 'complete' };
  journal.pages.commitJobPage(claim, 'image-original-run', 1, first.passId, null, firstPage);
  const unlink: SiteManual = {
    seq: 1,
    event: { scope: { projectId, ...scope }, id: 'msg-1' },
    version: 'r1',
    reason: 'Unlink before image',
    action: 'unlink',
  };
  journal.pages.commitJobPage(
    claim,
    'image-original-run',
    2,
    first.passId,
    'image-cursor',
    {
      stream,
      seq: 1,
      next: null,
      items: [],
      coverage: 'partial',
    },
    [unlink],
  );
  journal.pages.applyJobManual(projectId, [
    {
      ...unlink,
      seq: 2,
      reason: 'Relink after review',
      action: 'link',
      target: { scope: { projectId, ...scope }, id: 'vac-1' },
    },
  ]);
  const v2 = journal.pages.openJobPass(claim, 'import', 'image-v2-run', pass(rulesV2, 'rules-2'));
  journal.pages.commitJobPage(claim, 'image-v2-run', 1, v2.passId, 'image-cursor', {
    stream,
    seq: 0,
    next: null,
    items: [],
    coverage: 'partial',
  });
  journal.finish(claim.runId, 'passed');
  const dir = (journal as unknown as { dataDir: string }).dataDir;
  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-site-current-image-'));
  const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-site-current-restore-'));
  dirs.push(imageDir, restoreDir);
  const originalGeneration = (dbOf(journal).prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value;
  const original = journal;
  original.close();
  const imagePath = path.join(imageDir, 'background.sqlite');
  makeSqliteImage(path.join(dir, 'background.sqlite'), imagePath, 'current-job-snapshot');
  fs.copyFileSync(imagePath, path.join(restoreDir, 'background.sqlite'));
  const restored = new SqliteBackgroundJournal(restoreDir);
  journals.push(restored);
  const db = dbOf(restored);
  assert.notEqual((db.prepare("SELECT value FROM metadata WHERE key='generation'").get() as { value: string }).value, originalGeneration);
  assert.equal((db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor, 'image-cursor');
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n), 3);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM job_batch_receipts').get()?.n), 3);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM job_event_admissions').get()?.n), 2);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM job_manual WHERE project=?').get(projectId)?.n), 2);
  assert.equal(Number(db.prepare('SELECT count(DISTINCT rule_version) AS n FROM job_decisions WHERE project=?').get(projectId)?.n), 2);
  assert.equal((db.prepare('SELECT version FROM job_rule_heads WHERE project=?').get(projectId) as { version: string }).version, 'rules-2');
  const queue = restored.pages.readJobQueue(projectId);
  assert.equal(queue.cards[0]?.status, 'reviewed');
  assert.equal(queue.cards[0]?.messages.length, 1);
  assert.equal(restored.pages.readJobCoverage(projectId, scope)?.confirmation, 'unknown');
  assert.throws(() => restored.pages.openJobPass(claim, 'import', 'stale-after-image', pass()), /stale|generation/i);
  assert.ok(restored.bindings.claimCurrent('site-jobs-schedule', 1, 720_001, 'manual'));
});

test('unknown journal schema refuses a nonempty profile without logical changes', () => {
  const { journal, claim } = fixture();
  const generic = JSON.stringify([projectId, 'legacy-source', 'legacy-account', 'unknown-schema']);
  const opened = journal.pages.openPass(claim, 'unknown-schema-run', generic);
  journal.pages.commitPage(claim, 'unknown-schema-run', 1, generic, opened.passId, null, {
    records: [{ id: 'kept-record', version: 'v1', value: { retained: true } }],
    nextCursor: 'kept-cursor',
    done: false,
  });
  const dir = (journal as unknown as { dataDir: string }).dataDir;
  journal.close();
  const file = path.join(dir, 'background.sqlite');
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA user_version=99');
  raw.close();
  const before = fs.readFileSync(file);
  assert.throws(() => new SqliteBackgroundJournal(dir), /Unsupported background journal schema 99/i);
  assert.deepEqual(fs.readFileSync(file), before);
  const verify = new DatabaseSync(file, { readOnly: true });
  assert.equal(Number(verify.prepare('PRAGMA user_version').get()?.user_version), 99);
  assert.equal(Number(verify.prepare('SELECT count(*) AS n FROM records').get()?.n), 1);
  assert.equal(verify.prepare('SELECT cursor FROM streams WHERE stream=?').get(generic)?.cursor, 'kept-cursor');
  verify.close();
});

function captureJobPersistence(journal: SqliteBackgroundJournal): unknown {
  const db = dbOf(journal);
  const tables = [
    'schedules',
    'claims',
    'claim_bindings',
    'schedule_snapshots',
    'streams',
    'current_imports',
    'import_passes',
    'claim_import_passes',
    'page_receipts',
    'cursor_history',
    'graph_page_receipts',
    'records',
    'job_passes',
    'job_batch_receipts',
    'job_event_admissions',
    'job_event_heads',
    'job_rules',
    'job_rule_heads',
    'job_manual',
    'job_decisions',
    'job_current_decisions',
    'job_stream_coverage',
  ];
  return {
    rows: tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
    queue: journal.pages.readJobQueue(projectId),
  };
}

function seedHistoricalJobPrefix(populatedSuccessor: boolean) {
  const { journal, claim } = fixture();
  const seed = journal.pages.openJobPass(claim, 'import', 'prefix-p', pass());
  journal.pages.commitJobPage(claim, 'prefix-p', 1, seed.passId, null, {
    stream,
    seq: 0,
    next: 'prefix-c0',
    items: [],
    coverage: 'partial',
  });
  journal.pages.commitJobPage(claim, 'prefix-p', 2, seed.passId, 'prefix-c0', {
    stream,
    seq: 1,
    next: null,
    items: [],
    coverage: 'partial',
  });
  const original = journal.pages.openJobPass(claim, 'import', 'prefix-a', pass());
  assert.equal(original.cursor, 'prefix-c0');
  const first: Batch = { stream, seq: 0, next: 'prefix-c1', items: [vacancy()], coverage: 'partial' };
  const terminal: Batch = { stream, seq: 1, next: null, items: [], coverage: 'partial' };
  journal.pages.commitJobPage(claim, 'prefix-a', 1, original.passId, original.cursor, first);
  journal.pages.commitJobPage(claim, 'prefix-a', 2, original.passId, 'prefix-c1', terminal);
  const successor = journal.pages.openJobPass(claim, 'import', 'prefix-b', pass(rulesV2, 'rules-2'));
  if (populatedSuccessor)
    journal.pages.commitJobPage(claim, 'prefix-b', 1, successor.passId, 'prefix-c1', {
      stream,
      seq: 0,
      next: 'prefix-b1',
      items: [],
      coverage: 'partial',
    });
  return { journal, claim, seed, original, successor, first, terminal };
}

for (const populatedSuccessor of [false, true]) {
  test(`historical replay proves its nonnull starting cursor with successor populated=${populatedSuccessor}`, () => {
    const { journal, claim, original, successor, first, terminal } = seedHistoricalJobPrefix(populatedSuccessor);
    const before = captureJobPersistence(journal);
    const replay = journal.pages.openJobPass(claim, 'import', 'prefix-a', pass());
    assert.deepEqual(replay, { passId: original.passId, cursor: 'prefix-c0' });
    assert.equal(journal.pages.commitJobPage(claim, 'prefix-a', 1, replay.passId, replay.cursor, first).state, 'replay');
    assert.equal(journal.pages.commitJobPage(claim, 'prefix-a', 2, replay.passId, 'prefix-c1', terminal).state, 'replay');
    assert.deepEqual(captureJobPersistence(journal), before, 'lookup and exact replay are read-only');
    const refused = [
      () => journal.pages.commitJobPage(claim, 'prefix-a', 1, replay.passId, 'unproven-cursor', first),
      () => journal.pages.commitJobPage(claim, 'prefix-a', 1, replay.passId, replay.cursor, { ...first, items: [vacancy('altered')] }),
      () => journal.pages.commitJobPage(claim, 'prefix-a', 2, replay.passId, 'prefix-c1', { ...terminal, coverage: 'complete' }),
      () =>
        journal.pages.commitJobPage(claim, 'prefix-a', 2, replay.passId, 'prefix-c1', terminal, [
          {
            seq: 1,
            event: { scope: { projectId, ...scope }, id: 'vac-1' },
            version: 'r1',
            action: 'unlink',
            reason: 'Different operation',
          },
        ]),
      () => journal.pages.commitJobPage(claim, 'prefix-a', 3, replay.passId, null, { ...terminal, seq: 2 }),
      () => journal.pages.commitJobPage(claim, 'prefix-a', 2, successor.passId, 'prefix-c1', terminal),
      () => journal.pages.openJobPass(claim, 'unregistered-stage', 'prefix-a', pass()),
      () => journal.pages.openJobPass(claim, 'import', 'prefix-a', pass(rulesV2, 'rules-2')),
      () => journal.pages.openJobPass({ ...claim, generation: 'stale-generation' }, 'import', 'prefix-a', pass()),
    ];
    for (const attempt of refused) {
      assert.throws(attempt);
      assert.deepEqual(captureJobPersistence(journal), before, 'refusal preserves B and all persisted job state');
    }
    const pageNo = populatedSuccessor ? 2 : 1;
    const previous = populatedSuccessor ? 'prefix-b1' : 'prefix-c1';
    assert.equal(
      journal.pages.commitJobPage(claim, 'prefix-b', pageNo, successor.passId, previous, {
        stream,
        seq: pageNo - 1,
        next: null,
        items: [],
        coverage: 'partial',
      }).state,
      'stored',
    );
    const restored = reopen(journal);
    assert.equal(dbOf(restored).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, previous);
    assert.equal(restored.pages.readJobQueue(projectId).cards[0]?.status, 'reviewed');
  });
}

for (const corruption of ['first-cursor', 'paired-next', 'missing-counterpart', 'ordinal'] as const) {
  test(`synthetic stored-integrity ${corruption} refuses historical prefix replay without mutation`, () => {
    const { journal, claim } = seedHistoricalJobPrefix(true);
    const db = dbOf(journal);
    if (corruption === 'first-cursor')
      db.prepare('UPDATE graph_page_receipts SET previous_cursor=? WHERE execution_id=? AND page_no=1').run('forged-cX', 'prefix-a');
    if (corruption === 'paired-next')
      db.prepare('UPDATE job_batch_receipts SET next_cursor=? WHERE execution_id=? AND page_no=1').run('forged-cX', 'prefix-a');
    if (corruption === 'missing-counterpart')
      db.prepare('DELETE FROM graph_page_receipts WHERE execution_id=? AND page_no=1').run('prefix-a');
    if (corruption === 'ordinal') db.prepare('UPDATE graph_page_receipts SET page_no=9 WHERE execution_id=? AND page_no=1').run('prefix-a');
    const before = captureJobPersistence(journal);
    assert.throws(() => journal.pages.openJobPass(claim, 'import', 'prefix-a', pass()), /receipt|checkpoint|lineage/i);
    assert.deepEqual(captureJobPersistence(journal), before, 'integrity refusal is read-only');
  });
}

test('synthetic missing predecessor stage refuses live lineage reads and separately fails startup integrity', () => {
  const { journal, claim, seed } = seedHistoricalJobPrefix(false);
  dbOf(journal).prepare('UPDATE job_passes SET stage_id=NULL WHERE pass_id=?').run(seed.passId);
  const before = captureJobPersistence(journal);
  assert.throws(() => journal.pages.openJobPass(claim, 'import', 'prefix-a', pass()), /stage/i);
  assert.throws(() => journal.pages.openJobPass(claim, 'import', 'prefix-b', pass(rulesV2, 'rules-2')), /stage/i);
  assert.deepEqual(captureJobPersistence(journal), before, 'live missing-stage refusal changes no rows');
  const directory = (journal as unknown as { dataDir: string }).dataDir;
  journal.close();
  assert.throws(() => new SqliteBackgroundJournal(directory), /registered project, scope, or generation/i);
});

for (const populatedSuccessor of [false, true]) {
  test(`reviewed recovery permits only exact historical replay across generations with successor populated=${populatedSuccessor}`, () => {
    const seeded = seedHistoricalJobPrefix(populatedSuccessor);
    const recovered = reopen(seeded.journal);
    const claim = recovered.bindings.adoptAfterReview(seeded.claim);
    assert.notEqual(claim.generation, seeded.claim.generation);
    const before = captureJobPersistence(recovered);
    assert.throws(() => recovered.pages.openJobPass(seeded.claim, 'import', 'prefix-a', pass()), /stale|generation/i);
    assert.throws(
      () => recovered.pages.commitJobPage(seeded.claim, 'prefix-a', 1, seeded.original.passId, 'prefix-c0', seeded.first),
      /stale|generation/i,
    );
    const old = recovered.pages.openJobPass(claim, 'import', 'prefix-a', pass());
    assert.deepEqual(old, { passId: seeded.original.passId, cursor: 'prefix-c0' });
    assert.equal(recovered.pages.commitJobPage(claim, 'prefix-a', 1, old.passId, old.cursor, seeded.first).state, 'replay');
    assert.equal(recovered.pages.commitJobPage(claim, 'prefix-a', 2, old.passId, 'prefix-c1', seeded.terminal).state, 'replay');
    assert.deepEqual(captureJobPersistence(recovered), before);
    const denied = [
      () => recovered.pages.commitJobPage(claim, 'prefix-a', 1, old.passId, old.cursor, { ...seeded.first, next: 'different' }),
      () =>
        recovered.pages.commitJobPage(claim, 'prefix-a', 2, old.passId, 'prefix-c1', seeded.terminal, [
          { seq: 1, event: { scope: { projectId, ...scope }, id: 'vac-1' }, version: 'r1', action: 'unlink', reason: 'Different command' },
        ]),
      () => recovered.pages.commitJobPage(claim, 'prefix-a', 3, old.passId, null, { ...seeded.terminal, seq: 2 }),
      () => recovered.pages.commitJobPage(claim, 'prefix-a', 2, seeded.successor.passId, 'prefix-c1', seeded.terminal),
      () => recovered.pages.openJobPass({ ...claim, runId: 'other-run' }, 'import', 'prefix-a', pass()),
      () => recovered.pages.openJobPass(claim, 'other-stage', 'prefix-a', pass()),
    ];
    for (const attempt of denied) {
      assert.throws(attempt);
      assert.deepEqual(captureJobPersistence(recovered), before);
    }
    assert.equal(
      dbOf(recovered).prepare('SELECT generation FROM job_passes WHERE pass_id=?').get(old.passId)?.generation,
      seeded.claim.generation,
      'historical pass is never adopted or regranted',
    );
    const pageNo = populatedSuccessor ? 2 : 1;
    const previous = populatedSuccessor ? 'prefix-b1' : 'prefix-c1';
    assert.equal(
      recovered.pages.commitJobPage(claim, 'prefix-b', pageNo, seeded.successor.passId, previous, {
        stream,
        seq: pageNo - 1,
        next: null,
        items: [],
        coverage: 'partial',
      }).state,
      'stored',
    );
    const again = reopen(recovered);
    assert.equal(dbOf(again).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, previous);
    assert.equal(again.pages.readJobQueue(projectId).cards[0]?.status, 'reviewed');
  });
}

test('healthy active open, cached older replay and fresh page execute one shared lineage walk before effects', () => {
  const seeded = seedHistoricalJobPrefix(false);
  const journal = reopen(seeded.journal);
  const claim = journal.bindings.adoptAfterReview(seeded.claim);
  const db = dbOf(journal);
  const traces: { label: string; statements: { sql: string; method: string; parameters: unknown[] }[] }[] = [];
  const sample = <T>(label: string, operation: () => T, readOnly: boolean): T => {
    const statements: { sql: string; method: string; parameters: unknown[] }[] = [];
    const prepare = db.prepare;
    const exec = db.exec;
    db.prepare = (sql: string) => {
      const statement = prepare.call(db, sql);
      return new Proxy(statement, {
        get(target, key) {
          const value = Reflect.get(target, key);
          if (typeof value !== 'function') return value;
          return (...parameters: unknown[]) => {
            statements.push({ sql, method: String(key), parameters });
            return Reflect.apply(value, target, parameters);
          };
        },
      });
    };
    db.exec = (sql: string) => {
      statements.push({ sql, method: 'exec', parameters: [] });
      return exec.call(db, sql);
    };
    let result: T;
    try {
      result = operation();
    } finally {
      db.prepare = prepare;
      db.exec = exec;
    }
    traces.push({ label, statements });
    const walk = statements.flatMap((entry, index) =>
      /FROM import_passes p LEFT JOIN claim_import_passes/.test(entry.sql) && /LEFT JOIN job_passes/.test(entry.sql) ? [index] : [],
    );
    assert.equal(walk.length, 1, 'one executed positive pass-binding lineage walk per route');
    const paired = statements.flatMap((entry, index) =>
      /FROM graph_page_receipts g LEFT JOIN job_batch_receipts/.test(entry.sql) ? [{ entry, index }] : [],
    );
    for (const execution of ['prefix-p', 'prefix-a', 'prefix-b']) {
      assert.ok(
        paired.some(({ entry }) => entry.method === 'all' && entry.parameters[0] === claim.runId && entry.parameters[1] === execution),
        `paired receipts actually read for ${execution}`,
      );
    }
    const begin = statements.findIndex(({ sql }) => /^BEGIN IMMEDIATE/.test(sql));
    const commit = statements.findIndex(({ sql }) => /^COMMIT/.test(sql));
    assert.ok(begin >= 0 && begin < walk[0]! && commit > paired.at(-1)!.index, 'lineage executes within the real transaction');
    const firstMutation = statements.findIndex(({ sql }) => /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(sql));
    if (readOnly) assert.equal(firstMutation, -1, 'cached/open route performs no data mutation');
    else assert.ok(firstMutation > paired.at(-1)!.index, 'full lineage precedes the first page effect');
    return result;
  };
  const opened = sample(
    'open adopted current B without receipts',
    () => journal.pages.openJobPass(claim, 'import', 'prefix-b', pass(rulesV2, 'rules-2')),
    true,
  );
  assert.equal(opened.cursor, 'prefix-c1');
  const b1: Batch = { stream, seq: 0, next: 'route-b1', items: [message('route-message')], coverage: 'partial' };
  const first = sample('fresh B1', () => journal.pages.commitJobPage(claim, 'prefix-b', 1, opened.passId, opened.cursor, b1), false);
  const b2: Batch = { stream, seq: 1, next: 'route-b2', items: [vacancy('route-vacancy')], coverage: 'partial' };
  sample('fresh B2', () => journal.pages.commitJobPage(claim, 'prefix-b', 2, opened.passId, 'route-b1', b2), false);
  const beforeRetry = captureJobPersistence(journal);
  const replay = sample(
    'exact older B1 after B2',
    () => journal.pages.commitJobPage(claim, 'prefix-b', 1, opened.passId, 'prefix-c1', b1),
    true,
  );
  assert.deepEqual({ ...replay, state: 'stored' }, first);
  assert.deepEqual(captureJobPersistence(journal), beforeRetry);
  const denied = [
    () =>
      journal.pages.commitJobPage(claim, 'prefix-b', 3, opened.passId, 'route-b1', {
        stream,
        seq: 2,
        next: 'wrong',
        items: [],
        coverage: 'partial',
      }),
    () => journal.pages.commitJobPage(claim, 'prefix-b', 1, opened.passId, 'prefix-c1', { ...b1, items: [message('changed')] }),
    () =>
      journal.pages.commitJobPage(claim, 'prefix-b', 1, opened.passId, 'prefix-c1', b1, [
        {
          seq: 1,
          event: { scope: { projectId, ...scope }, id: 'route-message' },
          version: 'r1',
          action: 'unlink',
          reason: 'Different retry intent',
        },
      ]),
    () => journal.pages.commitJobPage(seeded.claim, 'prefix-b', 1, opened.passId, 'prefix-c1', b1),
  ];
  for (const attempt of denied) {
    assert.throws(attempt);
    assert.deepEqual(captureJobPersistence(journal), beforeRetry);
  }
  const counts = () => ({
    records: db.prepare('SELECT count(*) n FROM records').get()?.n,
    admissions: db.prepare('SELECT count(*) n FROM job_event_admissions').get()?.n,
    graph: db.prepare('SELECT count(*) n FROM graph_page_receipts').get()?.n,
    jobs: db.prepare('SELECT count(*) n FROM job_batch_receipts').get()?.n,
  });
  const beforeB3 = counts();
  const b3: Batch = { stream, seq: 2, next: 'route-b3', items: [vacancy('third-route-vacancy')], coverage: 'partial' };
  sample('fresh B3 from genuine B2 head', () => journal.pages.commitJobPage(claim, 'prefix-b', 3, opened.passId, 'route-b2', b3), false);
  const afterB3 = counts();
  for (const key of ['records', 'admissions', 'graph', 'jobs'] as const) assert.equal(Number(afterB3[key]), Number(beforeB3[key]) + 1);
  assert.equal(db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor, 'route-b3');
  const beforeAgain = captureJobPersistence(journal);
  sample('exact B3 retry', () => journal.pages.commitJobPage(claim, 'prefix-b', 3, opened.passId, 'route-b2', b3), true);
  assert.deepEqual(captureJobPersistence(journal), beforeAgain);
  if (process.env.HARNESS_SITE_EVIDENCE_DIR)
    fs.writeFileSync(path.join(process.env.HARNESS_SITE_EVIDENCE_DIR, 'healthy-active-routes.sql.json'), JSON.stringify(traces, null, 2));
});
