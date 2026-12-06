import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Kernel } from './kernel.js';
import { RunStore } from './store.js';
import { start, launchQueued } from './engine.js';
import type { CoreSettings, RunFile, StartRunInput } from './types.js';
import type { Tools } from './runtime.js';
import type { JobSourceRunStart } from './model/job-search-source-run.js';
import { JobSourceRunError } from './services/job-source-run.js';

function fixture(t: { after(callback: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-run-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const repo = path.join(root, 'repo'),
    dataDir = path.join(root, 'profile');
  fs.mkdirSync(repo);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\nname=Task Fixture\nemail=fixture@example.invalid\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { env, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'Task fixture');
  git('add', '.');
  git('commit', '-qm', 'Initial');
  const settings = {
    toolPaths: {},
    maxParallel: 1,
    enabledAgents: ['codex'],
    agents: { planner: 'codex', executor: 'codex', reviewer: 'codex' },
  } as unknown as CoreSettings;
  let models = 0;
  const k = new Kernel({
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
  const tools = {
    git: 'git',
    openspec: process.execPath,
    codex: process.execPath,
    claude: process.execPath,
    opencode: process.execPath,
    agy: process.execPath,
  } satisfies Tools;
  k.tools = async () => tools;
  const input: StartRunInput = {
    projectPath: repo,
    task: 'Prepare a bounded source package',
    testCommand: '',
    mode: 'task',
    workspace: 'worktree',
    envFiles: [],
  };
  const source: JobSourceRunStart = {
    id: randomUUID(),
    identity: {
      version: 1,
      projectId: randomUUID(),
      source: { id: randomUUID(), version: 1 },
      requestKey: randomUUID(),
      requestHash: 'a'.repeat(64),
    },
  };
  return { root, repo, dataDir, k, input, source, models: () => models };
}
function dummyRun(f: ReturnType<typeof fixture>): RunFile {
  return {
    version: 2,
    id: randomUUID(),
    changeId: 'occupy',
    createdAt: new Date().toISOString(),
    status: 'running',
    workspace: 'worktree',
    workspacePending: true,
    projectPath: f.repo,
    worktreePath: path.join(f.dataDir, 'occupied'),
    title: 'Occupied',
    task: 'Fixture task',
    branch: 'fixture',
    baseCommit: 'a'.repeat(40),
    models: { planner: '', executor: '', reviewer: '' },
    agents: { planner: 'codex', executor: 'codex', reviewer: 'codex' },
    planRetries: 0,
    implAttemptsLimit: 3,
    tests: [],
    reviews: [],
    gates: [],
    updatedAt: new Date().toISOString(),
    testCommand: '',
    attempts: [],
    mode: 'task',
    next: 'plan',
    implAttemptsUsed: 0,
    totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

test('assigned source run is saved once before workspace creation and duplicate/concurrent starts only discover the same ID', async (t) => {
  const f = fixture(t);
  f.k.store.save(dummyRun(f));
  let admissions = 0;
  f.k.sourcePackageAuthority = (run) => {
    admissions++;
    assert.deepEqual(run.sourcePackage, f.source.identity);
    assert.equal(f.k.store.readProfileRun(run.id).state, 'missing');
  };
  const ids = await Promise.all([start(f.k, f.input, f.source), start(f.k, f.input, f.source)]);
  assert.deepEqual(ids, [f.source.id, f.source.id]);
  assert.equal(admissions, 1);
  const saved = f.k.store.readProfileRun(f.source.id);
  assert.equal(saved.state, 'found');
  if (saved.state !== 'found') assert.fail();
  assert.equal(saved.run.status, 'queued');
  assert.deepEqual(saved.run.sourcePackage, f.source.identity);
  assert.equal(saved.run.workspacePending, true);
  assert.equal(fs.existsSync(saved.run.worktreePath), false);
  assert.equal(f.models(), 0);
  const original = fs.readFileSync(path.join(f.dataDir, 'runs', `${f.source.id}.json`), 'utf8');
  await start(f.k, f.input, f.source);
  assert.equal(fs.readFileSync(path.join(f.dataDir, 'runs', `${f.source.id}.json`), 'utf8'), original);
  await assert.rejects(
    start(f.k, f.input, { ...f.source, identity: { ...f.source.identity, requestHash: 'b'.repeat(64) } }),
    (error) => error instanceof JobSourceRunError && error.code === 'SOURCE_TASK_UNKNOWN',
  );
  f.k.sourcePackageAuthority = undefined;
  await launchQueued(f.k, saved.run);
  const blocked = f.k.store.readProfileRun(f.source.id);
  assert.equal(blocked.state, 'found');
  if (blocked.state !== 'found') assert.fail();
  assert.equal(blocked.run.status, 'stopped');
  assert.equal(fs.existsSync(saved.run.worktreePath), false);
  assert.equal(f.models(), 0);
});

test('workspace failure retains the original source RunFile and never creates another task or model attempt', async (t) => {
  const f = fixture(t);
  let admissions = 0;
  f.k.sourcePackageAuthority = () => {
    admissions++;
  };
  // The existing pipeline uses real Git/worktree; Node is a deliberately failing OpenSpec fixture, never an agent.
  await assert.rejects(
    start(f.k, f.input, f.source),
    (error) => error instanceof JobSourceRunError && error.code === 'SOURCE_TASK_UNAVAILABLE',
  );
  const failed = f.k.store.readProfileRun(f.source.id);
  assert.equal(failed.state, 'found');
  if (failed.state !== 'found') assert.fail();
  assert.equal(failed.run.status, 'stopped');
  assert.deepEqual(failed.run.sourcePackage, f.source.identity);
  assert.equal(fs.existsSync(failed.run.worktreePath), false);
  assert.equal(admissions, 2);
  assert.equal(f.models(), 0);
  assert.equal(await start(f.k, f.input, f.source), f.source.id);
  assert.equal(f.k.store.list().filter((run) => run.id === f.source.id).length, 1);
  assert.equal(admissions, 2);
});

test('profile RunFile discovery ignores broken index and poisoned worktree; source records never fall back to worker copies', async (t) => {
  const f = fixture(t);
  const store = new RunStore(f.dataDir);
  const run = { ...dummyRun(f), id: f.source.id, sourcePackage: f.source.identity, workspacePending: false, changeId: 'source-task' };
  store.save(run);
  const indexPath = path.join(f.dataDir, 'runs.json'),
    backup = path.join(f.dataDir, 'runs', `${run.id}.json`);
  const index = fs.readFileSync(indexPath, 'utf8'),
    original = fs.readFileSync(backup, 'utf8');
  fs.writeFileSync(
    RunStore.runJsonPath(run),
    JSON.stringify({ ...run, title: 'Untrusted worker copy', sourcePackage: { ...f.source.identity, requestHash: 'b'.repeat(64) } }),
  );
  fs.writeFileSync(indexPath, '{broken-index');
  assert.equal(store.readProfileRun(run.id).state, 'found');
  assert.equal(fs.readFileSync(indexPath, 'utf8'), '{broken-index');
  fs.writeFileSync(indexPath, index);
  fs.writeFileSync(backup, '{corrupt-profile');
  assert.equal(store.readProfileRun(run.id).state, 'corrupt');
  assert.equal(store.load(run.id), null);
  fs.rmSync(backup);
  assert.equal(store.readProfileRun(run.id).state, 'missing');
  assert.equal(store.load(run.id), null);
  fs.writeFileSync(backup, original);
  const link = path.join(f.root, 'linked-copy');
  fs.linkSync(backup, link);
  assert.equal(store.readProfileRun(run.id).state, 'corrupt');
  fs.rmSync(link);
  assert.equal(store.readProfileRun('../foreign').state, 'corrupt');
  assert.equal(f.models(), 0);
});

test('public start input cannot assign a source identity or choose its private RunFile ID', async (t) => {
  const f = fixture(t);
  f.k.store.save(dummyRun(f));
  const forged = { ...f.input, id: f.source.id, sourcePackage: f.source.identity };
  const id = await start(f.k, forged);
  assert.notEqual(id, f.source.id);
  const saved = f.k.store.readProfileRun(id);
  assert.equal(saved.state, 'found');
  if (saved.state !== 'found') assert.fail();
  assert.equal(saved.run.sourcePackage, undefined);
  assert.equal(saved.run.status, 'queued');
  assert.equal(f.models(), 0);
});

test('an accidentally asynchronous private source guard cannot admit workspace preparation', async (t) => {
  const f = fixture(t);
  f.k.store.save(dummyRun(f));
  f.k.sourcePackageAuthority = async () => {};
  await assert.rejects(
    start(f.k, f.input, f.source),
    (error) => error instanceof JobSourceRunError && error.code === 'SOURCE_TASK_UNAVAILABLE',
  );
  assert.equal(f.k.store.readProfileRun(f.source.id).state, 'missing');
  assert.equal(f.models(), 0);
});
