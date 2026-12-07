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
import {
  JobSourceRunError,
  parseJobSourceRunIdentity,
  parseSourcePackageRunIdentity,
  parseSourcePackageRunStart,
} from './services/job-source-run.js';
import type { SourcePackageRunStart } from './model/source-package-run.js';
import { assignedPackageDirectory, captureSourcePackageCheck } from './services/job-source-package-check.js';
import { compileSiteTask } from './sites/automation-task-plan.js';
import { readCommittedSourcePackage } from './services/source-package-commit.js';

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
      authorityHash: 'c'.repeat(64),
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

const siteStart = (f: ReturnType<typeof fixture>): SourcePackageRunStart => ({
  id: f.source.id,
  identity: {
    version: 2,
    kind: 'site-automation',
    projectId: f.source.identity.projectId,
    automationId: 'site-brief',
    briefRevision: 1,
    purpose: 'create',
    requestKey: f.source.identity.requestKey,
    requestHash: f.source.identity.requestHash,
    authorityHash: f.source.identity.authorityHash,
  },
});
test('site assignment uses the existing queued engine/profile identity and cannot swap with a job assignment or resume without authority', async (t) => {
  const f = fixture(t),
    assigned = siteStart(f);
  f.k.store.save(dummyRun(f));
  let admissions = 0;
  f.k.sourcePackageAuthority = (run) => {
    admissions++;
    assert.deepEqual(run.sourcePackage, assigned.identity);
  };
  assert.deepEqual(await Promise.all([start(f.k, f.input, assigned), start(f.k, f.input, assigned)]), [assigned.id, assigned.id]);
  assert.equal(admissions, 1);
  const saved = new RunStore(f.dataDir).readProfileRun(assigned.id);
  assert.ok(saved.state === 'found');
  assert.deepEqual(saved.run.sourcePackage, assigned.identity);
  assert.equal(saved.run.status, 'queued');
  assert.equal(fs.existsSync(saved.run.worktreePath), false);
  await assert.rejects(
    start(f.k, f.input, f.source),
    (error) => error instanceof JobSourceRunError && error.code === 'SOURCE_TASK_UNKNOWN',
  );
  assert.throws(() => f.k.store.save({ ...saved.run, sourcePackage: f.source.identity }), /SOURCE_TASK_UNKNOWN/);
  f.k.sourcePackageAuthority = undefined;
  await launchQueued(f.k, saved.run);
  const denied = f.k.store.readProfileRun(assigned.id);
  assert.ok(denied.state === 'found');
  assert.equal(denied.run.status, 'stopped');
  assert.equal(fs.existsSync(saved.run.worktreePath), false);
  assert.equal(f.models(), 0);
  const publicId = await start(f.k, { ...f.input, id: assigned.id, sourcePackage: assigned.identity } as StartRunInput);
  assert.notEqual(publicId, assigned.id);
  const ordinary = f.k.store.readProfileRun(publicId);
  assert.ok(ordinary.state === 'found');
  assert.equal(ordinary.run.sourcePackage, undefined);
});
test('site tagged metadata is strict, v1 parser remains job-only and malformed v2 is never migrated', (t) => {
  const f = fixture(t),
    assigned = siteStart(f);
  assert.deepEqual(parseSourcePackageRunStart(assigned), assigned);
  assert.deepEqual(parseSourcePackageRunIdentity(f.source.identity), parseJobSourceRunIdentity(f.source.identity));
  assert.throws(() => parseJobSourceRunIdentity(assigned.identity));
  for (const bad of [
    { ...assigned.identity, kind: 'job' },
    { ...assigned.identity, source: f.source.identity.source },
    { ...assigned.identity, briefRevision: 0 },
    { ...assigned.identity, purpose: 'unknown' },
    { ...assigned.identity, authorityHash: 'A'.repeat(64) },
  ])
    assert.throws(() => parseSourcePackageRunIdentity(bad));
  let getterCalls = 0;
  const getter = { ...assigned.identity };
  Object.defineProperty(getter, 'automationId', {
    enumerable: true,
    get: () => {
      getterCalls++;
      return 'forged';
    },
  });
  assert.throws(() => parseSourcePackageRunIdentity(getter));
  assert.equal(getterCalls, 0);
  const extra = { ...assigned.identity };
  Object.defineProperty(extra, 'unknown', { value: true });
  assert.throws(() => parseSourcePackageRunIdentity(extra));
  const run = { ...dummyRun(f), id: assigned.id, sourcePackage: assigned.identity };
  f.k.store.save(run);
  const backup = path.join(f.dataDir, 'runs', `${run.id}.json`);
  const original = fs.readFileSync(backup, 'utf8');
  fs.writeFileSync(backup, JSON.stringify({ ...run, sourcePackage: { ...assigned.identity, briefRevision: '1' } }));
  assert.equal(f.k.store.readProfileRun(run.id).state, 'corrupt');
  fs.writeFileSync(backup, original);
  assert.equal(f.k.store.readProfileRun(run.id).state, 'found');
  assert.equal(f.models(), 0);
});
test('site capture uses compiler directory and site descriptor with exact binary/text blobs, never requires job-source.json', async (t) => {
  const f = fixture(t),
    assigned = siteStart(f);
  const identity = assigned.identity;
  assert.ok(identity.version === 2);
  const plan = compileSiteTask({
    version: 1,
    projectId: identity.projectId,
    automationId: identity.automationId,
    briefRevision: identity.briefRevision,
    url: 'https://control.example.invalid/',
    goal: 'Read a local control',
    operations: [{ id: 'read', title: 'Read', access: 'read' }],
  });
  assert.equal(assignedPackageDirectory(identity), plan.directory);
  const worktreePath = f.repo,
    directory = path.join(worktreePath, plan.directory);
  fs.mkdirSync(directory, { recursive: true });
  const empty = { type: 'object', properties: {}, required: [], additionalProperties: false };
  fs.writeFileSync(
    path.join(directory, 'adapter.json'),
    JSON.stringify({
      protocol: 1,
      id: 'site-capture-control',
      version: '1.0.0',
      title: 'Site',
      runtime: 'node',
      entry: 'main.cjs',
      files: ['main.cjs', 'site-automation.json', 'data.bin', 'nested/declared.cjs'],
      args: [],
      dependencies: [],
      secretNames: [],
      config: empty,
      operations: [
        {
          id: 'read',
          title: 'Read',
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
        },
      ],
    }),
  );
  fs.writeFileSync(path.join(directory, 'main.cjs'), '// Not executed by this byte capture control\n');
  fs.writeFileSync(path.join(directory, 'source.test.cjs'), '// Not executed\n');
  fs.writeFileSync(path.join(directory, 'site-automation.json'), JSON.stringify({ version: 1, inputHash: plan.inputHash, operations: [] }));
  fs.writeFileSync(path.join(directory, 'data.bin'), Buffer.from([0, 255, 254, 1]));
  fs.mkdirSync(path.join(directory, 'nested'));
  fs.writeFileSync(path.join(directory, 'nested', 'declared.cjs'), '// Declared nested input\n');
  const run = { ...dummyRun(f), sourcePackage: identity, worktreePath, testCommand: plan.testCommand };
  const proof = captureSourcePackageCheck(run, plan.testCommand);
  assert.ok(proof);
  assert.equal(
    proof.files.some((file) => file.path === 'job-source.json'),
    false,
  );
  assert.equal(
    proof.files.some((file) => file.path === 'site-automation.json'),
    true,
  );
  assert.deepEqual(captureSourcePackageCheck(run, plan.testCommand), proof);
  fs.writeFileSync(path.join(directory, 'unlisted-worktree.txt'), 'An extra test input outside the declared set');
  assert.equal(captureSourcePackageCheck(run, plan.testCommand), null, 'Physical capture cannot hide an extra test input');
  fs.rmSync(path.join(directory, 'unlisted-worktree.txt'));
  fs.mkdirSync(path.join(directory, 'unlisted-empty-directory'));
  assert.equal(captureSourcePackageCheck(run, plan.testCommand), null, 'Undeclared directories are not captured test inputs');
  fs.rmdirSync(path.join(directory, 'unlisted-empty-directory'));
  assert.deepEqual(captureSourcePackageCheck(run, plan.testCommand), proof);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', f.repo, ...args], { env: f.k.opts.env, windowsHide: true, encoding: 'utf8' }).trim();
  git('add', '.');
  git('commit', '-qm', 'Commit tested site package');
  run.commit = git('rev-parse', 'HEAD');
  run.tests = [
    {
      passed: true,
      exitCode: 0,
      timedOut: false,
      command: `lint && ${plan.testCommand}`,
      checks: [{ kind: 'test', command: plan.testCommand, passed: true, exitCode: 0, timedOut: false, sourcePackage: proof }],
    },
  ] as RunFile['tests'];
  const originalSha = run.commit;
  const committed = await readCommittedSourcePackage(f.k, run, () => undefined);
  assert.ok(committed, 'A legitimate aggregate pipeline still uses its exact successful test check');
  assert.deepEqual(Buffer.from(committed.files.find((file) => file.path === 'data.bin')!.bytes), Buffer.from([0, 255, 254, 1]));
  for (const kind of ['file', 'symlink', 'gitlink']) {
    const extra = `${plan.directory}/unlisted-${kind}`;
    if (kind === 'file') {
      fs.writeFileSync(path.join(f.repo, extra), 'Extra committed bytes absent from the tested manifest');
      git('add', '--', extra);
    } else {
      const oid = kind === 'symlink' ? git('rev-parse', `${originalSha}:${plan.directory}/main.cjs`) : originalSha;
      git('update-index', '--add', '--cacheinfo', `${kind === 'symlink' ? '120000' : '160000'},${oid},${extra}`);
    }
    git('commit', '-qm', `Add untested ${kind} inside site package`);
    run.commit = git('rev-parse', 'HEAD');
    assert.equal(
      await readCommittedSourcePackage(f.k, run, () => undefined),
      null,
      `Unlisted ${kind} cannot disappear from the site proof`,
    );
    git('update-index', '--force-remove', '--', extra);
    if (kind === 'file') fs.rmSync(path.join(f.repo, extra));
    git('commit', '-qm', `Remove untested ${kind}`);
    run.commit = originalSha;
  }
  fs.writeFileSync(path.join(directory, 'data.bin'), Buffer.from([0, 255, 254, 2]));
  assert.notDeepEqual(captureSourcePackageCheck(run, plan.testCommand), proof);
  git('add', '.');
  git('commit', '-qm', 'Change package after successful check');
  const changedSha = git('rev-parse', 'HEAD');
  run.commit = changedSha;
  assert.equal(await readCommittedSourcePackage(f.k, run, () => undefined), null, 'Untested committed bytes are not qualified');
  const changedProof = captureSourcePackageCheck(run, plan.testCommand)!;
  run.tests[0].checks![0].sourcePackage = changedProof;
  run.commit = originalSha;
  git('replace', originalSha, changedSha);
  assert.equal(await readCommittedSourcePackage(f.k, run, () => undefined), null, 'Replacement refs do not rewrite the committed evidence');
  git('replace', '-d', originalSha);
  run.commit = changedSha;
  let checks = 0;
  assert.equal(
    await readCommittedSourcePackage(f.k, run, () => {
      if (++checks === 3) throw Error('revoked');
    }),
    null,
  );
  assert.equal(await readCommittedSourcePackage(f.k, run, (() => false) as unknown as () => void), null);
  assert.equal(
    await readCommittedSourcePackage(f.k, run, async () => {
      throw Error('revoked async provider');
    }),
    null,
  );
  await new Promise((resolve) => setImmediate(resolve));
  fs.linkSync(path.join(directory, 'data.bin'), path.join(directory, 'linked-data'));
  assert.equal(captureSourcePackageCheck(run, plan.testCommand), null);
  assert.equal(f.models(), 0);
});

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
  assert.ok(admissions >= 2);
  const completedChecks = admissions;
  assert.equal(f.models(), 0);
  assert.equal(await start(f.k, f.input, f.source), f.source.id);
  assert.equal(f.k.store.list().filter((run) => run.id === f.source.id).length, 1);
  assert.equal(admissions, completedChecks);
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

