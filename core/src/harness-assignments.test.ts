import { createInstructionService } from './services/instructions.js';
import { harnessInstructionAnalysis } from './services/harness-instruction-analysis.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { HarnessCodex, AgentExecutionRecord } from './services/harness-codex.js';
import { Git } from './git.js';
import { Kernel } from './kernel.js';
import { emptyUsage } from './agents/common.js';
import { harnessPurpleFlowCodex } from './services/harness-purpleflow-codex.js';
import { HarnessInstructions } from './services/harness-instructions.js';
import { HarnessService, defaultHarnessWorkflow, validateHarnessWorkflow } from './harness.js';
import type { HarnessRun, HarnessWorkflow } from './model/harness.js';
import { Orchestrator } from './orchestrator.js';
import { harnessAssignments, type AssignmentTarget } from './services/harness-assignments.js';
import { ProjectMembersService } from './services/project-members.js';
import { SnapshotsService } from './services/snapshots.js';
import type { CoreSettings } from './types.js';

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-b1-'));
  const cleanup: (() => void)[] = [];
  t.after(() => {
    for (const close of cleanup) close();
    fs.rmSync(root, { recursive: true, force: true });
  });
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
  return { root, data, env, g, one, two, unknown, members, project, git, reopen, target, cleanup };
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

test('PurpleFlow validator preserves inactive unknown strict profile but never weakens strict without runtime', () => {
  const config = workflow();
  const stage = config.stages[0];
  if (stage.kind !== 'agent') throw new Error('Expected agent');
  stage.profile.model = 'unranked-legacy-model';
  stage.profile.effort = 'unranked-legacy-effort';
  assert.throws(() => validateHarnessWorkflow(config), /stronger model/);
  stage.runtime = {
    kind: 'purpleflow',
    model: 'gpt-6.1-sol',
    effort: 'high',
    instructions: 'Active native settings',
    access: 'builtin-workspace-write',
  };
  assert.deepEqual(validateHarnessWorkflow(config), config);
  delete stage.runtime;
  assert.throws(() => validateHarnessWorkflow(config), /stronger model/);
});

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
  f.cleanup.push(() => core.kernel.closeMemoryServices());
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

test('B1 reopened allocation refuses broad, wrong-member and write-in-read-only saved scopes before binding', async (t) => {
  const f = await fixture(t);
  const scope = await f.reopen().capture(f.target);
  const [one, two] = f.project.members;
  for (const grants of [{ [one.repoId]: 'write', [two.repoId]: 'write' }, { [two.repoId]: 'write' }] as const) {
    const saved = path.join(f.root, 'legacy-assignment.json');
    fs.writeFileSync(saved, JSON.stringify({ ...scope, grants }));
    const reopened = JSON.parse(fs.readFileSync(saved, 'utf8'));
    await assert.rejects(f.reopen().allocate(f.target, reopened), /выбранным участником/);
    assert.equal(fs.existsSync(path.join(f.data, 'project-leases.json')), false);
  }
  await assert.rejects(f.reopen().allocate({ ...f.target, isolation: 'read-only' }, scope), /read-only/);
  assert.equal(fs.existsSync(path.join(f.data, 'project-leases.json')), false);
  const saved = path.join(f.root, 'legacy-assignment.json');
  fs.writeFileSync(saved, JSON.stringify({ ...scope, pins: { ...scope.pins, [one.repoId]: 'a'.repeat(40) } }));
  await assert.rejects(f.reopen().allocate(f.target, JSON.parse(fs.readFileSync(saved, 'utf8'))), /ревизия/);
  await assert.rejects(f.reopen().allocate({ ...f.target, expectedStageSha: 'short' }, scope), /ревизия/);
  assert.equal(fs.existsSync(path.join(f.data, 'project-leases.json')), false);
  const leases = await f.reopen().allocate(f.target, scope);
  assert.equal(leases.length, 1);
  assert.equal(leases[0].repoId, one.repoId);
});

