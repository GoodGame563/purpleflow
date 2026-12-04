import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Git } from './git.js';
import { HarnessService, defaultHarnessWorkflow } from './harness.js';
import type { HarnessRun, HarnessWorkflow } from './model/harness.js';
import { Orchestrator } from './orchestrator.js';
import { harnessAssignments, type AssignmentTarget } from './services/harness-assignments.js';
import { ProjectMembersService } from './services/project-members.js';
import { SnapshotsService } from './services/snapshots.js';
import type { CoreSettings } from './types.js';

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-b1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, 'gitconfig');
  fs.writeFileSync(config, '[user]\nname = B1 Owner\nemail = b1@example.invalid\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
  const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, windowsHide: true, encoding: 'utf8' }).trim();
  const repo = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    g(dir, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
    g(dir, 'add', '.');
    g(dir, 'commit', '-q', '-m', 'fixture');
    return fs.realpathSync.native(dir);
  };
  const one = repo('one'),
    two = repo('two'),
    unknown = repo('unknown');
  const data = path.join(root, 'data');
  const members = new ProjectMembersService(data, 'git', env);
  const attached = await members.attachProject(one);
  const project = await members.changeMembers(attached.projectId, attached.version, [one, two]);
  await members.saveProjectAccess(project.projectId, project.version, 2, { executor: { [project.members[0].repoId]: 'write' } });
  const git = new Git('git', env);
  const reopen = () =>
    harnessAssignments({
      members: () => new ProjectMembersService(data, 'git', env),
      snapshots: () => new SnapshotsService(data, new Git('git', env), new ProjectMembersService(data, 'git', env)),
      git: () => new Git('git', env),
    });
  const target: AssignmentTarget = {
    projectPath: one,
    runId: 'run-b1',
    executionId: 'execution-b1',
    isolation: 'project-only',
    expectedStageSha: await git.head(one),
  };
  return { root, data, env, g, one, two, unknown, members, project, git, reopen, target };
}

function workflow(isolation: 'read-only' | 'project-only' = 'project-only'): HarnessWorkflow {
  const source = defaultHarnessWorkflow().stages[0];
  if (source.kind !== 'external') throw new Error('Expected external profile');
  return {
    version: 1,
    name: 'B1 public route',
    stages: [
      {
        id: 'my-real-stage',
        title: 'Implement',
        role: 'executor',
        kind: 'agent',
        adapter: 'codex',
        timeoutMs: 1000,
        isolation,
        profile: source.profile,
      },
    ],
  };
}

async function terminal(core: { getHarnessRun(id: string): Promise<HarnessRun | null> }, id: string): Promise<HarnessRun> {
  const deadline = Date.now() + 15000;
  for (;;) {
    const run = await core.getHarnessRun(id);
    assert.ok(run);
    if (run.status !== 'running') return run;
    assert.ok(Date.now() < deadline, 'B1 begin must settle without hanging on nested registry locks');
    await delay(20);
  }
}

test('B1 public begin binds executor ACL with both member pins and one real lease, then blocks without a runner', async (t) => {
  const f = await fixture(t);
  let runnerCalls = 0;
  const core = new Orchestrator({
    dataDir: f.data,
    env: f.env,
    promptsDir: path.resolve('core/prompts'),
    getSettings: () => ({ toolPaths: { git: 'git' } }) as CoreSettings,
    runners: {
      codex: async () => {
        runnerCalls++;
        throw new Error('B1 must not invoke a runner');
      },
    },
  });
  const started = await core.startHarnessRun(f.one, 'Assign an existing executor stage', workflow());
  const run = await terminal(core, started.id);
  const row = run.attempts[0].stages[0];
  const [allowed, denied] = f.project.members;
  assert.equal(row.stageId, 'my-real-stage');
  assert.equal(run.status, 'blocked');
  assert.match(row.message!, /^Рабочая копия назначена; изолированный исполнитель Codex недоступен$/);
  assert.equal(row.ownerPid, undefined);
  assert.equal(row.launchState, undefined);
  assert.equal(row.events, undefined);
  assert.equal(runnerCalls, 0);
  assert.deepEqual(row.assignment?.pins, { [allowed.repoId]: await f.git.head(f.one), [denied.repoId]: await f.git.head(f.two) });
  assert.deepEqual(row.assignment?.grants, { [allowed.repoId]: 'write' });
  assert.ok(row.executionId);
  const leases = await f.reopen().allocate({ ...f.target, runId: run.id, executionId: row.executionId }, row.assignment!);
  assert.equal(leases.length, 1);
  assert.equal(leases[0].repoId, allowed.repoId);
  assert.equal(leases[0].executionId, row.executionId);
  assert.equal(leases[0].base, row.assignment!.pins[allowed.repoId]);
  assert.equal(await f.git.head(leases[0].path), leases[0].base);
  assert.equal(await f.git.currentBranch(leases[0].path), `harness/${row.executionId}/${allowed.repoId}`);
  const journal = JSON.parse(fs.readFileSync(path.join(f.data, 'project-leases.json'), 'utf8'));
  assert.equal(journal.entries.length, 1);
  assert.equal(journal.entries[0].binding.stageId, 'executor');
  assert.equal(journal.entries[0].binding.executionId, row.executionId);
  assert.deepEqual(journal.entries[0].binding.pins, row.assignment!.pins);
  // Merely reading a blocked run must never silently resume or issue another execution.
  assert.deepEqual(await core.getHarnessRun(run.id), run);
});

