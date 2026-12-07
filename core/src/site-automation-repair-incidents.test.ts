import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, test } from 'node:test';
import type { SiteDriftObservation, SiteDriftPorts, SiteDriftRef } from './model/site-automation-repair.js';
import type { SiteTaskClaim, SiteTaskTerminalPorts } from './model/site-automation-tasks.js';
import { SiteAutomationWizard } from './sites/automation-wizard.js';
import { SiteTaskClaims } from './sites/automation-task-claims.js';
import { SiteRepairIncidents } from './sites/automation-repair-incidents.js';
import { SiteTaskError, hashSiteTaskValue } from './sites/automation-task-plan.js';
const dirs: string[] = [],
  resources = new Set<{ close(): void }>();
const auth = 'a'.repeat(64),
  base = { revision: '1.0.0', digest: 'b'.repeat(64), manifestHash: 'c'.repeat(64), runtimeHash: 'd'.repeat(64), gitSha: 'e'.repeat(40) };
const input = () => ({
  url: 'https://example.org/',
  goal: 'Collect synthetic items',
  operations: [
    { id: 'collect', title: 'Collect', access: 'read' as const },
    { id: 'publish', title: 'Publish', access: 'write' as const },
  ],
});
const code = (expected: SiteTaskError['code']) => (error: unknown) => error instanceof SiteTaskError && error.code === expected;
const taskRef = (claim: SiteTaskClaim) => ({
  automationId: claim.input.automationId,
  briefRevision: claim.input.briefRevision,
  requestKey: claim.identity.requestKey,
});
const terminal: SiteTaskTerminalPorts = {
  async inspectTerminal(claim) {
    return {
      state: 'terminal',
      assignedRunId: claim.assignedRunId,
      inputHash: claim.inputHash,
      identity: claim.identity,
      runRecordHash: 'f'.repeat(64),
      outcome: { kind: 'ended-without-package', reason: 'failed' },
    };
  },
  assertTerminalCurrent() {},
};
afterEach(() => {
  for (const r of resources) r.close();
  resources.clear();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-incident-'));
  dirs.push(dir);
  const allowed = new Set(['project-a', 'project-b']),
    guard = (project: string) => {
      if (!allowed.has(project)) throw Error('revoked');
    };
  const wizard = new SiteAutomationWizard(dir, { assertProject: guard });
  resources.add(wizard);
  const brief = await wizard.saveSiteAutomation('project-a', input(), 0);
  const state = { base: { ...base }, authority: auth };
  const ref: SiteDriftRef = {
    automationId: brief.id,
    link: { runId: 'source-run', cycle: 0, stageId: 'collect', executionId: 'source-execution', attempt: 0 },
  };
  const observation = (requested: SiteDriftRef): SiteDriftObservation => ({
    state: 'drift',
    projectId: 'project-a',
    automationId: brief.id,
    link: { ...requested.link },
    briefRevision: 1,
    connectionId: 'connection-a',
    operationId: requested.link.stageId,
    base: { ...state.base },
    evidenceRef: `error:${requested.link.executionId}`,
    authorityHash: state.authority,
  });
  const drift: SiteDriftPorts = {
    async inspectDrift(_project, requested) {
      return observation(requested);
    },
    assertDriftCurrent(value) {
      assert.deepEqual(value.base, state.base);
      if (value.authorityHash !== state.authority) throw Error('stale authority');
    },
  };
  const incidents = new SiteRepairIncidents(dir, { assertProject: guard, drift });
  resources.add(incidents);
  const claims = new SiteTaskClaims(dir, { assertProject: guard, terminal, repair: drift });
  resources.add(claims);
  const db = new DatabaseSync(path.join(dir, 'site-automations.sqlite'));
  resources.add(db);
  return { dir, allowed, guard, wizard, brief, state, ref, observation, drift, incidents, claims, db };
}
async function observe(f: Awaited<ReturnType<typeof fixture>>) {
  const value = await f.incidents.observeDrift('project-a', f.ref);
  assert.equal(value.state, 'drift');
  if (value.state !== 'drift') throw Error('not drift');
  return value.incident;
}

test('assigned observation reads the issued A after later B and reopen without changing retained rows', async () => {
  const f = await fixture(),
    incident = await observe(f);
  const absent = { incidentId: incident.id, cycle: 1, requestKey: 'not-assigned' };
  assert.equal(f.incidents.readAssignedObservation('project-a', absent), null);
  const assigned = await f.incidents.reserveRepair('project-a', incident.id, 1);
  assert.equal(assigned.state, 'assigned');
  if (assigned.state !== 'assigned') return;
  const key = { ...absent, requestKey: assigned.claim.identity.requestKey };
  const original = f.incidents.readAssignedObservation('project-a', key);
  assert.ok(original);
  assert.deepEqual(original.observation, f.observation(f.ref));
  assert.equal(original.eventKey, hashSiteTaskValue(original.observation));
  await f.incidents.observeDrift('project-a', { ...f.ref, link: { ...f.ref.link, executionId: 'later-b' } });
  assert.equal(f.incidents.read('project-a', incident.id).observations.at(-1)?.link.executionId, 'later-b');
  const snapshot = () => ({
    cycle: f.db.prepare('SELECT * FROM site_repair_cycles').all(),
    claims: f.db.prepare('SELECT * FROM site_task_claims').all(),
    events: f.db.prepare('SELECT * FROM site_repair_events ORDER BY rowid').all(),
  });
  const before = snapshot();
  assert.deepEqual(f.incidents.readAssignedObservation('project-a', key), original);
  const reopened = new SiteRepairIncidents(f.dir, { assertProject: f.guard });
  resources.add(reopened);
  assert.deepEqual(reopened.readAssignedObservation('project-a', key), original);
  assert.deepEqual(snapshot(), before);
  assert.ok(Object.isFrozen(original));
  assert.ok(Object.isFrozen(original.observation));
  assert.ok(Object.isFrozen(original.observation.link));
  assert.ok(Object.isFrozen(original.observation.base));
});

test('assigned observation refuses foreign project/request/event and validates the exact cycle and current access', async () => {
  const f = await fixture(),
    incident = await observe(f);
  const assigned = await f.incidents.reserveRepair('project-a', incident.id, 1);
  assert.equal(assigned.state, 'assigned');
  if (assigned.state !== 'assigned') return;
  const key = { incidentId: incident.id, cycle: 1, requestKey: assigned.claim.identity.requestKey };
  const original = f.incidents.readAssignedObservation('project-a', key);
  assert.ok(original);
  assert.throws(() => f.incidents.readAssignedObservation('project-b', key), code('STALE'));
  assert.throws(() => f.incidents.readAssignedObservation('project-a', { ...key, incidentId: 'foreign' }), code('STALE'));
  assert.throws(() => f.incidents.readAssignedObservation('project-a', { ...key, requestKey: 'foreign' }), code('STALE'));
  assert.equal(f.incidents.readAssignedObservation('project-a', { ...key, cycle: 2 }), null);
  assert.throws(() => f.incidents.readAssignedObservation('project-a', { ...key, cycle: 0 }), code('INVALID'));
  assert.throws(() => f.incidents.readAssignedObservation('project-a', { ...key, eventKey: original.eventKey } as never), code('INVALID'));
  const other = await f.wizard.saveSiteAutomation('project-a', input(), 0);
  const otherRef = { ...f.ref, automationId: other.id, link: { ...f.ref.link, executionId: 'foreign-event' } };
  const foreignObservation = { ...f.observation(otherRef), automationId: other.id };
  f.drift.inspectDrift = async () => foreignObservation;
  const observed = await f.incidents.observeDrift('project-a', otherRef);
  assert.equal(observed.state, 'drift');
  if (observed.state !== 'drift') return;
  f.db.prepare('UPDATE site_repair_cycles SET event_key=? WHERE incident_id=?').run(hashSiteTaskValue(foreignObservation), incident.id);
  assert.throws(() => f.incidents.readAssignedObservation('project-a', key), code('CORRUPT'));
  f.db.prepare('UPDATE site_repair_cycles SET event_key=? WHERE incident_id=?').run(original.eventKey, incident.id);
  assert.deepEqual(f.incidents.readAssignedObservation('project-a', key), original);
  f.allowed.delete('project-a');
  assert.throws(() => f.incidents.readAssignedObservation('project-a', key), code('ACCESS'));
});
test('parallel drift polls retain one incident and history while a changed installed base cannot replace it', async () => {
  const f = await fixture(),
    other = new SiteRepairIncidents(f.dir, { assertProject: f.guard, drift: f.drift });
  resources.add(other);
  const values = await Promise.all([f.incidents.observeDrift('project-a', f.ref), other.observeDrift('project-a', f.ref)]);
  assert.deepEqual(values[0], values[1]);
  const incident = await observe(f);
  assert.equal(incident.observations.length, 1);
  const next = await f.incidents.observeDrift('project-a', { ...f.ref, link: { ...f.ref.link, executionId: 'next-poll' } });
  assert.equal(next.state, 'drift');
  if (next.state !== 'drift') return;
  assert.equal(next.incident.id, incident.id);
  assert.equal(next.incident.observations.length, 2);
  f.state.base = { ...base, revision: '2.0.0', gitSha: '1'.repeat(40) };
  await assert.rejects(f.incidents.observeDrift('project-a', f.ref), code('STALE'));
  assert.equal(f.incidents.history('project-a', f.brief.id).length, 1);
  assert.deepEqual(f.incidents.read('project-a', incident.id).base, base);
});
test('same-handle atomic repair reservation has one winner and survives reopen/lost acknowledgement', async () => {
  const f = await fixture(),
    incident = await observe(f),
    other = new SiteRepairIncidents(f.dir, { assertProject: f.guard, drift: f.drift });
  resources.add(other);
  const replies = await Promise.all([
    f.incidents.reserveRepair('project-a', incident.id, 1),
    other.reserveRepair('project-a', incident.id, 1),
  ]);
  assert.ok(replies.every((value) => value.state === 'assigned'));
  if (replies[0].state !== 'assigned' || replies[1].state !== 'assigned') return;
  assert.equal(replies.filter((value) => value.state === 'assigned' && value.dispatch).length, 1);
  assert.equal(replies[0].claim.assignedRunId, replies[1].claim.assignedRunId);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM site_repair_cycles').get()?.n, 1);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM site_task_claims WHERE purpose='repair'").get()?.n, 1);
  const reopened = new SiteRepairIncidents(f.dir, { assertProject: f.guard });
  resources.add(reopened);
  const repeated = await reopened.reserveRepair('project-a', incident.id, 1);
  assert.equal(repeated.state, 'assigned');
  if (repeated.state !== 'assigned') return;
  assert.equal(repeated.dispatch, false);
  assert.deepEqual(repeated.claim, replies[0].claim);
  f.claims.assertAssigned('project-a', repeated.claim.assignedRunId, repeated.claim.identity, auth);
  const noVerifier = new SiteTaskClaims(f.dir, { assertProject: f.guard });
  resources.add(noVerifier);
  assert.throws(() => noVerifier.assertAssigned('project-a', repeated.claim.assignedRunId, repeated.claim.identity, auth), code('ACCESS'));
});
test('create and repair share active hold; coding-terminal repair does not release unresolved activation or retarget create lookup', async () => {
  const f = await fixture(),
    create = f.claims.reserve('project-a', f.brief.id, 1, auth).claim,
    incident = await observe(f);
  await assert.rejects(f.incidents.reserveRepair('project-a', incident.id, 1), code('HELD'));
  await f.claims.refreshTerminal('project-a', taskRef(create));
  const repair = await f.incidents.reserveRepair('project-a', incident.id, 1);
  assert.equal(repair.state, 'assigned');
  if (repair.state !== 'assigned') return;
  assert.equal(repair.claim.identity.purpose, 'repair');
  assert.deepEqual(f.claims.reserve('project-a', f.brief.id, 1, auth), { claim: create, dispatch: false });
  await f.wizard.saveSiteAutomation('project-a', { ...input(), id: f.brief.id, goal: 'A later editable draft' }, 1);
  f.claims.assertAssigned('project-a', repair.claim.assignedRunId, repair.claim.identity, auth);
  await f.claims.refreshTerminal('project-a', taskRef(repair.claim));
  assert.equal((await f.incidents.reserveRepair('project-a', incident.id, 1)).state, 'assigned');
  assert.throws(() => f.claims.reserve('project-a', f.brief.id, 2, auth), code('HELD'));
  const second = await f.incidents.observeDrift('project-a', {
    ...f.ref,
    link: { ...f.ref.link, stageId: 'publish', executionId: 'publish-execution' },
  });
  assert.equal(second.state, 'drift');
  if (second.state !== 'drift') return;
  await assert.rejects(f.incidents.reserveRepair('project-a', second.incident.id, 1), code('HELD'));
  assert.equal(f.incidents.read('project-a', incident.id).state, 'open');
  assert.equal((await f.wizard.listSiteAutomations('project-a'))[0].package, null);
});
test('a fault between claim and cycle INSERT rolls back both records and the next valid reservation can win', async () => {
  const f = await fixture(),
    incident = await observe(f);
  let checks = 0;
  f.drift.assertDriftCurrent = () => {
    if (++checks === 2) throw Error('fault after claim, before cycle');
  };
  await assert.rejects(f.incidents.reserveRepair('project-a', incident.id, 1), code('ACCESS'));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM site_task_claims').get()?.n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM site_repair_cycles').get()?.n, 0);
  assert.equal(f.incidents.read('project-a', incident.id).claim, null);
  f.drift.assertDriftCurrent = () => undefined;
  assert.equal((await f.incidents.reserveRepair('project-a', incident.id, 1)).state, 'assigned');
});
test('authority revocation across inspection denies issuance; delayed unknown discovers the committed cycle winner', async () => {
  const f = await fixture(),
    incident = await observe(f),
    fast = new SiteRepairIncidents(f.dir, {
      assertProject: f.guard,
      drift: {
        async inspectDrift(_project, ref) {
          return f.observation(ref);
        },
        assertDriftCurrent() {},
      },
    });
  resources.add(fast);
  let resolve!: (value: unknown) => void;
  f.drift.inspectDrift = () =>
    new Promise<SiteDriftObservation>((yes) => {
      resolve = (value) => yes(value as SiteDriftObservation);
    });
  const pending = f.incidents.reserveRepair('project-a', incident.id, 1),
    old = f.observation(f.ref);
  f.state.authority = '9'.repeat(64);
  resolve(old);
  await assert.rejects(pending, code('ACCESS'));
  assert.equal(f.incidents.read('project-a', incident.id).claim, null);
  const delayed = f.incidents.reserveRepair('project-a', incident.id, 1);
  const winner = await fast.reserveRepair('project-a', incident.id, 1);
  resolve({ state: 'unknown' });
  const discovered = await delayed;
  assert.equal(discovered.state, 'assigned');
  if (discovered.state !== 'assigned' || winner.state !== 'assigned') return;
  assert.equal(discovered.dispatch, false);
  assert.deepEqual(discovered.claim, winner.claim);
  f.allowed.clear();
  assert.throws(() => f.incidents.read('project-a', incident.id), code('ACCESS'));
});
test('unavailable/unproven/auth outcomes and foreign execution data cannot create a drift incident', async () => {
  const f = await fixture(),
    missing = new SiteRepairIncidents(f.dir, { assertProject: f.guard });
  resources.add(missing);
  assert.equal((await missing.observeDrift('project-a', f.ref)).state, 'unavailable');
  for (const value of [
    { state: 'unknown' },
    { state: 'not-drift' },
    { state: 'unavailable' },
    { state: 'login' },
    { ...f.observation(f.ref), projectId: 'project-b' },
    { ...f.observation(f.ref), link: { ...f.ref.link, executionId: 'foreign' } },
  ]) {
    f.drift.inspectDrift = async () => value as SiteDriftObservation;
    assert.notEqual((await f.incidents.observeDrift('project-a', f.ref)).state, 'drift');
  }
  assert.equal(f.incidents.history('project-a', f.brief.id).length, 0);
});
test('exit before/after repair COMMIT recovers zero or one assigned cycle without a second run', async () => {
  for (const killPhase of [1, 2]) {
    const f = await fixture(),
      incident = await observe(f),
      module = new URL('./sites/automation-repair-incidents.ts', import.meta.url).href;
    const script = `import{SiteRepairIncidents}from${JSON.stringify(module)};let current=0,after=0;const s=new SiteRepairIncidents(process.argv[1],{assertProject(){if(current>=3&&++after===${killPhase})process.exit(53)},drift:{async inspectDrift(){return JSON.parse(process.argv[3])},assertDriftCurrent(){current++}}});await s.reserveRepair('project-a',process.argv[2],1);process.exitCode=2;`;
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        '--input-type=module',
        '-e',
        script,
        f.dir,
        incident.id,
        JSON.stringify(f.observation(f.ref)),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(child.status, 53, child.stderr);
    assert.equal(child.stdout, '');
    const stored = f.incidents.read('project-a', incident.id);
    assert.equal(stored.claim === null, killPhase === 1);
    const repeated = await f.incidents.reserveRepair('project-a', incident.id, 1);
    assert.equal(repeated.state, 'assigned');
    if (repeated.state === 'assigned') assert.equal(repeated.dispatch, killPhase === 1);
  }
});
test('indexed purpose cannot be substituted without invalidating the retained create record', async () => {
  const f = await fixture(),
    claim = f.claims.reserve('project-a', f.brief.id, 1, auth).claim;
  f.db.prepare("UPDATE site_task_claims SET purpose='repair' WHERE request_key=?").run(claim.identity.requestKey);
  assert.throws(() => f.claims.read('project-a', taskRef(claim)), code('CORRUPT'));
});