test(
  'PurpleFlow public begin uses selected member two, saves coordinator commit and verifies after restart without runner replay',
  // Nine synthetic-runner scenarios share real Git setup; each terminal wait
  // keeps its 15 s bound while this budget covers their aggregate work.
  { timeout: 180000 },
  async (t) => {
    const f = await fixture(t);
    const access = f.members.getProjectAccess(f.project.projectId);
    await f.members.saveProjectAccess(f.project.projectId, f.project.version, access.accessVersion, {
      executor: Object.fromEntries(f.project.members.map((m) => [m.repoId, 'write' as const])),
    });
    const invocation = path.join(f.root, 'SYNTHETIC-codex-invocation.cmd');
    fs.writeFileSync(invocation, 'SYNTHETIC fixture only; never executed');
    let calls = 0;
    let semanticCalls = 0;
    let frozenPrompt = '';
    let outcome: 'success' | 'turnFailed' | 'callbackError' | 'missingTerminal' | 'held' | 'retryHeld' | 'stopAtCommitCheck' = 'success';
    let releaseRetry = () => {};
    let enterRetry = () => {};
    const retryEntered = new Promise<void>((resolve) => {
      enterRetry = resolve;
    });
    const retryReleased = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    t.after(() => releaseRetry());
    let holdCommitCheck = false;
    let enterCommitCheck = () => {};
    let releaseCommitCheck = () => {};
    const atCommitCheck = new Promise<void>((resolve) => {
      enterCommitCheck = resolve;
    });
    const commitCheckReleased = new Promise<void>((resolve) => {
      releaseCommitCheck = resolve;
    });
    t.after(() => releaseCommitCheck());
    let releaseRunner = () => {};
    let runnerEntered = () => {};
    const held = new Promise<void>((resolve) => {
      releaseRunner = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      runnerEntered = resolve;
    });
    t.after(() => releaseRunner());
    const k = new Kernel({
      dataDir: f.data,
      env: f.env,
      promptsDir: path.resolve('core/prompts'),
      getSettings: () => ({ toolPaths: { git: 'git' }, agentTimeoutMin: 1 }) as CoreSettings,
      runners: {
        codex: async (o) => {
          if (o.systemPrompt?.startsWith('Проверь только соответствие')) {
            semanticCalls++;
            o.onSession?.('synthetic-compatible-check');
            o.onTerminal?.({
              startedAt: new Date().toISOString(),
              finishedAt: new Date().toISOString(),
              durationMs: 1,
              code: 0,
              signal: null,
              timedOut: false,
              killed: false,
              turnCompleted: true,
              turnFailed: false,
            });
            return { ok: true, text: JSON.stringify({ status: 'checked', conflicts: [] }), usage: emptyUsage() };
          }
          calls++;
          assert.equal(o.userConfig, false);
          if (calls === 1) {
            assert.equal(o.systemPrompt, frozenPrompt);
            assert.match(o.systemPrompt!, /Frozen project document v1/);
          }
          assert.match(o.systemPrompt!, /Fixture/);
          assert.equal(o.sandbox, 'workspace-write');
          assert.equal(o.windowsSandbox, process.platform === 'win32' ? 'elevated' : undefined);
          assert.equal(o.addDirs, undefined);
          assert.equal(o.mcp, undefined);
          assert.notEqual(o.cwd, f.one);
          assert.notEqual(o.cwd, f.two);
          fs.writeFileSync(path.join(o.cwd, 'agent-change.txt'), 'SYNTHETIC runner wrote selected lease\n');
          if (outcome === 'stopAtCommitCheck') holdCommitCheck = true;
          if (outcome === 'held') {
            runnerEntered();
            await held;
          }
          if (outcome === 'retryHeld') {
            enterRetry();
            await retryReleased;
          }
          o.onSession?.('synthetic-native-session');
          if (outcome !== 'missingTerminal')
            o.onTerminal?.({
              startedAt: new Date().toISOString(),
              finishedAt: new Date().toISOString(),
              durationMs: 1,
              code: 0,
              signal: null,
              killed: false,
              timedOut: false,
              turnCompleted: true,
              turnFailed: outcome === 'turnFailed',
              ...(outcome === 'callbackError' ? { callbackError: true } : {}),
            });
          return { ok: true, text: 'SYNTHETIC real file change', usage: emptyUsage() };
        },
      },
    });
    // Explicit test-only trusted tool discovery: no installed CLI is executed in this fixture.
    k.tools = async () => ({ codex: invocation, git: 'git', claude: '', opencode: '', agy: '', openspec: '' });
    const backend = () =>
      harnessPurpleFlowCodex(k, {
        members: () => f.members,
        snapshots: () => new SnapshotsService(f.data, f.git, f.members),
        git: () => f.git,
      });
    const config = workflow();
    const stage = config.stages[0];
    assert.equal(stage.kind, 'agent');
    if (stage.kind !== 'agent') throw new Error('Expected agent');
    stage.runtime = {
      kind: 'purpleflow',
      model: 'gpt-6.1-sol',
      effort: 'high',
      instructions: 'Fixture',
      access: 'builtin-workspace-write',
      ...(process.platform === 'win32' ? { windowsSandbox: 'elevated' as const } : {}),
    };
    const mixed = structuredClone(config);
    mixed.stages.push({
      id: 'check-original',
      title: 'Cannot check original source',
      role: 'checks',
      kind: 'program',
      command: 'node',
      args: [],
      timeoutMs: 1000,
      isolation: 'trusted-host',
    });
    await assert.rejects(
      new HarnessService(f.data, f.env, f.reopen(), backend()).begin(f.two, 'Unsupported mixed preset', mixed),
      /одноэтапный/,
    );
    assert.equal(calls, 0, 'mixed preflight never dispatches an executor or downstream program');
    const instructionPort = new HarnessInstructions(
      () => f.members,
      () => k.getMemoryServices().instructions,
      undefined,
      harnessInstructionAnalysis(k),
    );
    f.cleanup.push(() => k.closeMemoryServices());
    const savedDocument = await instructionPort.saveDocument(f.two, 0, {
      id: 'frozen-policy',
      level: 'project',
      text: 'Frozen project document v1',
      rules: [],
    });
    const expectedInstructions = await instructionPort.preview(f.two, 'Synthetic ordinary runner task', config);
    frozenPrompt = expectedInstructions.stages[0]!.effectiveText;
    const service = new HarnessService(f.data, f.env, f.reopen(), backend(), undefined, instructionPort);
    const started = await service.begin(f.two, 'Synthetic ordinary runner task', config);
    const run = await terminal({ getHarnessRun: (id) => service.get(id) }, started.id);
    assert.equal(run.status, 'passed');
    const frozen = await instructionPort.snapshot(f.two, run, 1);
    assert.deepEqual(frozen!.stages, expectedInstructions.stages);
    await instructionPort.saveDocument(f.two, k.getMemoryServices().instructions.revision, {
      id: 'frozen-policy',
      level: 'project',
      text: 'Frozen project document v2',
      rules: [],
    });
    assert.deepEqual((await instructionPort.snapshot(f.two, run, 1))!.stages, expectedInstructions.stages);
    assert.equal(savedDocument.document.owner, f.project.projectId);
    assert.throws(() => instructionPort.snapshot(f.one, run, 1), /another project member/);
    const nextInstructions = await instructionPort.preview(f.two, 'Synthetic ordinary runner task', config);
    assert.notDeepEqual(nextInstructions.stages, expectedInstructions.stages);
    // Restore content for later scenarios; versions still advance and the first attempt stays v1.
    await instructionPort.saveDocument(f.two, k.getMemoryServices().instructions.revision, {
      id: 'frozen-policy',
      level: 'project',
      text: 'Frozen project document v1',
      rules: [],
    });
    const row = run.attempts[0].stages[0];
    const record = row.agentExecution;
    assert.equal(record?.backend, 'purpleflow-codex-v1');
    if (record?.backend !== 'purpleflow-codex-v1') throw new Error('Missing ordinary receipt');
    assert.equal(record.primaryRepoId, f.project.members[1].repoId);
    assert.equal(record.commitActor, 'coordinator');
    assert.equal(row.sha, record.oid);
    assert.equal(run.candidateSha, record.oid);
    assert.notEqual(record.oid, row.assignment!.pins[record.primaryRepoId]);
    assert.equal(record.readBoundary, 'unconfirmed');
    assert.equal(await backend().verifyCompletion(run.id, row.executionId!, record, run.cycle), true);
    assert.equal(await backend().verifyCompletion(run.id, row.executionId!, { ...record, sessionId: 'forged' }, run.cycle), false);
    assert.equal(calls, 1);
    assert.equal(semanticCalls, 1, 'one synthetic compatible check precedes the captured executor input');
    assert.equal(f.g(f.one, 'rev-parse', 'HEAD'), f.target.expectedStageSha);
    assert.equal(fs.existsSync(path.join(f.two, 'agent-change.txt')), false);
    const listed = await new HarnessService(f.data, f.env, f.reopen(), backend()).list(f.two);
    assert.equal(listed[0].attempts[0].stages[0].producerEligible, true);
    for (const negative of ['turnFailed', 'callbackError', 'missingTerminal'] as const) {
      outcome = negative;
      const failed = await new HarnessService(f.data, f.env, f.reopen(), backend()).start(f.two, `Synthetic ${negative}`, config);
      assert.equal(failed.status, 'blocked');
      const rejected = failed.attempts[0].stages[0];
      assert.equal(rejected.agentExecution, undefined);
      assert.equal(fs.existsSync(path.join(f.data, 'harness', 'executions', `${rejected.executionId}.completed.json`)), false);
      assert.ok(fs.existsSync(path.join(f.data, 'harness', 'executions', `${rejected.executionId}.issued.json`)));
      const leases = JSON.parse(
        fs.readFileSync(path.join(f.data, 'harness', 'executions', `${rejected.executionId}.issued.json`), 'utf8'),
      ).leases;
      assert.equal(fs.readFileSync(path.join(leases[0].path, 'agent-change.txt'), 'utf8'), 'SYNTHETIC runner wrote selected lease\n');
      assert.equal(await f.git.head(leases[0].path), leases[0].base, 'failure does not commit or erase interrupted edits');
      assert.equal(
        await backend().verifyCompletion(
          failed.id,
          rejected.executionId!,
          { ...record, runId: failed.id, executionId: rejected.executionId! },
          1,
        ),
        false,
      );
    }
    outcome = 'held';
    const stoppingBackend = backend();
    const stoppingService = new HarnessService(f.data, f.env, f.reopen(), stoppingBackend);
    const stopping = await stoppingService.begin(f.two, 'Synthetic stop before coordinator commit', config);
    await entered;
    const stopped = stoppingService.stop(stopping.id);
    releaseRunner();
    await stopped;
    const stoppedRun = await terminal({ getHarnessRun: (id) => stoppingService.get(id) }, stopping.id);
    assert.equal(stoppedRun.status, 'interrupted');
    const stoppedRow = stoppedRun.attempts[0].stages[0];
    assert.equal(stoppedRow.agentExecution, undefined);
    assert.equal(stoppedRow.unknown, true);
    const stoppedIssue = JSON.parse(
      fs.readFileSync(path.join(f.data, 'harness', 'executions', `${stoppedRow.executionId}.issued.json`), 'utf8'),
    );
    assert.equal(await f.git.head(stoppedIssue.leases[0].path), stoppedIssue.leases[0].base);
    assert.equal(fs.existsSync(path.join(f.data, 'harness', 'executions', `${stoppedRow.executionId}.completed.json`)), false);
    outcome = 'retryHeld';
    const retried = await stoppingService.retry(stopping.id);
    assert.equal(retried.status, 'running', 'ordinary retry returns while its runner remains held, releasing GUI action busy');
    assert.equal(retried.cycle, 2);
    await retryEntered;
    const retryStop = stoppingService.stop(stopping.id);
    releaseRetry();
    const retriedStopped = await retryStop;
    assert.equal(retriedStopped.status, 'interrupted');
    assert.equal(retriedStopped.attempts[1].stages[0].agentExecution, undefined);
    assert.equal(retriedStopped.attempts[1].stages[0].unknown, true);
    assert.notEqual(retriedStopped.attempts[1].stages[0].executionId, stoppedRow.executionId);
    // Seed explicitly nonexecuted history so the cap regression needs only two synthetic runner calls.
    const history = structuredClone(retriedStopped);
    for (let cycle = 3; cycle <= 6; cycle++)
      history.attempts.push({
        cycle,
        stages: [
          {
            stageId: stage.id,
            status: 'blocked',
            unknown: true,
            executionId: `synthetic-nonexecuted-history-${cycle}`,
            message: 'SYNTHETIC historical row, no model dispatched',
            tools: [],
            artifacts: [],
          },
        ],
      });
    history.cycle = 6;
    history.status = 'blocked';
    fs.writeFileSync(path.join(f.data, 'harness', 'runs', `${history.id}.json`), JSON.stringify(history));
    const historyPrefix = structuredClone(history.attempts);
    const historyCalls = calls;
    outcome = 'callbackError';
    const cycleIds: string[] = [];
    for (const cycle of [7, 8]) {
      const reopened = new HarnessService(f.data, f.env, f.reopen(), backend());
      const scheduled = await reopened.retry(history.id);
      assert.equal(scheduled.status, 'running');
      const settled = await terminal({ getHarnessRun: (id) => reopened.get(id) }, history.id);
      assert.equal(settled.cycle, cycle);
      assert.equal(settled.status, 'blocked');
      assert.deepEqual(settled.attempts.slice(0, 6), historyPrefix);
      cycleIds.push(settled.attempts.at(-1)!.stages[0].executionId!);
      const fresh = await new HarnessService(f.data, f.env, f.reopen(), backend()).get(history.id);
      assert.equal(fresh?.cycle, cycle);
      assert.equal(fresh?.attempts.length, cycle);
    }
    assert.equal(new Set(cycleIds).size, 2);
    assert.ok(cycleIds.every((id) => !historyPrefix.some((attempt) => attempt.stages.some((row) => row.executionId === id))));
    assert.equal(calls, historyCalls + 2, 'reopen neither replays old executions nor dispatches seven models');
    const realClean = f.git.cleanWorktree.bind(f.git);
    const realCommit = f.git.commitAll.bind(f.git);
    let coordinatorCalls = 0;
    f.git.cleanWorktree = async (dir) => {
      if (holdCommitCheck) {
        holdCommitCheck = false;
        enterCommitCheck();
        await commitCheckReleased;
      }
      return realClean(dir);
    };
    f.git.commitAll = async (...args) => {
      coordinatorCalls++;
      return realCommit(...args);
    };
    outcome = 'stopAtCommitCheck';
    const lateStopService = new HarnessService(f.data, f.env, f.reopen(), backend());
    const late = await lateStopService.begin(f.two, 'Synthetic stop during final cleanWorktree await', config);
    await atCommitCheck;
    const lateStopped = lateStopService.stop(late.id);
    releaseCommitCheck();
    const lateResult = await lateStopped;
    assert.equal(lateResult.status, 'interrupted');
    assert.equal(coordinatorCalls, 0, 'stop during the final clean check prevents commitAll initiation');
    assert.equal(lateResult.attempts[0].stages[0].agentExecution, undefined);
    const beforeRevoked = calls;
    k.tools = async () => {
      const acl = f.members.getProjectAccess(f.project.projectId);
      await f.members.saveProjectAccess(f.project.projectId, f.project.version, acl.accessVersion, { executor: {} });
      return { codex: invocation, git: 'git', claude: '', opencode: '', agy: '', openspec: '' };
    };
    const revoked = await new HarnessService(f.data, f.env, f.reopen(), backend()).start(f.two, 'Revoke inside tool discovery', config);
    assert.equal(revoked.status, 'blocked');
    assert.equal(calls, beforeRevoked, 'ACL revocation during discovery prevents dispatch');
    assert.equal(
      fs.existsSync(path.join(f.data, 'harness', 'executions', `${revoked.attempts[0].stages[0].executionId}.issued.json`)),
      false,
    );
  },
);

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

