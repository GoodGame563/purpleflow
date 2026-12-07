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
import { drive } from './engine.js';
import type { SiteTaskClaims } from './sites/automation-task-claims.js';
import { waitGate } from './gates.js';
import net from 'node:net';
import { SiteRepairIncidents } from './sites/automation-repair-incidents.js';
import { sourcePackageProjectAuthority } from './services/job-source-run.js';
import type { ProjectMembersService } from './services/project-members.js';
import type { SiteBrief } from './model/site-automation.js';
import type { SourcePackageRunIdentity } from './model/source-package-run.js';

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

async function checkedSiteFixture(t: { after(callback: () => Promise<void>): void }) {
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
  return { f, brief, assigned, run, plan };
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
  const { f, brief, assigned, run, plan } = await checkedSiteFixture(t);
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

test('natural assigned drive waits for its actual gate2 work, releases once and refuses old effects after reopen', async (t) => {
  const { f, brief, assigned, run } = await checkedSiteFixture(t);
  const claims = (Reflect.get(f.core, 'sites') as { claims: SiteTaskClaims }).claims;
  const actualCompletion = f.core.kernel.onSiteCreateFinished!;
  let completionCalls = 0,
    completionError = '';
  f.core.kernel.onSiteCreateFinished = async (...args) => {
    completionCalls++;
    try {
      await actualCompletion(...args);
    } catch (error) {
      completionError = String(error);
      throw error;
    }
  };
  let release!: () => void,
    entered!: () => void,
    finished!: () => void,
    writes = 0,
    summaryHeld = false;
  const gate = new Promise<void>((done) => (release = done)),
    summaryEntered = new Promise<void>((done) => (entered = done)),
    committed = new Promise<void>((done) => (finished = done));
  f.core.kernel.on((event) => {
    if (event.type === 'run.finished' && event.runId === run.id) finished();
  });
  const actualTools = f.core.kernel.tools.bind(f.core.kernel);
  f.core.kernel.tools = async (need) => {
    if (!summaryHeld && need.length === 1 && need[0] === 'git') {
      summaryHeld = true;
      entered();
      await gate;
      writes++;
      fs.writeFileSync(path.join(f.dataDir, 'gate2-fixture-marker'), 'late issued work');
      throw Error('Bounded synthetic unavailable summary tool');
    }
    return actualTools(need);
  };
  waitGate(f.core.kernel, run, 'gate2');
  await summaryEntered;
  run.status = 'running';
  run.next = 'finish';
  f.core.kernel.store.save(run);
  const running = drive(f.core.kernel, run);
  try {
    await committed;
    assert.equal(claims.history(f.project.projectId, brief.id)[0].terminal, null);
    assert.equal(writes, 0);
  } finally {
    release();
  }
  await running;
  assert.equal(writes, 1);
  const terminal = claims.history(f.project.projectId, brief.id)[0].terminal;
  assert.equal(completionCalls, 1);
  assert.equal(completionError, '');
  assert.ok(terminal);
  assert.equal(terminal.outcome.kind, 'verified-package');
  assert.equal(terminal.assignedRunId, assigned.task.runId);
  assert.throws(() => f.core.kernel.exec(run, process.execPath, ['-e', 'throw Error("old effect")'], 1));
  await f.reopen();
  await f.core.listSiteAutomations(f.project.projectId);
  const reopened = (Reflect.get(f.core, 'sites') as { claims: SiteTaskClaims }).claims;
  assert.deepEqual(reopened.history(f.project.projectId, brief.id)[0].terminal, terminal);
  const next = await f.core.saveSiteAutomation(f.project.projectId, { ...input(), id: brief.id, goal: 'Next version' }, brief.revision);
  assert.equal(next.revision, brief.revision + 1);
  assert.equal(f.models(), 0);
});

async function naturalFinish(value: Awaited<ReturnType<typeof checkedSiteFixture>>) {
  value.run.status = 'running';
  value.run.next = 'finish';
  value.f.core.kernel.store.save(value.run);
  await drive(value.f.core.kernel, value.run);
  return (Reflect.get(value.f.core, 'sites') as { claims: SiteTaskClaims }).claims.history(value.f.project.projectId, value.brief.id)[0];
}

test('the existing finish learn call is issued once before the callback and its outer completion delays the receipt', async (t) => {
  const value = await checkedSiteFixture(t),
    work = value.f.core.kernel.siteTaskWork,
    original = work.track.bind(work);
  let release!: () => void,
    enter!: () => void,
    calls = 0,
    writes = 0;
  const gate = new Promise<void>((done) => (release = done)),
    entered = new Promise<void>((done) => (enter = done));
  work.track = function <T>(id: string, kind: Parameters<typeof original>[1], invoke: () => Promise<T>): Promise<T> {
    return original(id, kind, async () => {
      const result = await invoke();
      if (kind === 'learn') {
        calls++;
        enter();
        await gate;
        writes++;
      }
      return result;
    });
  };
  const pending = naturalFinish(value);
  try {
    await entered;
    const claims = (Reflect.get(value.f.core, 'sites') as { claims: SiteTaskClaims }).claims;
    assert.equal(claims.history(value.f.project.projectId, value.brief.id)[0].terminal, null);
    assert.equal(writes, 0);
  } finally {
    release();
  }
  assert.ok((await pending).terminal);
  assert.equal(calls, 1);
  assert.equal(writes, 1);
  assert.equal(value.f.models(), 0);
});

test('a concurrent manager control before terminal CAS invalidates the witness without deadlocking or changing finished code', async (t) => {
  const value = await checkedSiteFixture(t),
    claims = (Reflect.get(value.f.core, 'sites') as { claims: SiteTaskClaims }).claims,
    original = claims.refreshTerminal;
  let controls = 0;
  claims.refreshTerminal = function (project, ref, terminal) {
    assert.ok(terminal);
    return original.call(this, project, ref, {
      ...terminal,
      assertTerminalCurrent: (claim, observation) => {
        controls++;
        void value.f.core.resolveManagerAction(value.run.id, 'missing-action', false).catch(() => undefined);
        terminal.assertTerminalCurrent(claim, observation);
      },
    });
  };
  assert.equal((await naturalFinish(value)).terminal, null);
  assert.equal(controls, 1);
  assert.equal(value.run.status, 'finished');
  assert.equal(value.f.models(), 0);
});

test('loss of the terminal reply after its real COMMIT retains the original receipt across reopen', async (t) => {
  const value = await checkedSiteFixture(t),
    claims = (Reflect.get(value.f.core, 'sites') as { claims: SiteTaskClaims }).claims,
    original = claims.refreshTerminal;
  claims.refreshTerminal = async function (...args) {
    await Reflect.apply(original, this, args);
    throw Error('Synthetic lost reply after commit');
  };
  const receipt = (await naturalFinish(value)).terminal;
  assert.ok(receipt);
  assert.equal(value.run.status, 'finished');
  await value.f.reopen();
  await value.f.core.listSiteAutomations(value.f.project.projectId);
  const reopened = (Reflect.get(value.f.core, 'sites') as { claims: SiteTaskClaims }).claims;
  assert.deepEqual(reopened.history(value.f.project.projectId, value.brief.id)[0].terminal, receipt);
  assert.equal(value.f.models(), 0);
});

test('authority or profile replacement after Git inspection refuses terminal CAS and preserves the assignment', async (t) => {
  for (const change of ['authority', 'profile']) {
    const value = await checkedSiteFixture(t),
      claims = (Reflect.get(value.f.core, 'sites') as { claims: SiteTaskClaims }).claims,
      original = claims.refreshTerminal;
    claims.refreshTerminal = function (project, ref, terminal) {
      assert.ok(terminal);
      return original.call(this, project, ref, {
        ...terminal,
        inspectTerminal: async (claim) => {
          const observation = await terminal.inspectTerminal(claim);
          assert.equal(observation.state, 'terminal');
          if (change === 'authority') {
            const access = await value.f.core.getProjectAccess(project);
            await value.f.core.saveProjectAccess(project, access.memberVersion, access.accessVersion, {
              implement: { [value.f.project.members[0].repoId]: 'none' },
            });
          } else {
            const fresh = value.f.core.kernel.store.readProfileRun(value.run.id);
            assert.equal(fresh.state, 'found');
            if (fresh.state !== 'found') assert.fail();
            fresh.run.message = 'Changed after proof';
            value.f.core.kernel.store.save(fresh.run);
          }
          return observation;
        },
      });
    };
    assert.equal((await naturalFinish(value)).terminal, null);
    assert.equal(value.run.status, 'finished');
    assert.equal(value.f.models(), 0);
  }
});

test('restart, explicit Stop and an uncertain process result preserve the hold even after a later valid finish', async (t) => {
  for (const reason of ['restart', 'stop', 'uncertain']) {
    const value = await checkedSiteFixture(t);
    if (reason === 'restart') await value.f.reopen();
    else if (reason === 'stop') await value.f.core.dispatch({ type: 'run.stop', runId: value.run.id });
    else
      await value.f.core.kernel.siteTaskWork.observeProcess(
        value.run.id,
        Promise.resolve({ code: null, signal: null, stdout: '', stderr: '', durationMs: 1, killed: false, timedOut: true }),
      );
    assert.equal((await naturalFinish(value)).terminal, null);
    assert.equal(value.run.status, 'finished');
    assert.equal(value.f.models(), 0);
  }
});

test('ordinary and v1 job finish still commit without acquiring the site terminal callback', async (t) => {
  for (const kind of ['ordinary', 'v1']) {
    const { f, run } = await checkedSiteFixture(t);
    const legacy = structuredClone(run);
    legacy.id = randomUUID();
    legacy.status = 'running';
    legacy.next = 'finish';
    if (kind === 'ordinary') {
      delete legacy.sourcePackage;
      legacy.mode = 'quick';
    } else
      legacy.sourcePackage = {
        version: 1,
        projectId: f.project.projectId,
        source: { id: randomUUID(), version: 1 },
        requestKey: randomUUID(),
        requestHash: 'a'.repeat(64),
        authorityHash: 'b'.repeat(64),
      };
    let guardCalls = 0,
      completionCalls = 0;
    f.core.kernel.sourcePackageAuthority = (value) => {
      guardCalls++;
      assert.equal(value.sourcePackage?.version, 1);
    };
    f.core.kernel.onSiteCreateFinished = async () => {
      completionCalls++;
    };
    f.core.kernel.siteTaskWork.begin(legacy);
    f.core.kernel.store.save(legacy);
    await drive(f.core.kernel, legacy);
    assert.equal(legacy.status, 'finished');
    assert.ok(legacy.commit);
    assert.equal(completionCalls, 0);
    assert.equal(await f.core.kernel.siteTaskWork.settle(legacy), null);
    assert.equal(guardCalls > 0, kind === 'v1');
    assert.equal(f.models(), 0);
  }
});

test('a real Git commit failure after the preliminary finished save never issues a terminal receipt', async (t) => {
  const value = await checkedSiteFixture(t);
  value.f.core.kernel.opts.env.GIT_AUTHOR_NAME = '';
  const result = await naturalFinish(value);
  assert.equal(result.terminal, null);
  assert.equal(value.run.status, 'stopped');
  assert.equal(value.run.commit, undefined);
  assert.equal(value.f.models(), 0);
});

test('a checked candidate cannot be paired with a replacement live and profile record after lookup', async (t) => {
  const value = await checkedSiteFixture(t),
    tasks = (Reflect.get(value.f.core, 'sites') as { tasks: SiteAutomationTasks }).tasks,
    original = tasks.lookup;
  let replaced = false;
  tasks.lookup = async function (...args) {
    const checked = await original.call(this, ...args);
    if (!replaced && checked.state === 'linked' && checked.candidate) {
      replaced = true;
      value.run.tests = [];
      value.f.core.kernel.store.save(value.run);
      const current = await original.call(this, ...args);
      assert.ok(current.state === 'linked' && current.candidate === null);
    }
    return checked;
  };
  assert.equal((await naturalFinish(value)).terminal, null);
  assert.equal(replaced, true);
  assert.equal(value.f.models(), 0);
});

test('a public preview reserved on the exact RunID keeps the claim held before any preview command or socket', async (t) => {
  const value = await checkedSiteFixture(t),
    core = value.f.core;
  await core.saveProjectConfig(value.run.projectPath, {
    notes: { setup: '', lint: '', test: '' },
    setupCommand: '',
    lintCommand: '',
    testCommand: '',
    runCommand: 'node --version',
    appUrl: 'http://127.0.0.1:{port}',
  });
  let listen!: () => void, enter!: () => void;
  const entered = new Promise<void>((done) => (enter = done));
  const mocked = t.mock.method(
    net,
    'createServer',
    () =>
      ({
        unref() {},
        on() {},
        listen(_port: number, _host: string, callback: () => void) {
          listen = callback;
          enter();
        },
        address() {
          return { port: 12345 };
        },
        close(done: () => void) {
          done();
        },
      }) as unknown as net.Server,
  );
  const preview = core.startPreview(value.run.id);
  await entered;
  try {
    assert.equal(core.kernel.previewLaunches.has(value.run.id), true);
    assert.equal((await naturalFinish(value)).terminal, null);
  } finally {
    await core.stopPreview(value.run.id);
    listen();
    assert.equal((await preview).status, 'idle');
    mocked.mock.restore();
  }
  assert.equal(value.f.models(), 0);
});

test('a ready preview appearing immediately before terminal CAS keeps the claim held', async (t) => {
  const value = await checkedSiteFixture(t),
    claims = (Reflect.get(value.f.core, 'sites') as { claims: SiteTaskClaims }).claims,
    original = claims.refreshTerminal;
  let observed = false;
  claims.refreshTerminal = function (project, ref, terminal) {
    assert.ok(terminal);
    return original.call(this, project, ref, {
      ...terminal,
      assertTerminalCurrent: (claim, observation) => {
        observed = true;
        value.f.core.kernel.previews.set(value.run.id, { status: 'ready', url: 'http://127.0.0.1:12345', command: 'fixture-only' });
        terminal.assertTerminalCurrent(claim, observation);
      },
    });
  };
  try {
    assert.equal((await naturalFinish(value)).terminal, null);
    assert.equal(observed, true);
  } finally {
    // This state is only a fixture projection; no preview process was launched.
    value.f.core.kernel.previews.delete(value.run.id);
  }
  assert.equal(value.f.models(), 0);
});

test('clearing preview maps by Stop is not evidence that the site assignment can be released', async (t) => {
  const value = await checkedSiteFixture(t);
  value.f.core.kernel.previews.set(value.run.id, { status: 'ready', url: 'http://127.0.0.1:12345', command: 'fixture-only' });
  await value.f.core.stopPreview(value.run.id);
  assert.equal(value.f.core.kernel.previews.has(value.run.id), false);
  assert.equal(value.f.core.kernel.previewLaunches.has(value.run.id), false);
  assert.equal((await naturalFinish(value)).terminal, null);
  assert.equal(value.f.models(), 0);
});

test('a retired source assignment cannot issue another preview before port reservation', async (t) => {
  const value = await checkedSiteFixture(t);
  assert.ok((await naturalFinish(value)).terminal);
  await value.f.core.saveProjectConfig(value.run.projectPath, {
    setupCommand: '',
    lintCommand: '',
    testCommand: '',
    notes: { setup: '', lint: '', test: '' },
    runCommand: 'node --version',
    appUrl: 'http://127.0.0.1:{port}',
  });
  const ports = t.mock.method(net, 'createServer', () => {
    throw Error('A port must not be reserved');
  });
  await assert.rejects(value.f.core.startPreview(value.run.id));
  assert.equal(ports.mock.callCount(), 0);
  assert.equal(value.f.core.kernel.previewLaunches.has(value.run.id), false);
  assert.equal(value.f.models(), 0);
});

/** Synthetic trusted drift ports exercise real schema4 rows, never installed-adapter or repair execution authority. */
async function retainRepair(f: Awaited<ReturnType<typeof fixture>>, brief: SiteBrief) {
  const members = (Reflect.get(f.core, 'projectMembersService') as () => ProjectMembersService).call(f.core),
    current = () => sourcePackageProjectAuthority(members, f.project.projectId).authorityHash,
    base = { revision: '1.0.0', digest: 'b'.repeat(64), manifestHash: 'c'.repeat(64), runtimeHash: 'd'.repeat(64), gitSha: 'e'.repeat(40) };
  const incidents = new SiteRepairIncidents(f.dataDir, {
    assertProject: (project) => {
      assert.equal(project, f.project.projectId);
      current();
    },
    drift: {
      inspectDrift: async (project, ref) => ({
        state: 'drift',
        projectId: project,
        automationId: brief.id,
        briefRevision: brief.revision,
        link: { ...ref.link },
        connectionId: 'control-connection',
        operationId: 'collect',
        base,
        evidenceRef: 'control-saved-error',
        authorityHash: current(),
      }),
      assertDriftCurrent: (observation) => {
        assert.equal(observation.authorityHash, current());
        assert.deepEqual(observation.base, base);
      },
    },
  });
  try {
    const observed = await incidents.observeDrift(f.project.projectId, {
      automationId: brief.id,
      link: { runId: 'control-execution', cycle: 0, stageId: 'collect', executionId: 'control-attempt', attempt: 0 },
    });
    assert.equal(observed.state, 'drift');
    if (observed.state !== 'drift') assert.fail();
    const retained = await incidents.reserveRepair(f.project.projectId, observed.incident.id, 1);
    assert.equal(retained.state, 'assigned');
    if (retained.state !== 'assigned') assert.fail();
    assert.equal(retained.claim.identity.purpose, 'repair');
    return retained.claim;
  } finally {
    incidents.close();
  }
}

test('schema4 create and repair of the same revision project only the original create task', async (t) => {
  const value = await checkedSiteFixture(t);
  assert.ok((await naturalFinish(value)).terminal);
  const repair = await retainRepair(value.f, value.brief),
    claims = (Reflect.get(value.f.core, 'sites') as { claims: SiteTaskClaims }).claims;
  assert.equal(claims.history(value.f.project.projectId, value.brief.id).length, 2);
  const shown = (await value.f.core.listSiteAutomations(value.f.project.projectId))[0];
  assert.equal(shown.task?.requestKey, value.assigned.ref.requestKey);
  assert.equal(shown.task?.runId, value.assigned.task.runId);
  assert.notEqual(shown.task?.runId, repair.assignedRunId);
  assert.equal(shown.package, null);
  assert.equal(value.f.core.kernel.store.readProfileRun(repair.assignedRunId).state, 'missing');
  assert.equal(value.f.models(), 0);
});

test('schema4 repair-only history cannot project, look up or dispatch a create task', async (t) => {
  const f = await fixture(t),
    brief = await f.core.saveSiteAutomation(f.project.projectId, input(), 0),
    repair = await retainRepair(f, brief),
    ref = { automationId: brief.id, briefRevision: brief.revision, requestKey: repair.identity.requestKey };
  assert.equal((await f.core.listSiteAutomations(f.project.projectId))[0].task, null);
  const read = f.core.kernel.store.readProfileRun;
  let repairProfileReads = 0;
  f.core.kernel.store.readProfileRun = function (id) {
    if (id === repair.assignedRunId) repairProfileReads++;
    return read.call(this, id);
  };
  assert.notEqual((await f.core.lookupSiteAutomationTask(f.project.projectId, ref)).state, 'linked');
  assert.equal(repairProfileReads, 0);
  assert.equal((await f.core.prepareSiteAutomation(f.project.projectId, brief.id, brief.revision)).state, 'unavailable');
  assert.equal(repairProfileReads, 0);
  assert.equal((Reflect.get(f.core, 'sites') as { claims: SiteTaskClaims }).claims.history(f.project.projectId, brief.id).length, 1);
  assert.equal(read.call(f.core.kernel.store, repair.assignedRunId).state, 'missing');
  // @ts-expect-error A retained repair identity is not an executable SourcePackageRunIdentity.
  const notAnAssignedRun: SourcePackageRunIdentity = repair.identity;
  void notAnAssignedRun;
  assert.equal(f.models(), 0);
});
