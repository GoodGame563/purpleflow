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
import { compileSiteTask } from './sites/automation-task-plan.js';
import { runChecks } from './stages/checks.js';
import { stageFinish } from './stages/finish.js';
import type { SiteAutomationTasks } from './services/site-automation-tasks.js';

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
  const env = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
    GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  delete (env as NodeJS.ProcessEnv).NODE_TEST_CONTEXT;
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

test('a pending owner preparation cannot reserve under a replacement access generation', async (t) => {
  const f = await fixture(t),
    brief = await f.core.saveSiteAutomation(f.project.projectId, input(), 0),
    services = Reflect.get(f.core, 'sites') as { tasks: SiteAutomationTasks };
  const original = services.tasks.prepare;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((done) => (enter = done)),
    gate = new Promise<void>((done) => (release = done));
  services.tasks.prepare = async function (...args) {
    enter();
    await gate;
    return Reflect.apply(original, this, args);
  };
  const pending = f.core.prepareSiteAutomation(f.project.projectId, brief.id, brief.revision);
  try {
    await entered;
    const access = await f.core.getProjectAccess(f.project.projectId);
    await f.core.saveProjectAccess(f.project.projectId, access.memberVersion, access.accessVersion, {
      implement: { [f.project.members[0].repoId]: 'none' },
    });
  } finally {
    release();
  }
  assert.equal((await pending).state, 'unavailable');
  assert.equal((await f.core.listSiteAutomations(f.project.projectId))[0].task, null);
  assert.equal(f.models(), 0);
});