test('B1 read-only capture downgrades write and reopened allocation keeps the saved base after source HEAD advances', async (t) => {
  const f = await fixture(t);
  const target = { ...f.target, isolation: 'read-only' as const };
  const scope = await f.reopen().capture(target);
  const id = f.project.members[0].repoId;
  assert.deepEqual(scope.grants, { [id]: 'read' });
  const first = await f.reopen().allocate(target, scope);
  fs.writeFileSync(path.join(f.one, 'later.txt'), 'new owner commit');
  f.g(f.one, 'add', '.');
  f.g(f.one, 'commit', '-q', '-m', 'advance source');
  assert.notEqual(await f.git.head(f.one), scope.pins[id]);
  const again = await f.reopen().allocate(target, scope);
  assert.deepEqual(again, first);
  assert.equal(again[0].branch, null);
  assert.equal(await f.git.head(again[0].path), scope.pins[id]);
  assert.equal(await f.git.currentBranch(again[0].path), null);
});

test('B1 revoked ACL rejects reopened allocation both before and after the first bind without a new lease', async (t) => {
  for (const bound of [false, true]) {
    const f = await fixture(t);
    const port = f.reopen();
    const scope = await port.capture(f.target);
    if (bound) await port.allocate(f.target, scope);
    const access = f.members.getProjectAccess(f.project.projectId);
    await f.members.saveProjectAccess(f.project.projectId, f.project.version, access.accessVersion, { executor: {} });
    const before = fs.existsSync(path.join(f.data, 'project-leases.json'))
      ? fs.readFileSync(path.join(f.data, 'project-leases.json'), 'utf8')
      : null;
    await assert.rejects(f.reopen().allocate(f.target, scope), /изменились|отозвано/);
    const after = fs.existsSync(path.join(f.data, 'project-leases.json'))
      ? fs.readFileSync(path.join(f.data, 'project-leases.json'), 'utf8')
      : null;
    assert.equal(after, before);
  }
});

test('B1 begin reports revocation between capture and bind and does not issue a lease', async (t) => {
  const f = await fixture(t);
  const port = f.reopen();
  const service = new HarnessService(f.data, f.env, {
    async capture(target) {
      const scope = await port.capture(target);
      await f.members.saveProjectAccess(f.project.projectId, f.project.version, scope.accessVersion, { executor: {} });
      return scope;
    },
    allocate: (target, scope) => port.allocate(target, scope),
  });
  const started = await service.begin(f.one, 'Revoke the captured authority', workflow());
  const run = await terminal({ getHarnessRun: (id) => service.get(id) }, started.id);
  assert.equal(run.status, 'blocked');
  assert.match(run.attempts[0].stages[0].message!, /Назначение рабочей копии не выполнено:.*изменились/);
  assert.ok(run.attempts[0].stages[0].assignment);
  assert.equal(fs.existsSync(path.join(f.data, 'project-leases.json')), false);
  assert.equal(run.attempts[0].stages[0].launchState, undefined);
});

test('B1 capture rejects empty ACL, unknown physical root and ambiguous membership before issuing any lease', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.reopen().capture({ ...f.target, projectPath: f.unknown }), /однозначно/);
  const access = f.members.getProjectAccess(f.project.projectId);
  await f.members.saveProjectAccess(f.project.projectId, f.project.version, access.accessVersion, { executor: {} });
  await assert.rejects(f.reopen().capture(f.target), /ни один/);
  const file = path.join(f.data, 'project-members.json');
  const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  const duplicate = structuredClone(registry.projects[0]);
  duplicate.projectId = '12345678-1234-1234-1234-123456789012';
  duplicate.members = [{ ...duplicate.members[0], commonDir: path.join(f.unknown, '.git') }];
  duplicate.access = {};
  registry.projects.push(duplicate);
  fs.writeFileSync(file, JSON.stringify(registry));
  await assert.rejects(f.reopen().capture(f.target), /однозначно/);
  assert.equal(fs.existsSync(path.join(f.data, 'project-leases.json')), false);
});

