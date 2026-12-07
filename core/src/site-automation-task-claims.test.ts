import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, test } from 'node:test';
import { SiteAutomationWizard } from './sites/automation-wizard.js';
import { SiteHandoffCheckpoints } from './sites/automation-handoff.js';
import { SiteTaskClaims } from './sites/automation-task-claims.js';
import { SiteTaskError } from './sites/automation-task-plan.js';

const dirs: string[] = [],
  resources = new Set<{ close(): void }>();
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const authority = hash('trusted project scope');
const claimModule = new URL('./sites/automation-task-claims.ts', import.meta.url).href;
const tsxLoader = import.meta.resolve('tsx');
const input = () => ({
  url: 'https://control.example/',
  goal: 'Collect items',
  operations: [{ id: 'collect', title: 'Collect', access: 'read' as const }],
});
function close(resource: { close(): void }) {
  resource.close();
  resources.delete(resource);
}
afterEach(() => {
  for (const r of resources) r.close();
  resources.clear();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const code = (expected: SiteTaskError['code']) => (e: unknown) => e instanceof SiteTaskError && e.code === expected;
test('claims cannot initialize a missing or empty wizard profile ahead of its existing schema owner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-task-uninitialized-'));
  dirs.push(dir);
  const filename = path.join(dir, 'site-automations.sqlite');
  assert.throws(() => new SiteTaskClaims(dir, { assertProject() {} }), code('CORRUPT'));
  assert.equal(fs.existsSync(filename), false);
  const empty = new DatabaseSync(filename);
  empty.close();
  assert.throws(() => new SiteTaskClaims(dir, { assertProject() {} }), code('CORRUPT'));
  const wizard = new SiteAutomationWizard(dir, { assertProject() {} });
  resources.add(wizard);
  const claims = new SiteTaskClaims(dir, { assertProject() {} });
  resources.add(claims);
});
async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-task-'));
  dirs.push(dir);
  const allowed = new Set(['project-a', 'project-b']);
  const guard = (project: string) => {
    if (!allowed.has(project)) throw new Error('revoked');
  };
  const wizard = new SiteAutomationWizard(dir, { assertProject: guard });
  resources.add(wizard);
  const brief = await wizard.saveSiteAutomation('project-a', input(), 0);
  const claims = new SiteTaskClaims(dir, { assertProject: guard });
  resources.add(claims);
  return { dir, allowed, guard, wizard, brief, claims };
}

test('captured owner reserve authority guards insert, commit and publication without releasing a committed claim', async () => {
  for (const boundary of [1, 2, 3, 4]) {
    const f = await fixture();
    let checks = 0;
    assert.throws(
      () =>
        f.claims.reserve('project-a', f.brief.id, 1, authority, () => {
          if (++checks === boundary) throw Error('replaced owner request');
        }),
      code('ACCESS'),
    );
    const history = f.claims.history('project-a', f.brief.id);
    assert.equal(history.length, boundary === 4 ? 1 : 0);
    if (boundary === 4) {
      const restored = f.claims.reserve('project-a', f.brief.id, 1, authority);
      assert.equal(restored.dispatch, false);
      assert.deepEqual(restored.claim, history[0].claim);
    }
  }
});