test('B1 limits each assignment to its selected physical member even when executor ACL permits both', async (t) => {
  const f = await fixture(t);
  const [first, selected] = f.project.members;
  const access = f.members.getProjectAccess(f.project.projectId);
  await f.members.saveProjectAccess(f.project.projectId, f.project.version, access.accessVersion, {
    executor: { [first.repoId]: 'write', [selected.repoId]: 'write' },
  });
  const target = { ...f.target, projectPath: f.two, expectedStageSha: await f.git.head(f.two) };
  const port = f.reopen();
  const scope = await port.capture(target);
  assert.deepEqual(scope.grants, { [selected.repoId]: 'write' });
  assert.deepEqual(scope.pins, { [first.repoId]: await f.git.head(f.one), [selected.repoId]: await f.git.head(f.two) });
  const leases = await port.allocate(target, scope);
  assert.deepEqual(
    leases.map((lease) => lease.repoId),
    [selected.repoId],
  );
  assert.equal(leases[0].base, scope.pins[selected.repoId]);
  const readScope = await port.capture({ ...target, executionId: 'selected-read', isolation: 'read-only' });
  assert.deepEqual(readScope.grants, { [selected.repoId]: 'read' });
  assert.deepEqual(readScope.pins, scope.pins);
});

test('B1 denies a selected member without a grant instead of using another permitted member', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.reopen().capture({ ...f.target, projectPath: f.two, expectedStageSha: await f.git.head(f.two) }), /ни один/);
  assert.equal(fs.existsSync(path.join(f.data, 'project-leases.json')), false);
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
    .allocate(
      { ...f.target, projectPath: f.two, expectedStageSha: row.sha!, runId: run.id, executionId: row.executionId! },
      row.assignment!,
    );
  assert.equal(leases.length, 1);
  assert.equal(leases[0].repoId, selected.repoId);
  assert.equal(leases[0].base, row.sha);
});

