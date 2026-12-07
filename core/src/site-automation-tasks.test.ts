import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Kernel } from './kernel.js';
import { start } from './engine.js';
import { runChecks } from './stages/checks.js';
import { stageFinish } from './stages/finish.js';
import type { CoreSettings, RunFile } from './types.js';
import type { Tools } from './runtime.js';
import { ProjectMembersService } from './services/project-members.js';
import { SiteAutomationTasks } from './services/site-automation-tasks.js';
import { sourcePackageProjectAuthority } from './services/job-source-run.js';
import { SiteAutomationWizard } from './sites/automation-wizard.js';
import { SiteTaskClaims } from './sites/automation-task-claims.js';
import { SiteRepairIncidents } from './sites/automation-repair-incidents.js';
import { compileSiteTask } from './sites/automation-task-plan.js';
import type { SiteTaskClaim } from './model/site-automation-tasks.js';
import type { SiteDriftPorts } from './model/site-automation-repair.js';

const request = () => ({
  url: 'https://fixture.example/items',
  goal: 'Collect unique public items',
  operations: [{ id: 'collect', title: 'Collect', access: 'read' as const }],
});
const ref = (claim: SiteTaskClaim) => ({
  automationId: claim.input.automationId,
  briefRevision: claim.input.briefRevision,
  requestKey: claim.identity.requestKey,
});
async function fixture(t: { after(callback: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'site-task-host-')),
    repo = path.join(root, 'repo'),
    dataDir = path.join(root, 'profile');
  fs.mkdirSync(repo);
  const env = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
    GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  delete (env as NodeJS.ProcessEnv).NODE_TEST_CONTEXT;
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\nname=Site Host Fixture\nemail=fixture@example.invalid\n');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { env, windowsHide: true, encoding: 'utf8' }).trim();
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'Site host local fixture\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Initial');
  const members = new ProjectMembersService(dataDir, 'git', env),
    project = await members.attachProject(repo);
  const guard = (projectId: string) => {
    const m = members.getMembers(projectId),
      a = members.getProjectAccess(projectId);
    if (m.version !== a.memberVersion) throw Error('stale');
    for (const member of m.members) members.verifyMemberPhysical(member);
  };
  const wizard = new SiteAutomationWizard(dataDir, { assertProject: guard }),
    brief = await wizard.saveSiteAutomation(project.projectId, request(), 0);
  let claims = new SiteTaskClaims(dataDir, { assertProject: guard }),
    models = 0,
    launches = 0,
    lostReply = false,
    failTools = false;
  const settings = {
    toolPaths: { git: 'git' },
    maxParallel: 1,
    models: {},
    enabledAgents: ['codex'],
    agents: { planner: 'codex', executor: 'codex', reviewer: 'codex' },
    testTimeoutMin: 1,
  } as unknown as CoreSettings;
  const open = () => {
    const kernel = new Kernel({
      dataDir,
      promptsDir: fileURLToPath(new URL('../prompts', import.meta.url)),
      env,
      getSettings: () => settings,
      runners: {
        codex: async () => {
          models++;
          throw Error('No model expected');
        },
      },
    });
    kernel.tools = async () => {
      if (failTools) throw Error('Synthetic missing tool');
      return {
        git: 'git',
        openspec: process.execPath,
        codex: process.execPath,
        claude: process.execPath,
        opencode: process.execPath,
        agy: process.execPath,
      } satisfies Tools;
    };
    const host = new SiteAutomationTasks({
      kernel,
      members: () => members,
      claims: () => claims,
      startAssigned: async (input, assigned) => {
        launches++;
        const id = await start(kernel, input, assigned);
        if (lostReply) throw Error('Lost acknowledgement');
        return id;
      },
    });
    // Test composition of the real existing engine guard; production Orchestrator wiring belongs to 05.
    kernel.sourcePackageAuthority = (run, phase) => host.assertCurrent(run, phase);
    return { kernel, host };
  };
  let current = open();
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
    title: 'Occupied queue fixture',
    task: 'Fixture',
    branch: 'fixture',
    baseCommit: git(repo, 'rev-parse', 'HEAD'),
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
  t.after(() => {
    claims.close();
    wizard.close();
    current.kernel.closeMemoryServices();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    repo,
    dataDir,
    env,
    git,
    members,
    project,
    brief,
    wizard,
    get claims() {
      return claims;
    },
    get kernel() {
      return current.kernel;
    },
    get host() {
      return current.host;
    },
    models: () => models,
    launches: () => launches,
    setLostReply(value: boolean) {
      lostReply = value;
    },
    setFailTools(value: boolean) {
      failTools = value;
    },
    reopen() {
      claims.close();
      current.kernel.closeMemoryServices();
      claims = new SiteTaskClaims(dataDir, { assertProject: guard });
      current = open();
    },
    prepare() {
      return current.host.prepare(project.projectId, brief.id, brief.revision);
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function queued(f: Fixture) {
  const result = await f.prepare();
  assert.equal(result.state, 'linked');
  if (result.state !== 'linked') assert.fail(JSON.stringify(result));
  const stored = f.kernel.store.readProfileRun(result.task.runId);
  assert.equal(stored.state, 'found');
  if (stored.state !== 'found') assert.fail();
  const claim = f.claims.read(f.project.projectId, result.ref);
  assert.ok(claim);
  return { result, run: stored.run, claim };
}
async function prepared(f: Fixture) {
  const value = await queued(f),
    run = value.run,
    plan = compileSiteTask(value.claim.input);
  f.git(f.repo, 'worktree', 'add', '-b', run.branch, run.worktreePath, run.baseCommit);
  run.workspacePending = false;
  // Replay the existing finish stage's already-archived path, so no OpenSpec or model is invoked.
  run.archivedPath = path.join(run.worktreePath, 'openspec', 'changes', 'archive', run.changeId, 'run.json');
  fs.mkdirSync(path.dirname(run.archivedPath), { recursive: true });
  f.kernel.store.save(run);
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
  const checks = await runChecks(f.kernel, run);
  assert.equal(checks.result.passed, true, checks.result.output);
  assert.ok(checks.result.checks?.find((check) => check.kind === 'test')?.sourcePackage);
  run.tests.push(checks.result);
  f.kernel.store.save(run);
  await stageFinish(f.kernel, run);
  assert.equal(run.status, 'finished');
  assert.ok(run.commit);
  assert.notEqual(run.commit, run.baseCommit);
  return { ...value, run, at, plan };
}

test('real queued engine assigns one profile RunFile, reopens and never restarts after lost acknowledgement', async (t) => {
  const f = await fixture(t);
  f.setLostReply(true);
  const [a, b] = await Promise.all([f.prepare(), f.prepare()]);
  assert.equal(a.state, 'linked');
  assert.equal(b.state, 'linked');
  if (a.state !== 'linked' || b.state !== 'linked') assert.fail();
  assert.equal(a.task.runId, b.task.runId);
  assert.equal(f.launches(), 1);
  const saved = f.kernel.store.readProfileRun(a.task.runId);
  assert.equal(saved.state, 'found');
  if (saved.state !== 'found') assert.fail();
  assert.equal(saved.run.status, 'queued');
  assert.equal(saved.run.mode, 'task');
  assert.equal(saved.run.workspace, 'worktree');
  assert.equal(fs.existsSync(saved.run.worktreePath), false);
  assert.equal(saved.run.sourcePackage?.version, 2);
  assert.ok(saved.run.task.includes('site-automation.json'));
  assert.ok(saved.run.task.includes(`sites/collect.json`));
  f.reopen();
  const replay = await f.prepare();
  assert.equal(replay.state, 'linked');
  if (replay.state === 'linked') assert.equal(replay.task.runId, a.task.runId);
  assert.equal(f.launches(), 1);
  assert.equal(f.models(), 0);
});
test('missing first profile stays unknown across repeat and host reopen with one durable assignment', async (t) => {
  const f = await fixture(t);
  f.setFailTools(true);
  const first = await f.prepare();
  assert.equal(first.state, 'linked');
  if (first.state !== 'linked') assert.fail();
  assert.equal(first.task.state, 'unknown');
  assert.equal(f.kernel.store.readProfileRun(first.task.runId).state, 'missing');
  f.reopen();
  const again = await f.prepare();
  assert.equal(again.state, 'linked');
  if (again.state === 'linked') assert.equal(again.task.runId, first.task.runId);
  assert.equal(f.launches(), 1);
  assert.equal(f.models(), 0);
});
test('actual local checks and existing finish/Git stage yield only a qualified code candidate, preserving binary bytes', async (t) => {
  const f = await fixture(t),
    value = await prepared(f),
    result = await f.host.lookup(f.project.projectId, ref(value.claim));
  assert.equal(result.state, 'linked');
  if (result.state !== 'linked') assert.fail();
  assert.equal(result.task.state, 'ready');
  assert.ok(result.candidate);
  assert.equal(result.candidate.gitSha, value.run.commit);
  assert.match(result.candidate.evidenceHash, /^[a-f0-9]{64}$/);
  assert.equal(
    result.candidate.code.files.find((file) => file.path === 'payload.bin')?.sha256,
    createHash('sha256')
      .update(Buffer.from([0, 255, 128, 1]))
      .digest('hex'),
  );
  assert.equal((await f.wizard.listSiteAutomations(f.project.projectId))[0].package, null);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'adapters')), false);
  assert.equal(f.models(), 0);
});
test('unproven finished metadata and lost profile cannot self-certify or fall back to worktree claims', async (t) => {
  const f = await fixture(t),
    value = await queued(f);
  value.run.status = 'finished';
  f.kernel.store.save(value.run);
  let result = await f.host.lookup(f.project.projectId, ref(value.claim));
  assert.equal(result.state, 'linked');
  if (result.state === 'linked') assert.equal(result.task.state, 'unknown');
  const profile = path.join(f.dataDir, 'runs', `${value.run.id}.json`);
  fs.renameSync(profile, `${profile}.held`);
  fs.mkdirSync(path.dirname(path.join(value.run.worktreePath, 'openspec', 'changes', value.run.changeId, 'run.json')), { recursive: true });
  fs.writeFileSync(
    path.join(value.run.worktreePath, 'openspec', 'changes', value.run.changeId, 'run.json'),
    JSON.stringify({ ...value.run, status: 'finished', commit: 'a'.repeat(40) }),
  );
  result = await f.prepare();
  assert.equal(result.state, 'linked');
  if (result.state === 'linked') assert.equal(result.task.state, 'unknown');
  assert.equal(f.launches(), 1);
  assert.equal(f.models(), 0);
});
test('post-test committed mutation cannot publish ready', async (t) => {
  const f = await fixture(t),
    value = await prepared(f);
  fs.appendFileSync(path.join(value.at, 'adapter.cjs'), '// changed after checked bytes\n');
  f.git(value.run.worktreePath, 'add', '.');
  f.git(value.run.worktreePath, 'commit', '-qm', 'Unchecked bytes');
  value.run.commit = f.git(value.run.worktreePath, 'rev-parse', 'HEAD');
  f.kernel.store.save(value.run);
  const result = await f.host.lookup(f.project.projectId, ref(value.claim));
  assert.equal(result.state, 'linked');
  if (result.state === 'linked') assert.equal(result.task.state, 'unknown');
  assert.equal(f.models(), 0);
});
test('real passed checks and commit cannot qualify a descriptor bound to another retained input', async (t) => {
  const f = await fixture(t),
    value = await prepared(f),
    descriptor = path.join(value.at, 'site-automation.json');
  const wrong = JSON.parse(fs.readFileSync(descriptor, 'utf8')) as { inputHash: string };
  wrong.inputHash = '1'.repeat(64);
  fs.writeFileSync(descriptor, JSON.stringify(wrong));
  const checks = await runChecks(f.kernel, value.run);
  assert.equal(checks.result.passed, true, checks.result.output);
  assert.ok(checks.result.checks?.find((check) => check.kind === 'test')?.sourcePackage);
  value.run.tests.push(checks.result);
  f.kernel.store.save(value.run);
  await stageFinish(f.kernel, value.run);
  const result = await f.host.lookup(f.project.projectId, ref(value.claim));
  assert.equal(result.state, 'unknown');
  assert.equal(f.models(), 0);
});
test('revocation during committed Git reads prevents candidate publication and rejects old effect authority', async (t) => {
  const f = await fixture(t),
    value = await prepared(f),
    pending = f.host.lookup(f.project.projectId, ref(value.claim));
  const access = f.members.getProjectAccess(f.project.projectId);
  await f.members.saveProjectAccess(f.project.projectId, access.memberVersion, access.accessVersion, {
    implement: { [f.project.members[0].repoId]: 'none' },
  });
  const result = await pending;
  assert.notEqual(result.state === 'linked' && result.task.state === 'ready', true);
  assert.throws(() => f.host.assertCurrent(value.run));
  assert.equal(f.models(), 0);
});
test('authoritative profile mutation during Git lookup prevents stale publication', async (t) => {
  const f = await fixture(t),
    value = await prepared(f),
    pending = f.host.lookup(f.project.projectId, ref(value.claim));
  value.run.title = 'Changed while reading committed proof';
  f.kernel.store.save(value.run);
  const result = await pending;
  assert.equal(result.state, 'unknown');
  assert.equal(f.models(), 0);
});
test('identity/root substitution, malformed refs and revoked initial launch never create another task', async (t) => {
  const f = await fixture(t),
    value = await queued(f),
    scope = sourcePackageProjectAuthority(f.members, f.project.projectId);
  assert.throws(() => f.host.assertCurrent({ ...value.run, projectPath: path.join(f.root, 'foreign') }));
  assert.throws(() =>
    f.host.assertCurrent({
      ...value.run,
      sourcePackage: {
        version: 1,
        projectId: f.project.projectId,
        source: { id: 'job', version: 1 },
        requestKey: value.claim.identity.requestKey,
        requestHash: value.claim.identity.requestHash,
        authorityHash: scope.authorityHash,
      },
    }),
  );
  assert.equal((await f.host.lookup(f.project.projectId, { ...ref(value.claim), requestKey: 'other' })).state, 'unknown');
  assert.equal((await f.host.lookup('foreign-project', ref(value.claim))).state, 'unknown');
  const access = f.members.getProjectAccess(f.project.projectId);
  await f.members.saveProjectAccess(f.project.projectId, access.memberVersion, access.accessVersion, {
    plan: { [f.project.members[0].repoId]: 'none' },
  });
  assert.throws(() => f.host.assertCurrent(value.run));
  await f.prepare();
  assert.equal(f.launches(), 1);
  assert.equal(f.models(), 0);
});

