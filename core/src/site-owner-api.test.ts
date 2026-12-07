import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Orchestrator } from './orchestrator.js';
import type { CoreSettings, RunFile } from './types.js';
import type { SiteAutomationWizard } from './sites/automation-wizard.js';

const input = () => ({
  url: 'https://fixture.example/items',
  goal: 'Collect public synthetic items',
  operations: [{ id: 'collect', title: 'Collect', access: 'read' as const }],
});
async function fixture(t: { after(callback: () => Promise<void>): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'site-owner-api-')),
    repo = path.join(root, 'repo'),
    peer = path.join(root, 'peer'),
    dataDir = path.join(root, 'profile');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\nname=Site Owner Control\nemail=fixture@example.invalid\n');
  for (const directory of [repo, peer]) {
    fs.mkdirSync(directory);
    execFileSync('git', ['-C', directory, 'init', '-q'], { env, windowsHide: true });
    fs.writeFileSync(path.join(directory, 'README.md'), 'Local owner control\n');
    execFileSync('git', ['-C', directory, 'add', '.'], { env, windowsHide: true });
    execFileSync('git', ['-C', directory, 'commit', '-qm', 'Initial'], { env, windowsHide: true });
  }
  const settings = {
    toolPaths: { git: 'git' },
    maxParallel: 1,
    enabledAgents: ['codex'],
    agents: { planner: 'codex', executor: 'codex', reviewer: 'codex' },
    models: {},
  } as unknown as CoreSettings;
  let models = 0;
  const open = () => {
    const core = new Orchestrator({
      dataDir,
      env,
      promptsDir: fileURLToPath(new URL('../prompts', import.meta.url)),
      getSettings: () => settings,
      chatTitles: false,
      runners: {
        codex: async () => {
          models++;
          throw Error('No paid model is allowed in this control');
        },
      },
    });
    core.kernel.tools = async () => ({
      git: 'git',
      openspec: process.execPath,
      codex: process.execPath,
      claude: process.execPath,
      opencode: process.execPath,
      agy: process.execPath,
    });
    return core;
  };
  let current = open();
  const project = await current.attachProject(repo);
  const occupied: RunFile = {
    version: 2,
    id: randomUUID(),
    changeId: 'occupied',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'running',
    workspace: 'worktree',
    workspacePending: true,
    projectPath: repo,
    worktreePath: path.join(dataDir, 'occupied'),
    title: 'Queue occupancy fixture',
    task: 'Fixture only',
    branch: 'fixture',
    baseCommit: 'a'.repeat(40),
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
  current.kernel.store.save(occupied);
  t.after(async () => {
    await current.closeBackground();
    current.kernel.closeMemoryServices();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    repo,
    peer,
    dataDir,
    project,
    get core() {
      return current;
    },
    models: () => models,
    async reopen() {
      await current.closeBackground();
      current.kernel.closeMemoryServices();
      current = open();
    },
  };
}

test('owner Core routes one assigned site task, retains it after reopen/missing profile and never claims metadata-only code readiness', async (t) => {
  const f = await fixture(t),
    brief = await f.core.saveSiteAutomation(f.project.projectId, input(), 0);
  const first = await f.core.prepareSiteAutomation(f.project.projectId, brief.id, brief.revision);
  assert.equal(first.state, 'linked');
  if (first.state !== 'linked') assert.fail();
  assert.equal(first.task.state, 'running');
  const stored = f.core.kernel.store.readProfileRun(first.task.runId);
  assert.equal(stored.state, 'found');
  if (stored.state !== 'found') assert.fail();
  assert.equal(stored.run.status, 'queued');
  assert.equal(stored.run.sourcePackage?.version, 2);
  assert.equal(fs.existsSync(stored.run.worktreePath), false);
  await assert.rejects(
    f.core.saveSiteAutomation(f.project.projectId, { ...input(), id: brief.id, goal: 'Changed' }, brief.revision),
    /CONFLICT/,
  );
  const listed = (await f.core.listSiteAutomations(f.project.projectId))[0];
  assert.equal(listed.task?.runId, first.task.runId);
  assert.equal(listed.package, null);
  await f.reopen();
  const same = await f.core.prepareSiteAutomation(f.project.projectId, brief.id, brief.revision);
  assert.ok(same.state === 'linked' && same.task.runId === first.task.runId && same.ref.requestKey === first.ref.requestKey);
  stored.run.status = 'finished';
  f.core.kernel.store.save(stored.run);
  const unproved = await f.core.lookupSiteAutomationTask(f.project.projectId, first.ref);
  assert.ok(unproved.state === 'linked' && unproved.candidate === null && unproved.task.state === 'unknown');
  fs.rmSync(path.join(f.dataDir, 'runs', `${first.task.runId}.json`));
  await f.reopen();
  const missing = await f.core.prepareSiteAutomation(f.project.projectId, brief.id, brief.revision);
  assert.ok(missing.state === 'linked' && missing.task.runId === first.task.runId && missing.task.state === 'unknown');
  assert.equal((await f.core.listSiteAutomations(f.project.projectId))[0].task?.requestKey, first.ref.requestKey);
  assert.equal(f.models(), 0);
});

test('owner Save carries its captured authority into the real SQLite commit, not only the outer response', async (t) => {
  const f = await fixture(t),
    brief = await f.core.saveSiteAutomation(f.project.projectId, input(), 0);
  const services = Reflect.get(f.core, 'sites') as { briefs: SiteAutomationWizard };
  const original = services.briefs.saveSiteAutomation;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((done) => (enter = done)),
    gate = new Promise<void>((done) => (release = done));
  services.briefs.saveSiteAutomation = async function (...args) {
    enter();
    await gate;
    return Reflect.apply(original, this, args);
  };
  const pending = f.core.saveSiteAutomation(f.project.projectId, { ...input(), id: brief.id, goal: 'Must not commit' }, brief.revision);
  const denied = assert.rejects(pending);
  try {
    await entered;
    await f.core.changeMembers(f.project.projectId, f.project.version, [f.repo, f.peer]);
  } finally {
    release();
  }
  await denied;
  assert.equal((await f.core.listSiteAutomations(f.project.projectId))[0].revision, brief.revision);
  assert.equal(f.models(), 0);
});
