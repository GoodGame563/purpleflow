import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProgramAdapters } from './services/program-adapters.js';
import { ProjectMembersService } from './services/project-members.js';
import { createLocalOwnerPort } from './windows-receipts.js';
import type { AdapterBinding, AdapterContext } from './model/adapters.js';
import { Orchestrator } from './orchestrator.js';
import type { CoreSettings, HarnessRun, HarnessWorkflow, ProgramAdapterConnection } from './types.js';
import type { AdapterMode } from './model/adapters.js';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { AdapterJournal } from './adapters/journal.js';
import type { AdapterJournalRecord } from './adapters/journal.js';
import type { AdapterSecretPort } from './model/adapter-secrets.js';
import { BackgroundAuthority } from './background/authority.js';
import { validateHarnessWorkflow } from './harness.js';

async function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'program-adapters-'));
  const dataDir = path.join(root, 'profile');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const global = path.join(root, 'gitconfig');
  fs.writeFileSync(global, '[user]\nname = Fixture\nemail = fixture@example.invalid\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'local fixture');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const members = new ProjectMembersService(dataDir, 'git', env);
  await members.attachProject(repo);
  const exe = fileURLToPath(new URL('../../app/native-bin/win32-x64/ProcessOwner.exe', import.meta.url));
  const profileId = randomUUID();
  const owner =
    process.platform === 'win32'
      ? createLocalOwnerPort(dataDir, profileId, {
          exe,
          sha256: createHash('sha256').update(fs.readFileSync(exe)).digest('hex'),
        })
      : undefined;
  const opened: ProgramAdapters[] = [];
  const open = (secrets?: AdapterSecretPort, assertJobRead?: ConstructorParameters<typeof ProgramAdapters>[0]['assertJobRead']) => {
    const service = new ProgramAdapters({
      dataDir,
      authorizedHost: true,
      owner,
      members: () => members,
      gitHead: async () => git('rev-parse', 'HEAD'),
      secrets,
      assertJobRead,
    });
    opened.push(service);
    return service;
  };
  t.after(async () => {
    for (const service of opened) await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const service = open();
  const packageDir = (id: string, mode = 'normal') => {
    const directory = path.join(root, id);
    fs.mkdirSync(directory);
    const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false };
    const operation = {
      id: 'read',
      title: 'Read',
      access: 'read',
      capability: 'generic.read',
      input: schema,
      output: schema,
      secrets: { preflight: [], execute: [], status: [] },
      timeoutMs: 10000,
      retry: { intervalMs: 1000, limit: mode === 'retry-once' || mode === 'slow-read' ? 2 : 0 },
      status: false,
      events: [],
      idempotency: 'none',
      cancelOperation: null,
      artifacts: [],
    };
    fs.writeFileSync(
      path.join(directory, 'adapter.json'),
      JSON.stringify({
        protocol: 1,
        id,
        version: '1.0.0',
        title: id,
        runtime: 'node',
        entry: 'index.cjs',
        files: ['index.cjs'],
        args: [],
        dependencies: [],
        secretNames: [],
        config: {
          type: 'object',
          properties: { prefix: { type: 'string' }, enabled: { type: 'boolean' } },
          required: ['prefix', 'enabled'],
          additionalProperties: false,
        },
        operations: [
          operation,
          {
            ...operation,
            id: 'write',
            title: 'Write',
            access: 'write',
            capability: 'generic.write',
            ...(mode === 'pending-write' ? { status: true, idempotency: 'key', retry: { intervalMs: 1000, limit: 1 } } : {}),
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(directory, 'index.cjs'),
      `
const fs = require('node:fs');
let raw='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>raw+=x);process.stdin.on('end',()=>{
 const r=JSON.parse(raw); fs.appendFileSync('calls.txt',r.method+'\\n');
 const common={protocol:1,method:r.method,key:r.key,operation:r.operation};
 ${mode === 'slow-read' ? "if(r.method==='execute'&&r.input.text!=='fast'){fs.writeFileSync('execute-started','x');setTimeout(()=>{fs.writeFileSync('execute-finished','x');process.stdout.write(JSON.stringify({...common,state:'succeeded',output:{text:'late'},artifacts:{}}));},3000);return;}" : ''}
 ${mode === 'slow-preflight' ? "if(r.method==='preflight'&&r.input.text==='slow'){fs.writeFileSync('preflight-started','x');setTimeout(()=>{fs.writeFileSync('preflight-finished','x');process.stdout.write(JSON.stringify({...common,state:'ready',checked:['runtime','config','connection']}));},3000);return;}" : ''}
 ${mode === 'retry-once' ? "if(r.method==='execute'&&!fs.existsSync('failed-once')){fs.writeFileSync('failed-once','x');process.exit(1);return;}" : ''}
 ${mode === 'pending-write' ? "if(r.method==='execute'&&r.operation==='write'){process.stdout.write(JSON.stringify({...common,state:'pending',externalId:'local-pending'}));return;}" : ''}
 process.stdout.write(JSON.stringify({...common,...(r.method==='preflight' ?
   ${mode === 'unavailable' ? "{state:'unavailable',reason:'access'}" : "{state:'ready',checked:['runtime','config','connection'],...(r.operation==='write'?{facts:{destination:r.destination,capability:'generic.write'}}:{})}"} :
   {state:'succeeded',output:${mode === 'bad-output' ? '{text:9}' : '{text:r.config.prefix+r.input.text}'},artifacts:{}})}));
});`,
    );
    return directory;
  };
  const inspect = (directory: string) => service.inspect(repo, directory, process.execPath);
  const register = async (directory: string, modes: Record<string, AdapterMode> = { read: 'automatic', write: 'forbidden' }) => {
    const preview = await inspect(directory);
    return service.register(repo, {
      directory,
      runtimePath: process.execPath,
      digest: preview.digest,
      trust: true,
      destination: 'local-fixture',
      accountId: 'fixture-owner',
      config: { prefix: 'hello ', enabled: false },
      modes,
    });
  };
  return { root, dataDir, repo, service, open, packageDir, inspect, register, env, exe, owner, profileId };
}
const binding = (record: { connectionId: string; revision: string }, operation = 'read'): AdapterBinding => ({
  connectionId: record.connectionId,
  revision: record.revision,
  operation,
  input: { text: 'world' },
});

test('two unrelated packages register, preflight, execute and reopen through one generic facade', async (t) => {
  const f = await fixture(t);
  const first = await f.register(f.packageDir('first-package'));
  const second = await f.register(f.packageDir('second-package'));
  assert.notEqual(first.record.digest, second.record.digest);
  assert.equal((await f.service.preflight(f.repo, binding(first.record))).state, 'ready');
  const row = await f.service.submit(f.repo, { ...binding(first.record), intent: 'one-click' });
  assert.equal(row.state, 'succeeded');
  assert.deepEqual(row.output, { text: 'hello world' });
  assert.equal((await f.service.submit(f.repo, { ...binding(first.record), intent: 'one-click' })).key, row.key);
  await f.service.close();
  const reopened = f.open();
  const connections = await reopened.list(f.repo);
  assert.equal(connections.length, 2);
  assert.deepEqual(connections[0].record.config, { prefix: 'hello ', enabled: false });
  assert.equal((await reopened.history(f.repo))[0].key, row.key);
  const next = await reopened.submit(f.repo, { ...binding(second.record), intent: 'second-package' });
  assert.equal(next.state, 'succeeded');
  assert.deepEqual(next.output, { text: 'hello world' });
});

test('invalid config and changed inspected bytes reject registration before any package execution', async (t) => {
  const f = await fixture(t);
  const directory = f.packageDir('validation-package');
  const preview = await f.inspect(directory);
  const input = {
    directory,
    runtimePath: process.execPath,
    digest: preview.digest,
    trust: true,
    destination: 'local-fixture',
    accountId: 'fixture',
    config: { prefix: 9, enabled: false },
    modes: { read: 'automatic' as const, write: 'forbidden' as const },
  };
  await assert.rejects(f.service.register(f.repo, input), /ADAPTER_CONFIG_SCHEMA:\/prefix/);
  assert.equal((await f.service.list(f.repo)).length, 0);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'adapters', 'work')), false);
  fs.appendFileSync(path.join(directory, 'index.cjs'), '\n// changed after preview');
  await assert.rejects(f.service.register(f.repo, { ...input, config: { prefix: '', enabled: false } }), /PACKAGE_CHANGED/);
  await assert.rejects(f.service.register(f.repo, { ...input, trust: false }), /ADAPTER_TRUST_REQUIRED/);
});

test('read permission never authorizes write; revocation blocks stale bindings and keeps history', async (t) => {
  const f = await fixture(t);
  const connection = await f.register(f.packageDir('rights-package'));
  await assert.rejects(f.service.submit(f.repo, { ...binding(connection.record, 'write'), intent: 'forbidden' }), /POLICY_FORBIDDEN/);
  const row = await f.service.submit(f.repo, { ...binding(connection.record), intent: 'read' });
  assert.equal(row.state, 'succeeded');
  await f.service.revoke(f.repo, connection.record.connectionId, connection.record.epoch);
  await assert.rejects(f.service.preflight(f.repo, binding(connection.record)), /ADAPTER_ACCESS/);
  assert.equal((await f.service.history(f.repo))[0].state, 'succeeded');
});

test('unavailable preflight and invalid result remain distinguishable from success', async (t) => {
  const f = await fixture(t);
  const unavailable = await f.register(f.packageDir('unavailable-package', 'unavailable'));
  assert.deepEqual((await f.service.preflight(f.repo, binding(unavailable.record))).state, 'unavailable');
  const invalid = await f.register(f.packageDir('invalid-package', 'bad-output'));
  const row = await f.service.submit(f.repo, { ...binding(invalid.record), intent: 'bad-output' });
  assert.equal(row.state, 'failed');
  assert.equal(row.code, 'SCHEMA');
  assert.equal(row.output, undefined);
  await f.service.close();
  assert.equal((await f.open().history(f.repo))[0].code, 'SCHEMA');
});

const stageWorkflow = (connection: ProgramAdapterConnection): HarnessWorkflow => ({
  version: 1,
  name: 'Installed operation stage',
  stages: [
    {
      id: 'adapter-check',
      title: 'Read package',
      kind: 'program',
      role: 'checks',
      command: '@harness/adapter-operation',
      args: [],
      isolation: 'trusted-host',
      timeoutMs: 10000,
      adapterCall: {
        ...binding(connection.record),
        digest: connection.record.digest,
        configHash: connection.record.configHash,
        accountId: connection.record.accountId,
        destination: connection.record.destination,
        epoch: connection.record.epoch,
      },
    },
  ],
});
test('job qualification references are captured by graph authority and require a fresh host assertion', async (t) => {
  const f = await fixture(t);
  const connection = await f.register(f.packageDir('source-admission-package'));
  const workflow = { ...stageWorkflow(connection), version: 2 as const, edges: [] };
  const stage = workflow.stages[0];
  if (stage.kind !== 'program') assert.fail();
  stage.pageImport = {
    version: 1,
    sourceId: 'control-vacancies',
    accountId: connection.record.accountId,
    streamId: 'vacancies',
    job: {
      ruleVersion: 'v1',
      rules: [],
      qualification: {
        version: 1,
        projectId: connection.record.project,
        source: { id: 'source', version: 1 },
        optionId: 'option',
        descriptorHash: 'a'.repeat(64),
        proofContractId: 'job-read-control-v1',
        contour: 'control',
      },
    },
  };
  assert.deepEqual(validateHarnessWorkflow(workflow), workflow);
  assert.throws(() => f.service.backgroundProgram(f.repo, stage.adapterCall!, stage.pageImport), /JOB_SOURCE_AUTHORITY_UNAVAILABLE/);
  let allowed = true;
  let checks = 0;
  await f.service.close();
  const service = f.open(undefined, (root, binding, scope) => {
    checks++;
    assert.equal(root, fs.realpathSync.native(f.repo));
    assert.deepEqual(binding, stage.adapterCall);
    assert.equal(scope.job?.qualification?.source.id, 'source');
    if (!allowed) throw new Error('JOB_SOURCE_AUTHORITY_UNAVAILABLE');
  });
  const host = coreFor(f);
  try {
    const authority = new BackgroundAuthority(host.core.harness, f.env, (...args) => service.backgroundProgram(...args));
    const first = authority.inspect(f.repo, 'Read source', workflow);
    const changed = structuredClone(workflow);
    if (changed.stages[0].kind !== 'program') assert.fail();
    changed.stages[0].pageImport!.job!.qualification!.optionId = 'different-option';
    assert.notEqual(authority.inspect(f.repo, 'Read source', changed).grantDigest, first.grantDigest);
    allowed = false;
    assert.throws(() => authority.inspect(f.repo, 'Read source', workflow), /JOB_SOURCE_AUTHORITY_UNAVAILABLE/);
    assert.equal(checks, 3, 'A saved selection does not bypass the current authority check');
    const bad = structuredClone(workflow);
    if (bad.stages[0].kind !== 'program') assert.fail();
    Object.assign(bad.stages[0].pageImport!.job!.qualification!, { receipt: 'self-asserted' });
    assert.throws(() => validateHarnessWorkflow(bad));
    assert.deepEqual(await service.history(f.repo), [], 'Preview must not issue an adapter operation');
  } finally {
    await host.close();
  }
});
function coreFor(f: Awaited<ReturnType<typeof fixture>>) {
  let modelCalls = 0;
  const core = new Orchestrator({
    dataDir: f.dataDir,
    promptsDir: path.resolve('prompts'),
    env: f.env,
    getSettings: () => ({ toolPaths: { git: 'git' }, enabledAgents: ['codex'], agentTimeoutMin: 1 }) as CoreSettings,
    background: {
      profileId: f.profileId,
      ownerBinary: { exe: f.exe, sha256: createHash('sha256').update(fs.readFileSync(f.exe)).digest('hex') },
    },
    runners: {
      codex: async () => {
        modelCalls++;
        throw new Error('Adapter stage must not launch a model');
      },
    },
  });
  return {
    core,
    modelCalls: () => modelCalls,
    close: async () => {
      await core.closeBackground();
      core.kernel.closeMemoryServices();
    },
  };
}
async function settled(core: Orchestrator, id: string, timeoutMs = 20000): Promise<HarnessRun> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = await core.getHarnessRun(id);
    assert.ok(run);
    if (run.status !== 'running') return run;
    assert.ok(Date.now() < deadline, 'Adapter stage must settle');
    await delay(20);
  }
}

