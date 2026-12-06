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
import type { AdapterBinding } from './model/adapters.js';
import { Orchestrator } from './orchestrator.js';
import type { CoreSettings, HarnessRun, HarnessWorkflow, ProgramAdapterConnection } from './types.js';
import type { AdapterMode } from './model/adapters.js';
import { setTimeout as delay } from 'node:timers/promises';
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
  const owner =
    process.platform === 'win32'
      ? createLocalOwnerPort(dataDir, randomUUID(), {
          exe,
          sha256: createHash('sha256').update(fs.readFileSync(exe)).digest('hex'),
        })
      : undefined;
  const opened: ProgramAdapters[] = [];
  const open = () => {
    const service = new ProgramAdapters({
      dataDir,
      authorizedHost: true,
      owner,
      members: () => members,
      gitHead: async () => git('rev-parse', 'HEAD'),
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
      retry: { intervalMs: 1000, limit: 0 },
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
        operations: [operation, { ...operation, id: 'write', title: 'Write', access: 'write', capability: 'generic.write' }],
      }),
    );
    fs.writeFileSync(
      path.join(directory, 'index.cjs'),
      `
const fs = require('node:fs');
let raw='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>raw+=x);process.stdin.on('end',()=>{
 const r=JSON.parse(raw); fs.appendFileSync('calls.txt',r.method+'\\n');
 const common={protocol:1,method:r.method,key:r.key,operation:r.operation};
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
  return { root, dataDir, repo, service, open, packageDir, inspect, register, env, exe };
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
function coreFor(f: Awaited<ReturnType<typeof fixture>>) {
  let modelCalls = 0;
  const core = new Orchestrator({
    dataDir: f.dataDir,
    promptsDir: path.resolve('prompts'),
    env: f.env,
    getSettings: () => ({ toolPaths: { git: 'git' }, enabledAgents: ['codex'], agentTimeoutMin: 1 }) as CoreSettings,
    background: {
      profileId: randomUUID(),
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
async function settled(core: Orchestrator, id: string): Promise<HarnessRun> {
  const deadline = Date.now() + 20000;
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
    assert.throws(() => validateHarnessWorkflow({ ...workflow, version: 2, edges: [] }), /linear/);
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
