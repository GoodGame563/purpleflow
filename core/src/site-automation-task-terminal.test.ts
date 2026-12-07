import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { afterEach, test } from 'node:test';
import type { SiteTaskClaim, SiteTaskTerminalPorts, SiteTerminalObservation } from './model/site-automation-tasks.js';
import { SiteAutomationWizard } from './sites/automation-wizard.js';
import { SiteTaskClaims } from './sites/automation-task-claims.js';
import { SiteTaskError, compileSiteTask } from './sites/automation-task-plan.js';
const dirs: string[] = [],
  resources = new Set<{ close(): void }>();
const auth = 'a'.repeat(64),
  recordHash = 'b'.repeat(64);
const input = () => ({
  url: 'https://example.org/',
  goal: 'Collect synthetic items',
  operations: [{ id: 'collect', title: 'Collect', access: 'read' as const }],
});
const ref = (claim: SiteTaskClaim) => ({
  automationId: claim.input.automationId,
  briefRevision: claim.input.briefRevision,
  requestKey: claim.identity.requestKey,
});
const ended = (claim: SiteTaskClaim): SiteTerminalObservation => ({
  state: 'terminal',
  assignedRunId: claim.assignedRunId,
  identity: claim.identity,
  inputHash: claim.inputHash,
  runRecordHash: recordHash,
  outcome: { kind: 'ended-without-package', reason: 'failed' },
});
const code = (expected: SiteTaskError['code']) => (error: unknown) => error instanceof SiteTaskError && error.code === expected;
afterEach(() => {
  for (const r of resources) r.close();
  resources.clear();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
async function fixture(host?: SiteTaskTerminalPorts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-terminal-'));
  dirs.push(dir);
  const allowed = new Set(['project-a']),
    guard = (project: string) => {
      if (!allowed.has(project)) throw Error('revoked');
    };
  const wizard = new SiteAutomationWizard(dir, { assertProject: guard });
  resources.add(wizard);
  const brief = await wizard.saveSiteAutomation('project-a', input(), 0);
  const claims = new SiteTaskClaims(dir, { assertProject: guard, terminal: host });
  resources.add(claims);
  const claim = claims.reserve('project-a', brief.id, 1, auth).claim;
  return { dir, allowed, guard, wizard, brief, claims, claim };
}
function verifiedHost(): SiteTaskTerminalPorts {
  return {
    async inspectTerminal(claim) {
      return ended(claim);
    },
    assertTerminalCurrent(claim, observation) {
      assert.deepEqual(observation, ended(claim));
      assert.ok(Object.isFrozen(observation) && Object.isFrozen(observation.outcome));
    },
  };
}
test('only a current terminal observation releases the hold; exact historical read/repeat survives newer briefs', async () => {
  let inspections = 0;
  const host = verifiedHost(),
    inspect = host.inspectTerminal;
  host.inspectTerminal = async (claim) => {
    inspections++;
    return inspect(claim);
  };
  const f = await fixture(host),
    db = new DatabaseSync(path.join(f.dir, 'site-automations.sqlite'));
  resources.add(db);
  const before = db.prepare('SELECT payload FROM site_task_claims').get()?.payload;
  const newer = await f.wizard.saveSiteAutomation('project-a', { ...input(), id: f.brief.id, goal: 'New input' }, 1);
  assert.throws(() => f.claims.reserve('project-a', newer.id, 2, auth), code('HELD'));
  const terminal = await f.claims.refreshTerminal('project-a', ref(f.claim));
  assert.equal(terminal.state, 'terminal');
  assert.deepEqual(f.claims.read('project-a', ref(f.claim)), f.claim);
  assert.equal(f.claims.reserve('project-a', newer.id, 1, auth).dispatch, false);
  assert.throws(() => f.claims.assertAssigned('project-a', f.claim.assignedRunId, f.claim.identity, auth), code('STALE'));
  const next = f.claims.reserve('project-a', newer.id, 2, auth);
  assert.equal(next.dispatch, true);
  assert.notEqual(next.claim.assignedRunId, f.claim.assignedRunId);
  assert.deepEqual(await f.claims.refreshTerminal('project-a', ref(f.claim)), terminal);
  assert.equal(inspections, 1);
  assert.equal(f.claims.history('project-a', newer.id).length, 2);
  assert.equal(db.prepare('SELECT payload FROM site_task_claims WHERE request_key=?').get(f.claim.identity.requestKey)?.payload, before);
  f.claims.assertAssigned('project-a', next.claim.assignedRunId, next.claim.identity, auth);
});
test('a verified package observation records evidence without registering it or creating another same-version task', async () => {
  const host = verifiedHost();
  host.inspectTerminal = async (claim) => ({
    ...ended(claim),
    outcome: {
      kind: 'verified-package',
      gitSha: 'c'.repeat(40),
      directory: compileSiteTask(claim.input).directory,
      bundleHash: 'd'.repeat(64),
      evidenceHash: 'e'.repeat(64),
    },
  });
  host.assertTerminalCurrent = (_claim, observation) => {
    assert.equal(observation.outcome.kind, 'verified-package');
  };
  const f = await fixture(host),
    result = await f.claims.refreshTerminal('project-a', ref(f.claim));
  assert.equal(result.state, 'terminal');
  assert.equal(f.claims.reserve('project-a', f.brief.id, 1, auth).dispatch, false);
  assert.equal((await f.wizard.listSiteAutomations('project-a'))[0].package, null);
});
test('absent verifier, running, unavailable, unknown and insufficient or foreign evidence retain the hold', async () => {
  const f = await fixture();
  assert.equal((await f.claims.refreshTerminal('project-a', ref(f.claim))).state, 'unavailable');
  const host = verifiedHost(),
    other = new SiteTaskClaims(f.dir, { assertProject: f.guard, terminal: host });
  resources.add(other);
  const invalid: unknown[] = [
    { state: 'running' },
    { state: 'unknown' },
    { state: 'unavailable' },
    null,
    { ...ended(f.claim), assignedRunId: 'other' },
    { ...ended(f.claim), inputHash: 'f'.repeat(64) },
    { ...ended(f.claim), identity: { ...f.claim.identity, projectId: 'project-b' } },
    {
      ...ended(f.claim),
      outcome: {
        kind: 'verified-package',
        gitSha: 'c'.repeat(40),
        directory: compileSiteTask(f.claim.input).directory,
        bundleHash: 'd'.repeat(64),
        evidenceHash: 'missing',
      },
    },
  ];
  for (const observation of invalid) {
    host.inspectTerminal = async () => observation as SiteTerminalObservation;
    const result = await other.refreshTerminal('project-a', ref(f.claim));
    assert.notEqual(result.state, 'terminal');
    assert.equal(other.history('project-a', f.brief.id)[0].terminal, null);
  }
});
test('two SQLite sessions race terminal CAS; exactly one observation becomes the stored historical result', async () => {
  let checks = 0;
  const host = verifiedHost();
  host.assertTerminalCurrent = () => {
    checks++;
  };
  const f = await fixture(host),
    other = new SiteTaskClaims(f.dir, { assertProject: f.guard, terminal: host });
  resources.add(other);
  const results = await Promise.all([
    f.claims.refreshTerminal('project-a', ref(f.claim)),
    other.refreshTerminal('project-a', ref(f.claim)),
  ]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(checks, 1);
  assert.equal(f.claims.history('project-a', f.brief.id).length, 1);
});
test('revocation and a stale host proof between inspection and CAS cannot release a claim', async () => {
  let resolve!: (value: SiteTerminalObservation) => void,
    checks = 0;
  const host = verifiedHost();
  host.inspectTerminal = () =>
    new Promise((r) => {
      resolve = r;
    });
  host.assertTerminalCurrent = () => {
    checks++;
  };
  const f = await fixture(host),
    pending = f.claims.refreshTerminal('project-a', ref(f.claim));
  f.allowed.clear();
  assert.throws(() => f.claims.history('project-a', f.brief.id), code('ACCESS'));
  assert.throws(() => f.claims.read('project-a', ref(f.claim)), code('ACCESS'));
  resolve(ended(f.claim));
  await assert.rejects(pending, code('ACCESS'));
  assert.equal(checks, 0);
  f.allowed.add('project-a');
  assert.equal(f.claims.history('project-a', f.brief.id)[0].terminal, null);
  host.inspectTerminal = async (claim) => ended(claim);
  host.assertTerminalCurrent = () => {
    throw Error('driver resumed / record changed');
  };
  await assert.rejects(f.claims.refreshTerminal('project-a', ref(f.claim)), code('ACCESS'));
  assert.equal(f.claims.history('project-a', f.brief.id)[0].terminal, null);
});
test('owned refs cannot be retargeted while awaiting a host observation', async () => {
  let resolve!: (value: SiteTerminalObservation) => void;
  const host = verifiedHost();
  host.inspectTerminal = () =>
    new Promise((r) => {
      resolve = r;
    });
  const f = await fixture(host),
    callerRef = ref(f.claim),
    pending = f.claims.refreshTerminal('project-a', callerRef);
  callerRef.automationId = 'foreign';
  callerRef.requestKey = 'other';
  callerRef.briefRevision = 99;
  resolve(ended(f.claim));
  assert.equal((await pending).state, 'terminal');
  assert.equal(f.claims.history('project-a', f.brief.id)[0].terminal?.assignedRunId, f.claim.assignedRunId);
});
test('strict Node rejects an async terminal guard without unhandled rejection or releasing the hold', async () => {
  const f = await fixture(),
    module = new URL('./sites/automation-task-claims.ts', import.meta.url).href;
  const script = `import {SiteTaskClaims} from ${JSON.stringify(module)};const s=new SiteTaskClaims(process.argv[1],{assertProject(){},terminal:{async inspectTerminal(){return JSON.parse(process.argv[3])},async assertTerminalCurrent(){throw Error('raw-private-path')}}});try{await s.refreshTerminal('project-a',JSON.parse(process.argv[2]));process.exitCode=2}catch(e){if(e.code!=='ACCESS')process.exitCode=3}finally{s.close()}await new Promise(r=>setImmediate(r));`;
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
      JSON.stringify(ref(f.claim)),
      JSON.stringify(ended(f.claim)),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.ok(!child.stderr.includes('raw-private-path'));
  assert.equal(f.claims.history('project-a', f.brief.id)[0].terminal, null);
});
test('killed process before terminal COMMIT retains hold; after COMMIT lost ACK reads the same terminal result', async () => {
  for (const killAt of [5, 6]) {
    const f = await fixture(),
      module = new URL('./sites/automation-task-claims.ts', import.meta.url).href;
    const script = `import {SiteTaskClaims} from ${JSON.stringify(module)};let calls=0;const s=new SiteTaskClaims(process.argv[1],{assertProject(){if(++calls===${killAt})process.exit(53)},terminal:{async inspectTerminal(){return JSON.parse(process.argv[3])},assertTerminalCurrent(){}}});await s.refreshTerminal('project-a',JSON.parse(process.argv[2]));process.exitCode=2;`;
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        '--input-type=module',
        '-e',
        script,
        f.dir,
        JSON.stringify(ref(f.claim)),
        JSON.stringify(ended(f.claim)),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(child.status, 53, child.stderr);
    assert.equal(child.stdout, '');
    assert.equal((await f.claims.refreshTerminal('project-a', ref(f.claim))).state, killAt === 5 ? 'unavailable' : 'terminal');
    assert.equal(f.claims.reserve('project-a', f.brief.id, 1, auth).dispatch, false);
  }
});
test('a weakened active-hold partial index cannot reopen as recognized v2 schema', async () => {
  const f = await fixture(),
    db = new DatabaseSync(path.join(f.dir, 'site-automations.sqlite'));
  resources.add(db);
  db.exec(
    'DROP INDEX site_task_one_active; CREATE UNIQUE INDEX site_task_one_active ON site_task_claims(project,automation) WHERE terminal IS NOT NULL;',
  );
  assert.throws(() => new SiteTaskClaims(f.dir, { assertProject: f.guard }), code('CORRUPT'));
});

test('malformed archived terminal data cannot be mistaken for permission to assign a newer brief', async () => {
  const f = await fixture(verifiedHost());
  await f.claims.refreshTerminal('project-a', ref(f.claim));
  const next = await f.wizard.saveSiteAutomation('project-a', { ...input(), id: f.brief.id, goal: 'A newer version' }, 1);
  const db = new DatabaseSync(path.join(f.dir, 'site-automations.sqlite'));
  resources.add(db);
  db.prepare('UPDATE site_task_claims SET terminal=? WHERE request_key=?').run('{}', f.claim.identity.requestKey);
  assert.throws(() => f.claims.reserve('project-a', next.id, 2, auth), code('CORRUPT'));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM site_task_claims WHERE brief_revision=2').get()?.count, 0);
});

test('delayed held, invalid or failed inspection publishes the exact stored winner only with current ACL', async () => {
  for (const mode of ['running', 'unavailable', 'unknown', 'invalid', 'rejected', 'revoked']) {
    let resolve!: (value: unknown) => void,
      reject!: (error: Error) => void,
      checks = 0;
    const host = verifiedHost();
    host.inspectTerminal = () =>
      new Promise<SiteTerminalObservation>((yes, no) => {
        resolve = (value) => yes(value as SiteTerminalObservation);
        reject = no;
      });
    host.assertTerminalCurrent = () => {
      checks++;
    };
    const f = await fixture(host),
      fast = new SiteTaskClaims(f.dir, { assertProject: f.guard, terminal: verifiedHost() });
    resources.add(fast);
    const pending = f.claims.refreshTerminal('project-a', ref(f.claim));
    const winner = await fast.refreshTerminal('project-a', ref(f.claim));
    const next = await f.wizard.saveSiteAutomation('project-a', { ...input(), id: f.brief.id, goal: 'A new assignment' }, 1);
    const active = fast.reserve('project-a', next.id, 2, auth);
    const history = fast.history('project-a', next.id);
    if (mode === 'revoked') f.allowed.clear();
    if (mode === 'rejected') reject(Error('private inspector error'));
    else resolve(mode === 'invalid' ? { state: 'terminal' } : { state: mode === 'revoked' ? 'running' : mode });
    if (mode === 'revoked') {
      await assert.rejects(pending, code('ACCESS'));
      f.allowed.add('project-a');
    } else assert.deepEqual(await pending, winner);
    assert.equal(checks, 0);
    assert.deepEqual(fast.history('project-a', next.id), history);
    fast.assertAssigned('project-a', active.claim.assignedRunId, active.claim.identity, auth);
  }
});