test('installed adapter runs as a linear stage with validated receipt and remains visible after host restart', async (t) => {
  const f = await fixture(t);
  const connection = await f.register(f.packageDir('stage-package'));
  const invalid = await f.register(f.packageDir('stage-invalid-package', 'bad-output'));
  await f.service.close();
  let host = coreFor(f);
  let runId: string;
  try {
    const workflow = stageWorkflow(connection);
    await host.core.saveHarnessWorkflow(f.repo, workflow);
    const run = await host.core.harness.start(f.repo, 'Read using an installed package', workflow);
    assert.equal(run.status, 'passed');
    const row = run.attempts[0].stages[0];
    assert.equal(row.adapterOperation?.state, 'succeeded');
    assert.deepEqual(row.adapterOperation?.output, { text: 'hello world' });
    assert.equal(row.adapterOperation?.context.source, 'stage');
    assert.equal(row.adapterOperation?.context.runId, run.id);
    assert.equal(row.adapterOperation?.context.executionId, row.executionId);
    assert.equal(row.instructionGate?.state, 'consumed');
    assert.equal(host.modelCalls(), 0);
    runId = run.id;
    const changed = structuredClone(workflow);
    if (changed.stages[0].kind !== 'program') assert.fail();
    changed.stages[0].adapterCall!.input = { text: 'changed after trust' };
    await assert.rejects(host.core.harness.start(f.repo, 'Changed input', changed), /Host program is not trusted/);
    await assert.rejects(
      host.core.actProgramAdapter(f.repo, row.adapterOperationKey!, row.adapterOperation!.seq, 'retry'),
      /ADAPTER_STAGE_ACTION_UNAVAILABLE/,
    );
    await assert.rejects(
      host.core.harness.start(f.repo, 'Graph requires background authority', { ...workflow, version: 2, edges: [] }),
      /ADAPTER_BACKGROUND_UNAVAILABLE/,
    );
    const badWorkflow = stageWorkflow(invalid);
    await host.core.saveHarnessWorkflow(f.repo, badWorkflow);
    const failed = await host.core.harness.start(f.repo, 'Invalid package output', badWorkflow);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.attempts[0].stages[0].adapterOperation?.code, 'SCHEMA');
    assert.equal(failed.attempts[0].stages[0].stdout, undefined);
  } finally {
    await host.close();
  }
  host = coreFor(f);
  try {
    const restored = await host.core.getHarnessRun(runId);
    assert.equal(restored?.status, 'passed');
    assert.deepEqual(restored?.attempts[0].stages[0].adapterOperation?.output, { text: 'hello world' });
    assert.equal((await host.core.listProgramAdapters(f.repo)).length, 2);
    assert.equal(host.modelCalls(), 0);
  } finally {
    await host.close();
  }
});

test('adapter stage instruction question survives restart and consumes only at final execute admission', async (t) => {
  const f = await fixture(t);
  const connection = await f.register(f.packageDir('question-package'));
  await f.service.close();
  let host = coreFor(f);
  let id: string;
  try {
    await host.core.saveHarnessInstructionDocument(f.repo, 0, {
      id: 'operation-rule',
      level: 'global',
      text: 'Use operation old.',
      rules: [{ key: 'operation', scope: 'adapter-check', value: 'old', quote: 'Use operation old.' }],
    });
    const workflow = stageWorkflow(connection);
    await host.core.saveHarnessWorkflow(f.repo, workflow);
    const waiting = await host.core.harness.start(f.repo, 'Read the new operation', workflow);
    id = waiting.id;
    assert.equal(waiting.status, 'waiting');
    assert.equal(waiting.attempts[0].stages[0].launchState, undefined);
    assert.equal((await host.core.listProgramAdapterOperations(f.repo)).length, 0);
  } finally {
    await host.close();
  }
  host = coreFor(f);
  try {
    const waiting = await host.core.getHarnessRun(id);
    assert.equal(waiting?.status, 'waiting');
    const questions = await host.core.getHarnessInstructionQuestions(f.repo, id, 1);
    const question = questions.questions[0];
    assert.equal(question.mode, 'formal');
    assert.equal(question.status, 'pending');
    const executionId = waiting!.attempts[0].stages[0].executionId!;
    await host.core.answerHarnessInstructionQuestion(f.repo, id, 1, executionId, question.id, questions.revision, true);
    const done = await settled(host.core, id);
    assert.equal(done.status, 'passed');
    assert.equal(done.attempts[0].stages[0].instructionGate?.state, 'consumed');
    assert.equal((await host.core.listProgramAdapterOperations(f.repo)).length, 1);
    assert.equal(host.modelCalls(), 0);
    await assert.rejects(
      host.core.answerHarnessInstructionQuestion(f.repo, id, 1, executionId, question.id, questions.revision, true),
      /waiting/,
    );
  } finally {
    await host.close();
  }
});

