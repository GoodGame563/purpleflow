import assert from 'node:assert/strict';
import test from 'node:test';
import { JobAgentTurns, JOB_AGENT_TOKEN_ENV } from './services/job-agent-turns.js';
import type { JobAgentTurnCapture, JobAgentTurnRequest } from './services/job-agent-turns.js';
import { codexArgs } from './agents/codex.js';
import { Kernel } from './kernel.js';
import { createChat, getChat, sendChat, stopChat } from './services/chat.js';
import { emptyUsage } from './agents/common.js';
import type { CodexOptions } from './agents/codex.js';
import type { CoreSettings } from './types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const request = (answerId = 'answer-a'): JobAgentTurnRequest => ({
  chatId: 'chat-a',
  answerId,
  projectPath: 'D:/synthetic-project',
  selection: { sources: [], collections: ['vacancy'], includeText: false },
  assertCurrent: () => undefined,
});
function captured(check: () => void = () => undefined): JobAgentTurnCapture {
  return {
    instructions: 'operationRef: allowed-read',
    ports: {
      captureAuthority: () => ({ assertCurrent: check }),
      list: async () => ({
        rows: [{ kind: 'vacancy', ref: 'row-a', title: 'Synthetic', company: 'Control' }],
        next: null,
        truncated: false,
      }),
      get: async () => null,
      adapterRead: async () => ({ protocol: 1, ok: false, code: 'unavailable' }),
      adapterResult: async () => ({ protocol: 1, ok: false, code: 'unknown' }),
    },
  };
}
const list = JSON.stringify({ action: 'list', collection: 'vacancy' });
test('one answer owns a random env bearer; CLI contains its name, never its value; ordinary args stay unchanged', async () => {
  const turns = new JobAgentTurns({ endpoint: () => 'http://127.0.0.1:1234/mcp/jobs', capture: async () => captured() });
  const binding = await turns.begin(request());
  const token = binding.env[JOB_AGENT_TOKEN_ENV];
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const options = { cwd: 'D:/synthetic-project', sandbox: 'read-only' as const, model: 'synthetic', mcp: [binding.mcp] };
  const args = codexArgs(options, { lastFile: 'last.txt' });
  assert.ok(args.some((arg) => arg.includes(`bearer_token_env_var="${JOB_AGENT_TOKEN_ENV}"`)));
  assert.equal(args.join(' ').includes(token), false);
  assert.equal(binding.instructions.includes(token), false);
  const plain = codexArgs({ cwd: 'D:/synthetic-project', sandbox: 'read-only' }, { lastFile: 'last.txt' });
  assert.equal(
    plain.some((arg) => arg.includes('mcp_servers')),
    false,
  );
  assert.deepEqual(await turns.read('wrong-token', list), { ok: false, code: 'forbidden' });
  assert.equal((await turns.read(token, list)).ok, true);
  binding.close();
  assert.deepEqual(await turns.read(token, list), { ok: false, code: 'forbidden' });
});
test('replacement, Stop, actual answer change, expiry and profile close revoke disclosure', async () => {
  let now = 0;
  const turns = new JobAgentTurns({ endpoint: () => 'http://127.0.0.1:1234/mcp/jobs', capture: async () => captured(), now: () => now });
  const first = await turns.begin(request());
  const second = await turns.begin(request('answer-b'));
  assert.deepEqual(await turns.read(first.env[JOB_AGENT_TOKEN_ENV], list), { ok: false, code: 'forbidden' });
  first.close();
  assert.equal((await turns.read(second.env[JOB_AGENT_TOKEN_ENV], list)).ok, true);
  turns.revokeChat('chat-a');
  assert.deepEqual(await turns.read(second.env[JOB_AGENT_TOKEN_ENV], list), { ok: false, code: 'forbidden' });
  let current = true;
  const third = await turns.begin({
    ...request(),
    assertCurrent: () => {
      if (!current) throw new Error('answer changed');
    },
  });
  current = false;
  assert.deepEqual(await turns.read(third.env[JOB_AGENT_TOKEN_ENV], list), { ok: false, code: 'forbidden' });
  const fourth = await turns.begin(request());
  now += 4 * 60 * 60_000;
  assert.deepEqual(await turns.read(fourth.env[JOB_AGENT_TOKEN_ENV], list), { ok: false, code: 'forbidden' });
  turns.close();
  await assert.rejects(turns.begin(request()), /JOB_AGENT_TURN_UNAVAILABLE/);
});
test('Stop during async source capture cannot publish a late bearer', async () => {
  let finish!: (value: JobAgentTurnCapture) => void;
  const turns = new JobAgentTurns({
    endpoint: () => 'http://127.0.0.1:1234/mcp/jobs',
    capture: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const pending = turns.begin(request());
  turns.revokeChat('chat-a');
  finish(captured());
  await assert.rejects(pending, /JOB_AGENT_TURN_UNAVAILABLE/);
});
test('the captured final admission refuses expiry or exact binding close while an adapter waits', async () => {
  for (const boundary of ['expiry', 'close']) {
    let now = 0,
      effects = 0,
      release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    const turns = new JobAgentTurns({
      endpoint: () => 'http://127.0.0.1:1234/mcp/jobs',
      now: () => now,
      capture: async (input) => {
        const result = captured(input.assertCurrent);
        result.ports.adapterRead = async () => {
          await gate; // Injected secret/READY wait. No real process or adapter is issued.
          input.assertCurrent();
          effects++;
          return { protocol: 1, ok: false, code: 'unavailable' };
        };
        return result;
      },
    });
    const binding = await turns.begin(request());
    const pending = turns.read(
      binding.env[JOB_AGENT_TOKEN_ENV],
      JSON.stringify({ action: 'adapter-read', operationRef: 'read', intent: 'one' }),
    );
    if (boundary === 'expiry') now = 4 * 60 * 60_000;
    else binding.close();
    release();
    assert.deepEqual(await pending, { ok: false, code: 'unknown', intent: 'one' });
    assert.equal(effects, 0, `${boundary} must deny the final captured admission, not only hide its late result`);
  }
});
test('the single absolute deadline also bounds asynchronous initial source capture', async () => {
  let now = 0,
    finish!: (value: JobAgentTurnCapture) => void;
  const turns = new JobAgentTurns({
    endpoint: () => 'http://127.0.0.1:1234/mcp/jobs',
    now: () => now,
    capture: () => new Promise((done) => (finish = done)),
  });
  const beginning = turns.begin(request());
  now = 4 * 60 * 60_000;
  finish(captured());
  await assert.rejects(beginning, /JOB_AGENT_TURN_UNAVAILABLE/);
});
test('late read revocation is forbidden; late issued read is unknown with no follow-up call', async () => {
  let finish!: (value: unknown) => void;
  let calls = 0;
  const scope = captured();
  scope.ports.list = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  scope.ports.adapterRead = () => {
    calls++;
    return new Promise((resolve) => {
      finish = resolve as (v: unknown) => void;
    });
  };
  scope.ports.adapterResult = async () => {
    calls++;
    return { protocol: 1, ok: false, code: 'unknown' };
  };
  const turns = new JobAgentTurns({ endpoint: () => 'http://127.0.0.1:1234/mcp/jobs', capture: async () => scope });
  let binding = await turns.begin(request());
  const reading = turns.read(binding.env[JOB_AGENT_TOKEN_ENV], list);
  turns.revokeChat('chat-a');
  finish({ rows: [], next: null, truncated: false });
  assert.deepEqual(await reading, { ok: false, code: 'forbidden' });
  binding = await turns.begin(request());
  const issued = turns.read(
    binding.env[JOB_AGENT_TOKEN_ENV],
    JSON.stringify({ action: 'adapter-read', operationRef: 'allowed-read', intent: 'intent-a' }),
  );
  turns.revokeChat('chat-a');
  finish({ protocol: 1, ok: false, code: 'unavailable' });
  assert.deepEqual(await issued, { ok: false, code: 'unknown', intent: 'intent-a' });
  assert.equal(calls, 1);
});
test('false/async turn checks and thenable host leases are refused without unhandled rejection', async () => {
  const turns = new JobAgentTurns({ endpoint: () => 'http://127.0.0.1:1234/mcp/jobs', capture: async () => captured() });
  await assert.rejects(turns.begin({ ...request(), assertCurrent: (() => false) as unknown as () => void }));
  await assert.rejects(
    turns.begin({
      ...request(),
      assertCurrent: async () => {
        throw new Error('private');
      },
    }),
  );
  const scope = captured();
  scope.ports.captureAuthority = () => Object.assign(Promise.reject(new Error('private')), { assertCurrent: () => undefined });
  const hostile = new JobAgentTurns({ endpoint: () => 'http://127.0.0.1:1234/mcp/jobs', capture: async () => scope });
  await assert.rejects(hostile.begin(request()), /JOB_AGENT_TURN_UNAVAILABLE/);
  await new Promise((resolve) => setImmediate(resolve));
});

function chatKernel(runner: (options: CodexOptions) => ReturnType<Kernel['codex']>) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-turn-chat-'));
  const settings = {
    enabledAgents: ['codex'],
    agents: { planner: 'codex', executor: 'codex', reviewer: 'codex' },
    models: { planner: '', executor: '', reviewer: '' },
    proxy: { baseUrl: '', apiKey: '' },
    agentTimeoutMin: 5,
    testTimeoutMin: 1,
    maxParallel: 1,
    userConfig: false,
  } as unknown as CoreSettings;
  const kernel = new Kernel({
    dataDir,
    promptsDir: fileURLToPath(new URL('../prompts', import.meta.url)),
    env: { PURPLEFLOW_CHAT_BROWSER: 'off' },
    getSettings: () => settings,
    chatTitles: false,
    runners: { codex: runner },
  });
  // Detection is outside this control. The actual chat/runner call, persistence and turn lifecycle run unchanged.
  kernel.tools = async () => ({ codex: 'synthetic-cli-never-spawned' }) as Awaited<ReturnType<Kernel['tools']>>;
  kernel.hasTool = async () => false;
  return { kernel, dataDir };
}
test('actual chat answer gets one capability and persistence/resume/ordinary next turn retain no token or tool', async () => {
  let token = '',
    calls = 0;
  const { kernel, dataDir } = chatKernel(async (options) => {
    calls++;
    if (calls === 1) {
      token = options.env[JOB_AGENT_TOKEN_ENV]!;
      assert.match(token, /^[A-Za-z0-9_-]{43}$/);
      assert.deepEqual(
        options.mcp?.map((row) => row.name),
        ['purpleflow-jobs'],
      );
      assert.equal((await kernel.jobAgentTurns!.read(token, list)).ok, true);
    } else {
      assert.equal(options.env[JOB_AGENT_TOKEN_ENV], undefined);
      assert.equal(options.mcp, undefined);
    }
    return { ok: true, text: 'Synthetic answer', usage: emptyUsage() };
  });
  try {
    kernel.jobAgentTurns = new JobAgentTurns({
      endpoint: () => 'http://127.0.0.1:1234/mcp/jobs',
      capture: async (actual) => {
        const current = getChat(kernel, actual.chatId)!;
        assert.equal(current.busy, true);
        assert.equal(current.chat.messages.at(-1)?.id, actual.answerId);
        return captured();
      },
    });
    const chat = await createChat(kernel, { projectPath: dataDir, agent: 'codex', edits: false });
    await sendChat(kernel, chat.id, 'Read selected control source', [], request().selection);
    assert.deepEqual(await kernel.jobAgentTurns.read(token, list), { ok: false, code: 'forbidden' });
    assert.equal(fs.readFileSync(path.join(dataDir, 'chats', `${chat.id}.json`), 'utf8').includes(token), false);
    await sendChat(kernel, chat.id, 'Ordinary next answer');
    assert.equal(calls, 2);
  } finally {
    kernel.closeMemoryServices();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
test('actual Stop while tool lookup waits prevents the selected late answer from launching a runner', async () => {
  let calls = 0,
    release!: () => void,
    entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { kernel, dataDir } = chatKernel(async () => {
    calls++;
    return { ok: true, text: '', usage: emptyUsage() };
  });
  kernel.tools = async () => {
    entered();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { codex: 'never-spawned' } as Awaited<ReturnType<Kernel['tools']>>;
  };
  kernel.jobAgentTurns = new JobAgentTurns({ endpoint: () => 'http://127.0.0.1:1234/mcp/jobs', capture: async () => captured() });
  try {
    const chat = await createChat(kernel, { projectPath: dataDir, agent: 'codex', edits: false });
    const pending = sendChat(kernel, chat.id, 'Selected read', [], request().selection);
    await waiting;
    await stopChat(kernel, chat.id);
    release();
    await assert.rejects(pending);
    assert.equal(calls, 0);
    assert.match(getChat(kernel, chat.id)!.chat.messages.at(-1)!.error!, /JOB_AGENT_TURN_UNAVAILABLE/);
  } finally {
    kernel.closeMemoryServices();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
test('selected pre-run refusal rejects after durable error settlement while ordinary queued messages keep their behavior', async () => {
  let calls = 0,
    enter!: () => void,
    rejectCapture!: (error: Error) => void;
  const entered = new Promise<void>((done) => (enter = done));
  const { kernel, dataDir } = chatKernel(async () => {
    calls++;
    return { ok: true, text: 'Ordinary queued answer', usage: emptyUsage() };
  });
  kernel.jobAgentTurns = new JobAgentTurns({
    endpoint: () => 'http://127.0.0.1:1234/mcp/jobs',
    capture: () => {
      enter();
      return new Promise((_resolve, reject) => (rejectCapture = reject));
    },
  });
  try {
    const chat = await createChat(kernel, { projectPath: dataDir, agent: 'codex', edits: false });
    const pending = sendChat(kernel, chat.id, 'Selected request', [{ name: 'facts.txt', data: new Uint8Array([65]) }], request().selection);
    const refused = assert.rejects(pending, (error: unknown) => (error as { code?: string }).code === 'JOB_AGENT_TURN_UNAVAILABLE');
    await entered;
    await sendChat(kernel, chat.id, 'Ordinary queued request');
    rejectCapture(new Error('Synthetic stale qualification'));
    await refused;
    assert.equal(calls, 1, 'Only the ordinary queued request reaches the injected runner');
    const saved = getChat(kernel, chat.id)!;
    assert.equal(saved.busy, false);
    const failed = saved.chat.messages.find((message) => message.role === 'assistant' && message.error);
    assert.equal(failed?.pending, false);
    assert.equal(failed?.error, 'Synthetic stale qualification');
    assert.equal(saved.chat.messages.at(-1)?.text, 'Ordinary queued answer');
    const attachment = saved.chat.messages.find((message) => message.text === 'Selected request')!.attachments![0];
    assert.equal(fs.readFileSync(attachment, 'utf8'), 'A');
  } finally {
    kernel.closeMemoryServices();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