test('captured owner reserve authority accepts only synchronous undefined and consumes rejected asynchronous guards', async () => {
  for (const result of [() => false, () => Promise.reject(Error('not a synchronous authority'))]) {
    const f = await fixture();
    assert.throws(() => f.claims.reserve('project-a', f.brief.id, 1, authority, () => result() as never), code('ACCESS'));
    assert.equal(f.claims.history('project-a', f.brief.id).length, 0);
  }
});
test('durable assignment precedes dispatch and lost acknowledgement/reopen cannot issue a second run', async () => {
  const f = await fixture();
  const first = f.claims.reserve('project-a', f.brief.id, 1, authority);
  assert.equal(first.dispatch, true);
  const ref = { automationId: f.brief.id, briefRevision: 1, requestKey: first.claim.identity.requestKey };
  assert.deepEqual(f.claims.read('project-a', ref), first.claim);
  assert.deepEqual(f.claims.reserve('project-a', f.brief.id, 1, authority), { claim: first.claim, dispatch: false });
  assert.deepEqual(await f.wizard.listSiteAutomations('project-a'), [f.brief]);
  close(f.claims);
  const reopened = new SiteTaskClaims(f.dir, { assertProject: f.guard });
  resources.add(reopened);
  assert.deepEqual(reopened.read('project-a', ref), first.claim);
  assert.equal(reopened.reserve('project-a', f.brief.id, 1, authority).dispatch, false);
  reopened.assertAssigned('project-a', first.claim.assignedRunId, first.claim.identity, authority);
});
test('two actual Node processes contend on the same SQLite claim and only one receives dispatch', async () => {
  const f = await fixture();
  const script = `import {SiteTaskClaims} from ${JSON.stringify(claimModule)};const s=new SiteTaskClaims(process.argv[1],{assertProject(){}});try{const r=s.reserve('project-a',process.argv[2],1,process.argv[3]);process.stdout.write(JSON.stringify(r));}finally{s.close()}`;
  const run = () =>
    new Promise<{ dispatch: boolean; claim: { assignedRunId: string } }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', tsxLoader, '--input-type=module', '-e', script, f.dir, f.brief.id, authority]);
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (v) => (stdout += String(v)));
      child.stderr.on('data', (v) => (stderr += String(v)));
      child.on('error', reject);
      child.on('close', (status) => {
        if (status !== 0) reject(new Error(`child ${status}: ${stderr}`));
        else resolve(JSON.parse(stdout));
      });
    });
  const results = await Promise.all([run(), run()]);
  assert.equal(results.filter((r) => r.dispatch).length, 1);
  assert.equal(results[0].claim.assignedRunId, results[1].claim.assignedRunId);
});
test('editing a brief never retargets the original run or releases its unresolved hold', async () => {
  const f = await fixture(),
    first = f.claims.reserve('project-a', f.brief.id, 1, authority).claim;
  const ref = { automationId: f.brief.id, briefRevision: 1, requestKey: first.identity.requestKey };
  await f.wizard.saveSiteAutomation('project-a', { ...input(), id: f.brief.id, goal: 'A new request' }, 1);
  assert.deepEqual(f.claims.read('project-a', ref), first);
  assert.throws(() => f.claims.assertAssigned('project-a', first.assignedRunId, first.identity, authority), code('STALE'));
  assert.deepEqual(f.claims.reserve('project-a', f.brief.id, 1, authority), { claim: first, dispatch: false });
  assert.throws(() => f.claims.reserve('project-a', f.brief.id, 2, authority), code('HELD'));
  assert.equal(f.claims.read('project-a', ref)?.assignedRunId, first.assignedRunId);
});
test('foreign project, wrong revision/request/run and authority changes cannot borrow a retained claim', async () => {
  const f = await fixture(),
    claim = f.claims.reserve('project-a', f.brief.id, 1, authority).claim;
  const ref = { automationId: f.brief.id, briefRevision: 1, requestKey: claim.identity.requestKey };
  assert.equal(f.claims.read('project-b', ref), null);
  assert.throws(() => f.claims.reserve('project-b', f.brief.id, 1, authority), code('STALE'));
  assert.throws(() => f.claims.read('project-a', { ...ref, requestKey: 'other' }), code('STALE'));
  for (const changed of [{ briefRevision: 2 }, { requestKey: 'other' }, { kind: 'job-source' }, { requestHash: hash('other') }])
    assert.throws(() =>
      f.claims.assertAssigned('project-a', claim.assignedRunId, { ...claim.identity, ...changed } as typeof claim.identity, authority),
    );
  assert.throws(() => f.claims.assertAssigned('project-a', 'another-run', claim.identity, authority), code('STALE'));
  assert.throws(() => f.claims.assertAssigned('project-a', claim.assignedRunId, claim.identity, hash('new scope')), code('ACCESS'));
  f.allowed.delete('project-a');
  assert.throws(() => f.claims.read('project-a', ref), code('ACCESS'));
  assert.throws(() => f.claims.reserve('project-a', f.brief.id, 1, authority), code('ACCESS'));
  assert.throws(() => f.claims.assertAssigned('project-a', claim.assignedRunId, claim.identity, authority), code('ACCESS'));
});
test('revocation before commit rolls back; revocation before publication keeps the assignment held', async () => {
  const f = await fixture();
  let calls = 0;
  const guarded = new SiteTaskClaims(f.dir, {
    assertProject() {
      if (++calls === 3) throw new Error('revoked');
    },
  });
  resources.add(guarded);
  assert.throws(() => guarded.reserve('project-a', f.brief.id, 1, authority), code('ACCESS'));
  const first = f.claims.reserve('project-a', f.brief.id, 1, authority);
  assert.equal(first.dispatch, true);
  const next = await f.wizard.saveSiteAutomation('project-a', input(), 0);
  calls = 0;
  const after = new SiteTaskClaims(f.dir, {
    assertProject() {
      if (++calls === 4) throw new Error('revoked');
    },
  });
  resources.add(after);
  assert.throws(() => after.reserve('project-a', next.id, 1, authority), code('ACCESS'));
  const recovered = f.claims.reserve('project-a', next.id, 1, authority);
  assert.equal(recovered.dispatch, false);
});
test('rejected async and predicate guards deny without unhandled rejections on strict Node', async () => {
  const f = await fixture();
  const script = `import {SiteTaskClaims} from ${JSON.stringify(claimModule)};for(const guard of [()=>false,async()=>{throw new Error('private raw path')}]){const s=new SiteTaskClaims(process.argv[1],{assertProject:guard});try{s.reserve('project-a',process.argv[2],1,process.argv[3]);process.exitCode=2}catch(e){if(e.code!=='ACCESS'||e.message!=='ACCESS')process.exitCode=3}finally{s.close()}}await new Promise(r=>setImmediate(r));`;
  const child = spawnSync(
    process.execPath,
    ['--unhandled-rejections=strict', '--import', tsxLoader, '--input-type=module', '-e', script, f.dir, f.brief.id, authority],
    { encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.ok(!child.stderr.includes('private raw path'));
  assert.equal(f.claims.reserve('project-a', f.brief.id, 1, authority).dispatch, true);
});
test('migration on a copied populated profile preserves original bytes and historical tables', async () => {
  const source = await fixture();
  close(source.claims);
  // Build a real delivered handoff table, alongside two immutable brief versions.
  const checkpoints = new SiteHandoffCheckpoints(source.dir, source.guard);
  resources.add(checkpoints);
  await source.wizard.saveSiteAutomation('project-a', { ...input(), id: source.brief.id, goal: 'Version two' }, 1);
  const scriptSource = JSON.stringify({
    version: 1,
    operation: 'collect',
    access: 'read',
    capability: 'site.read',
    routes: [{ id: 'items', origin: 'https://control.example', path: '/items', method: 'GET', effect: 'read' }],
    steps: [
      { kind: 'request', route: 'items', next: 1 },
      { kind: 'branch', check: 'needs-login', yes: 2, no: 3 },
      { kind: 'halt', reason: 'login' },
      { kind: 'assert', check: 'ready', next: 4 },
      { kind: 'done' },
    ],
  });
  const checkpoint = checkpoints.commitHalt('project-a', source.brief.id, 0, {
    briefRevision: 2,
    sourceId: 'control',
    sourceRevision: '1.0.0',
    connectionId: 'connection-a',
    connectionRevision: 'revision-a',
    connectionEpoch: 1,
    packageDigest: hash('package'),
    origin: 'https://control.example',
    providerId: 'synthetic-provider',
    accountRef: 'synthetic-account-a',
    authBindingGeneration: 1,
    scriptSource,
    scriptDigest: hash(scriptSource),
    step: 2,
    issuedOperationKey: 'retained-issued-key',
    link: { runId: 'previous-run', cycle: 1, stageId: 'collect', executionId: 'previous-execution', attempt: 1 },
    scheduleId: null,
    policyHash: hash('policy'),
  });
  close(checkpoints);
  close(source.wizard);
  const filename = path.join(source.dir, 'site-automations.sqlite');
  // Remove only this test's earlier empty claim schema to represent the delivered pre-task profile.
  const before = new DatabaseSync(filename);
  before.exec(
    'DROP TABLE site_task_claims; DROP TABLE site_task_schema; DROP TABLE site_repair_cycles; DROP TABLE site_repair_events; DROP TABLE site_repair_incidents;',
  );
  before.close();
  const bytes = hash(fs.readFileSync(filename)),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-task-copy-'));
  dirs.push(dir);
  fs.copyFileSync(filename, path.join(dir, 'site-automations.sqlite'));
  const snapshot = (directory: string) => {
    const db = new DatabaseSync(path.join(directory, 'site-automations.sqlite'), { readOnly: true });
    try {
      return {
        version: db.prepare('PRAGMA user_version').get(),
        briefs: db.prepare('SELECT * FROM site_briefs ORDER BY project,id,revision').all(),
        handoffs: db.prepare('SELECT * FROM site_handoff_checkpoints ORDER BY project,automation,revision').all(),
      };
    } finally {
      db.close();
    }
  };
  const history = snapshot(source.dir),
    migrated = new SiteTaskClaims(dir, { assertProject: source.guard });
  resources.add(migrated);
  assert.equal(history.briefs.length, 2);
  assert.equal(history.handoffs.length, 1);
  migrated.reserve('project-a', source.brief.id, 2, authority);
  assert.deepEqual(snapshot(dir), history);
  const reopened = new SiteHandoffCheckpoints(dir, source.guard);
  resources.add(reopened);
  assert.deepEqual(reopened.current('project-a', checkpoint.ref), checkpoint);
  assert.equal(hash(fs.readFileSync(filename)), bytes);
});
test('corrupt persisted input/identity and unknown task schema fail closed without a fresh assignment', async () => {
  const f = await fixture(),
    first = f.claims.reserve('project-a', f.brief.id, 1, authority).claim;
  const db = new DatabaseSync(path.join(f.dir, 'site-automations.sqlite'));
  resources.add(db);
  const altered = { ...first, input: { ...first.input, goal: 'Substituted' } };
  db.prepare('UPDATE site_task_claims SET payload=?').run(JSON.stringify(altered));
  assert.throws(
    () => f.claims.read('project-a', { automationId: f.brief.id, briefRevision: 1, requestKey: first.identity.requestKey }),
    code('CORRUPT'),
  );
  assert.throws(() => f.claims.reserve('project-a', f.brief.id, 1, authority), code('CORRUPT'));
  db.exec('UPDATE site_task_schema SET version=999');
  assert.throws(() => new SiteTaskClaims(f.dir, { assertProject: f.guard }), code('CORRUPT'));
});

test('copied task schemas missing real identity constraints, types or required values are rejected', async () => {
  const f = await fixture();
  f.claims.reserve('project-a', f.brief.id, 1, authority);
  close(f.claims);
  close(f.wizard);
  const columns =
    'project TEXT NOT NULL,automation TEXT NOT NULL,brief_revision INTEGER NOT NULL,request_key TEXT NOT NULL,run_id TEXT NOT NULL,payload TEXT NOT NULL,terminal TEXT,purpose TEXT NOT NULL,incident_id TEXT,cycle INTEGER,base_hash TEXT';
  const constraints = ',PRIMARY KEY(project,request_key),UNIQUE(run_id)';
  const schemas = [
    columns, // Same names and marker, without any real constraints.
    columns + constraints.replace(',PRIMARY KEY(project,request_key)', ''),
    columns + constraints.replace(',UNIQUE(run_id)', ''),
    columns.replace('purpose TEXT NOT NULL', 'purpose TEXT') + constraints,
    columns.replace('run_id TEXT', 'run_id BLOB') + constraints,
    columns.replace('project TEXT NOT NULL', 'project TEXT') + constraints,
    columns + constraints.replace('PRIMARY KEY(project,request_key)', 'PRIMARY KEY(request_key,project)'),
  ];
  for (const schema of schemas) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-task-schema-'));
    dirs.push(dir);
    const filename = path.join(dir, 'site-automations.sqlite');
    fs.copyFileSync(path.join(f.dir, 'site-automations.sqlite'), filename);
    const db = new DatabaseSync(filename);
    try {
      db.exec(
        `ALTER TABLE site_task_claims RENAME TO prior_claims; DROP INDEX site_task_one_active; DROP INDEX site_task_one_create; DROP INDEX site_task_one_repair;
         CREATE TABLE site_task_claims(${schema}); INSERT INTO site_task_claims SELECT * FROM prior_claims;
         CREATE UNIQUE INDEX site_task_one_active ON site_task_claims(project,automation) WHERE terminal IS NULL;
         CREATE UNIQUE INDEX site_task_one_create ON site_task_claims(project,automation,brief_revision) WHERE purpose='create';
         CREATE UNIQUE INDEX site_task_one_repair ON site_task_claims(project,automation,incident_id,cycle) WHERE purpose='repair';`,
      );
    } finally {
      db.close();
    }
    assert.throws(() => new SiteTaskClaims(dir, { assertProject: f.guard }), code('CORRUPT'));
  }
});

test('a saved nonportable operation is readable and editable but is rejected before any task assignment', async () => {
  const f = await fixture();
  const saved = await f.wizard.saveSiteAutomation(
    'project-a',
    { ...input(), operations: [{ id: 'aux', title: 'Collect', access: 'read' }] },
    0,
  );
  assert.throws(() => f.claims.reserve('project-a', saved.id, saved.revision, authority), code('NON_PORTABLE_OPERATION'));
  assert.deepEqual(
    (await f.wizard.listSiteAutomations('project-a')).find((row) => row.id === saved.id),
    saved,
  );
  const db = new DatabaseSync(path.join(f.dir, 'site-automations.sqlite'));
  resources.add(db);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM site_task_claims WHERE project=? AND automation=?').get('project-a', saved.id)?.count,
    0,
  );
  const corrected = await f.wizard.saveSiteAutomation('project-a', { ...input(), id: saved.id }, saved.revision);
  const next = f.claims.reserve('project-a', corrected.id, corrected.revision, authority);
  assert.equal(next.dispatch, true);
  assert.equal(next.claim.input.operations[0].id, 'collect');
});