test('forbidden operation and unavailable write stage never consume instruction authority or spawn an adapter', async (t) => {
  const f = await fixture(t);
  const forbidden = await f.register(f.packageDir('forbidden-stage-package'), { read: 'forbidden', write: 'ask' });
  await f.service.close();
  const host = coreFor(f);
  try {
    const workflow = stageWorkflow(forbidden);
    await host.core.saveHarnessWorkflow(f.repo, workflow);
    const run = await host.core.harness.start(f.repo, 'Read without permission', workflow);
    assert.equal(run.status, 'blocked');
    assert.notEqual(run.attempts[0].stages[0].instructionGate?.state, 'consumed');
    assert.equal((await host.core.listProgramAdapterOperations(f.repo)).length, 0);
    const write = structuredClone(workflow);
    if (write.stages[0].kind !== 'program') assert.fail();
    write.stages[0].adapterCall!.operation = 'write';
    await host.core.saveHarnessWorkflow(f.repo, write);
    const blocked = await host.core.harness.start(f.repo, 'Write stage unavailable', write);
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.attempts[0].stages[0].message ?? '', /ADAPTER_STAGE_WRITE_UNAVAILABLE/);
    assert.notEqual(blocked.attempts[0].stages[0].instructionGate?.state, 'consumed');
    assert.equal((await host.core.listProgramAdapterOperations(f.repo)).length, 0);
    assert.equal(host.modelCalls(), 0);
  } finally {
    await host.close();
  }
});

test('malformed public calls reject without poisoning or modifying the operation journal', async (t) => {
  const f = await fixture(t);
  const connection = await f.register(f.packageDir('strict-request-package'));
  const call = { ...binding(connection.record), intent: 'valid-intent' };
  const dir = path.join(f.dataDir, 'adapters', 'operations');
  const before = fs.readdirSync(dir);
  const invalid = [
    { ...call, unexpected: true },
    { ...call, context: { source: 'stage' } },
    { ...call, intent: 7 },
    { ...call, intent: '' },
    { ...call, input: { text: undefined } },
    { ...call, input: { text: () => 'no' } },
    { ...call, input: { text: 'x'.repeat(1024 * 1024) } },
    { ...call, connectionId: '../outside' },
  ];
  for (const candidate of invalid) await assert.rejects(f.service.submit(f.repo, candidate as never), /ADAPTER_BAD_REQUEST/);
  await assert.rejects(f.service.preflight(f.repo, { ...binding(connection.record), unexpected: true } as never), /ADAPTER_BAD_REQUEST/);
  assert.deepEqual(fs.readdirSync(dir), before);
  assert.deepEqual(await f.service.history(f.repo), []);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'adapters', 'work')), false);
  await f.service.close();
  const reopened = f.open();
  assert.deepEqual(await reopened.history(f.repo), []);
  assert.equal((await reopened.submit(f.repo, call)).state, 'succeeded');
});

test('known missing execute-secret binding fails preflight with the exact code before any package invocation', async (t) => {
  const f = await fixture(t);
  const directory = f.packageDir('protected-package');
  const file = path.join(directory, 'adapter.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.secretNames = ['token'];
  manifest.operations[0].secrets.execute = ['token'];
  fs.writeFileSync(file, JSON.stringify(manifest));
  const connection = await f.register(directory);
  const code = (error: unknown) =>
    Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ADAPTER_SECRET_BINDING_UNAVAILABLE');
  await assert.rejects(f.service.preflight(f.repo, binding(connection.record)), code);
  await assert.rejects(f.service.submit(f.repo, { ...binding(connection.record), intent: 'missing-secret' }), code);
  assert.equal((await f.service.history(f.repo)).length, 0);
  assert.equal(fs.existsSync(path.join(f.dataDir, 'adapters', 'work')), false);
});

test('stopping an issued real Node read cancels the existing native process and retains an unknown outcome', async (t) => {
  const f = await fixture(t);
  const connection = await f.register(f.packageDir('slow-read-package', 'slow-read'));
  const work = path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId);
  const submitted = f.service.submit(f.repo, { ...binding(connection.record), intent: 'slow-stop' });
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(path.join(work, 'execute-started'))) {
    assert.ok(Date.now() < deadline, 'Actual execute must start');
    await delay(25);
  }
  const row = (await f.service.history(f.repo))[0];
  const stopped = await f.service.action(f.repo, row.key, row.seq, 'stop');
  assert.equal(stopped.state, 'unknown');
  assert.equal(stopped.code, 'OUTCOME_UNKNOWN');
  assert.notEqual(stopped.code, 'STOPPED_BEFORE_SEND');
  assert.equal((await submitted).state, 'unknown');
  await delay(3200);
  assert.equal(fs.existsSync(path.join(work, 'execute-finished')), false);
  await f.service.close();
  const reopened = f.open();
  assert.equal((await reopened.history(f.repo))[0].state, 'unknown');
  await reopened.recover();
  await delay(1200);
  const calls = fs.readFileSync(path.join(work, 'calls.txt'), 'utf8').trim().split('\n');
  assert.equal(calls.filter((method) => method === 'execute').length, 1, 'Owner stop must not resume a read automatically after restart');
});

test('production Orchestrator recovery resumes an eligible persisted owner read without a model', async (t) => {
  const f = await fixture(t);
  const connection = await f.register(f.packageDir('retry-read-package', 'retry-once'));
  const failed = await f.service.submit(f.repo, { ...binding(connection.record), intent: 'recover-read' });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.code, 'EXIT');
  await f.service.close();
  const host = coreFor(f);
  try {
    await host.core.recover();
    const deadline = Date.now() + 15000;
    for (;;) {
      const row = (await host.core.listProgramAdapterOperations(f.repo))[0];
      if (row.state === 'succeeded') {
        assert.equal(row.key, failed.key);
        assert.deepEqual(row.output, { text: 'hello world' });
        break;
      }
      assert.ok(Date.now() < deadline, `Persisted read must recover, current ${row.state}/${row.code}`);
      await delay(50);
    }
    assert.equal(host.modelCalls(), 0);
  } finally {
    await host.close();
  }
});

test('journal validates its serialized create and replacement before publishing unreadable records', async (t) => {
  const f = await fixture(t);
  const connection = await f.register(f.packageDir('journal-defense-package'));
  const row = await f.service.submit(f.repo, { ...binding(connection.record), intent: 'valid-record' });
  await f.service.close();
  const file = path.join(f.dataDir, 'adapters', 'operations', `${row.key}.json`);
  const before = fs.readFileSync(file, 'utf8');
  const record = JSON.parse(before);
  const journal = new AdapterJournal(f.dataDir, true);
  try {
    const newKey = randomUUID();
    assert.throws(
      () => journal.create({ ...record, row: { ...record.row, key: newKey, call: { ...record.row.call, unexpected: true } } }),
      /JOURNAL_CORRUPT/,
    );
    assert.equal(fs.existsSync(path.join(path.dirname(file), `${newKey}.json`)), false);
    assert.throws(() => journal.save({ ...record, row: { ...record.row, call: { ...record.row.call, intent: 7 } } }), /JOURNAL_CORRUPT/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(journal.list().length, 1);
  } finally {
    journal.close();
  }
});

test('production recovery reconciles a persisted pending write by the original key without repeating execute', async (t) => {
  const f = await fixture(t);
  const connection = await f.register(f.packageDir('pending-write-package', 'pending-write'), { read: 'automatic', write: 'automatic' });
  const pending = await f.service.submit(f.repo, { ...binding(connection.record, 'write'), intent: 'pending-write' });
  assert.equal(pending.state, 'pending');
  await f.service.close();
  const host = coreFor(f);
  try {
    await host.core.recover();
    const deadline = Date.now() + 15000;
    for (;;) {
      const row = (await host.core.listProgramAdapterOperations(f.repo))[0];
      if (row.state === 'succeeded') {
        assert.equal(row.key, pending.key);
        break;
      }
      assert.ok(Date.now() < deadline, `Pending write must reconcile, current ${row.state}/${row.code}`);
      await delay(50);
    }
    const calls = fs
      .readFileSync(path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId, 'calls.txt'), 'utf8')
      .trim()
      .split('\n');
    assert.equal(calls.filter((method) => method === 'execute').length, 1);
    assert.equal(calls.filter((method) => method === 'status').length, 1);
    assert.equal(host.modelCalls(), 0);
  } finally {
    await host.close();
  }
});