test('legacy worker ID mismatch cannot overwrite a marked source identity, while matching legacy fallback remains readable', (t) => {
  const f = fixture(t),
    source = { ...dummyRun(f), id: f.source.id, sourcePackage: f.source.identity };
  f.k.store.save(source);
  const profile = path.join(f.dataDir, 'runs', `${source.id}.json`),
    original = fs.readFileSync(profile, 'utf8');
  const legacy = { ...dummyRun(f), id: 'legacy-worker', workspacePending: false, worktreePath: path.join(f.root, 'legacy-worker') };
  f.k.store.save(legacy);
  fs.rmSync(path.join(f.dataDir, 'runs', `${legacy.id}.json`));
  const worker = RunStore.runJsonPath(legacy);
  fs.writeFileSync(worker, JSON.stringify({ ...legacy, id: source.id }));
  assert.equal(f.k.store.load(legacy.id), null);
  assert.throws(() => f.k.store.save({ ...source, sourcePackage: undefined }), /SOURCE_TASK_UNKNOWN/);
  assert.throws(
    () => f.k.store.save({ ...source, sourcePackage: { ...source.sourcePackage, requestHash: 'b'.repeat(64) } }),
    /SOURCE_TASK_UNKNOWN/,
  );
  assert.throws(() => f.k.store.save({ ...source, projectPath: path.join(f.root, 'different-root') }), /SOURCE_TASK_UNKNOWN/);
  assert.equal(fs.readFileSync(profile, 'utf8'), original);
  assert.throws(() => f.k.store.save({ ...legacy, archivedPath: profile }), /SOURCE_TASK_UNKNOWN/);
  const alias = path.join(f.root, 'run-alias');
  fs.symlinkSync(path.join(f.dataDir, 'runs'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => f.k.store.save({ ...legacy, archivedPath: path.join(alias, `${source.id}.json`) }), /SOURCE_TASK_UNKNOWN/);
  assert.equal(fs.readFileSync(profile, 'utf8'), original);
  fs.writeFileSync(worker, JSON.stringify(legacy));
  assert.equal(new RunStore(f.dataDir).load(legacy.id)?.id, legacy.id);
});

test('a known assigned source ID with a lost profile cannot be issued again, but a fresh request ID can', async (t) => {
  const f = fixture(t);
  f.k.store.save(dummyRun(f));
  let admitted = 0;
  f.k.sourcePackageAuthority = () => {
    admitted++;
  };
  await start(f.k, f.input, f.source);
  const file = path.join(f.dataDir, 'runs', `${f.source.id}.json`),
    saved = f.k.store.readProfileRun(f.source.id);
  assert.equal(saved.state, 'found');
  if (saved.state !== 'found') assert.fail();
  fs.renameSync(file, path.join(f.root, 'retained-source-profile'));
  await assert.rejects(start(f.k, f.input, f.source), /SOURCE_TASK_UNKNOWN/);
  assert.throws(() => f.k.store.save(saved.run), /SOURCE_TASK_UNKNOWN/);
  assert.equal(admitted, 1);
  assert.equal(fs.existsSync(file), false);
  const fresh = { id: randomUUID(), identity: { ...f.source.identity, requestKey: randomUUID() } };
  assert.equal(await start(f.k, f.input, fresh), fresh.id);
  assert.equal(admitted, 2);
  assert.equal(f.models(), 0);
});

test('private v2 source discovery refuses missing recorded mode or workspace instead of supplying migration defaults', async (t) => {
  const f = fixture(t);
  f.k.store.save(dummyRun(f));
  f.k.sourcePackageAuthority = () => {};
  await start(f.k, f.input, f.source);
  const file = path.join(f.dataDir, 'runs', `${f.source.id}.json`),
    bytes = fs.readFileSync(file, 'utf8');
  for (const field of ['mode', 'workspace']) {
    const raw = JSON.parse(bytes);
    delete raw[field];
    fs.writeFileSync(file, JSON.stringify(raw));
    assert.equal(f.k.store.readProfileRun(f.source.id).state, 'corrupt');
    await assert.rejects(start(f.k, f.input, f.source), /SOURCE_TASK_UNKNOWN/);
  }
  fs.writeFileSync(file, bytes);
  assert.equal(f.k.store.readProfileRun(f.source.id).state, 'found');
  assert.equal(f.models(), 0);
});

test('an unsafe existing runs parent is corrupt even when the new UUID leaf is absent', async (t) => {
  const f = fixture(t),
    target = path.join(f.root, 'redirect-target'),
    dir = path.join(f.dataDir, 'runs');
  fs.mkdirSync(target);
  fs.symlinkSync(target, dir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(f.k.store.readProfileRun(f.source.id).state, 'corrupt');
  await assert.rejects(start(f.k, f.input, f.source), /SOURCE_TASK_UNKNOWN/);
  assert.throws(() => f.k.store.save({ ...dummyRun(f), id: f.source.id, sourcePackage: f.source.identity }), /SOURCE_TASK_UNKNOWN/);
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(f.models(), 0);
});

test('revocation after Git or OpenSpec stops before later environment/dependency copies and preserves stopped evidence', async (t) => {
  for (const point of ['git', 'openspec', 'failed-openspec']) {
    const f = fixture(t),
      signal = path.join(f.root, 'tool-finished');
    fs.writeFileSync(
      path.join(f.repo, 'init'),
      `const fs=require('node:fs');fs.mkdirSync('openspec');fs.writeFileSync(${JSON.stringify(signal)},'completed');${point === 'failed-openspec' ? 'process.exit(1);' : ''}`,
    );
    execFileSync('git', ['-C', f.repo, 'add', 'init'], { env: f.k.opts.env, windowsHide: true });
    execFileSync('git', ['-C', f.repo, 'commit', '-qm', 'OpenSpec local fixture'], { env: f.k.opts.env, windowsHide: true });
    fs.writeFileSync(path.join(f.repo, 'private.env'), 'synthetic-not-for-copy');
    f.input.envFiles = ['private.env'];
    f.k.sourcePackageAuthority = (run) => {
      if (point === 'git' ? fs.existsSync(run.worktreePath) : fs.existsSync(signal)) throw new Error('revoked');
    };
    await assert.rejects(start(f.k, f.input, f.source), /SOURCE_TASK_UNAVAILABLE/);
    const saved = f.k.store.readProfileRun(f.source.id);
    assert.equal(saved.state, 'found');
    if (saved.state !== 'found') assert.fail();
    assert.equal(saved.run.status, 'stopped');
    assert.equal(saved.run.workspacePending, true);
    assert.equal(fs.existsSync(path.join(saved.run.worktreePath, 'private.env')), false);
    assert.equal(fs.existsSync(signal), point !== 'git');
    assert.equal(f.models(), 0);
  }
});