// SYNTHETIC producer provenance only: no CLI/native issuer is exercised here.
// The snapshots and trusted Node program below are real; actual B2 pair acceptance is separate.
async function jointFixture(t: TestContext, sameMember = false, withInstructions = false) {
  const f = await fixture(t);
  const ids = f.project.members.map((member) => member.repoId);
  const access = f.members.getProjectAccess(f.project.projectId);
  await f.members.saveProjectAccess(f.project.projectId, f.project.version, access.accessVersion, {
    executor: Object.fromEntries(ids.map((id) => [id, 'write' as const])),
    checks: Object.fromEntries(ids.map((id) => [id, 'read' as const])),
  });
  const selection = { producers: [] as { runId: string; executionId: string }[] };
  const originals = [f.g(f.one, 'rev-parse', 'HEAD'), f.g(f.two, 'rev-parse', 'HEAD')];
  for (let index = 0; index < 2; index++) {
    const runId = `synthetic-producer-${index}`,
      executionId = `synthetic-agent-${index}`;
    const memberIndex = sameMember ? 0 : index;
    const target = { ...f.target, projectPath: memberIndex ? f.two : f.one, expectedStageSha: originals[memberIndex], runId, executionId };
    const scope = await f.reopen().capture(target);
    const leases = await f.reopen().allocate(target, scope);
    const lease = leases.find((item) => item.repoId === ids[memberIndex])!;
    fs.writeFileSync(path.join(lease.path, 'README.md'), `candidate ${index}\n`);
    f.g(lease.path, 'add', '.');
    f.g(lease.path, 'commit', '-q', '-m', 'synthetic agent candidate');
    const record: AgentExecutionRecord = {
      backend: 'core-issued-codex-v1',
      runId,
      executionId,
      cycle: 1,
      profileId: 'synthetic-profile',
      attemptId: executionId,
      ownerId: 'synthetic-owner',
      executableSha256: 'a'.repeat(64),
      leaseDigest: 'b'.repeat(64),
      exitCode: 0,
      stop: 'verified',
      finishedAt: new Date().toISOString(),
    };
    const run: HarnessRun = {
      id: runId,
      projectPath: memberIndex ? f.two : f.one,
      request: 'SYNTHETIC producer receipt fixture',
      workflow: workflow(),
      cycle: 1,
      status: 'passed',
      attempts: [
        {
          cycle: 1,
          stages: [
            {
              stageId: 'my-real-stage',
              status: 'passed',
              executionId,
              assignment: scope,
              agentExecution: record,
              tools: [],
              artifacts: [],
            },
          ],
        },
      ],
      createdAt: record.finishedAt,
      updatedAt: record.finishedAt,
    };
    const dir = path.join(f.data, 'harness', 'runs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${runId}.json`), JSON.stringify(run));
    fs.writeFileSync(path.join(f.root, `${executionId}.synthetic-receipt.json`), JSON.stringify(record));
    selection.producers.push({ runId, executionId });
  }
  const backend: HarnessCodex = {
    async execute() {
      throw new Error('D tests must not issue an agent');
    },
    async stop() {},
    async verifyCompletion(runId, executionId, record, cycle) {
      return (
        record.runId === runId &&
        record.cycle === cycle &&
        fs.readFileSync(path.join(f.root, `${executionId}.synthetic-receipt.json`), 'utf8') === JSON.stringify(record)
      );
    },
  };
  const marker = path.join(f.root, 'actual-check-count');
  const program = `const fs=require('node:fs');const assert=require('node:assert/strict');const m=JSON.parse(process.env.HARNESS_CHECK_MEMBERS);assert.equal(m.version,1);assert.equal(m.members.length,2);const expected=${JSON.stringify(Object.fromEntries(ids.map((id, i) => [id, `candidate ${i}\n`])))};for(const item of m.members){assert.equal(fs.readFileSync(require('node:path').join(item.path,'README.md'),'utf8'),expected[item.repoId]);}fs.appendFileSync(${JSON.stringify(marker)},${JSON.stringify('checked\n')});console.log(JSON.stringify(m.members.map(({repoId,oid})=>({repoId,oid}))));`;
  const external = defaultHarnessWorkflow().stages[0];
  assert.equal(external.kind, 'external');
  const jointWorkflow: HarnessWorkflow = {
    version: 1,
    name: 'Real two-member Node check, synthetic producers',
    stages: [
      {
        id: 'check-both',
        title: 'Read both leases',
        kind: 'program',
        role: 'checks',
        isolation: 'trusted-host',
        timeoutMs: 10000,
        command: process.execPath,
        args: ['-e', program],
      },
      { ...external, id: 'joint-report', title: 'Joint receipt' },
    ],
  };
  const instructionStore = withInstructions ? createInstructionService({ dataDir: f.data }) : undefined;
  if (instructionStore) {
    f.cleanup.push(() => instructionStore.close());
    instructionStore.saveDocument(0, {
      id: 'joint-command',
      level: 'global',
      owner: 'global',
      text: 'Use Python for joint checks.',
      rules: [{ key: 'command', scope: 'check-both', value: 'python', quote: 'Use Python for joint checks.' }],
    });
  }
  const instructionPort = instructionStore
    ? new HarnessInstructions(
        () => f.members,
        () => instructionStore,
      )
    : undefined;
  const open = () => new HarnessService(f.data, f.env, f.reopen(), backend, undefined, instructionPort);
  const service = open();
  await service.saveWorkflow(f.one, jointWorkflow);
  const start = () => service.start(f.one, 'Check both actual leases', jointWorkflow, selection);
  const evidence = (run: HarnessRun) => {
    assert.ok(run.joint && run.joint.phase === 'passed');
    if (external.kind !== 'external') throw new Error('profile');
    return {
      cycle: run.cycle,
      actor: 'independent-external-session',
      model: external.profile.model,
      effort: external.profile.effort,
      sha: run.candidateSha!,
      verdict: 'pass' as const,
      summary: 'Actual program read both leases',
      artifacts: ['check.stdout'],
      joint: { checkExecutionId: run.joint.checkExecutionId, pins: run.joint.pins },
    };
  };
  return { ...f, ids, originals, selection, backend, marker, jointWorkflow, open, service, start, evidence, instructionPort };
}

test('D joint actual Node reads BOTH committed read leases; synthetic producer receipts survive fresh service without replay', async (t) => {
  const f = await jointFixture(t);
  const run = await f.start();
  assert.equal(run.status, 'waiting', JSON.stringify(run.attempts[0].stages[0]));
  assert.ok(run.joint && run.joint.phase === 'passed');
  assert.deepEqual(
    JSON.parse(run.attempts[0].stages[0].stdout!),
    f.ids
      .slice()
      .sort()
      .map((repoId) => ({ repoId, oid: run.joint!.phase !== 'preparing' ? run.joint!.pins[repoId] : '' })),
  );
  assert.deepEqual([f.g(f.one, 'rev-parse', 'HEAD'), f.g(f.two, 'rev-parse', 'HEAD')], f.originals);
  const reopened = f.open();
  assert.equal((await reopened.get(run.id))?.status, 'waiting');
  const passed = await reopened.evidence(run.id, 'joint-report', f.evidence(run));
  assert.equal(passed.status, 'passed');
  assert.equal((await f.open().get(run.id))?.status, 'passed');
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'checked\n');
  const journal = JSON.parse(fs.readFileSync(path.join(f.data, 'project-leases.json'), 'utf8'));
  const binding = journal.entries.find(
    (entry: { binding: { executionId: string } }) => entry.binding.executionId === run.joint!.checkExecutionId,
  ).binding;
  assert.equal(binding.stageId, 'checks');
  assert.deepEqual(binding.grants, Object.fromEntries(f.ids.map((id) => [id, 'read'])));
});