test('stopping a later real adapter stage preserves the earlier validated result and operation receipt', async (t) => {
  const f = await fixture(t);
  const connection = await f.register(f.packageDir('multi-stage-stop-package', 'slow-read'));
  await f.service.close();
  const host = coreFor(f);
  try {
    const workflow = stageWorkflow(connection);
    const first = workflow.stages[0];
    if (first.kind !== 'program') assert.fail();
    first.adapterCall!.input = { text: 'fast' };
    workflow.stages.push({
      ...structuredClone(first),
      id: 'later-check',
      title: 'Slow second operation',
      adapterCall: { ...first.adapterCall!, input: { text: 'slow' } },
    });
    await host.core.saveHarnessWorkflow(f.repo, workflow);
    const initial = await host.core.startHarnessRun(f.repo, 'Fast then slow operation', workflow);
    const work = path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId);
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(path.join(work, 'execute-started'))) {
      assert.ok(Date.now() < deadline, 'Second execute must start');
      await delay(25);
    }
    const running = await host.core.getHarnessRun(initial.id);
    assert.ok(running);
    const earlier = structuredClone(running.attempts[0].stages[0]);
    assert.equal(earlier.status, 'passed');
    assert.equal(earlier.adapterOperation?.state, 'succeeded');
    const stopped = await host.core.stopHarnessRun(initial.id);
    assert.equal(stopped.status, 'interrupted');
    assert.deepEqual(stopped.attempts[0].stages[0], earlier);
    assert.equal(stopped.attempts[0].stages[1].unknown, true);
    const operations = await host.core.listProgramAdapterOperations(f.repo);
    assert.deepEqual(
      operations.find((row) => row.key === earlier.adapterOperationKey),
      earlier.adapterOperation,
    );
    await delay(3200);
    assert.equal(fs.existsSync(path.join(work, 'execute-finished')), false);
    assert.equal(host.modelCalls(), 0);
  } finally {
    await host.close();
  }
});

test('stopping the second preflight preserves the first success and permits an explicit new cycle without false unknowns', async (t) => {
  const f = await fixture(t);
  const connection = await f.register(f.packageDir('multi-preflight-stop-package', 'slow-preflight'));
  await f.service.close();
  const host = coreFor(f);
  try {
    const workflow = stageWorkflow(connection);
    const first = workflow.stages[0];
    if (first.kind !== 'program') assert.fail();
    first.adapterCall!.input = { text: 'fast' };
    workflow.stages.push({
      ...structuredClone(first),
      id: 'later-check',
      title: 'Slow second preflight',
      adapterCall: { ...first.adapterCall!, input: { text: 'slow' } },
    });
    await host.core.saveHarnessWorkflow(f.repo, workflow);
    const initial = await host.core.startHarnessRun(f.repo, 'Fast then slow preflight', workflow);
    const work = path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId);
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(path.join(work, 'preflight-started'))) {
      assert.ok(Date.now() < deadline, 'Second preflight must start');
      await delay(25);
    }
    const running = await host.core.getHarnessRun(initial.id);
    const earlier = structuredClone(running!.attempts[0].stages[0]);
    const stopped = await host.core.stopHarnessRun(initial.id);
    assert.deepEqual(stopped.attempts[0].stages[0], earlier);
    assert.equal(stopped.attempts[0].stages[1].unknown, undefined);
    assert.equal(stopped.attempts[0].stages[1].adapterOperation?.code, 'STOPPED_BEFORE_SEND');
    const calls = fs.readFileSync(path.join(work, 'calls.txt'), 'utf8').trim().split('\n');
    assert.equal(calls.filter((method) => method === 'execute').length, 1);
    assert.equal(fs.existsSync(path.join(work, 'preflight-finished')), false);
    const retried = await host.core.retryHarnessRun(initial.id);
    assert.equal(retried.cycle, 2);
    assert.equal(retried.status, 'passed');
    assert.deepEqual(retried.attempts[0].stages[0], earlier);
    assert.equal(host.modelCalls(), 0);
  } finally {
    await host.close();
  }
});

async function protectedPackage(f: Awaited<ReturnType<typeof fixture>>, id: string, echo = false) {
  const directory = f.packageDir(id);
  const file = path.join(directory, 'adapter.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.secretNames = ['token'];
  manifest.operations[0].secrets.execute = ['token'];
  fs.writeFileSync(file, JSON.stringify(manifest));
  const entry = path.join(directory, 'index.cjs');
  const source = fs
    .readFileSync(entry, 'utf8')
    .replace(
      'const common=',
      `if(r.method==='execute'){if(typeof r.secrets.token!=='string'){process.exit(3);return;}${echo ? 'process.stdout.write(r.secrets.token);return;' : ''}}\nconst common=`,
    );
  fs.writeFileSync(entry, source);
  return f.register(directory);
}
function filesUnder(root: string): string[] {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? filesUnder(path.join(root, entry.name)) : [path.join(root, entry.name)]));
}

test('secret references publish by CAS, replace/revoke without exposing values, and deliver only the declared execute name through stdin', async (t) => {
  const f = await fixture(t);
  const connection = await protectedPackage(f, 'secret-reference-package');
  await f.service.close();
  const marker = randomUUID();
  let resolutions = 0;
  const service = f.open({
    profileId: randomUUID(),
    resolve: async (request) => {
      resolutions++;
      assert.equal(request.method, 'execute');
      assert.deepEqual(
        request.scopes.map((scope) => scope.name),
        ['token'],
      );
      assert.equal(request.scopes[0].accountId, connection.record.accountId);
      return { token: marker };
    },
  });
  const input = {
    projectPath: f.repo,
    connectionId: connection.record.connectionId,
    expectedEpoch: 1,
    name: 'token',
    methods: ['execute' as const],
  };
  const prepared = service.prepareSecret(input);
  assert.throws(() => service.prepareSecret({ ...input, methods: ['preflight'] }), /ADAPTER_SECRET_SCOPE/);
  assert.throws(() => service.prepareSecret({ ...input, value: marker } as never), /ADAPTER_SECRET_SCOPE/);
  assert.throws(
    () => service.publishSecret(input, { ...prepared.scope, accountId: 'foreign-account', referenceId: randomUUID() }),
    /ADAPTER_SECRET_SCOPE/,
  );
  assert.throws(
    () => service.publishSecret(input, { ...prepared.scope, generation: 99, referenceId: randomUUID() }),
    /ADAPTER_SECRET_SCOPE/,
  );
  assert.equal(service.secretBindings(f.repo, connection.record.connectionId).epoch, 1);
  const other = path.join(f.root, 'other-project');
  fs.mkdirSync(other);
  const otherGit = (...args: string[]) => execFileSync('git', args, { cwd: other, env: f.env, encoding: 'utf8' });
  otherGit('init', '-q');
  fs.writeFileSync(path.join(other, 'README.md'), 'other synthetic project');
  otherGit('add', '.');
  otherGit('commit', '-qm', 'other');
  await new ProjectMembersService(f.dataDir, 'git', f.env).attachProject(other);
  assert.throws(() => service.prepareSecret({ ...input, projectPath: other }), /ADAPTER_ACCESS/);
  const view = service.publishSecret(input, { ...prepared.scope, referenceId: randomUUID() });
  assert.equal(view.epoch, 2);
  assert.equal(view.bindings[0].hasValue, true);
  assert.equal(JSON.stringify(view).includes(marker), false);
  assert.equal(JSON.stringify(view).includes('referenceId'), false);
  assert.throws(() => service.publishSecret(input, { ...prepared.scope, referenceId: randomUUID() }), /ADAPTER_SECRET_STALE/);
  assert.equal((await service.preflight(f.repo, binding(connection.record))).state, 'ready');
  assert.equal(resolutions, 0, 'Preflight gets no execute-only value');
  const row = await service.submit(f.repo, { ...binding(connection.record), intent: 'protected-call' });
  assert.equal(row.state, 'succeeded');
  assert.equal(resolutions, 1);
  const nextInput = { ...input, expectedEpoch: 2 };
  const replacement = service.prepareSecret(nextInput);
  const replaced = service.publishSecret(nextInput, { ...replacement.scope, referenceId: randomUUID() });
  assert.equal(replaced.epoch, 3);
  assert.notEqual(replacement.previousReferenceId, undefined);
  const stalePrepared = service.prepareSecret({ ...input, expectedEpoch: 3 });
  const revoked = service.revokeSecret({ ...input, expectedEpoch: 3, methods: [] });
  assert.equal(revoked.view.epoch, 4);
  assert.equal(revoked.view.bindings[0].hasValue, false);
  assert.throws(
    () => service.publishSecret({ ...input, expectedEpoch: 3 }, { ...stalePrepared.scope, referenceId: randomUUID() }),
    /ADAPTER_SECRET_STALE/,
  );
  await assert.rejects(service.preflight(f.repo, binding(connection.record)), /ADAPTER_SECRET_BINDING_UNAVAILABLE/);
  for (const file of filesUnder(f.dataDir))
    assert.equal(fs.readFileSync(file).includes(Buffer.from(marker)), false, 'No value in persisted profile files');
});

test('revocation after resolving a value but before native admission causes zero execute calls', async (t) => {
  const f = await fixture(t);
  const connection = await protectedPackage(f, 'secret-revoke-race-package');
  await f.service.close();
  const marker = randomUUID();
  const input = {
    projectPath: f.repo,
    connectionId: connection.record.connectionId,
    expectedEpoch: 1,
    name: 'token',
    methods: ['execute' as const],
  };
  const service = f.open({
    profileId: randomUUID(),
    resolve: async () => {
      service.revokeSecret({ ...input, expectedEpoch: 2, methods: [] });
      return { token: marker };
    },
  });
  const prepared = service.prepareSecret(input);
  service.publishSecret(input, { ...prepared.scope, referenceId: randomUUID() });
  const row = await service.submit(f.repo, { ...binding(connection.record), intent: 'revoke-before-spawn' });
  assert.equal(row.state, 'failed');
  assert.equal(row.output, undefined);
  const calls = fs
    .readFileSync(path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId, 'calls.txt'), 'utf8')
    .trim()
    .split('\n');
  assert.equal(calls.filter((method) => method === 'execute').length, 0);
  for (const file of filesUnder(f.dataDir)) assert.equal(fs.readFileSync(file).includes(Buffer.from(marker)), false);
});