test('owner lookup exposes checked committed code through Core without claiming an installed package or releasing the assignment', async (t) => {
  const f = await fixture(t),
    brief = await f.core.saveSiteAutomation(f.project.projectId, input(), 0),
    assigned = await f.core.prepareSiteAutomation(f.project.projectId, brief.id, brief.revision);
  assert.equal(assigned.state, 'linked');
  if (assigned.state !== 'linked') assert.fail();
  const saved = f.core.kernel.store.readProfileRun(assigned.task.runId);
  assert.equal(saved.state, 'found');
  if (saved.state !== 'found') assert.fail();
  const run = saved.run,
    plan = compileSiteTask({
      version: 1,
      projectId: f.project.projectId,
      automationId: brief.id,
      briefRevision: brief.revision,
      ...input(),
    });
  execFileSync('git', ['-C', f.repo, 'worktree', 'add', '-b', run.branch, run.worktreePath, run.baseCommit], {
    env: f.core.kernel.opts.env,
    windowsHide: true,
  });
  run.workspacePending = false;
  // Replay the existing finish stage's already-archived path, so no OpenSpec or model is invoked.
  run.archivedPath = path.join(run.worktreePath, 'openspec', 'changes', 'archive', run.changeId, 'run.json');
  fs.mkdirSync(path.dirname(run.archivedPath), { recursive: true });
  f.core.kernel.store.save(run);
  const at = path.join(run.worktreePath, ...plan.directory.split('/'));
  fs.mkdirSync(path.join(at, 'sites'), { recursive: true });
  const item = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false };
  const rows = { type: 'object', properties: { items: { type: 'array', items: item } }, required: ['items'], additionalProperties: false };
  const empty = { type: 'object', properties: {}, required: [], additionalProperties: false };
  fs.writeFileSync(
    path.join(at, 'adapter.json'),
    JSON.stringify({
      protocol: 1,
      id: 'site-qa',
      version: '1.0.0',
      title: 'Site QA',
      runtime: 'node',
      entry: 'adapter.cjs',
      files: ['adapter.cjs', 'site-automation.json', 'sites/collect.json', 'payload.bin'],
      args: [],
      dependencies: [],
      secretNames: [],
      config: empty,
      operations: [
        {
          id: 'collect',
          title: 'Collect',
          access: 'read',
          capability: 'site.read',
          input: rows,
          output: rows,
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
  fs.writeFileSync(
    path.join(at, 'site-automation.json'),
    JSON.stringify({ version: 1, inputHash: plan.inputHash, operations: [{ id: 'collect', script: 'sites/collect.json' }] }),
  );
  fs.writeFileSync(
    path.join(at, 'sites', 'collect.json'),
    JSON.stringify({
      version: 1,
      operation: 'collect',
      access: 'read',
      capability: 'site.read',
      routes: [{ id: 'items', origin: 'https://fixture.example', path: '/items', method: 'GET', effect: 'read' }],
      steps: [
        { kind: 'request', route: 'items', next: 1 },
        { kind: 'assert', check: 'ready', next: 2 },
        { kind: 'extract', field: 'items', next: 3 },
        { kind: 'done' },
      ],
    }),
  );
  fs.writeFileSync(path.join(at, 'payload.bin'), Buffer.from([0, 255, 128, 1]));
  fs.writeFileSync(
    path.join(at, 'adapter.cjs'),
    `let text='';process.stdin.setEncoding('utf8');process.stdin.on('data',v=>text+=v);process.stdin.on('end',()=>{const r=JSON.parse(text),base={protocol:1,method:r.method,key:r.key,operation:r.operation};process.stdout.write(JSON.stringify(r.method==='preflight'?{...base,state:'ready',checked:['runtime','config','connection']}:{...base,state:'succeeded',output:{items:[...new Map(r.input.items.map(x=>[x.id,x])).values()]},artifacts:{}}));});\n`,
  );
  fs.writeFileSync(
    path.join(at, 'source.test.cjs'),
    `const{test}=require('node:test'),a=require('node:assert/strict'),{spawnSync}=require('node:child_process'),path=require('node:path');function call(method,items=[]){const r={protocol:1,method,key:'qa-key',operation:'collect',destination:'https://fixture.example',config:{},input:{items},secrets:{}};const p=spawnSync(process.execPath,[path.join(__dirname,'adapter.cjs')],{input:JSON.stringify(r),encoding:'utf8'});a.equal(p.status,0,p.stderr);return JSON.parse(p.stdout)}test('local protocol preflight',()=>a.deepEqual(call('preflight').checked,['runtime','config','connection']));test('duplicate items do not multiply records',()=>a.deepEqual(call('execute',[{id:'a'},{id:'a'},{id:'b'}]).output.items,[{id:'a'},{id:'b'}]));\n`,
  );
  run.lintCommand = `"${process.execPath}" -e "process.exit(0)"`;
  const checks = await runChecks(f.core.kernel, run);
  assert.equal(checks.result.passed, true, checks.result.output);
  assert.ok(checks.result.checks?.find((check) => check.kind === 'test')?.sourcePackage);
  run.tests.push(checks.result);
  f.core.kernel.store.save(run);
  await stageFinish(f.core.kernel, run);
  assert.equal(run.status, 'finished');
  assert.ok(run.commit);
  assert.notEqual(run.commit, run.baseCommit);
  const checked = await f.core.lookupSiteAutomationTask(f.project.projectId, assigned.ref);
  assert.equal(checked.state, 'linked');
  if (checked.state !== 'linked') assert.fail();
  assert.equal(checked.task.state, 'ready');
  assert.ok(checked.candidate);
  assert.deepEqual(Object.keys(checked.candidate).sort(), ['bundleHash', 'directory', 'evidenceHash', 'gitSha']);
  assert.equal(checked.candidate.gitSha, run.commit);
  assert.equal(checked.candidate.directory, plan.directory);
  assert.equal((await f.core.listSiteAutomations(f.project.projectId))[0].package, null);
  // Finished metadata is not the independent terminal verifier that releases a retained claim.
  await assert.rejects(
    f.core.saveSiteAutomation(f.project.projectId, { ...input(), id: brief.id, goal: 'New goal' }, brief.revision),
    /CONFLICT/,
  );
  assert.equal(f.models(), 0);
});