test('D joint rejects incomplete, wrong-second-OID, duplicate, foreign-check and old-cycle reports without touching waiting bytes', async (t) => {
  const f = await jointFixture(t);
  const run = await f.start();
  assert.equal(run.status, 'waiting');
  const file = path.join(f.data, 'harness', 'runs', `${run.id}.json`),
    before = fs.readFileSync(file, 'utf8');
  const good = f.evidence(run);
  const negatives = [
    { ...good, joint: undefined },
    { ...good, joint: { ...good.joint, pins: { [f.ids[0]]: good.joint.pins[f.ids[0]] } } },
    { ...good, joint: { ...good.joint, pins: { ...good.joint.pins, [f.ids[1]]: 'f'.repeat(40) } } },
    {
      ...good,
      joint: {
        ...good.joint,
        pins: [
          ...Object.entries(good.joint.pins).map(([repoId, oid]) => ({ repoId, oid })),
          { repoId: f.ids[0], oid: good.joint.pins[f.ids[0]] },
        ],
      },
    },
    { ...good, joint: { ...good.joint, pins: { ...good.joint.pins, extra: 'f'.repeat(40) } } },
    { ...good, joint: { ...good.joint, checkExecutionId: 'foreign-check' } },
    { ...good, joint: { ...good.joint, key: 'wrong-key' } },
    { ...good, cycle: 2 },
  ];
  for (const bad of negatives) {
    await assert.rejects(f.open().evidence(run.id, 'joint-report', bad));
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'checked\n');
  assert.equal((await f.open().evidence(run.id, 'joint-report', good)).status, 'passed');
});

test('D joint stale producer cycle is rejected after restart without receipt mutation or program replay', async (t) => {
  const f = await jointFixture(t);
  const run = await f.start();
  assert.equal(run.status, 'waiting');
  const file = path.join(f.data, 'harness', 'runs', `${run.id}.json`),
    before = fs.readFileSync(file, 'utf8');
  const producer = path.join(f.data, 'harness', 'runs', `${f.selection.producers[0].runId}.json`);
  const changed = JSON.parse(fs.readFileSync(producer, 'utf8'));
  changed.cycle = 2;
  changed.attempts.push({ cycle: 2, stages: [{ stageId: 'my-real-stage', status: 'pending' }] });
  fs.writeFileSync(producer, JSON.stringify(changed));
  assert.ok((await f.open().get(run.id))?.quarantineReason);
  await assert.rejects(f.open().evidence(run.id, 'joint-report', f.evidence(run)), /verified/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'checked\n');
});

test('D joint selection and provenance fail closed: empty, duplicate, blocked B1, forged completion, unavailable issuer', async (t) => {
  const f = await jointFixture(t);
  await assert.rejects(f.service.start(f.one, 'empty selection', f.jointWorkflow, { producers: [] }), /nonempty/);
  await assert.rejects(
    f.service.start(f.one, 'duplicate selection', f.jointWorkflow, { producers: [f.selection.producers[0], f.selection.producers[0]] }),
    /Duplicate/,
  );
  const file = path.join(f.data, 'harness', 'runs', `${f.selection.producers[0].runId}.json`),
    original = fs.readFileSync(file, 'utf8');
  const blocked = JSON.parse(original);
  blocked.status = 'blocked';
  blocked.attempts[0].stages[0].status = 'blocked';
  delete blocked.attempts[0].stages[0].agentExecution;
  fs.writeFileSync(file, JSON.stringify(blocked));
  const b1 = await f.start();
  assert.equal(b1.status, 'blocked');
  assert.match(b1.attempts[0].stages[0].message!, /verified/);
  fs.writeFileSync(file, original);
  const forged = JSON.parse(original);
  forged.attempts[0].stages[0].agentExecution.ownerId = 'renderer-forgery';
  fs.writeFileSync(file, JSON.stringify(forged));
  const invalid = await f.start();
  assert.equal(invalid.status, 'blocked');
  assert.match(invalid.attempts[0].stages[0].message!, /verified/);
  fs.writeFileSync(file, original);
  const unavailable = new HarnessService(f.data, f.env, f.reopen());
  assert.equal((await unavailable.start(f.one, 'no issuer', f.jointWorkflow, f.selection)).status, 'blocked');
  assert.equal(fs.existsSync(f.marker), false);
});

test('D joint rejects overlapping changed repositories despite two valid WRITE grants', async (t) => {
  const f = await jointFixture(t, true);
  const file = path.join(f.data, 'harness', 'runs', `${f.selection.producers[1].runId}.json`);
  const producer = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessRun;
  const leases = await f.reopen().allocate({ ...f.target, ...f.selection.producers[1] }, producer.attempts[0].stages[0].assignment!);
  const lease = leases.find((item) => item.repoId === f.ids[0])!;
  fs.writeFileSync(path.join(lease.path, 'overlap.txt'), 'second producer also changed first repo');
  f.g(lease.path, 'add', '.');
  f.g(lease.path, 'commit', '-q', '-m', 'overlap');
  const run = await f.start();
  assert.equal(run.status, 'blocked');
  assert.match(run.attempts[0].stages[0].message!, /write/);
  assert.equal(fs.existsSync(f.marker), false);
});