test('a protected adapter echo is rejected and its value is absent from the durable journal', async (t) => {
  const f = await fixture(t);
  const connection = await protectedPackage(f, 'secret-echo-package', true);
  await f.service.close();
  const marker = randomUUID();
  const service = f.open({ profileId: randomUUID(), resolve: async () => ({ token: marker }) });
  const input = {
    projectPath: f.repo,
    connectionId: connection.record.connectionId,
    expectedEpoch: 1,
    name: 'token',
    methods: ['execute' as const],
  };
  service.publishSecret(input, { ...service.prepareSecret(input).scope, referenceId: randomUUID() });
  const row = await service.submit(f.repo, { ...binding(connection.record), intent: 'reject-echo' });
  assert.equal(row.state, 'failed');
  assert.equal(row.code, 'SECRET_ECHO');
  assert.equal(row.output, undefined);
  for (const file of filesUnder(f.dataDir)) assert.equal(fs.readFileSync(file).includes(Buffer.from(marker)), false);
});

test('status reconciliation needs only status bindings after the execute binding is revoked', async (t) => {
  const f = await fixture(t);
  const directory = f.packageDir('method-scoped-secrets', 'pending-write');
  const manifestPath = path.join(directory, 'adapter.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.secretNames = ['sendKey', 'readKey'];
  manifest.operations[1].secrets = { preflight: [], execute: ['sendKey'], status: ['readKey'] };
  manifest.operations[1].retry.intervalMs = 60000;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const connection = await f.register(directory, { read: 'automatic', write: 'automatic' });
  await f.service.close();
  const resolved: string[] = [];
  const secretPort: AdapterSecretPort = {
    profileId: randomUUID(),
    resolve: async ({ method, scopes }) => {
      resolved.push(method);
      assert.deepEqual(
        scopes.map((scope) => scope.name),
        [method === 'status' ? 'readKey' : 'sendKey'],
      );
      return Object.fromEntries(scopes.map((scope) => [scope.name, randomUUID()]));
    },
  };
  let service = f.open(secretPort);
  const common = { projectPath: f.repo, connectionId: connection.record.connectionId };
  const send = { ...common, expectedEpoch: 1, name: 'sendKey', methods: ['execute' as const] };
  service.publishSecret(send, { ...service.prepareSecret(send).scope, referenceId: randomUUID() });
  // Readiness for execute does not require the unused status binding.
  assert.equal((await service.preflight(f.repo, binding(connection.record, 'write'))).state, 'ready');
  const read = { ...common, expectedEpoch: 2, name: 'readKey', methods: ['status' as const] };
  service.publishSecret(read, { ...service.prepareSecret(read).scope, referenceId: randomUUID() });
  const pending = await service.submit(f.repo, { ...binding(connection.record, 'write'), intent: 'pending-with-status-secret' });
  assert.equal(pending.state, 'pending');
  service.revokeSecret({ ...send, expectedEpoch: 3, methods: [] });
  await assert.rejects(service.preflight(f.repo, binding(connection.record, 'write')), /ADAPTER_SECRET_BINDING_UNAVAILABLE/);
  await service.close();
  const journal = new AdapterJournal(f.dataDir, true);
  try {
    const record = journal.get(pending.key);
    if (record.retryState) record.retryState.status.nextAt = new Date(0).toISOString();
    record.nextAt = new Date(0).toISOString();
    journal.save(record);
  } finally {
    journal.close();
  }
  service = f.open(secretPort);
  const reconciled = await service.action(f.repo, pending.key, pending.seq, 'reconcile');
  assert.equal(reconciled.state, 'succeeded');
  assert.deepEqual(resolved, ['execute', 'status']);
});

test(
  'owned adapter pages keep distinct stable intents and one native proof per existing owner reservation',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const connection = await f.register(f.packageDir('owned-page-read'));
    const stage = stageWorkflow(connection).stages[0];
    assert.equal(stage.kind, 'program');
    if (stage.kind !== 'program') assert.fail();
    const execution = { runId: randomUUID(), stageId: stage.id, executionId: randomUUID(), attempt: 1 };
    let dispatches = 0;
    const admission = (_key: string, method: 'preflight' | 'execute' | 'status') => {
      if (method === 'execute') dispatches++;
    };
    const firstTarget = f.owner!.prepare();
    const first = await f.service.executeOwnedStage(f.repo, stage.adapterCall!, stage.timeoutMs, execution, 1, admission, firstTarget);
    assert.equal(first.operation.state, 'succeeded');
    assert.equal(first.outcome?.localStop, 'verified');
    assert.equal(first.outcome?.stdout, '');
    assert.equal(first.outcome?.stderr, '');
    assert.equal(first.reply?.state, 'succeeded');
    assert.equal(f.owner!.lookup(firstTarget.target.ref), 'verified');
    const duplicateTarget = f.owner!.prepare();
    const duplicate = await f.service.executeOwnedStage(
      f.repo,
      stage.adapterCall!,
      stage.timeoutMs,
      execution,
      1,
      admission,
      duplicateTarget,
    );
    assert.equal(duplicate.operation.key, first.operation.key);
    assert.equal(duplicate.outcome, undefined, 'An existing intent is not a new native execution proof');
    assert.equal(f.owner!.lookup(duplicateTarget.target.ref), 'unverified');
    const secondTarget = f.owner!.prepare();
    const second = await f.service.executeOwnedStage(f.repo, stage.adapterCall!, stage.timeoutMs, execution, 2, admission, secondTarget);
    assert.equal(second.operation.state, 'succeeded');
    assert.notEqual(second.operation.key, first.operation.key);
    assert.equal(f.owner!.lookup(secondTarget.target.ref), 'verified');
    assert.equal(dispatches, 2);
    const calls = fs
      .readFileSync(path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId, 'calls.txt'), 'utf8')
      .trim()
      .split('\n');
    assert.equal(calls.filter((method) => method === 'execute').length, 2);
  },
);

test(
  'existing background scheduler launches a registered read with one owner proof and zero model calls',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const connection = await f.register(f.packageDir('scheduled-registered-read'));
    await f.service.close();
    let host = coreFor(f);
    let runId = '';
    const scheduleId = randomUUID();
    try {
      await host.core.recoverBackground();
      const linear = stageWorkflow(connection);
      const graph = { ...linear, version: 2 as const, edges: [] };
      await host.core.saveHarnessWorkflow(f.repo, graph);
      const preview = await host.core.previewBackgroundSchedule(f.repo, 'Registered read through the existing timer');
      assert.equal(preview.programs[0].interpreter.path.toLowerCase(), fs.realpathSync.native(process.execPath).toLowerCase());
      assert.match(preview.programs[0].script.path, /index\.cjs$/);
      await host.core.saveBackgroundSchedule(
        f.repo,
        {
          id: scheduleId,
          revision: 1,
          enabled: true,
          firstDue: 0,
          periodMs: 60000,
          timeZone: 'UTC',
        },
        null,
        preview,
        'allowExact',
      );
      const dispatch = await host.core.runBackgroundSchedule(f.repo, scheduleId, 1);
      runId = dispatch.runId;
      const run = await settled(host.core, runId);
      assert.equal(run.status, 'passed', JSON.stringify(run));
      const row = run.attempts[0].stages[0];
      assert.equal(row.adapterOperation?.state, 'succeeded');
      assert.deepEqual(row.adapterOperation?.output, { text: 'hello world' });
      assert.equal(row.instructionGate?.state, 'consumed');
      const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'harness', 'runs', `${runId}.json`), 'utf8')) as HarnessRun;
      const command = saved.attempts[0].stages[0].backgroundProgram?.commands[0];
      assert.equal(command?.state, 'proved');
      assert.equal(command?.outcome?.localStop, 'verified');
      assert.equal(command?.outcome?.stdout, '');
      assert.equal(command?.outcome?.stderr, '');
      assert.equal(host.modelCalls(), 0);
    } finally {
      await host.close();
    }
    host = coreFor(f);
    try {
      await host.core.recoverBackground();
      assert.equal((await host.core.getHarnessRun(runId))?.status, 'passed');
      const history = await host.core.listProgramAdapterOperations(f.repo);
      assert.equal(history.filter((row) => row.context.runId === runId).length, 1);
      await host.core.revokeProgramAdapter(f.repo, connection.record.connectionId, connection.record.epoch);
      await assert.rejects(host.core.runBackgroundSchedule(f.repo, scheduleId, 1), /ADAPTER_STAGE_BINDING_CHANGED/);
      const calls = fs
        .readFileSync(path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId, 'calls.txt'), 'utf8')
        .trim()
        .split('\n');
      assert.equal(calls.filter((method) => method === 'execute').length, 1);
      assert.equal(host.modelCalls(), 0);
    } finally {
      await host.close();
    }
  },
);

