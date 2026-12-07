import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Orchestrator } from './orchestrator.js';
import type { CoreSettings } from './types.js';
import { HarnessService } from './harness.js';
import { CoreBackgroundRuntime } from './background/runtime.js';
import { SqliteBackgroundJournal } from './background/store.js';
import { createLocalOwnerPort } from './windows-receipts.js';
import type { BackgroundClaim, BackgroundSnapshot } from './model/background.js';
import type { BackgroundGraphPort } from './background/graph-port.js';
import type { HarnessGraph, HarnessRun } from './model/harness.js';

// Scheduling controls use real SQLite/Git, an explicitly fake Graph and inert tool files.
// This file never executes Python, a model, a helper or any generated program.
async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-runtime-control-'));
  const data = path.join(root, 'data'),
    project = path.join(root, 'repo'),
    tools = path.join(root, 'tools');
  fs.mkdirSync(project);
  fs.mkdirSync(tools);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\nname=Background Fixture\nemail=fixture@example.invalid\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { env, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'script.py'), 'print("not run by synthetic Graph")\n');
  git('add', '.');
  git('commit', '-qm', 'script');
  const interpreter = path.join(tools, 'python.exe'),
    helper = path.join(tools, 'owner.exe');
  fs.writeFileSync(interpreter, 'SYNTHETIC interpreter, NEVER executed');
  fs.writeFileSync(helper, 'SYNTHETIC helper, NEVER executed');
  const binary = { exe: helper, sha256: createHash('sha256').update(fs.readFileSync(helper)).digest('hex') };
  const harness = new HarnessService(data, env);
  const workflow: HarnessGraph = {
    version: 2,
    name: 'Synthetic graph scheduling',
    stages: [
      {
        id: 'script',
        title: 'Python',
        role: 'checks',
        kind: 'program',
        command: interpreter,
        args: ['script.py'],
        isolation: 'trusted-host',
        timeoutMs: 10000,
      },
    ],
    edges: [],
  };
  await harness.saveWorkflow(project, workflow);
  const journal = new SqliteBackgroundJournal(data),
    profileId = randomUUID(),
    owner = createLocalOwnerPort(data, profileId, binary);
  let wall = 180000,
    calls = 0,
    unsafe = false;
  const runs = new Map<string, HarnessRun>();
  const graph: BackgroundGraphPort = {
    async beginClaim(claim: BackgroundClaim, snapshot: BackgroundSnapshot) {
      runtime.assertClaim(claim, snapshot);
      calls++;
      journal.bindings.markClaimIssued(claim);
      const at = new Date(wall).toISOString();
      const run: HarnessRun = {
        id: claim.runId,
        projectPath: snapshot.project,
        request: snapshot.request,
        workflow: snapshot.workflow,
        cycle: 1,
        status: 'running',
        createdAt: at,
        updatedAt: at,
        baseSha: snapshot.baseSha,
        background: { claim, snapshotDigest: snapshot.digest },
        attempts: [{ cycle: 1, stages: [{ stageId: 'script', executionId: randomUUID(), status: 'running', tools: [], artifacts: [] }] }],
      };
      runs.set(run.id, run);
      return structuredClone(run);
    },
    async inspectClaim(claim) {
      const run = runs.get(claim.runId) ?? null;
      return { run: run ? structuredClone(run) : null, safeToFinish: Boolean(run && run.status !== 'running' && !unsafe) };
    },
    async stopClaim(claim) {
      const run = runs.get(claim.runId);
      if (run) run.status = 'interrupted';
    },
    async recoverClaim() {
      return 'quarantined';
    },
  };
  const runtime = new CoreBackgroundRuntime({ dataDir: data, env, harness, graph, journal, owner, binary, clock: () => wall });
  await runtime.recover();
  t.after(async () => {
    try {
      await runtime.close();
    } catch {
      /* Synthetic unknown fixtures have no real processes; direct fixture cleanup only. */ journal.close();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const save = async (id = randomUUID()) => {
    const preview = await runtime.previewBackgroundSchedule(project, 'Synthetic scheduling control');
    return runtime.saveBackgroundSchedule(
      project,
      { id, revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' },
      null,
      preview,
      'allowExact',
    );
  };
  const settle = async (predicate: () => boolean) => {
    const end = Date.now() + 5000;
    while (!predicate()) {
      assert.ok(Date.now() < end, 'synthetic scheduling control must settle');
      await delay(10);
    }
  };
  return {
    root,
    env,
    profileId,
    binary,
    project,
    data,
    interpreter,
    helper,
    runtime,
    graph,
    journal,
    save,
    settle,
    runs,
    git,
    get calls() {
      return calls;
    },
    set wall(value: number) {
      wall = value;
    },
    set unsafe(value: boolean) {
      unsafe = value;
    },
  };
}

test('synthetic Graph manual/timer race joins once, missed intervals coalesce and one pending run follows without a global cap', async (t) => {
  const f = await fixture(t),
    first = await f.save();
  const id = first.state.schedule.id;
  const [manual, timer] = await Promise.all([
    f.runtime.runBackgroundSchedule(f.project, id, 1),
    f.runtime.dispatch(id, 1, 'timer', 180000),
  ]);
  assert.equal(timer?.runId, manual.runId);
  assert.equal(f.calls, 1);
  assert.equal(f.journal.bindings.states()[0].nextDue, 240000);
  assert.equal(f.runtime.nextDue(), 240000, 'a busy nonpending job still arms its next due once');
  f.wall = 420000;
  await f.runtime.tick(420000);
  await f.runtime.tick(420000);
  assert.equal(f.calls, 1);
  assert.equal(f.journal.bindings.states()[0].pending, true);
  assert.equal(f.runtime.nextDue(), null, 'a pending busy job cannot spin on its past due');
  f.runs.get(manual.runId)!.status = 'passed';
  await f.settle(() => f.calls === 2);
  const second = f.journal.bindings.states()[0].activeRunId!;
  assert.notEqual(second, manual.runId);
  assert.equal(f.journal.bindings.states()[0].nextDue, 480000);
  f.runs.get(second)!.status = 'passed';
  await f.settle(() => !f.journal.bindings.states()[0].activeRunId);
  await f.runtime.tick(300000);
  await f.runtime.tick(420000);
  assert.equal(f.calls, 2, 'clock rollback does not reissue the timer slot');
  const other = await f.save();
  const [a, b] = await Promise.all([
    f.runtime.runBackgroundSchedule(f.project, id, 1),
    f.runtime.runBackgroundSchedule(f.project, other.state.schedule.id, 1),
  ]);
  assert.notEqual(a.runId, b.runId);
  assert.equal(f.calls, 4, 'independent schedules run concurrently');
  await f.runtime.revokeBackgroundSchedule(f.project, other.state.schedule.id, 1);
  const revokedClaim = f.journal.bindings.activeClaims().find((claim) => claim.runId === b.runId)!;
  assert.throws(
    () => f.runtime.assertClaim(revokedClaim, f.journal.bindings.snapshot(other.state.schedule.id, 1)),
    /denied/,
    'final synchronous gate observes active revocation',
  );
  f.wall = 900000;
  await f.runtime.tick(900000);
  assert.equal(f.calls, 4);
  assert.equal(f.runtime.nextDue(), null, 'active revoked task also cannot spin on past due');

  const closing = f.runtime.close();
  assert.equal(f.runtime.close(), closing, 'concurrent close shares the same stop/join operation');
  await closing;
  assert.equal(f.runtime.nextDue(), null);
});

test('synthetic Graph preflight denial pauses without claim or due movement, exact new consent and resume are explicit', async (t) => {
  const f = await fixture(t),
    saved = await f.save(),
    id = saved.state.schedule.id;
  await f.runtime.revokeBackgroundSchedule(f.project, id, 1);
  await assert.rejects(f.runtime.runBackgroundSchedule(f.project, id, 1), /denied/);
  assert.equal(f.calls, 0);
  assert.deepEqual(f.journal.bindings.activeClaims(), []);
  const view = (await f.runtime.listBackgroundSchedules(f.project))[0];
  assert.equal(view.state.paused, true);
  assert.equal(view.state.nextDue, 0);
  assert.match(view.state.reason!, /denied/);
  assert.equal(view.participation.at(-1)?.blocker.link, null);
  await f.runtime.tick(600000);
  assert.equal(f.calls, 0);
  assert.equal(f.runtime.nextDue(), null);
  await assert.rejects(f.runtime.resumeBackgroundSchedule(f.project, id, 1), /denied/);
  const preview = await f.runtime.previewBackgroundSchedule(f.project, 'Synthetic scheduling control');
  const updated = await f.runtime.saveBackgroundSchedule(f.project, { ...saved.state.schedule, revision: 2 }, 1, preview, 'allowExact');
  assert.equal(updated.state.paused, true);
  await f.runtime.resumeBackgroundSchedule(f.project, id, 2);
  const run = await f.runtime.runBackgroundSchedule(f.project, id, 2);
  assert.equal(f.calls, 1);
  f.runs.get(run.runId)!.status = 'passed';
  await f.settle(() => !f.journal.bindings.states()[0].activeRunId);
});

test('synthetic Graph interpreter/helper drift fails before claim; unknown outcome stays active and cannot resume or claim verified shutdown', async (t) => {
  const f = await fixture(t),
    saved = await f.save(),
    id = saved.state.schedule.id;
  fs.appendFileSync(f.interpreter, ' changed');
  await assert.rejects(f.runtime.runBackgroundSchedule(f.project, id, 1), /changed/);
  assert.equal(f.calls, 0);
  assert.equal(f.journal.bindings.states()[0].nextDue, 0);
  fs.writeFileSync(f.interpreter, 'SYNTHETIC interpreter, NEVER executed');
  await f.runtime.resumeBackgroundSchedule(f.project, id, 1);
  fs.appendFileSync(f.helper, ' changed');
  await assert.rejects(f.runtime.runBackgroundSchedule(f.project, id, 1), /OWNER_UNAVAILABLE/);
  assert.equal(f.calls, 0);
  fs.writeFileSync(f.helper, 'SYNTHETIC helper, NEVER executed');
  await f.runtime.resumeBackgroundSchedule(f.project, id, 1);
  const run = await f.runtime.runBackgroundSchedule(f.project, id, 1);
  f.unsafe = true;
  f.runs.get(run.runId)!.status = 'interrupted';
  await f.settle(() =>
    JSON.parse(fs.readFileSync(path.join(f.data, 'background-grants', id + '.problem.json'), 'utf8')).message?.includes(
      'Unknown local command outcome',
    ),
  );
  assert.equal(f.journal.bindings.states()[0].activeRunId, run.runId);
  await assert.rejects(f.runtime.resumeBackgroundSchedule(f.project, id, 1), /Active or unknown/);
  assert.equal((await f.runtime.runBackgroundSchedule(f.project, id, 1)).runId, run.runId);
  assert.equal(f.calls, 1);
  await f.runtime.tick(900000);
  assert.equal(f.calls, 1);
  assert.equal(f.runtime.nextDue(), null);
  await assert.rejects(f.runtime.close(), /close remains unverified/);
});

test('public Core background facade binds only trusted startup, saves deny by exact preview and never calls model entries', async (t) => {
  const f = await fixture(t);
  await f.runtime.close();
  let models = 0,
    graphCalls = 0;
  const rejectModel = async () => {
    models++;
    throw new Error('Model must not be called by script scheduling');
  };
  const opts = {
    dataDir: f.data,
    promptsDir: path.resolve('core/prompts'),
    env: f.env,
    getSettings: () => ({ toolPaths: { git: 'git' } }) as CoreSettings,
    chatTitles: false,
    runners: { codex: rejectModel, claude: rejectModel, opencode: rejectModel, agy: rejectModel },
    background: { profileId: f.profileId, ownerBinary: f.binary },
  };
  let core = new Orchestrator(opts);
  try {
    await core.recoverBackground();
    const begin = core.harness.beginClaim;
    core.harness.beginClaim = async (...args) => {
      graphCalls++;
      return begin.call(core.harness, ...args);
    };
    const preview = await core.previewBackgroundSchedule(f.project, 'Public no-model script configuration');
    const id = randomUUID();
    const saved = await core.saveBackgroundSchedule(
      f.project,
      { id, revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' },
      null,
      preview,
      'deny',
    );
    assert.equal(saved.permission?.choice, 'deny');
    assert.equal((await core.listBackgroundSchedules(f.project)).length, 1);
    const other = path.join(f.root, 'other-repo');
    fs.mkdirSync(other);
    execFileSync('git', ['-C', other, 'init', '-q', '-b', 'main'], { env: f.env, windowsHide: true });
    assert.deepEqual(await core.listBackgroundSchedules(other), []);
    await assert.rejects(core.runBackgroundSchedule(other, id, 1), /does not belong/);
    await assert.rejects(core.revokeBackgroundSchedule(other, id, 1), /does not belong/);

    await assert.rejects(core.runBackgroundSchedule(f.project, id, 1), /denied/);
    assert.equal(graphCalls, 0);
    assert.equal(models, 0);
    assert.equal(core.nextBackgroundDue(), null);
    assert.throws(() => new Orchestrator(opts), /locked/, 'a second background writer is rejected before Kernel setup');
    await core.closeBackground();
    core = new Orchestrator(opts);
    await core.recoverBackground();
    assert.equal((await core.listBackgroundSchedules(f.project))[0].state.paused, true);
    assert.equal(models, 0);
  } finally {
    await core.closeBackground();
  }
  const ordinary = new Orchestrator({ ...opts, background: undefined });
  await ordinary.recoverBackground();
  assert.equal(ordinary.nextBackgroundDue(), null);
  await assert.rejects(ordinary.previewBackgroundSchedule(f.project, 'No private startup capability'), /OWNER_UNAVAILABLE/);
  await ordinary.closeBackground();
  assert.equal(models, 0);
});

test('synthetic waiting stop reconciles the exact claim and failed close surfaces before a running watcher ends', async (t) => {
  const f = await fixture(t);
  const saved = await f.save();
  const run = await f.runtime.runBackgroundSchedule(f.project, saved.state.schedule.id, 1);
  f.runs.get(run.runId)!.status = 'waiting';
  await delay(60);
  const stopped = await f.runtime.stopBackgroundScheduleRun(f.project, saved.state.schedule.id, run.runId);
  assert.equal(stopped.state.activeRunId, null);
  await f.runtime.resumeBackgroundSchedule(f.project, saved.state.schedule.id, 1);
  const next = await f.runtime.runBackgroundSchedule(f.project, saved.state.schedule.id, 1);
  const original = f.graph.stopClaim;
  f.graph.stopClaim = async () => {
    throw new Error('synthetic stop rejection');
  };
  await assert.rejects(
    Promise.race([
      f.runtime.close(),
      delay(1000).then(() => {
        throw new Error('close hung');
      }),
    ]),
    /Background close remains unverified/,
  );
  assert.equal(f.journal.bindings.activeClaims()[0].runId, next.runId);
  f.graph.stopClaim = original;
  await f.runtime.close();
});

test('synthetic failed binding cannot revoke committed allow or strand a corrected permission retry', async (t) => {
  const f = await fixture(t),
    saved = await f.save();
  const preview = await f.runtime.previewBackgroundSchedule(f.project, 'Synthetic scheduling control');
  const schedule = { ...saved.state.schedule, revision: 2 };
  const bind = f.journal.bindings.bind;
  f.journal.bindings.bind = () => {
    throw new Error('synthetic bind failure');
  };
  await assert.rejects(f.runtime.saveBackgroundSchedule(f.project, schedule, 1, preview, 'deny'), /synthetic bind failure/);
  assert.equal((await f.runtime.listBackgroundSchedules(f.project))[0].permission?.choice, 'allowExact');
  f.journal.bindings.bind = bind;
  assert.equal((await f.runtime.saveBackgroundSchedule(f.project, schedule, 1, preview, 'allowExact')).permission?.choice, 'allowExact');
});
