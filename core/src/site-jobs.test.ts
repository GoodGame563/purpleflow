import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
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
        id: `import-${index}`,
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

afterEach(() => {
  for (const journal of journals.splice(0)) journal.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test('job batches, checkpoint, receipt, rule history, and queue projection commit and replay together', () => {
  const { journal, claim } = fixture();
  const pages = journal.pages;
  const opened = pages.openJobPass(claim, 'execution-a', pass());
  const batch: Batch = { stream, seq: 0, next: 'cursor-1', items: [vacancy()], coverage: 'partial' };
  const stored = pages.commitJobPage(claim, 'execution-a', 1, opened.passId, null, batch);
  assert.equal(stored.state, 'stored');
  assert.equal(pages.commitJobPage(claim, 'execution-a', 1, opened.passId, null, batch).state, 'replay');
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
      pages.commitPage(claim, 'execution-a', 1, stream, opened.passId, null, { records: [], nextCursor: 'generic-cursor', done: false }),
    /Job-bound pass/,
  );
  assert.equal((dbOf(journal).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor, 'cursor-1');
  assert.equal(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n), 1);
  assert.equal(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_decisions').get()?.n), 1);
  assert.equal(pages.readJobQueue(projectId).cards[0]?.title, 'Synthetic engineer');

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

  const nextPass = pages.openJobPass(claim, 'execution-b', pass(rulesV2, 'rules-2'));
  assert.equal(nextPass.cursor, 'cursor-1');
  pages.commitJobPage(claim, 'execution-b', 1, nextPass.passId, 'cursor-1', { stream, seq: 0, next: null, items: [], coverage: 'partial' });
  assert.equal(pages.readJobQueue(projectId).cards[0]?.status, 'reviewed');
  assert.equal(Number(dbOf(journal).prepare('SELECT count(DISTINCT rule_version) AS n FROM job_decisions').get()?.n), 2);
  assert.ok(Number(dbOf(journal).prepare('SELECT count(*) AS n FROM job_current_decisions').get()?.n) >= 2);

  const reopened = reopen(journal);
  assert.equal(reopened.pages.readJobQueue(projectId).cards[0]?.status, 'reviewed');
  assert.equal((dbOf(reopened).prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string }).cursor, 'cursor-1');
  assert.throws(() => reopened.pages.openJobPass(claim, 'stale-after-restore', pass()), /stale|generation/i);
});

test('registered project and source account stream bindings fence imports and queue reads', () => {
  const otherAccount: SiteScope = { ...scope, accountId: 'second-account' };
  const { journal, claim } = fixture(projectId, [scope, otherAccount]);
  const wrongProject = { ...pass(), projectId: 'C:/synthetic/other-project' };
  assert.throws(() => journal.pages.openJobPass(claim, 'wrong-project', wrongProject), /registered project/);
  assert.throws(
    () => journal.pages.openJobPass(claim, 'wrong-account', { ...pass(), scope: { ...scope, accountId: 'other-account' } }),
    /not registered/,
  );
  assert.throws(() => journal.pages.readJobQueue('C:/synthetic/other-project'), /not registered/);
  const opened = journal.pages.openJobPass(claim, 'execution-bound', pass());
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
  const secondPass = journal.pages.openJobPass(claim, 'second-account-run', pass(rulesV1, 'rules-1', otherAccount));
  journal.pages.commitJobPage(claim, 'second-account-run', 1, secondPass.passId, null, {
    stream: secondStream,
    seq: 0,
    next: null,
    items: [vacancy()],
    coverage: 'partial',
  });
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 2, 'same record IDs remain distinct across account streams');
});

