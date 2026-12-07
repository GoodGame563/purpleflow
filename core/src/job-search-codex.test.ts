import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Kernel } from './kernel.js';
import type { CoreSettings } from './types.js';
import type { CodexOptions } from './agents/codex.js';
import type { AgentResult } from './agents/common.js';
import type { JobAnalysisRequest } from './model/job-search-analysis.js';
import { jobSearchCodex } from './services/job-search-codex.js';
import { JobSearchModelBridge } from './services/job-search-modelbridge.js';

const request: JobAnalysisRequest = {
  projectId: 'selected-project',
  logicVersion: 'v1',
  task: {
    kind: 'profile-interpretation',
    profile: {
      id: 'profile',
      version: 1,
      createdAt: '2026-12-06T00:00:00.000Z',
      name: 'Selected',
      directions: ['Engineering'],
      constraints: [],
      preferences: [],
      notes: 'Explicitly selected note',
    },
  },
};
const output = { summary: 'Synthetic interpretation', score: null, sections: [], proposedConstraints: [], unsupportedClaims: [] };
function complete(options: CodexOptions, usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }): AgentResult {
  options.onSession?.('session-1');
  options.onTerminal?.({
    startedAt: '2026-12-06T00:00:00.000Z',
    finishedAt: '2026-12-06T00:00:01.000Z',
    code: 0,
    signal: null,
    durationMs: 1000,
    killed: false,
    timedOut: false,
    turnCompleted: true,
    turnFailed: false,
  });
  options.onStep?.({ kind: 'tool', text: 'shell command PRIVATE_ARGUMENT', detail: 'PRIVATE_PATH' });
  options.onStep?.({ kind: 'meta', model: 'reported-model' });
  return { ok: true, text: JSON.stringify(output), usage };
}
function fixture(t: test.TestContext, run: (options: CodexOptions) => Promise<AgentResult>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-codex-port-'));
  const options = {
    dataDir: dir,
    env: process.env,
    getSettings: () => ({ enabledAgents: ['codex'], models: {}, agentTimeoutMin: 1 }) as CoreSettings,
  };
  const k = {
    opts: options,
    hasTool: async () => true,
    tools: async () => ({ codex: process.execPath }) as Awaited<ReturnType<Kernel['tools']>>,
    codex: run,
  };
  const authority = {
    authorize: async (projectId: string) => {
      assert.equal(projectId, request.projectId);
    },
    dispatch: async <T>(_projectId: string, start: () => T) => start(),
  };
  const host = jobSearchCodex(k, authority);
  const beforeCleanup: (() => void)[] = [];
  t.after(async () => {
    await host.close();
    for (const close of beforeCleanup) close();
    const target = path.resolve(dir);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    fs.rmSync(target, { recursive: true, force: true });
  });
  return { dir, k, authority, host, beforeCleanup };
}

test('job model uses the existing Codex runner with a closed selected input and honest immutable cached telemetry', async (t) => {
  const calls: CodexOptions[] = [];
  const f = fixture(t, async (options) => {
    calls.push(options);
    return complete(options);
  });
  const bridge = new JobSearchModelBridge(f.dir, f.host.port);
  f.beforeCleanup.push(() => bridge.close());
  const injected = { ...request, secret: 'FOREIGN_PROFILE', task: { ...request.task, hidden: 'FOREIGN_CHAT' } };
  const first = await bridge.analyze(injected);
  const second = await bridge.analyze(request);
  assert.equal(calls.length, 1);
  assert.equal(first.runnerCalls, 1);
  assert.equal(first.modelCalls, null);
  assert.equal(first.measurement.inputTokens, null);
  assert.equal(first.measurement.execution?.reportedUsage, null);
  assert.equal(first.measurement.execution?.model, 'reported-model');
  assert.equal(first.measurement.execution?.tools, null);
  assert.equal(second.runnerCalls, 0);
  assert.equal(second.modelCalls, 0);
  assert.deepEqual(second.measurement, first.measurement);
  const call = calls[0];
  assert.equal(call.sandbox, 'read-only');
  assert.equal(call.userConfig, false);
  assert.equal(call.persist, false);
  assert.deepEqual(call.tools, []);
  assert.deepEqual(call.mcp, []);
  assert.deepEqual(call.addDirs, []);
  assert.ok(call.outputSchema);
  assert.deepEqual(JSON.parse(call.prompt), request);
  assert.equal(JSON.stringify(first).includes('PRIVATE_'), false);
  assert.equal(JSON.stringify(call).includes('FOREIGN_'), false);
  assert.equal(fs.existsSync(call.cwd), false);
  f.k.hasTool = async () => false;
  assert.equal((await bridge.analyze(request)).cacheHit, true, 'Saved results need project authority, not a new CLI invocation');
  await assert.rejects(f.host.port.run(request), /JOB_MODEL_CODEX_UNAVAILABLE/);
  f.authority.authorize = async () => {
    throw new Error('project access revoked');
  };
  await assert.rejects(bridge.analyze(request), /project access revoked/);
  assert.equal(calls.length, 1, 'Cached results still require current authority');
});

test('missing terminal and final project authority failures never return a completed model result', async (t) => {
  let dispatches = 0;
  const f = fixture(t, async () => {
    dispatches++;
    return { ok: true, text: JSON.stringify(output), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  });
  await assert.rejects(f.host.port.run(request), /JOB_MODEL_COMPLETION_UNAVAILABLE/);
  const revoked = new Error('project replaced');
  f.authority.dispatch = async () => {
    throw revoked;
  };
  await assert.rejects(f.host.port.run(request), (error) => error === revoked);
  assert.equal(dispatches, 1);
});

test('close seals admissions during an awaited runner and waits for it before the analysis store can close', async (t) => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(t, async (options) => {
    entered();
    await gate;
    return complete(options);
  });
  const work = f.host.port.run(request);
  const refused = assert.rejects(work, /JOB_MODEL_CLOSING/);
  await started;
  const closing = f.host.close();
  release();
  await closing;
  await refused;
  await assert.rejects(f.host.port.authorize(request), /JOB_MODEL_CLOSING/);
});

test('model cleanup preserves a substituted ordinary directory at the scratch path', async (t) => {
  let scratch = '';
  let retained = '';
  const f = fixture(t, async (options) => {
    scratch = options.cwd;
    retained = `${scratch}-original`;
    fs.renameSync(scratch, retained);
    fs.mkdirSync(scratch);
    fs.writeFileSync(path.join(scratch, 'replacement-marker.txt'), 'retain this replacement');
    return complete(options);
  });
  await f.host.port.run(request);
  assert.equal(fs.readFileSync(path.join(scratch, 'replacement-marker.txt'), 'utf8'), 'retain this replacement');
  assert.ok(fs.statSync(retained).isDirectory());
});

test('code zero accompanied by a terminal signal is never a successful model completion', async (t) => {
  const f = fixture(t, async (options) => {
    const result = complete(options);
    options.onTerminal?.({
      startedAt: '2026-12-06T00:00:00.000Z',
      finishedAt: '2026-12-06T00:00:01.000Z',
      code: 0,
      signal: 'SIGTERM',
      durationMs: 1000,
      killed: false,
      timedOut: false,
      turnCompleted: true,
      turnFailed: false,
    });
    return result;
  });
  await assert.rejects(f.host.port.run(request), /JOB_MODEL_COMPLETION_UNAVAILABLE/);
});