test(
  'existing schedule stop cancels its actual registered read and preserves owned proof without a late result',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const connection = await f.register(f.packageDir('scheduled-slow-read', 'slow-read'));
    await f.service.close();
    const host = coreFor(f);
    try {
      await host.core.recoverBackground();
      await host.core.saveHarnessWorkflow(f.repo, { ...stageWorkflow(connection), version: 2, edges: [] });
      const preview = await host.core.previewBackgroundSchedule(f.repo, 'Stop the existing registered read');
      const scheduleId = randomUUID();
      await host.core.saveBackgroundSchedule(
        f.repo,
        { id: scheduleId, revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' },
        null,
        preview,
        'allowExact',
      );
      const dispatch = await host.core.runBackgroundSchedule(f.repo, scheduleId, 1);
      const work = path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId);
      const deadline = Date.now() + 15000;
      while (!fs.existsSync(path.join(work, 'execute-started'))) {
        assert.ok(Date.now() < deadline, 'Native registered read must actually start');
        await delay(20);
      }
      await host.core.stopBackgroundScheduleRun(f.repo, scheduleId, dispatch.runId);
      await delay(3200);
      assert.equal(fs.existsSync(path.join(work, 'execute-finished')), false);
      const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'harness', 'runs', `${dispatch.runId}.json`), 'utf8')) as HarnessRun;
      const row = saved.attempts[0].stages[0];
      assert.notEqual(row.status, 'passed');
      const command = row.backgroundProgram?.commands[0];
      assert.equal(command?.outcome?.localStop, 'verified');
      assert.equal(command?.outcome?.stdout, '');
      assert.equal(command?.receipt, undefined);
      assert.equal(host.modelCalls(), 0);
    } finally {
      await host.close();
    }
  },
);

async function scheduledAdapter(f: Awaited<ReturnType<typeof fixture>>, connection: ProgramAdapterConnection, text = 'world') {
  await f.service.close();
  const host = coreFor(f);
  await host.core.recoverBackground();
  const graph = { ...stageWorkflow(connection), version: 2 as const, edges: [] };
  const stage = graph.stages[0];
  if (stage.kind !== 'program') assert.fail();
  stage.adapterCall!.input = { text };
  await host.core.saveHarnessWorkflow(f.repo, graph);
  const preview = await host.core.previewBackgroundSchedule(f.repo, 'Scheduled adapter lifecycle control');
  const scheduleId = randomUUID();
  await host.core.saveBackgroundSchedule(
    f.repo,
    { id: scheduleId, revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' },
    null,
    preview,
    'allowExact',
  );
  const dispatch = await host.core.runBackgroundSchedule(f.repo, scheduleId, 1);
  return { host, scheduleId, runId: dispatch.runId, work: path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId) };
}
async function waitForMarker(file: string) {
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(file)) {
    assert.ok(Date.now() < deadline, 'Native fixture must actually start');
    await delay(20);
  }
}

function registeredJobPackage(f: Awaited<ReturnType<typeof fixture>>, mode: 'normal' | 'slow-next-preflight' = 'normal') {
  const directory = f.packageDir('registered-job-pages');
  const file = path.join(directory, 'adapter.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const string = { type: 'string' };
  const fields = {
    type: 'object',
    properties: { title: string, text: string, company: string, location: string, employment: string },
    required: ['title', 'text', 'company', 'location', 'employment'],
    additionalProperties: false,
  };
  const operation = manifest.operations[0];
  operation.capability = 'site.read';
  operation.input = {
    type: 'object',
    properties: {
      filters: { type: 'object', properties: { query: string }, required: ['query'], additionalProperties: false },
      cursor: string,
    },
    required: ['filters'],
    additionalProperties: false,
  };
  operation.output = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: { kind: { type: 'string', enum: ['vacancy'] }, id: string, revision: string, fields },
          required: ['kind', 'id', 'revision', 'fields'],
          additionalProperties: false,
        },
      },
      next: string,
      coverage: { type: 'string', enum: ['partial', 'complete'] },
    },
    required: ['items', 'coverage'],
    additionalProperties: false,
  };
  fs.writeFileSync(file, JSON.stringify(manifest));
  fs.writeFileSync(
    path.join(directory, 'index.cjs'),
    `
const fs=require('node:fs'); let raw=''; process.stdin.setEncoding('utf8'); process.stdin.on('data',x=>raw+=x); process.stdin.on('end',()=>{
 const r=JSON.parse(raw); fs.appendFileSync('calls.txt',r.method+'\\n');
 const common={protocol:1,method:r.method,key:r.key,operation:r.operation};
 ${mode === 'slow-next-preflight' ? "if(r.method==='preflight'&&r.input.cursor&&!fs.existsSync('preflight-next-started')){fs.writeFileSync('preflight-next-started','x');setTimeout(()=>{fs.writeFileSync('preflight-next-finished','x');process.stdout.write(JSON.stringify({...common,state:'ready',checked:['runtime','config','connection']}));},6000);return;}" : ''}
 if(r.method==='preflight'){process.stdout.write(JSON.stringify({...common,state:'ready',checked:['runtime','config','connection']}));return;}
 fs.appendFileSync('inputs.txt',JSON.stringify(r.input)+'\\n');
 const output=r.input.cursor===undefined?{items:[{kind:'vacancy',id:'vacancy-1',revision:'r1',fields:{title:'Engineer',text:'Local fixture vacancy',company:'Example',location:'Remote',employment:'full-time'}}],next:'watermark-1',coverage:'partial'}:{items:[],coverage:'partial'};
 process.stdout.write(JSON.stringify({...common,state:'succeeded',output,artifacts:{}}));
});`,
  );
  return directory;
}

test(
  'existing scheduler imports registered job pages into the retained workspace and reopens without another read',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const connection = await f.register(registeredJobPackage(f));
    await f.service.close();
    let host = coreFor(f);
    const projectId = (await host.core.listProjectMembers())[0].projectId;
    let runId: string;
    try {
      await host.core.recoverBackground();
      const graph = { ...stageWorkflow(connection), version: 2 as const, edges: [] };
      const stage = graph.stages[0];
      if (stage.kind !== 'program') assert.fail();
      stage.adapterCall!.input = { filters: { query: 'Engineer' } };
      stage.pageImport = {
        version: 1,
        sourceId: 'local-source',
        accountId: connection.record.accountId,
        streamId: 'vacancies',
        job: { ruleVersion: 'v1', rules: [{ id: 'open', kind: 'vacancy', category: 'open', status: 'new' }] },
      };
      await host.core.saveHarnessWorkflow(f.repo, graph);
      const preview = await host.core.previewBackgroundSchedule(f.repo, 'Collect only the local registered fixture');
      const scheduleId = randomUUID();
      await host.core.saveBackgroundSchedule(
        f.repo,
        { id: scheduleId, revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' },
        null,
        preview,
        'allowExact',
      );
      runId = (await host.core.runBackgroundSchedule(f.repo, scheduleId, 1)).runId;
      const run = await settled(host.core, runId, 90000);
      assert.equal(run.status, 'passed', JSON.stringify(run));
      assert.equal(run.attempts[0].stages[0].backgroundSummary?.pages, 2);
      const workspace = await host.core.getJobSearchWorkspace(projectId);
      assert.equal(workspace.connections.state, 'available');
      assert.equal(workspace.vacancies.length, 1);
      assert.equal(workspace.vacancies[0].title, 'Engineer');
      const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'harness', 'runs', `${runId}.json`), 'utf8')) as HarnessRun;
      const commands = saved.attempts[0].stages[0].backgroundProgram!.commands;
      assert.equal(commands.length, 2);
      for (const command of commands) {
        assert.equal(command.state, 'committed');
        assert.equal(command.outcome?.stdout, '');
        assert.equal(command.outcome?.stderr, '');
        assert.ok(command.jobPage);
      }
      assert.equal(host.modelCalls(), 0);
    } finally {
      await host.close();
    }
    host = coreFor(f);
    try {
      await host.core.recoverBackground();
      assert.equal((await host.core.getHarnessRun(runId))?.status, 'passed');
      assert.equal((await host.core.getJobSearchWorkspace(projectId)).vacancies.length, 1);
      const work = path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId);
      assert.equal(
        fs
          .readFileSync(path.join(work, 'calls.txt'), 'utf8')
          .trim()
          .split('\n')
          .filter((method) => method === 'execute').length,
        2,
      );
      const inputs = fs
        .readFileSync(path.join(work, 'inputs.txt'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.deepEqual(inputs, [{ filters: { query: 'Engineer' } }, { filters: { query: 'Engineer' }, cursor: 'watermark-1' }]);
      assert.equal(host.modelCalls(), 0);
    } finally {
      await host.close();
    }
  },
);