test('constraint failure rolls back records, queue history, receipt, and cursor before exact retry', () => {
  const { journal, claim } = fixture();
  const opened = journal.pages.openJobPass(claim, 'execution-rollback', pass());
  const batch: Batch = { stream, seq: 0, next: 'cursor-rollback', items: [vacancy()], coverage: 'partial' };
  const db = dbOf(journal);
  db.exec(`CREATE TRIGGER reject_job_receipt BEFORE INSERT ON job_batch_receipts BEGIN SELECT RAISE(ABORT,'controlled abort'); END`);
  assert.throws(() => journal.pages.commitJobPage(claim, 'execution-rollback', 1, opened.passId, null, batch), /controlled abort/);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM records').get()?.n), 0);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n), 0);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM job_decisions').get()?.n), 0);
  assert.equal((db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream) as { cursor: string | null }).cursor, null);
  db.exec('DROP TRIGGER reject_job_receipt');
  assert.equal(journal.pages.commitJobPage(claim, 'execution-rollback', 1, opened.passId, null, batch).state, 'stored');
  assert.equal(journal.pages.readJobQueue(projectId).cards.length, 1);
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
      const opened=journal.pages.openJobPass(claim,'crash-execution',job);
      const batch={stream:JSON.stringify([project,source,account,streamId]),seq:0,next:'crash-cursor',items:[{kind:'vacancy',id:'crash-vacancy',revision:'r1',fields:{title:'Synthetic'}}],coverage:'partial'};
      if (${before}) { journal.db.function('signal_before_commit',()=>{fs.writeFileSync(${JSON.stringify(signalFile)},'entered'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000); return 1;}); journal.db.exec('CREATE TRIGGER signal_receipt BEFORE INSERT ON job_batch_receipts BEGIN SELECT signal_before_commit(); END'); }
      try { journal.pages.commitJobPage(claim,'crash-execution',1,opened.passId,null,batch); }
      catch (error) { if (!${before}) throw error; process.exit(74); }
      process.exit(73);`;
    return { source, args: ['--import', 'tsx', '--input-type=module', '-e', source] };
  };
  const beforeSignal = path.join(dirBefore, 'transaction-open.signal');
  const beforeSource = runChild(dirBefore, true, beforeSignal);
  const before = spawn(process.execPath, beforeSource.args, { stdio: 'ignore' });
  const beforeExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    before.once('exit', (code, signal) => resolve({ code, signal })),
  );
  for (let attempt = 0; attempt < 500 && !fs.existsSync(beforeSignal); attempt++)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  assert.ok(fs.existsSync(beforeSignal), 'child reached the in-transaction trigger');
  before.kill('SIGKILL');
  const terminated = await beforeExit;
  assert.ok(terminated.signal || terminated.code !== 73, 'child terminated before commit');
  const beforeJournal = new SqliteBackgroundJournal(dirBefore);
  journals.push(beforeJournal);
  assert.equal(Number(dbOf(beforeJournal).prepare('SELECT count(*) AS n FROM records').get()?.n), 0);
  assert.equal(Number(dbOf(beforeJournal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n), 0);
  beforeJournal.close();

  const afterSource = runChild(dirAfter, false, 'unused.signal');
  const after = spawnSync(process.execPath, afterSource.args, { encoding: 'utf8', timeout: 20_000 });
  assert.equal(after.status, 73, after.stderr);
  const afterJournal = new SqliteBackgroundJournal(dirAfter);
  journals.push(afterJournal);
  assert.equal(Number(dbOf(afterJournal).prepare('SELECT count(*) AS n FROM records').get()?.n), 1);
  assert.equal(Number(dbOf(afterJournal).prepare('SELECT count(*) AS n FROM graph_page_receipts').get()?.n), 1);
  assert.equal(Number(dbOf(afterJournal).prepare('SELECT count(*) AS n FROM job_batch_receipts').get()?.n), 1);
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
      'job_rules',
      'job_manual',
      'job_decisions',
      'job_current_decisions',
      'job_event_heads',
      'job_passes',
      'job_batch_receipts',
    ])
      raw.exec(`DROP TABLE ${table}`);
    raw.exec('PRAGMA user_version=4');
  } finally {
    raw.close();
  }
  const migrated = new SqliteBackgroundJournal(dir);
  journals.push(migrated);
  assert.equal(Number(dbOf(migrated).prepare('PRAGMA user_version').get()?.user_version), 5);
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