async function repair(f: Fixture) {
  const project = f.project.projectId,
    authority = sourcePackageProjectAuthority(f.members, project).authorityHash;
  const drift: SiteDriftPorts = {
    async inspectDrift(_project, requested) {
      return {
        state: 'drift',
        projectId: project,
        automationId: requested.automationId,
        link: requested.link,
        briefRevision: 1,
        connectionId: 'fixture-connection',
        operationId: 'collect',
        base: {
          revision: '1.0.0',
          digest: '1'.repeat(64),
          manifestHash: '2'.repeat(64),
          runtimeHash: '3'.repeat(64),
          gitSha: '4'.repeat(40),
        },
        evidenceRef: 'retained-fixture-error',
        authorityHash: authority,
      };
    },
    assertDriftCurrent(value) {
      assert.equal(value.authorityHash, sourcePackageProjectAuthority(f.members, project).authorityHash);
    },
  };
  const incidents = new SiteRepairIncidents(f.dataDir, {
    assertProject(id) {
      assert.equal(id, project);
    },
    drift,
  });
  try {
    const observed = await incidents.observeDrift(project, {
      automationId: f.brief.id,
      link: { runId: 'retained-run', stageId: 'collect', executionId: 'fixture-error', cycle: 1, attempt: 1 },
    });
    assert.equal(observed.state, 'drift');
    if (observed.state !== 'drift') assert.fail();
    const assigned = await incidents.reserveRepair(project, observed.incident.id, 1);
    assert.equal(assigned.state, 'assigned');
    if (assigned.state !== 'assigned') assert.fail();
    return assigned.claim;
  } finally {
    incidents.close();
  }
}
const failedTerminal = {
  async inspectTerminal(claim: SiteTaskClaim) {
    return {
      state: 'terminal' as const,
      assignedRunId: claim.assignedRunId,
      identity: claim.identity,
      inputHash: claim.inputHash,
      runRecordHash: '9'.repeat(64),
      outcome: { kind: 'ended-without-package' as const, reason: 'failed' as const },
    };
  },
  assertTerminalCurrent() {},
};