test('D joint dirty read lease and ACL revocation reject report without mutating waiting receipt', async (t) => {
  const f = await jointFixture(t);
  const run = await f.start();
  assert.equal(run.status, 'waiting');
  const file = path.join(f.data, 'harness', 'runs', `${run.id}.json`),
    before = fs.readFileSync(file, 'utf8');
  const journal = JSON.parse(fs.readFileSync(path.join(f.data, 'project-leases.json'), 'utf8'));
  const check = journal.entries.find(
    (entry: { binding: { executionId: string } }) => entry.binding.executionId === run.joint!.checkExecutionId,
  );
  const artifact = path.join(check.leases[0].path, 'dirty-fixture.txt');
  fs.writeFileSync(artifact, 'uncommitted contamination');
  assert.ok((await f.open().get(run.id))?.quarantineReason);
  await assert.rejects(f.open().evidence(run.id, 'joint-report', f.evidence(run)));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  fs.unlinkSync(artifact); // Only this test's known temporary artifact, never a dependency/source path.
  const access = f.members.getProjectAccess(f.project.projectId);
  await f.members.saveProjectAccess(f.project.projectId, f.project.version, access.accessVersion, {
    executor: Object.fromEntries(f.ids.map((id) => [id, 'write' as const])),
    checks: { [f.ids[0]]: 'read' },
  });
  await assert.rejects(f.open().evidence(run.id, 'joint-report', f.evidence(run)));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'checked\n');
});

test('D joint second producer iteration changes only second OID; old report is rejected and concurrent new reports settle once', async (t) => {
  const f = await jointFixture(t);
  const old = await f.start();
  const ref = f.selection.producers[1];
  const producerFile = path.join(f.data, 'harness', 'runs', `${ref.runId}.json`);
  const producer = JSON.parse(fs.readFileSync(producerFile, 'utf8')) as HarnessRun;
  const executionId = 'synthetic-agent-second-cycle';
  const target = { ...f.target, projectPath: f.two, expectedStageSha: f.originals[1], runId: ref.runId, executionId };
  const scope = await f.reopen().capture(target);
  const leases = await f.reopen().allocate(target, scope);
  const lease = leases.find((item) => item.repoId === f.ids[1])!;
  fs.writeFileSync(path.join(lease.path, 'README.md'), 'candidate 1\n');
  fs.writeFileSync(path.join(lease.path, 'second-iteration.txt'), 'new independent second candidate');
  f.g(lease.path, 'add', '.');
  f.g(lease.path, 'commit', '-q', '-m', 'synthetic second iteration');
  const previousRecord = producer.attempts[0].stages[0].agentExecution!;
  assert.equal(previousRecord.backend, 'core-issued-codex-v1');
  if (previousRecord.backend !== 'core-issued-codex-v1') throw new Error('Expected synthetic isolated receipt');
  const record: AgentExecutionRecord = {
    ...previousRecord,
    executionId,
    attemptId: executionId,
    cycle: 2,
    finishedAt: new Date().toISOString(),
  };
  producer.cycle = 2;
  producer.attempts.push({
    cycle: 2,
    stages: [
      { stageId: 'my-real-stage', status: 'passed', executionId, assignment: scope, agentExecution: record, tools: [], artifacts: [] },
    ],
  });
  fs.writeFileSync(producerFile, JSON.stringify(producer));
  fs.writeFileSync(path.join(f.root, `${executionId}.synthetic-receipt.json`), JSON.stringify(record));
  f.selection.producers[1] = { runId: ref.runId, executionId };
  const current = await f.start();
  assert.equal(old.status, 'waiting');
  assert.equal(current.status, 'waiting');
  assert.equal(old.candidateSha, current.candidateSha);
  assert.notEqual(old.joint!.checkExecutionId, current.joint!.checkExecutionId);
  assert.ok(old.joint?.phase === 'passed' && current.joint?.phase === 'passed');
  assert.equal(old.joint.pins[f.ids[0]], current.joint.pins[f.ids[0]]);
  assert.notEqual(old.joint.pins[f.ids[1]], current.joint.pins[f.ids[1]]);
  const before = fs.readFileSync(path.join(f.data, 'harness', 'runs', `${current.id}.json`), 'utf8');
  await assert.rejects(f.open().evidence(current.id, 'joint-report', f.evidence(old)), /exact checked/);
  assert.equal(fs.readFileSync(path.join(f.data, 'harness', 'runs', `${current.id}.json`), 'utf8'), before);
  const result = await Promise.allSettled([
    f.open().evidence(current.id, 'joint-report', f.evidence(current)),
    f.open().evidence(current.id, 'joint-report', f.evidence(current)),
  ]);
  assert.equal(result.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(result.filter((item) => item.status === 'rejected').length, 1);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'checked\nchecked\n');
});

test('D2 scoped workspace discovery includes actual producer member2 while default history stays member1', async (t) => {
  const f = await jointFixture(t);
  await f.members.attachProject(f.unknown);
  const core = new Orchestrator({
    dataDir: f.data,
    env: f.env,
    promptsDir: path.resolve('core/prompts'),
    getSettings: () => ({ toolPaths: { git: 'git' } }) as CoreSettings,
  });
  const other = JSON.parse(fs.readFileSync(path.join(f.data, 'harness', 'runs', `${f.selection.producers[0].runId}.json`), 'utf8'));
  other.id = 'foreign-project-producer';
  other.projectPath = f.unknown;
  fs.writeFileSync(path.join(f.data, 'harness', 'runs', `${other.id}.json`), JSON.stringify(other));
  assert.deepEqual(
    (await core.listHarnessRuns(f.one)).map((run) => run.id),
    [f.selection.producers[0].runId],
  );
  const workspace = await core.listHarnessRuns(f.one, { scope: 'project-members' });
  assert.deepEqual(workspace.map((run) => run.id).sort(), f.selection.producers.map((p) => p.runId).sort());
  assert.equal(workspace.find((run) => run.id === f.selection.producers[1].runId)!.projectPath, f.two);
  const run = await f.start();
  assert.equal(run.status, 'waiting');
});

test('D2 partial persisted joint markers never fall back to valid legacy get or retry', async (t) => {
  const f = await fixture(t);
  const service = new HarnessService(f.data, f.env, f.reopen());
  const legacy = await service.start(f.one, 'legacy blocked assignment remains readable', workflow());
  assert.equal((await service.get(legacy.id))?.status, 'blocked');
  const file = path.join(f.data, 'harness', 'runs', `${legacy.id}.json`),
    original = fs.readFileSync(file, 'utf8');
  const mutations = [
    (run: Record<string, unknown>) => {
      run.joint = null;
    },
    (run: Record<string, unknown>) => {
      run.selection = null;
    },
    (run: HarnessRun) => {
      Object.assign(run.attempts[0], { joint: null });
    },
    (run: HarnessRun) => {
      Object.assign(run.attempts[0].stages[0], { jointCheck: null });
    },
    (run: HarnessRun) => {
      Object.assign(run.attempts[0].stages[0], { evidence: { joint: null } });
    },
  ];
  for (const mutate of mutations) {
    const corrupt = JSON.parse(original);
    mutate(corrupt);
    const bytes = JSON.stringify(corrupt);
    fs.writeFileSync(file, bytes);
    await assert.rejects(service.get(legacy.id));
    await assert.rejects(service.retry(legacy.id));
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  }
  fs.writeFileSync(file, original);
  assert.equal((await service.get(legacy.id))?.status, 'blocked');
});