test('B1 membership version change and invalidated lease fail closed on reopen', async (t) => {
  const f = await fixture(t);
  const scope = await f.reopen().capture(f.target);
  const leases = await f.reopen().allocate(f.target, scope);
  f.g(leases[0].path, 'checkout', '--detach');
  await assert.rejects(f.reopen().allocate(f.target, scope), /Ветка|detached/);
  const before = fs.readFileSync(path.join(f.data, 'project-leases.json'), 'utf8');
  await f.members.changeMembers(f.project.projectId, f.project.version, [f.one]);
  await assert.rejects(f.reopen().allocate(f.target, scope), /изменились/);
  assert.equal(fs.readFileSync(path.join(f.data, 'project-leases.json'), 'utf8'), before);
});

test('B1 SHA rejects an owner commit between normal begin revision and capture before any allocation', async (t) => {
  const f = await fixture(t);
  const expected = await f.git.head(f.one);
  const port = f.reopen();
  let allocations = 0;
  let capturedHead = '';
  const service = new HarnessService(f.data, f.env, {
    async capture(target) {
      // Real owner Git operation at the trusted capture boundary, after advance read its revision.
      fs.writeFileSync(path.join(f.one, 'owner.txt'), 'owner commits between observations');
      f.g(f.one, 'add', '.');
      f.g(f.one, 'commit', '-q', '-m', 'owner advance before capture');
      capturedHead = await f.git.head(f.one);
      return port.capture(target);
    },
    async allocate(target, scope) {
      allocations++;
      return port.allocate(target, scope);
    },
  });
  const started = await service.begin(f.one, 'Retain the stage revision', workflow());
  const run = await terminal({ getHarnessRun: (id) => service.get(id) }, started.id);
  const row = run.attempts[0].stages[0];
  assert.notEqual(capturedHead, expected);
  assert.equal(row.sha, expected);
  assert.equal(allocations, 0, 'mismatched stage SHA must stop before first allocation');
  assert.equal(row.assignment, undefined);
  assert.equal(fs.existsSync(path.join(f.data, 'project-leases.json')), false);
  assert.match(row.message!, /Ревизия выбранного участника изменилась/);
  assert.equal(row.launchState, undefined);
  assert.equal(row.ownerPid, undefined);
  assert.equal(run.status, 'blocked');
});

test('B1 SHA matching normal begin retains the observed stage SHA in the selected member pin', async (t) => {
  const f = await fixture(t);
  const expected = await f.git.head(f.one);
  const service = new HarnessService(f.data, f.env, f.reopen());
  const started = await service.begin(f.one, 'Match the selected stage revision', workflow());
  const run = await terminal({ getHarnessRun: (id) => service.get(id) }, started.id);
  const row = run.attempts[0].stages[0];
  assert.equal(row.sha, expected);
  assert.equal(row.assignment?.pins[f.project.members[0].repoId], expected);
  assert.match(row.message!, /^Рабочая копия назначена;/);
  assert.equal(row.launchState, undefined);
});

test('B1 SHA normal begin matches the physical selected member rather than membership index zero', async (t) => {
  const f = await fixture(t);
  const [first, selected] = f.project.members;
  const expected = await f.git.head(f.two);
  assert.notEqual(await f.git.head(f.one), expected);
  const access = f.members.getProjectAccess(f.project.projectId);
  await f.members.saveProjectAccess(f.project.projectId, f.project.version, access.accessVersion, {
    executor: { [selected.repoId]: 'write' },
  });
  const service = new HarnessService(f.data, f.env, f.reopen());
  const started = await service.begin(f.two, 'Use the actual second member', workflow());
  const run = await terminal({ getHarnessRun: (id) => service.get(id) }, started.id);
  const row = run.attempts[0].stages[0];
  assert.equal(row.sha, expected);
  assert.equal(row.assignment?.pins[selected.repoId], expected);
  assert.notEqual(row.assignment?.pins[first.repoId], expected);
  assert.deepEqual(row.assignment?.grants, { [selected.repoId]: 'write' });
  assert.match(row.message!, /^Рабочая копия назначена;/);
  const leases = await f
    .reopen()
    .allocate({ ...f.target, projectPath: f.two, runId: run.id, executionId: row.executionId! }, row.assignment!);
  assert.equal(leases.length, 1);
  assert.equal(leases[0].repoId, selected.repoId);
  assert.equal(leases[0].base, row.sha);
});
