import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Orchestrator } from './orchestrator.js';
import { launchQueued } from './engine.js';
import type { CoreSettings, RunFile } from './types.js';
import type { Tools } from './runtime.js';
import { sourcePackageDirectory } from './services/job-source-tasks.js';
import { runRole } from './services/agents.js';
import { JobSourceRunError } from './services/job-source-run.js';
import { ensureProfile, knowledgeOf } from './services/projects.js';
import { runChecks } from './stages/checks.js';

async function fixture(t: { after(callback: () => void | Promise<void>): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-task-host-'));
  const repo = path.join(root, 'repo'),
    dataDir = path.join(root, 'profile');
  fs.mkdirSync(repo);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\nname=Task Host\nemail=fixture@example.invalid\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { env, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'Task host fixture');
  git('add', '.');
  git('commit', '-qm', 'Initial');
  const settings = {
    toolPaths: { git: 'git' },
    maxParallel: 1,
    models: {},
    proxy: {},
    testTimeoutMin: 1,
    enabledAgents: ['codex'],
    agents: { planner: 'codex', executor: 'codex', reviewer: 'codex', scan: 'codex' },
  } as unknown as CoreSettings;
  let models = 0;
  const open = () => {
    const core = new Orchestrator({
      dataDir,
      promptsDir: path.resolve('core/prompts'),
      env,
      getSettings: () => settings,
      runners: {
        codex: async () => {
          models++;
          throw new Error('No model expected');
        },
      },
    });
    core.kernel.hasTool = async () => false;
    core.kernel.tools = async () =>
      ({
        git: 'git',
        openspec: process.execPath,
        codex: process.execPath,
        claude: process.execPath,
        opencode: process.execPath,
        agy: process.execPath,
      }) satisfies Tools;
    return core;
  };
  let core = open();
  const project = await core.attachProject(repo);
  const occupied: RunFile = {
    version: 2,
    id: randomUUID(),
    changeId: 'occupy',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'running',
    workspace: 'worktree',
    workspacePending: true,
    projectPath: repo,
    worktreePath: path.join(dataDir, 'occupied'),
    title: 'Occupied',
    task: 'Fixture',
    branch: 'fixture',
    baseCommit: git('rev-parse', 'HEAD'),
    testCommand: '',
    attempts: [],
    mode: 'task',
    next: 'plan',
    implAttemptsUsed: 0,
    models: { planner: '', executor: '', reviewer: '' },
    agents: { planner: 'codex', executor: 'codex', reviewer: 'codex' },
    planRetries: 0,
    implAttemptsLimit: 3,
    tests: [],
    reviews: [],
    gates: [],
    totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  core.kernel.store.save(occupied);
  const close = async () => {
    await core.closeBackground();
    core.kernel.closeMemoryServices();
  };
  t.after(async () => {
    await close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const initial = await core.getJobSearchWorkspace(project.projectId);
  const saved = await core.applyJobSearchCommand(project.projectId, {
    kind: 'saveSource',
    expectedRevision: initial.revision,
    input: {
      address: 'https://new-site.example.invalid/',
      desiredOperations: ['search', 'read-recruiter-messages'],
      existingConnectionId: null,
    },
  });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const source = (await core.getJobSearchWorkspace(project.projectId)).sourceWorkspace.sources[0];
  const prepare = async () => {
    const view = await core.getJobSearchWorkspace(project.projectId);
    return core.applyJobSearchCommand(project.projectId, {
      kind: 'prepareSourcePackage',
      source: { id: source.id, version: source.version },
      reason: 'Add a supported local tested adapter',
      expectedRevision: view.revision,
    });
  };
  return {
    root,
    repo,
    dataDir,
    project,
    source,
    get core() {
      return core;
    },
    prepare,
    models: () => models,
    reopen: async () => {
      await close();
      core = open();
    },
  };
}

test('owner source command reserves one coding RunFile in existing pipeline and reopens without another start', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.prepare()).ok, true);
  let view = await f.core.getJobSearchWorkspace(f.project.projectId);
  const task = view.sourceWorkspaceView.sources[0].taskRef!;
  assert.equal(task.kind, 'harness');
  assert.equal(task.state, 'running');
  const run = await f.core.getRun(task.id);
  assert.ok(run);
  assert.equal(run.mode, 'task');
  assert.equal(run.workspace, 'worktree');
  assert.equal(run.status, 'queued');
  assert.ok(run.sourcePackage?.authorityHash);
  assert.equal(run.sourcePackage.projectId, f.project.projectId);
  assert.equal(run.envFiles?.length, 0);
  assert.ok(run.task.includes(sourcePackageDirectory({ id: f.source.id, version: f.source.version })));
  assert.equal(run.task.includes('profiles'), false);
  assert.equal(fs.existsSync(run.worktreePath), false);
  assert.equal(f.models(), 0);
  await f.prepare();
  await f.reopen();
  await f.prepare();
  view = await f.core.getJobSearchWorkspace(f.project.projectId);
  assert.equal(view.sourceWorkspaceView.sources[0].taskRef?.id, task.id);
  assert.equal(f.core.kernel.store.allBackups().filter((run) => run.sourcePackage).length, 1);
  assert.equal(f.models(), 0);
  const indexFile = path.join(f.dataDir, 'runs.json'),
    index = fs.readFileSync(indexFile, 'utf8');
  fs.writeFileSync(indexFile, '[]');
  assert.equal((await f.core.getRun(task.id))?.id, task.id, 'The existing run screen can open an assigned task even after index loss');
  fs.writeFileSync(indexFile, index);
  const queued = f.core.kernel.store.readProfileRun(task.id);
  assert.equal(queued.state, 'found');
  if (queued.state !== 'found') assert.fail();
  const profileFile = path.join(f.dataDir, 'runs', `${task.id}.json`);
  fs.renameSync(profileFile, `${profileFile}.held`);
  try {
    assert.throws(() => f.core.kernel.exec(queued.run, process.execPath, ['-e', 'process.exit(0)'], 1), JobSourceRunError);
    const savedIndex = fs.readFileSync(indexFile);
    fs.writeFileSync(indexFile, '[]');
    f.core.kernel.preparing.add(queued.run.id);
    try {
      assert.throws(() => f.core.kernel.sourcePackageAuthority!(queued.run), JobSourceRunError);
    } finally {
      f.core.kernel.preparing.delete(queued.run.id);
      fs.writeFileSync(indexFile, savedIndex);
    }
  } finally {
    fs.renameSync(`${profileFile}.held`, profileFile);
  }
  const tools = f.core.kernel.tools;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.core.kernel.tools = async (need) => {
    await waiting;
    return tools(need);
  };
  const pendingRole = runRole(f.core.kernel, queued.run, 'executor', { prompt: 'Synthetic role that must not start' });
  const access = await f.core.getProjectAccess(f.project.projectId);
  await f.core.saveProjectAccess(f.project.projectId, access.memberVersion, access.accessVersion, {});
  release();
  await assert.rejects(pendingRole, (error) => error instanceof JobSourceRunError && error.code === 'SOURCE_TASK_UNAVAILABLE');
  f.core.kernel.tools = tools;
  assert.throws(() => f.core.kernel.exec(queued.run, process.execPath, ['-e', 'process.exit(0)'], 1), JobSourceRunError);
  await launchQueued(f.core.kernel, queued.run);
  const held = f.core.kernel.store.readProfileRun(task.id);
  assert.equal(held.state, 'found');
  if (held.state !== 'found') assert.fail();
  assert.equal(held.run.status, 'stopped');
  assert.equal(fs.existsSync(held.run.worktreePath), false);
  assert.equal(f.models(), 0);
});

for (const timing of ['dispatch', 'publication', 'stop'] as const)
  test(`source project scan checks owner authority at ${timing}`, async (t) => {
    const f = await fixture(t);
    await f.prepare();
    const ref = (await f.core.getJobSearchWorkspace(f.project.projectId)).sourceWorkspaceView.sources[0].taskRef!;
    const run = (await f.core.getRun(ref.id))!;
    f.core.kernel.hasTool = async () => true;
    const revoke = async () => {
      const access = await f.core.getProjectAccess(f.project.projectId);
      await f.core.saveProjectAccess(f.project.projectId, access.memberVersion, access.accessVersion, {});
    };
    let fakeCalls = 0;
    if (timing === 'dispatch') {
      const tools = f.core.kernel.tools;
      f.core.kernel.tools = async (need) => {
        await revoke();
        return tools(need);
      };
    } else {
      f.core.kernel.codex = async () => {
        fakeCalls++;
        if (timing === 'stop') f.core.kernel.cancelBackground(run.id);
        else await revoke();
        return { ok: true, text: 'SYNTHETIC_PROFILE_MUST_NOT_BE_SAVED', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      };
    }
    await assert.rejects(
      ensureProfile(f.core.kernel, run, { stage: 'clarify', attempt: 1, startedAt: new Date().toISOString(), status: 'running' }),
    );
    assert.equal(knowledgeOf(f.core.kernel, f.repo).profile, undefined);
    assert.equal(fakeCalls, timing === 'dispatch' ? 0 : 1);
    assert.equal(f.models(), 0);
  });

test('lost first RunFile after the source claim stays unknown across repeat and host restart without a new ID', async (t) => {
  const f = await fixture(t);
  f.core.kernel.tools = async () => {
    throw new Error('Synthetic missing workflow tool');
  };
  assert.equal((await f.prepare()).ok, true);
  const before = (await f.core.getJobSearchWorkspace(f.project.projectId)).sourceWorkspaceView.sources[0].taskRef!;
  assert.equal(before.state, 'unknown');
  assert.equal(await f.core.getRun(before.id), null);
  await f.prepare();
  await f.reopen();
  await f.prepare();
  const after = (await f.core.getJobSearchWorkspace(f.project.projectId)).sourceWorkspaceView.sources[0].taskRef!;
  assert.equal(after.id, before.id);
  assert.equal(after.state, 'unknown');
  assert.equal(f.core.kernel.store.allBackups().filter((run) => run.sourcePackage).length, 0);
  assert.equal(f.models(), 0);
});

test('prepared task readiness references the exact committed package and recorded local checks, never worker-file claims', async (t) => {
  const f = await fixture(t);
  await f.prepare();
  const first = (await f.core.getJobSearchWorkspace(f.project.projectId)).sourceWorkspaceView.sources[0].taskRef!;
  const saved = f.core.kernel.store.readProfileRun(first.id);
  assert.equal(saved.state, 'found');
  if (saved.state !== 'found') assert.fail();
  const directory = sourcePackageDirectory({ id: f.source.id, version: f.source.version });
  const run = saved.run;
  execFileSync('git', ['-C', f.repo, 'worktree', 'add', '-b', run.branch, run.worktreePath, run.baseCommit], { windowsHide: true });
  const at = path.join(run.worktreePath, ...directory.split('/'));
  fs.mkdirSync(at, { recursive: true });
  const empty = { type: 'object', properties: {}, required: [], additionalProperties: false };
  const operation = (id: string) => ({
    id,
    title: id,
    access: 'read',
    capability: 'site.read',
    input: empty,
    output: empty,
    secrets: { preflight: [], execute: [], status: [] },
    timeoutMs: 1000,
    retry: { intervalMs: 1000, limit: 0 },
    status: false,
    events: [],
    idempotency: 'none',
    cancelOperation: null,
    artifacts: [],
  });
  fs.writeFileSync(
    path.join(at, 'adapter.json'),
    JSON.stringify({
      protocol: 1,
      id: 'prepared-source-fixture',
      version: '1.0.0',
      title: 'Prepared fixture',
      runtime: 'node',
      entry: 'adapter.cjs',
      files: ['adapter.cjs', 'job-source.json'],
      args: [],
      dependencies: [],
      secretNames: [],
      config: empty,
      operations: [operation('search'), operation('messages')],
    }),
  );
  fs.writeFileSync(path.join(at, 'adapter.cjs'), '// Not executed by this metadata control\n');
  fs.writeFileSync(
    path.join(at, 'job-source.json'),
    JSON.stringify({
      contractVersion: 1,
      operations: [
        ['search', 'search', 'vacancies'],
        ['messages', 'read-recruiter-messages', 'messages'],
      ].map(([operationId, jobOperation, streamId]) => ({
        providerId: 'new-site-fixture',
        destination: 'https://new-site.example.invalid/',
        operationId,
        jobOperation,
        access: 'read',
        capability: 'site.read',
        logicalSourceId: `fixture-${streamId}`,
        streamId,
        normalizerVersion: 'harness-job-page-v1',
        proofContractId: 'unqualified-fixture-v1',
      })),
    }),
  );
  fs.writeFileSync(
    path.join(at, 'source.test.cjs'),
    "require('node:test').test('local source fixture',()=>require('node:assert/strict').equal(1,1));\n",
  );
  run.lintCommand = `"${process.execPath}" -e "process.exit(0)"`;
  const savedContext = f.core.kernel.opts.env.NODE_TEST_CONTEXT;
  delete f.core.kernel.opts.env.NODE_TEST_CONTEXT;
  let checks;
  try {
    checks = await runChecks(f.core.kernel, run);
  } finally {
    if (savedContext !== undefined) f.core.kernel.opts.env.NODE_TEST_CONTEXT = savedContext;
  }
  assert.equal(checks.result.passed, true);
  assert.equal(checks.result.checks?.length, 2);
  assert.ok(checks.result.checks?.find((check) => check.kind === 'test')?.sourcePackage);
  assert.match(checks.result.output, /# tests 1/);
  assert.match(checks.result.output, /# pass 1/);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(f.root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', run.worktreePath, ...args], { env, windowsHide: true, encoding: 'utf8' }).trim();
  git('add', '.');
  git('commit', '-qm', 'Prepared package fixture');
  const sha = git('rev-parse', 'HEAD');
  run.status = 'finished';
  run.commit = sha;
  run.tests = [checks.result];
  f.core.kernel.store.save(run);
  await f.prepare();
  let view = await f.core.getJobSearchWorkspace(f.project.projectId);
  assert.equal(view.sourceWorkspaceView.sources[0].taskRef?.state, 'ready');
  assert.equal(view.sourceWorkspaceView.sources[0].taskRef?.resultSha, sha);
  assert.notEqual(
    view.sourceWorkspaceView.sources[0].operations[0].state,
    'qualified',
    'A prepared package never self-qualifies its provider',
  );
  const replacementTest = path.join(at, 'source.test.cjs'),
    originalReplacementTest = fs.readFileSync(replacementTest);
  fs.appendFileSync(replacementTest, '// Replacement tree must not alter the recorded commit identity\n');
  git('add', '.');
  git('commit', '-qm', 'Local replacement tree');
  const replacement = git('rev-parse', 'HEAD');
  git('replace', sha, replacement);
  try {
    assert.match(git('show', `${sha}:${directory}/source.test.cjs`), /Replacement tree/);
    await f.prepare();
    view = await f.core.getJobSearchWorkspace(f.project.projectId);
    assert.equal(view.sourceWorkspaceView.sources[0].taskRef?.state, 'ready');
    assert.equal(
      view.sourceWorkspaceView.sources[0].taskRef?.resultSha,
      sha,
      'Proof must read the original immutable commit, not its local replacement tree',
    );
  } finally {
    git('replace', '-d', sha);
    fs.writeFileSync(replacementTest, originalReplacementTest);
  }
  fs.writeFileSync(path.join(at, 'adapter.cjs'), '// Uncommitted worker claim\n');
  await f.prepare();
  view = await f.core.getJobSearchWorkspace(f.project.projectId);
  assert.equal(view.sourceWorkspaceView.sources[0].taskRef?.resultSha, sha, 'Lookup reads immutable commit content');
  fs.writeFileSync(path.join(at, 'adapter.cjs'), '// Not executed by this metadata control\n');
  const testFile = path.join(at, 'source.test.cjs'),
    originalTest = fs.readFileSync(testFile);
  fs.appendFileSync(
    testFile,
    `require('node:fs').appendFileSync(${JSON.stringify(`${directory}/adapter.cjs`)}, '// Changed during check\\n');\n`,
  );
  delete f.core.kernel.opts.env.NODE_TEST_CONTEXT;
  let mutated;
  try {
    mutated = await runChecks(f.core.kernel, run);
  } finally {
    if (savedContext !== undefined) f.core.kernel.opts.env.NODE_TEST_CONTEXT = savedContext;
  }
  assert.equal(mutated.result.passed, true);
  assert.equal(
    mutated.result.checks?.find((check) => check.kind === 'test')?.sourcePackage,
    undefined,
    'A passing test that changes package bytes cannot certify those bytes',
  );
  fs.writeFileSync(path.join(at, 'adapter.cjs'), '// Not executed by this metadata control\n');
  fs.writeFileSync(testFile, originalTest);
  fs.appendFileSync(testFile, '// Edited AFTER successful check\n');
  git('add', '.');
  git('commit', '-qm', 'Unverified test edit');
  run.commit = git('rev-parse', 'HEAD');
  f.core.kernel.store.save(run);
  await f.prepare();
  view = await f.core.getJobSearchWorkspace(f.project.projectId);
  assert.equal(view.sourceWorkspaceView.sources[0].taskRef?.state, 'unknown', 'Old test evidence cannot certify a later package/test edit');
  fs.writeFileSync(testFile, originalTest);
  fs.rmSync(path.join(at, 'adapter.cjs'));
  git('add', '-u');
  git('commit', '-qm', 'Missing declared file fixture');
  run.commit = git('rev-parse', 'HEAD');
  f.core.kernel.store.save(run);
  await f.prepare();
  view = await f.core.getJobSearchWorkspace(f.project.projectId);
  assert.equal(view.sourceWorkspaceView.sources[0].taskRef?.state, 'unknown', 'A missing declared committed file cannot be ready');
  assert.ok(
    view.sourceWorkspace.links.some((link) => link.kind === 'task' && link.task?.resultSha === sha),
    'Previous SHA history is retained',
  );
  assert.equal(f.models(), 0);
});