test('D2 preparing requires string check identity and no dispatched rows or terminal receipts', async (t) => {
  const f = await jointFixture(t);
  const ready = await f.start();
  assert.equal(ready.status, 'waiting');
  const file = path.join(f.data, 'harness', 'runs', `${ready.id}.json`),
    original = fs.readFileSync(file, 'utf8');
  const seed = JSON.parse(original);
  seed.status = 'blocked';
  delete seed.candidateSha;
  seed.joint = { phase: 'preparing', cycle: 1, checkExecutionId: 'valid-preparing-id' };
  seed.attempts[0].stages = seed.attempts[0].stages.map((row: { stageId: string }) => ({
    stageId: row.stageId,
    status: 'pending',
    tools: [],
    artifacts: [],
  }));
  seed.attempts[0].stages[0].status = 'blocked';
  fs.writeFileSync(file, JSON.stringify(seed));
  assert.equal((await f.open().get(ready.id))?.status, 'blocked');
  for (const mutate of [
    (run: typeof seed) => {
      delete run.joint.checkExecutionId;
    },
    (run: typeof seed) => {
      run.joint.checkExecutionId = null;
    },
    (run: typeof seed) => {
      run.joint.receipt = JSON.parse(original).joint.receipt;
    },
    (run: typeof seed) => {
      run.attempts[0].stages[0] = JSON.parse(original).attempts[0].stages[0];
    },
  ]) {
    const corrupt = structuredClone(seed);
    mutate(corrupt);
    const bytes = JSON.stringify(corrupt);
    fs.writeFileSync(file, bytes);
    await assert.rejects(f.open().get(ready.id));
    await assert.rejects(f.open().retry(ready.id));
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  }
  fs.writeFileSync(file, original);
  assert.equal((await f.open().evidence(ready.id, 'joint-report', { ...f.evidence(ready), verdict: 'fail' })).status, 'failed');
  const retried = await f.open().retry(ready.id);
  assert.equal(retried.cycle, 2);
  assert.equal(retried.status, 'waiting');
  assert.equal(retried.attempts[0].stages[0].jointCheck?.checkExecutionId, ready.joint!.checkExecutionId);
  assert.equal(retried.attempts[0].stages[1].evidence?.verdict, 'fail');
  assert.equal((await f.open().get(ready.id))?.attempts.length, 2);
});

test('D2 actual timeout, lost-output write callback and confirmed nonzero persist distinct restart states', async (t) => {
  const f = await jointFixture(t);
  for (const kind of ['timeout', 'lost-output', 'callback', 'nonzero'] as const) {
    const config = structuredClone(f.jointWorkflow);
    const stage = config.stages[0];
    assert.equal(stage.kind, 'program');
    if (stage.kind !== 'program') throw new Error('program');
    stage.args = [
      '-e',
      kind === 'timeout'
        ? 'setTimeout(()=>{},10000)'
        : kind === 'nonzero'
          ? 'process.exit(7)'
          : kind === 'lost-output'
            ? 'process.stdout.write(Buffer.from([255]))'
            : 'console.log("actual callback event")',
    ];
    stage.timeoutMs = kind === 'timeout' ? 100 : 10000;
    await f.service.saveWorkflow(f.one, config);
    const rename = fs.renameSync;
    let injected = false;
    if (kind === 'callback')
      fs.renameSync = (...args: Parameters<typeof fs.renameSync>) => {
        if (!injected && String(args[1]).includes(path.join('harness', 'runs'))) {
          const candidate = JSON.parse(fs.readFileSync(args[0], 'utf8'));
          if (candidate.joint?.phase === 'issued' && candidate.attempts.at(-1)?.stages[0].events?.length) {
            injected = true;
            throw new Error('first actual output receipt write failure');
          }
        }
        return rename(...args);
      };
    let run: HarnessRun;
    try {
      run = await f.service.start(f.one, `D2 ${kind}`, config, f.selection);
    } finally {
      fs.renameSync = rename;
    }
    const row = run.attempts[0].stages[0];
    if (kind === 'nonzero') {
      assert.equal(run.status, 'failed');
      assert.equal(row.exitCode, 7);
      assert.equal(row.unknown, undefined);
      assert.equal(run.joint?.phase, 'prepared');
    } else {
      assert.equal(run.status, 'interrupted');
      assert.equal(row.unknown, true);
      assert.equal(run.joint?.phase, 'issued');
      assert.match(
        row.message!,
        kind === 'timeout' ? /timed out/ : kind === 'lost-output' ? /encoding/ : /first actual output receipt write failure/,
      );
      if (kind === 'callback') assert.equal(injected, true);
    }
    const reopened = await f.open().get(run.id);
    assert.equal(reopened?.status, run.status);
    assert.equal(reopened?.attempts[0].stages[0].message, row.message);
    if (kind !== 'nonzero') {
      const before = fs.readFileSync(path.join(f.data, 'harness', 'runs', `${run.id}.json`), 'utf8');
      await assert.rejects(f.open().retry(run.id), /Unknown joint/);
      assert.equal(fs.readFileSync(path.join(f.data, 'harness', 'runs', `${run.id}.json`), 'utf8'), before);
    }
  }
});

for (const phase of ['prepared', 'issued'] as const)
  test(`D3 ${phase} cannot become success by changing only stored run status`, async (t) => {
    const f = await jointFixture(t);
    const config = structuredClone(f.jointWorkflow);
    const stage = config.stages[0];
    if (stage.kind !== 'program') throw new Error('program');
    stage.args = ['-e', phase === 'prepared' ? 'process.exit(7)' : 'setTimeout(()=>{},10000)'];
    stage.timeoutMs = phase === 'issued' ? 100 : 10000;
    await f.service.saveWorkflow(f.one, config);
    const run = await f.service.start(f.one, `D3 ${phase}`, config, f.selection);
    assert.equal(run.joint?.phase, phase);
    assert.equal(run.status, phase === 'prepared' ? 'failed' : 'interrupted');
    assert.equal((await f.open().get(run.id))?.status, run.status);
    const file = path.join(f.data, 'harness', 'runs', `${run.id}.json`),
      original = fs.readFileSync(file, 'utf8');
    for (const status of ['passed', 'waiting'] as const) {
      const corrupt = JSON.parse(original);
      corrupt.status = status;
      const bytes = JSON.stringify(corrupt);
      fs.writeFileSync(file, bytes);
      await assert.rejects(f.open().get(run.id));
      await assert.rejects(f.open().retry(run.id));
      assert.equal(fs.readFileSync(file, 'utf8'), bytes);
    }
    fs.writeFileSync(file, original);
    assert.equal((await f.open().get(run.id))?.status, run.status);
    if (phase === 'issued') {
      await f.service.saveWorkflow(f.one, f.jointWorkflow);
      const complete = await f.start();
      assert.equal(complete.status, 'waiting');
      const accepted = await f.open().evidence(complete.id, 'joint-report', f.evidence(complete));
      assert.equal(accepted.status, 'passed');
      assert.equal((await f.open().get(complete.id))?.status, 'passed');
    }
  });