test('repair-only retained history is rejected before missing-profile create projection and cannot dispatch through prepare', async (t) => {
  const f = await fixture(t),
    claim = await repair(f);
  assert.equal(claim.identity.purpose, 'repair');
  assert.deepEqual(f.claims.read(f.project.projectId, ref(claim)), claim);
  assert.equal(f.kernel.store.readProfileRun(claim.assignedRunId).state, 'missing');
  assert.equal((await f.host.lookup(f.project.projectId, ref(claim))).state, 'unknown');
  assert.equal((await f.prepare()).state, 'unavailable');
  assert.equal(f.launches(), 0);
  assert.equal(f.models(), 0);
  f.reopen();
  assert.equal((await f.host.lookup(f.project.projectId, ref(claim))).state, 'unknown');
  assert.equal(f.launches(), 0);
  assert.equal(f.models(), 0);
});

test('same-revision mixed history retains exact create replay and never projects repair as the create task', async (t) => {
  const f = await fixture(t),
    scope = sourcePackageProjectAuthority(f.members, f.project.projectId);
  const create = f.claims.reserve(f.project.projectId, f.brief.id, 1, scope.authorityHash).claim;
  await f.claims.refreshTerminal(f.project.projectId, ref(create), failedTerminal);
  const held = await repair(f);
  assert.deepEqual(
    f.claims
      .history(f.project.projectId, f.brief.id)
      .map((value) => value.claim.identity.purpose)
      .sort(),
    ['create', 'repair'],
  );
  const replay = f.claims.reserve(f.project.projectId, f.brief.id, 1, scope.authorityHash);
  assert.equal(replay.dispatch, false);
  assert.deepEqual(replay.claim, create);
  const result = await f.prepare();
  assert.equal(result.state, 'linked');
  if (result.state === 'linked') assert.equal(result.task.runId, create.assignedRunId);
  assert.equal((await f.host.lookup(f.project.projectId, ref(held))).state, 'unknown');
  assert.equal(f.launches(), 0);
  assert.equal(f.models(), 0);
});