test('malformed incident state cannot silently create a replacement incident', async () => {
  const f = await fixture(),
    incident = await observe(f);
  f.db.prepare('UPDATE site_repair_incidents SET state=? WHERE id=?').run('broken', incident.id);
  await assert.rejects(f.incidents.observeDrift('project-a', f.ref), code('CORRUPT'));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM site_repair_incidents').get()?.n, 1);
});

test('a mutable caller execution reference cannot retarget an observation across await', async () => {
  const f = await fixture();
  let answer!: () => void;
  f.drift.inspectDrift = (_project, requested) =>
    new Promise((resolve) => {
      answer = () => resolve(f.observation(requested));
    });
  const caller = { automationId: f.ref.automationId, link: { ...f.ref.link } },
    pending = f.incidents.observeDrift('project-a', caller);
  caller.automationId = 'foreign';
  caller.link.stageId = 'publish';
  caller.link.executionId = 'foreign-execution';
  answer();
  const result = await pending;
  assert.equal(result.state, 'drift');
  if (result.state !== 'drift') return;
  assert.equal(result.incident.automationId, f.brief.id);
  assert.equal(result.incident.operationId, 'collect');
  assert.deepEqual(result.incident.observations[0].link, f.ref.link);
});

test('strict Node observes invalid async project/current guards and rolls back without raw rejection', async () => {
  const f = await fixture(),
    module = new URL('./sites/automation-repair-incidents.ts', import.meta.url).href;
  const script = `import{SiteRepairIncidents}from${JSON.stringify(module)};for(const mode of ['project','current']){const denied=async()=>{throw Error('raw-private-path')};const s=new SiteRepairIncidents(process.argv[1],{assertProject:mode==='project'?denied:()=>{},drift:{async inspectDrift(){return JSON.parse(process.argv[3])},assertDriftCurrent:mode==='current'?denied:()=>{}}});try{await s.observeDrift('project-a',JSON.parse(process.argv[2]));process.exitCode=2}catch(e){if(e.code!=='ACCESS')process.exitCode=3}finally{s.close()}}await new Promise(r=>setImmediate(r));`;
  const child = spawnSync(
    process.execPath,
    [
      '--unhandled-rejections=strict',
      '--import',
      import.meta.resolve('tsx'),
      '--input-type=module',
      '-e',
      script,
      f.dir,
      JSON.stringify(f.ref),
      JSON.stringify(f.observation(f.ref)),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.ok(!child.stderr.includes('raw-private-path'));
  assert.equal(f.incidents.history('project-a', f.brief.id).length, 0);
});

test('a concurrent Node writer cannot split an incident read across event and cycle snapshots', async () => {
  const f = await fixture(),
    incident = await observe(f),
    module = new URL('./sites/automation-repair-incidents.ts', import.meta.url).href;
  const script = `import{SiteRepairIncidents}from${JSON.stringify(module)};const original=JSON.parse(process.argv[3]),ref=JSON.parse(process.argv[4]);const s=new SiteRepairIncidents(process.argv[1],{assertProject(){},drift:{async inspectDrift(_p,r){return{...original,link:r.link,evidenceRef:'retained:'+r.link.executionId}},assertDriftCurrent(){}}});try{for(let i=0;i<6;i++){await s.observeDrift('project-a',{...ref,link:{...ref.link,executionId:'poll-'+i}});await new Promise(r=>setImmediate(r));}await s.reserveRepair('project-a',process.argv[2],1);}finally{s.close()}`;
  const child = spawn(process.execPath, [
    '--import',
    import.meta.resolve('tsx'),
    '--input-type=module',
    '-e',
    script,
    f.dir,
    incident.id,
    JSON.stringify(f.observation(f.ref)),
    JSON.stringify(f.ref),
  ]);
  let done = false,
    stderr = '';
  child.stderr.on('data', (value) => (stderr += String(value)));
  const completion = new Promise<void>((resolve, reject) => {
    child.on('error', (error) => {
      done = true;
      reject(error);
    });
    child.on('close', (status) => {
      done = true;
      if (status === 0) resolve();
      else reject(Error(`child ${status}: ${stderr}`));
    });
  });
  void completion.catch(() => undefined);
  let reads = 0;
  while (!done) {
    f.incidents.read('project-a', incident.id);
    reads++;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await completion;
  assert.ok(reads > 0);
  const final = f.incidents.read('project-a', incident.id);
  assert.ok(final.claim);
  assert.ok(final.observations.length >= 7);
  assert.equal(f.incidents.history('project-a', f.brief.id).length, 1);
});

test('first repair uses current retained evidence while an issued cycle stays pinned after later polls', async () => {
  const f = await fixture(),
    visible = new Set([f.ref.link.executionId, 'beta', 'gamma']),
    calls: string[] = [];
  f.drift.inspectDrift = async (_project, requested) => {
    calls.push(requested.link.executionId);
    return visible.has(requested.link.executionId) ? f.observation(requested) : { state: 'unavailable' };
  };
  const current = f.drift.assertDriftCurrent;
  f.drift.assertDriftCurrent = (value) => {
    current(value);
    if (!visible.has(value.link.executionId)) throw Error('expired observation');
  };
  const incident = await observe(f);
  visible.delete(f.ref.link.executionId);
  const beta = { ...f.ref, link: { ...f.ref.link, executionId: 'beta' } };
  await f.incidents.observeDrift('project-a', beta);
  calls.length = 0;
  const assigned = await f.incidents.reserveRepair('project-a', incident.id, 1);
  assert.equal(assigned.state, 'assigned');
  if (assigned.state !== 'assigned') return;
  assert.deepEqual(calls, ['beta']);
  f.claims.assertAssigned('project-a', assigned.claim.assignedRunId, assigned.claim.identity, auth);
  await f.incidents.observeDrift('project-a', { ...f.ref, link: { ...f.ref.link, executionId: 'gamma' } });
  const repeat = await f.incidents.reserveRepair('project-a', incident.id, 1);
  assert.equal(repeat.state, 'assigned');
  if (repeat.state === 'assigned') {
    assert.equal(repeat.dispatch, false);
    assert.deepEqual(repeat.claim, assigned.claim);
  }
  f.claims.assertAssigned('project-a', assigned.claim.assignedRunId, assigned.claim.identity, auth);
});

test('a newer persisted observation across await invalidates the first-reservation snapshot before any claim', async () => {
  const f = await fixture(),
    incident = await observe(f),
    fast = new SiteRepairIncidents(f.dir, {
      assertProject: f.guard,
      drift: {
        async inspectDrift(_project, requested) {
          return f.observation(requested);
        },
        assertDriftCurrent() {},
      },
    });
  resources.add(fast);
  let answer!: (value: SiteDriftObservation) => void;
  f.drift.inspectDrift = () =>
    new Promise((resolve) => {
      answer = resolve;
    });
  const pending = f.incidents.reserveRepair('project-a', incident.id, 1);
  await fast.observeDrift('project-a', { ...f.ref, link: { ...f.ref.link, executionId: 'newer' } });
  answer(f.observation(f.ref));
  await assert.rejects(pending, code('STALE'));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM site_task_claims').get()?.n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM site_repair_cycles').get()?.n, 0);
  f.drift.inspectDrift = async (_project, requested) => f.observation(requested);
  assert.equal((await f.incidents.reserveRepair('project-a', incident.id, 1)).state, 'assigned');
});

test('partial-index SQL preserves the case and whitespace inside purpose/state literals', async () => {
  for (const [name, literal] of [
    ['site_task_one_create', 'create'],
    ['site_task_one_repair', 'repair'],
    ['site_repair_one_open', 'open'],
  ]) {
    for (const replacement of [literal.toUpperCase(), `${literal[0]} ${literal.slice(1)}`]) {
      const f = await fixture(),
        sql = f.db.prepare("SELECT sql FROM sqlite_master WHERE name=? AND type='index'").get(name)?.sql;
      assert.equal(typeof sql, 'string');
      f.db.exec(`DROP INDEX ${name}`);
      f.db.exec((sql as string).replace(`'${literal}'`, `'${replacement}'`));
      assert.throws(() => new SiteTaskClaims(f.dir, { assertProject: f.guard }), code('CORRUPT'));
    }
  }
  const f = await fixture(),
    sql = f.db.prepare("SELECT sql FROM sqlite_master WHERE name='site_task_one_create'").get()?.sql as string;
  f.db.exec('DROP INDEX site_task_one_create');
  f.db.exec(sql.replace('CREATE UNIQUE INDEX', 'create  unique\n index').replace('WHERE purpose=', 'where\n purpose = '));
  const valid = new SiteTaskClaims(f.dir, { assertProject: f.guard });
  resources.add(valid);
});

test('repair effect guard rereads an exact active claim after a verifier process durably ends it', async () => {
  const f = await fixture(),
    incident = await observe(f),
    assigned = await f.incidents.reserveRepair('project-a', incident.id, 1);
  assert.equal(assigned.state, 'assigned');
  if (assigned.state !== 'assigned') return;
  const claim = assigned.claim,
    module = new URL('./sites/automation-task-claims.ts', import.meta.url).href;
  const script = `import{SiteTaskClaims}from${JSON.stringify(module)};const s=new SiteTaskClaims(process.argv[1],{assertProject(){},terminal:{async inspectTerminal(c){return{state:'terminal',assignedRunId:c.assignedRunId,identity:c.identity,inputHash:c.inputHash,runRecordHash:'9'.repeat(64),outcome:{kind:'ended-without-package',reason:'cancelled'}}},assertTerminalCurrent(){}}});try{await s.refreshTerminal('project-a',JSON.parse(process.argv[2]));}finally{s.close()}`;
  const guard = new SiteTaskClaims(f.dir, {
    assertProject: f.guard,
    repair: {
      assertDriftCurrent(observation) {
        f.drift.assertDriftCurrent(observation);
        const child = spawnSync(
          process.execPath,
          ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', script, f.dir, JSON.stringify(taskRef(claim))],
          { encoding: 'utf8', timeout: 12000 },
        );
        assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      },
    },
  });
  resources.add(guard);
  assert.throws(() => guard.assertAssigned('project-a', claim.assignedRunId, claim.identity, auth), code('STALE'));
  assert.equal(guard.history('project-a', f.brief.id)[0].terminal?.outcome.kind, 'ended-without-package');
});

test('reconfirmed alpha becomes current without duplicating history and an issued cycle never adopts later observations', async () => {
  const f = await fixture(),
    beta = { ...f.ref, link: { ...f.ref.link, executionId: 'beta' } };
  const first = await observe(f);
  assert.equal(first.current?.revision, 1);
  await f.incidents.observeDrift('project-a', beta);
  const again = await observe(f);
  assert.equal(again.id, first.id);
  assert.equal(again.current?.revision, 3);
  assert.equal(again.current?.observation.link.executionId, f.ref.link.executionId);
  assert.deepEqual(
    again.observations.map((value) => value.link.executionId),
    [f.ref.link.executionId, 'beta'],
  );
  assert.deepEqual(await observe(f), again, 'reconfirming the current exact observation is idempotent');
  f.drift.inspectDrift = async (_project, ref) => (ref.link.executionId === 'beta' ? { state: 'unavailable' } : f.observation(ref));
  const assigned = await f.incidents.reserveRepair('project-a', first.id, 1);
  assert.equal(assigned.state, 'assigned');
  if (assigned.state !== 'assigned') return;
  const rows = () => ({
    cycle: f.db.prepare('SELECT * FROM site_repair_cycles').all(),
    claim: f.db.prepare('SELECT * FROM site_task_claims').all(),
  });
  const issued = rows();
  f.drift.inspectDrift = async (_project, ref) => f.observation(ref);
  await f.incidents.observeDrift('project-a', beta);
  assert.deepEqual(rows(), issued);
  assert.deepEqual(f.incidents.read('project-a', first.id).current, again.current);
  const reopened = new SiteRepairIncidents(f.dir, { assertProject: f.guard });
  resources.add(reopened);
  const repeat = await reopened.reserveRepair('project-a', first.id, 1);
  assert.equal(repeat.state, 'assigned');
  if (repeat.state === 'assigned') {
    assert.equal(repeat.dispatch, false);
    assert.deepEqual(repeat.claim, assigned.claim);
  }
  f.claims.assertAssigned('project-a', assigned.claim.assignedRunId, assigned.claim.identity, auth);
});

test('current observation A to B to A during inspect changes the CAS generation even when its final event key matches', async () => {
  const f = await fixture(),
    first = await observe(f),
    fast = new SiteRepairIncidents(f.dir, {
      assertProject: f.guard,
      drift: {
        inspectDrift: async (_project, ref) => f.observation(ref),
        assertDriftCurrent(value) {
          f.drift.assertDriftCurrent(value);
        },
      },
    });
  resources.add(fast);
  let answer!: (value: SiteDriftObservation) => void;
  f.drift.inspectDrift = () =>
    new Promise((resolve) => {
      answer = resolve;
    });
  const pending = f.incidents.reserveRepair('project-a', first.id, 1);
  await fast.observeDrift('project-a', { ...f.ref, link: { ...f.ref.link, executionId: 'beta' } });
  await fast.observeDrift('project-a', f.ref);
  assert.equal(fast.read('project-a', first.id).current?.revision, 3);
  answer(f.observation(f.ref));
  await assert.rejects(pending, code('STALE'));
  assert.equal(f.db.prepare('SELECT count(*) n FROM site_task_claims').get()?.n, 0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM site_repair_cycles').get()?.n, 0);
  f.drift.inspectDrift = async (_project, ref) => f.observation(ref);
  assert.equal((await f.incidents.reserveRepair('project-a', first.id, 1)).state, 'assigned');
});

test('failed confirmation rolls back current selection and history together while unknown observations do not replace it', async () => {
  const f = await fixture(),
    first = await observe(f),
    beta = { ...f.ref, link: { ...f.ref.link, executionId: 'beta' } };
  const guard = f.drift.assertDriftCurrent;
  let calls = 0;
  f.drift.assertDriftCurrent = (value) => {
    guard(value);
    if (++calls === 2) throw Error('expired before commit');
  };
  await assert.rejects(f.incidents.observeDrift('project-a', beta), code('ACCESS'));
  assert.deepEqual(f.incidents.read('project-a', first.id), first);
  f.drift.inspectDrift = async () => ({ state: 'unavailable' });
  assert.equal((await f.incidents.observeDrift('project-a', beta)).state, 'unavailable');
  assert.deepEqual(f.incidents.read('project-a', first.id), first);
});

test('current selector must reference its own validated event with a valid monotonic revision', async () => {
  for (const [key, revision] of [
    ['f'.repeat(64), 1],
    [null, 1],
    ['original', 0],
    ['original', -1],
    ['original', 2 ** 53],
  ] as const) {
    const f = await fixture(),
      first = await observe(f);
    const eventKey =
      key === 'original' ? f.db.prepare('SELECT current_event_key k FROM site_repair_incidents WHERE id=?').get(first.id)?.k : key;
    f.db
      .prepare('UPDATE site_repair_incidents SET current_event_key=?,observation_revision=? WHERE id=?')
      .run(eventKey!, revision, first.id);
    assert.throws(() => f.incidents.read('project-a', first.id), code('CORRUPT'));
    await assert.rejects(f.incidents.reserveRepair('project-a', first.id, 1), code('CORRUPT'));
    assert.equal(f.db.prepare('SELECT count(*) n FROM site_task_claims').get()?.n, 0);
  }
});