test(
  'job Stop during next-page preflight preserves the committed prefix and a new pass continues its checkpoint',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const connection = await f.register(registeredJobPackage(f, 'slow-next-preflight'));
    await f.service.close();
    let host = coreFor(f);
    const projectId = (await host.core.listProjectMembers())[0].projectId;
    const scheduleId = randomUUID();
    let runId: string;
    let reservedPage: NonNullable<HarnessRun['attempts'][number]['stages'][number]['backgroundProgram']>;
    try {
      await host.core.recoverBackground();
      const graph = { ...stageWorkflow(connection), version: 2 as const, edges: [] };
      const stage = graph.stages[0];
      if (stage.kind !== 'program') assert.fail();
      stage.adapterCall!.input = { filters: { query: 'Engineer' } };
      stage.pageImport = {
        version: 1,
        sourceId: 'local-source',
        accountId: connection.record.accountId,
        streamId: 'vacancies',
        job: { ruleVersion: 'v1', rules: [{ id: 'open', kind: 'vacancy', category: 'open', status: 'new' }] },
      };
      await host.core.saveHarnessWorkflow(f.repo, graph);
      const preview = await host.core.previewBackgroundSchedule(f.repo, 'Stop only the next unissued job page');
      await host.core.saveBackgroundSchedule(
        f.repo,
        { id: scheduleId, revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' },
        null,
        preview,
        'allowExact',
      );
      runId = (await host.core.runBackgroundSchedule(f.repo, scheduleId, 1)).runId;
      const work = path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId);
      const deadline = Date.now() + 90000;
      while (!fs.existsSync(path.join(work, 'preflight-next-started'))) {
        assert.ok(Date.now() < deadline, 'Second-page preflight must really start after the first commit');
        await delay(20);
      }
      reservedPage = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'harness', 'runs', `${runId}.json`), 'utf8')).attempts[0].stages[0]
        .backgroundProgram;
      await host.core.stopBackgroundScheduleRun(f.repo, scheduleId, runId);
      const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'harness', 'runs', `${runId}.json`), 'utf8')) as HarnessRun;
      const row = saved.attempts[0].stages[0];
      assert.equal(row.backgroundProgram?.phase, 'abandoned', JSON.stringify(row));
      assert.equal(row.unknown, false);
      assert.equal(row.backgroundProgram.commands.length, 1);
      assert.equal(row.backgroundProgram.commands[0].state, 'committed');
      assert.equal(row.backgroundProgram.cursor, 'watermark-1');
      assert.equal((await host.core.getJobSearchWorkspace(projectId)).vacancies.length, 1);
      await delay(6200);
      assert.equal(fs.existsSync(path.join(work, 'preflight-next-finished')), false);
      assert.equal(fs.readFileSync(path.join(work, 'inputs.txt'), 'utf8').trim().split('\n').length, 1);
      assert.equal(host.modelCalls(), 0);
    } finally {
      await host.close();
    }
    // Crash fixture: retain the real paired SQL release, but restore the graph's
    // last pre-release page reservation and the still-active pre-finalizer claim.
    const savedFile = path.join(f.dataDir, 'harness', 'runs', `${runId!}.json`);
    const beforeGraphSave = JSON.parse(fs.readFileSync(savedFile, 'utf8')) as HarnessRun;
    beforeGraphSave.attempts[0].stages[0].backgroundProgram = reservedPage!;
    fs.writeFileSync(savedFile, JSON.stringify(beforeGraphSave));
    const recoveryDb = new DatabaseSync(path.join(f.dataDir, 'background.sqlite'));
    try {
      recoveryDb.exec('BEGIN IMMEDIATE');
      recoveryDb.prepare('UPDATE claims SET outcome=NULL WHERE run_id=?').run(runId!);
      recoveryDb.prepare("UPDATE claim_bindings SET state='issued' WHERE run_id=?").run(runId!);
      recoveryDb.prepare('UPDATE schedules SET paused=0,active_run_id=? WHERE id=?').run(runId!, scheduleId);
      recoveryDb.exec('COMMIT');
    } finally {
      recoveryDb.close();
    }
    host = coreFor(f);
    try {
      await host.core.recoverBackground();
      const acknowledged = JSON.parse(fs.readFileSync(savedFile, 'utf8')) as HarnessRun;
      t.diagnostic(
        JSON.stringify({
          recovery: acknowledged.status,
          quarantine: acknowledged.quarantineReason,
          phase: acknowledged.attempts[0].stages[0].backgroundProgram?.phase,
        }),
      );
      assert.equal(acknowledged.attempts[0].stages[0].backgroundProgram?.phase, 'abandoned', JSON.stringify(acknowledged));
      assert.equal(acknowledged.attempts[0].stages[0].backgroundProgram?.commands.length, 1);
      await host.core.resumeBackgroundSchedule(f.repo, scheduleId, 1);
      const next = await host.core.runBackgroundSchedule(f.repo, scheduleId, 1);
      assert.notEqual(next.runId, runId);
      const run = await settled(host.core, next.runId, 90000);
      assert.equal(run.status, 'passed', JSON.stringify(run));
      const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'harness', 'runs', `${next.runId}.json`), 'utf8')) as HarnessRun;
      assert.equal(saved.attempts[0].stages[0].backgroundProgram?.commands[0].previousCursor, 'watermark-1');
      assert.equal((await host.core.getJobSearchWorkspace(projectId)).vacancies.length, 1);
      assert.equal(host.modelCalls(), 0);
    } finally {
      await host.close().catch((error) => {
        t.diagnostic(String(error));
        throw error;
      });
    }
  },
);

test(
  'scheduled slow preflight releases the graph lock so Stop cancels it before execute',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const connection = await f.register(f.packageDir('scheduled-preflight-stop', 'slow-preflight'));
    const { host, scheduleId, runId, work } = await scheduledAdapter(f, connection, 'slow');
    try {
      await waitForMarker(path.join(work, 'preflight-started'));
      const started = Date.now();
      await host.core.stopBackgroundScheduleRun(f.repo, scheduleId, runId);
      assert.ok(Date.now() - started < 2000, 'Stop must not wait for the slow preflight response');
      await delay(3200);
      assert.equal(fs.existsSync(path.join(work, 'preflight-finished')), false);
      const row = (await host.core.getHarnessRun(runId))!.attempts[0].stages[0];
      assert.equal(row.unknown, false);
      assert.notEqual(row.instructionGate?.state, 'consumed');
      assert.equal(fs.readFileSync(path.join(work, 'calls.txt'), 'utf8').includes('execute'), false);
      const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'harness', 'runs', `${runId}.json`), 'utf8')) as HarnessRun;
      assert.deepEqual(saved.attempts[0].stages[0].backgroundProgram?.commands, []);
      assert.equal(saved.attempts[0].stages[0].backgroundProgram?.phase, 'abandoned');
    } finally {
      await host.close();
    }
  },
);

test(
  'unavailable scheduled preflight finishes its unissued claim without inventing unknown native effects',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const connection = await f.register(f.packageDir('scheduled-unavailable-preflight', 'unavailable'));
    const { host, runId, work } = await scheduledAdapter(f, connection);
    try {
      const run = await settled(host.core, runId);
      assert.equal(run.status, 'blocked', JSON.stringify(run));
      assert.equal(run.attempts[0].stages[0].unknown, false);
      assert.notEqual(run.attempts[0].stages[0].instructionGate?.state, 'consumed');
      const deadline = Date.now() + 5000;
      while ((await host.core.listBackgroundSchedules(f.repo))[0].state.activeRunId) {
        assert.ok(Date.now() < deadline, 'Unissued claim must be finalized');
        await delay(25);
      }
      assert.equal((await host.core.listBackgroundSchedules(f.repo))[0].state.paused, true);
      assert.equal(fs.readFileSync(path.join(work, 'calls.txt'), 'utf8').includes('execute'), false);
    } finally {
      await host.close();
    }
  },
);

test(
  'graceful close seals new admissions and keeps adapter cancellation alive until scheduled claims stop',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const connection = await f.register(f.packageDir('scheduled-graceful-close', 'slow-read'));
    const { host, runId, work } = await scheduledAdapter(f, connection, 'slow');
    try {
      await waitForMarker(path.join(work, 'execute-started'));
      await host.close();
      await assert.rejects(
        host.core.submitProgramAdapter(f.repo, { ...binding(connection.record), intent: 'after-close' }),
        /ADAPTER_SERVICE_CLOSING/,
      );
      await delay(3200);
      assert.equal(fs.existsSync(path.join(work, 'execute-finished')), false);
      const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'harness', 'runs', `${runId}.json`), 'utf8')) as HarnessRun;
      const row = saved.attempts[0].stages[0];
      assert.notEqual(row.status, 'passed');
      assert.equal(row.backgroundProgram?.commands[0].outcome?.localStop, 'verified');
      assert.equal(row.backgroundProgram?.commands[0].outcome?.stdout, '');
      assert.equal(host.modelCalls(), 0);
    } finally {
      await host.close();
    }
  },
);

test(
  'graceful close during real scheduled preflight cancels before execute and finalizes an unissued claim',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const connection = await f.register(f.packageDir('scheduled-close-preflight', 'slow-preflight'));
    const { host, runId, work } = await scheduledAdapter(f, connection, 'slow');
    try {
      await waitForMarker(path.join(work, 'preflight-started'));
      await host.close();
      await delay(3200);
      assert.equal(fs.existsSync(path.join(work, 'preflight-finished')), false);
      assert.equal(fs.readFileSync(path.join(work, 'calls.txt'), 'utf8').includes('execute'), false);
      const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'harness', 'runs', `${runId}.json`), 'utf8')) as HarnessRun;
      const row = saved.attempts[0].stages[0];
      assert.equal(row.unknown, false);
      assert.equal(row.backgroundProgram?.phase, 'abandoned');
      assert.deepEqual(row.backgroundProgram?.commands, []);
      assert.notEqual(row.instructionGate?.state, 'consumed');
    } finally {
      await host.close();
    }
  },
);