test('Windows backend optional schema is exact, portable on read, and rejects non-Windows before capture', async (t) => {
  const config = workflow();
  const stage = config.stages[0];
  if (stage.kind !== 'agent') throw new Error('Expected agent');
  stage.runtime = { kind: 'purpleflow', model: 'gpt-6.1-sol', effort: 'high', instructions: '', access: 'builtin-read-only' };
  assert.deepEqual(validateHarnessWorkflow(config), config);
  stage.runtime.windowsSandbox = 'elevated';
  assert.deepEqual(validateHarnessWorkflow(structuredClone(config)), config);
  for (const windowsSandbox of [undefined, null, 'disabled', 'elevated\nmalicious=true']) {
    const invalid = structuredClone(config);
    Object.assign((invalid.stages[0] as typeof stage).runtime!, { windowsSandbox });
    assert.throws(() => validateHarnessWorkflow(invalid), /Invalid ordinary runtime/);
  }
  const extra = structuredClone(config);
  Object.assign((extra.stages[0] as typeof stage).runtime!, { unexpected: true });
  assert.throws(() => validateHarnessWorkflow(extra), /Invalid ordinary runtime/);
  const f = await fixture(t);
  await new HarnessService(f.data, f.env).saveWorkflow(f.one, config);
  const reopened = await new HarnessService(f.data, f.env).getWorkflow(f.one);
  assert.deepEqual(reopened, config);
  assert.deepEqual(structuredClone(reopened), config);
  let captured = 0;
  let allocated = 0;
  const assignments = f.reopen();
  assignments.allocate = async () => {
    allocated++;
    throw new Error('must not allocate');
  };
  assignments.capture = async () => {
    captured++;
    throw new Error('must not capture');
  };
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    await assert.rejects(new HarnessService(f.data, f.env, assignments).begin(f.one, 'Unsupported platform', config), /requires Windows/);
    assert.equal(captured, 0);
    assert.equal(allocated, 0);
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

test('D13 joint known failures retry through cycle seven and reopen without replaying unknown outcome', { timeout: 120000 }, async (t) => {
  const f = await jointFixture(t);
  let run = await f.start();
  const firstEvidence = f.evidence(run);
  for (let cycle = 1; cycle <= 6; cycle++) {
    assert.equal(run.cycle, cycle);
    const failed = await f.open().evidence(run.id, 'joint-report', { ...f.evidence(run), verdict: 'fail' });
    const history = structuredClone(failed.attempts);
    const previousCheck = failed.joint!.checkExecutionId;
    assert.equal((await f.open().get(run.id))?.cycle, cycle);
    run = await f.open().retry(run.id);
    assert.equal(run.id, failed.id);
    assert.equal(run.cycle, cycle + 1);
    assert.equal(run.status, 'waiting');
    assert.notEqual(run.joint!.checkExecutionId, previousCheck);
    assert.deepEqual(run.attempts.slice(0, cycle), history);
  }
  assert.equal(run.attempts.length, 7);
  assert.equal((await f.open().get(run.id))?.cycle, 7);
  assert.equal((await f.open().list(f.one)).find((item) => item.id === run.id)?.cycle, 7);
  await assert.rejects(f.open().evidence(run.id, 'joint-report', firstEvidence));
  const file = path.join(f.data, 'harness', 'runs', run.id + '.json');
  const valid = fs.readFileSync(file, 'utf8');
  const malformed = JSON.parse(valid);
  delete malformed.selection;
  fs.writeFileSync(file, JSON.stringify(malformed));
  await assert.rejects(f.open().get(run.id));
  const unknown = JSON.parse(valid);
  unknown.status = 'interrupted';
  delete unknown.candidateSha;
  unknown.joint.phase = 'issued';
  delete unknown.joint.receipt;
  unknown.attempts.at(-1).stages = unknown.workflow.stages.map((stage: { id: string }, index: number) => ({
    stageId: stage.id,
    status: index === 0 ? 'interrupted' : 'pending',
    tools: [],
    artifacts: [],
    ...(index === 0 ? { unknown: true, executionId: unknown.joint.checkExecutionId } : {}),
  }));
  fs.writeFileSync(file, JSON.stringify(unknown));
  const count = fs.readFileSync(f.marker, 'utf8');
  assert.equal((await f.open().get(run.id))?.status, 'interrupted');
  await assert.rejects(f.open().retry(run.id), /Unknown joint/);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), count);
});

test('joint program waits on an instruction, then checks the exact candidate once after the scoped owner answer', async (t) => {
  const f = await jointFixture(t, false, true);
  const run = await f.start();
  assert.equal(run.status, 'waiting');
  assert.equal(run.joint?.phase, 'prepared');
  assert.equal(fs.existsSync(f.marker), false);
  assert.equal((await f.open().get(run.id))!.status, 'waiting');
  const questions = await f.instructionPort!.questions(f.one, run, 1);
  const question = questions.questions[0]!;
  const checkId = run.attempts[0]!.stages[0]!.executionId!;
  const candidate = structuredClone(run.joint!);
  await f.open().answerInstruction(f.one, run.id, 1, checkId, question.id, questions.revision, true);
  const completed = await terminal({ getHarnessRun: (id) => f.open().get(id) }, run.id);
  assert.equal(completed.status, 'waiting', JSON.stringify(completed.attempts));
  assert.equal(completed.joint?.phase, 'passed');
  assert.equal(completed.joint?.checkExecutionId, checkId);
  if (completed.joint?.phase !== 'passed') throw new Error('Expected sealed candidates');
  assert.deepEqual(completed.joint.pins, candidate.pins);
  assert.equal(completed.joint.key, candidate.key);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'checked\n');
  await assert.rejects(f.open().answerInstruction(f.one, run.id, 1, checkId, question.id, questions.revision, true), /waiting/);
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'checked\n');
  assert.equal((await f.open().evidence(run.id, 'joint-report', f.evidence(completed))).status, 'passed');
  const denied = await f.start();
  const deniedQuestions = await f.instructionPort!.questions(f.one, denied, 1);
  const refused = await f
    .open()
    .answerInstruction(
      f.one,
      denied.id,
      1,
      denied.attempts[0]!.stages[0]!.executionId!,
      deniedQuestions.questions[0]!.id,
      deniedQuestions.revision,
      false,
    );
  assert.equal(refused.status, 'blocked');
  assert.equal(fs.readFileSync(f.marker, 'utf8'), 'checked\n');
});