test(
  'current source qualification joins one real registered page intent, native outcome and paired receipt across restart',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const directory = registeredJobPackage(f);
    const descriptor = {
      contractVersion: 1,
      operations: [
        {
          providerId: 'harness-job-control',
          destination: 'https://control.jobs.harness.invalid/',
          operationId: 'read',
          jobOperation: 'search',
          access: 'read',
          capability: 'site.read',
          logicalSourceId: 'harness-control-vacancies',
          streamId: 'vacancies',
          normalizerVersion: 'harness-job-page-v1',
          proofContractId: 'job-read-control-v1',
        },
      ],
    };
    const bytes = JSON.stringify(descriptor);
    fs.writeFileSync(path.join(directory, 'job-source.json'), bytes);
    const manifestFile = path.join(directory, 'adapter.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    manifest.files.push('job-source.json');
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    const preview = await f.inspect(directory);
    const connection = await f.service.register(f.repo, {
      directory,
      runtimePath: process.execPath,
      digest: preview.digest,
      trust: true,
      destination: 'https://control.jobs.harness.invalid/',
      accountId: 'control-public',
      config: { prefix: 'hello ', enabled: false },
      modes: { read: 'automatic', write: 'forbidden' },
    });
    const retired = await f.register(f.packageDir('retired-generic-package'));
    await f.service.revoke(f.repo, retired.record.connectionId, retired.record.epoch);
    await f.service.close();
    let host = coreFor(f);
    const projectId = (await host.core.listProjectMembers())[0].projectId;
    let runId: string;
    let reference: { id: string; version: number };
    let optionId: string;
    let receiptId: string;
    try {
      await host.core.recoverBackground();
      let view = await host.core.getJobSearchWorkspace(projectId);
      const saved = await host.core.applyJobSearchCommand(projectId, {
        kind: 'saveSource',
        expectedRevision: view.revision,
        input: {
          address: 'https://control.jobs.harness.invalid/',
          desiredOperations: ['search'],
          existingConnectionId: null,
        },
      });
      assert.equal(saved.ok, true, JSON.stringify(saved));
      view = await host.core.getJobSearchWorkspace(projectId);
      reference = { id: view.sourceWorkspace.sources[0].id, version: 1 };
      const option = view.sourceWorkspaceView.sources[0].operations[0].options[0];
      assert.equal(option.state, 'available');
      optionId = option.optionId;
      const selected = await host.core.applyJobSearchCommand(projectId, {
        kind: 'selectSourceConnection',
        source: reference,
        optionId,
        expectedRevision: view.revision,
      });
      assert.equal(selected.ok, true, JSON.stringify(selected));
      view = await host.core.getJobSearchWorkspace(projectId);
      const noProof = await host.core.applyJobSearchCommand(projectId, {
        kind: 'qualifySource',
        source: reference,
        optionId,
        operation: 'search',
        expectedRevision: view.revision,
      });
      assert.equal(noProof.ok, false, 'Metadata, automatic rights and manifest do not qualify a source');
      const graph = { ...stageWorkflow(connection), version: 2 as const, edges: [] };
      const stage = graph.stages[0];
      if (stage.kind !== 'program') assert.fail();
      stage.adapterCall!.input = { filters: { query: 'Engineer' } };
      stage.pageImport = {
        version: 1,
        sourceId: 'harness-control-vacancies',
        accountId: 'control-public',
        streamId: 'vacancies',
        job: {
          ruleVersion: 'v1',
          rules: [{ id: 'open', kind: 'vacancy', category: 'open', status: 'new' }],
          qualification: {
            version: 1,
            projectId,
            source: reference,
            optionId,
            descriptorHash: createHash('sha256').update(bytes).digest('hex'),
            proofContractId: 'job-read-control-v1',
            contour: 'control',
          },
        },
      };
      await host.core.saveHarnessWorkflow(f.repo, graph);
      const schedulePreview = await host.core.previewBackgroundSchedule(f.repo, 'Read only the local controlled source');
      const scheduleId = randomUUID();
      await host.core.saveBackgroundSchedule(
        f.repo,
        { id: scheduleId, revision: 1, enabled: true, firstDue: Date.now() + 60000, periodMs: 60000, timeZone: 'UTC' },
        null,
        schedulePreview,
        'allowExact',
      );
      runId = (await host.core.runBackgroundSchedule(f.repo, scheduleId, 1)).runId;
      const run = await settled(host.core, runId, 90000);
      assert.equal(run.status, 'passed', JSON.stringify(run));
      view = await host.core.getJobSearchWorkspace(projectId);
      const qualified = await host.core.applyJobSearchCommand(projectId, {
        kind: 'qualifySource',
        source: reference,
        optionId,
        operation: 'search',
        expectedRevision: view.revision,
      });
      assert.equal(qualified.ok, true, JSON.stringify(qualified));
      view = await host.core.getJobSearchWorkspace(projectId);
      const receipt = view.sourceWorkspaceView.sources[0].operations[0].receipt!;
      assert.equal(receipt.contour, 'control');
      receiptId = receipt.id;
      const operations = await host.core.listProgramAdapterOperations(f.repo);
      const dataOperation = operations.find(
        (row) =>
          !!row.output &&
          typeof row.output === 'object' &&
          !Array.isArray(row.output) &&
          Array.isArray(row.output.items) &&
          row.output.items.length > 0,
      )!;
      assert.ok(receipt.evidenceRefs.includes(`adapter:${dataOperation.key}`));
      assert.notEqual(dataOperation.key, run.attempts[0].stages[0].adapterOperationKey, 'A terminal last row is not the data page intent');
      assert.equal(host.modelCalls(), 0);
    } finally {
      await host.close();
    }
    host = coreFor(f);
    try {
      await host.core.recoverBackground();
      let view = await host.core.getJobSearchWorkspace(projectId);
      assert.equal(view.sourceWorkspaceView.sources[0].operations[0].receipt?.id, receiptId);
      const evidence = view.sourceWorkspaceView.sources[0].operations[0].receipt!.evidenceRefs;
      const operationKey = evidence.find((ref) => ref.startsWith('adapter:'))!.slice('adapter:'.length);
      const pathToOperation = path.join(f.dataDir, 'adapters', 'operations', `${operationKey}.json`);
      const originalOperation = fs.readFileSync(pathToOperation, 'utf8');
      for (const patch of [{ runId: 'other-run' }, { stageId: 'other-stage' }, { executionId: 'other-execution' }, { attempt: 999 }]) {
        const changed = JSON.parse(originalOperation) as { row: { context: AdapterContext } };
        Object.assign(changed.row.context, patch);
        fs.writeFileSync(pathToOperation, JSON.stringify(changed));
        const changedContext = await host.core.applyJobSearchCommand(projectId, {
          kind: 'qualifySource',
          source: reference!,
          optionId,
          operation: 'search',
          expectedRevision: view.revision,
        });
        assert.equal(changedContext.ok, false, 'The same intent must not conceal a different complete execution context');
      }
      fs.writeFileSync(pathToOperation, originalOperation);
      const actualRecord = JSON.parse(originalOperation) as AdapterJournalRecord;
      const actualExecute = actualRecord.attempts.find((attempt) => attempt.method === 'execute' && attempt.result === 'succeeded')!;
      assert.equal(actualExecute.mayHaveSent, true);
      assert.ok(actualExecute.ownedRef);
      const privateRun = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'harness', 'runs', `${runId}.json`), 'utf8')) as HarnessRun;
      const commands = privateRun.attempts[0].stages[0].backgroundProgram!.commands;
      assert.deepEqual(actualExecute.ownedRef, commands[0].ref);
      assert.notDeepEqual(commands[0].ref, commands[1].ref, 'Both real Native executions have distinct valid targets');
      for (const change of ['missing-issued', 'false-issued', 'missing-ref', 'different-valid-ref'] as const) {
        const record = JSON.parse(originalOperation) as AdapterJournalRecord;
        const execute = record.attempts.find((attempt) => attempt.method === 'execute' && attempt.result === 'succeeded')!;
        if (change === 'missing-issued') delete execute.mayHaveSent;
        if (change === 'false-issued') execute.mayHaveSent = false;
        if (change === 'missing-ref') delete execute.ownedRef;
        if (change === 'different-valid-ref') execute.ownedRef = commands[1].ref;
        fs.writeFileSync(pathToOperation, JSON.stringify(record));
        const result = await host.core.applyJobSearchCommand(projectId, {
          kind: 'qualifySource',
          source: reference!,
          optionId,
          operation: 'search',
          expectedRevision: view.revision,
        });
        assert.equal(result.ok, false, `Qualification refuses ${change} on the exact successful attempt`);
      }
      fs.writeFileSync(pathToOperation, originalOperation);
      const pathToRun = path.join(f.dataDir, 'harness', 'runs', `${runId}.json`);
      const original = fs.readFileSync(pathToRun, 'utf8');
      const changed = JSON.parse(original) as HarnessRun;
      changed.attempts[0].stages[0].backgroundProgram!.commands[0].receipt!.receiptDigest = 'a'.repeat(64);
      fs.writeFileSync(pathToRun, JSON.stringify(changed));
      const corrupt = await host.core.applyJobSearchCommand(projectId, {
        kind: 'qualifySource',
        source: reference!,
        optionId,
        operation: 'search',
        expectedRevision: view.revision,
      });
      assert.equal(corrupt.ok, false, 'A different paired receipt cannot qualify');
      fs.writeFileSync(pathToRun, original);
      const changedSource = await host.core.applyJobSearchCommand(projectId, {
        kind: 'saveSource',
        expectedRevision: view.revision,
        input: {
          id: reference!.id,
          address: 'https://control.jobs.harness.invalid/',
          desiredOperations: ['search', 'read-mail'],
          existingConnectionId: connection.record.connectionId,
        },
      });
      assert.equal(changedSource.ok, true, JSON.stringify(changedSource));
      view = await host.core.getJobSearchWorkspace(projectId);
      const oldProof = await host.core.applyJobSearchCommand(projectId, {
        kind: 'qualifySource',
        source: reference!,
        optionId,
        operation: 'search',
        expectedRevision: view.revision,
      });
      assert.equal(oldProof.ok, false, 'A previous source version is never reassigned retrospectively');
      const work = path.join(f.dataDir, 'adapters', 'work', connection.record.connectionId);
      assert.equal(
        fs
          .readFileSync(path.join(work, 'calls.txt'), 'utf8')
          .trim()
          .split('\n')
          .filter((x) => x === 'execute').length,
        2,
        'Qualification and reopen issue no reads',
      );
      assert.equal(host.modelCalls(), 0);
    } finally {
      await host.close();
    }
  },
);
