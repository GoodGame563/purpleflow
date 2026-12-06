import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './model/adapters.js';
import type { JobAgentJsonAuthority, JobAgentJsonOperation, JobAgentJsonPort, JobAgentJsonResponse } from './model/job-agent-json.js';
import { dispatchJobAgentJson } from './services/job-agent-json.js';

const invoke = (input: Json = { filters: { query: 'Разработчик' } }, intent = 'intent-1') =>
  JSON.stringify({ protocol: 1, action: 'invoke', operationRef: 'host-issued:read-v1', input, intent });
const get = (intent = 'intent-1') => JSON.stringify({ protocol: 1, action: 'get', intent });
function fixture() {
  let allowed = true,
    epoch = 1,
    captures = 0,
    invokes = 0,
    gets = 0,
    effects = 0;
  const rows = new Map<string, JobAgentJsonOperation>();
  const received: { operationRef: string; input: Json; intent: string }[] = [];
  const hooks: { invoke?: () => Promise<void>; get?: () => Promise<void>; reply?: unknown; capture?: () => JobAgentJsonAuthority } = {};
  const ports: JobAgentJsonPort = {
    captureAuthority: () => {
      captures++;
      if (hooks.capture) return hooks.capture();
      const version = epoch;
      return {
        assertCurrent: () => {
          if (!allowed || epoch !== version) throw new Error('SYNTHETIC_SECRET C:/private/caller');
        },
      };
    },
    invoke: async (operationRef, input, intent) => {
      invokes++;
      assert.ok(allowed);
      received.push({ operationRef, input, intent });
      if (!rows.has(intent)) {
        effects++;
        rows.set(intent, { key: `operation-${effects}`, seq: 1, state: 'succeeded', code: 'OK', output: { value: 7 } });
      }
      await hooks.invoke?.();
      return (hooks.reply ?? rows.get(intent)) as JobAgentJsonOperation;
    },
    get: async (intent) => {
      gets++;
      assert.ok(allowed);
      await hooks.get?.();
      return (hooks.reply ?? rows.get(intent) ?? null) as JobAgentJsonOperation | null;
    },
  };
  return {
    ports,
    hooks,
    received,
    counts: () => ({ captures, invokes, gets, effects }),
    revoke: () => {
      allowed = false;
    },
    changeScope: () => {
      epoch++;
    },
  };
}
function safeFailure(reply: JobAgentJsonResponse, code: string, intent?: string) {
  assert.deepEqual(reply, { protocol: 1, ok: false, code, ...(intent === undefined ? {} : { intent }) });
  assert.doesNotMatch(JSON.stringify(reply), /SYNTHETIC_SECRET|private|caller|projectPath|context|approval/);
}

test('invoke/get delegate exact references and repeat intent resolution to one injected host', async () => {
  const f = fixture();
  const input = { config: { search: true }, accountId: 'data-only', source: 'declared-data', filters: { query: '[{\\"}]' } };
  const first = await dispatchJobAgentJson(invoke(input), f.ports);
  const second = await dispatchJobAgentJson(invoke(input), f.ports);
  const found = await dispatchJobAgentJson(get(), f.ports);
  assert.deepEqual(first, {
    protocol: 1,
    ok: true,
    operation: { key: 'operation-1', seq: 1, state: 'succeeded', code: 'OK', output: { value: 7 } },
  });
  assert.deepEqual(second, first);
  assert.deepEqual(found, first);
  assert.deepEqual(f.received, [
    { operationRef: 'host-issued:read-v1', input, intent: 'intent-1' },
    { operationRef: 'host-issued:read-v1', input, intent: 'intent-1' },
  ]);
  assert.deepEqual(f.counts(), { captures: 3, invokes: 2, gets: 1, effects: 1 });
  safeFailure(await dispatchJobAgentJson(get('not-owned-or-missing'), f.ports), 'unknown', 'not-owned-or-missing');
  assert.equal(f.counts().invokes, 2);
});

test('agent can observe Ask but cannot supply an owner decision through this protocol', async () => {
  const f = fixture();
  f.hooks.reply = { key: 'op-ask', seq: 1, state: 'ask', code: 'NEEDS_OWNER' };
  const response = await dispatchJobAgentJson(invoke(), f.ports);
  assert.deepEqual(response, { protocol: 1, ok: true, operation: { key: 'op-ask', seq: 1, state: 'ask', code: 'NEEDS_OWNER' } });
  safeFailure(await dispatchJobAgentJson(JSON.stringify({ protocol: 1, action: 'approve', intent: 'intent-1' }), f.ports), 'invalid');
  assert.deepEqual(f.counts(), { captures: 1, invokes: 1, gets: 0, effects: 1 });
});

test('malformed/duplicate/authority envelopes never reach capture or operation ports', async () => {
  const f = fixture();
  const envelope = JSON.parse(invoke());
  const invalid = [
    '',
    '{}',
    '[]',
    'null',
    'true',
    `${invoke()} ${get()}`,
    invoke().slice(0, -1),
    JSON.stringify({ ...envelope, protocol: 2 }),
    JSON.stringify({ ...envelope, protocol: '1' }),
    JSON.stringify({ ...envelope, action: 'approve' }),
    JSON.stringify({ ...envelope, action: 'deny' }),
    JSON.stringify({ ...envelope, action: 'retry' }),
    '{"protocol":1,"action":"get","intent":"a","intent":"b"}',
    '{"protocol":1,"action":"get","intent":"a","\\u0069ntent":"b"}',
    '{"protocol":1,"action":"invoke","operationRef":"ref","input":{"x":1,"x":2},"intent":"a"}',
    '{"protocol":1,"action":"invoke","operationRef":"ref","input":{"x":1e999},"intent":"a"}',
    '{"protocol":1,"action":"invoke","operationRef":"ref","input":{"__proto__":{}},"intent":"a"}',
    JSON.stringify({ protocol: 1, action: 'invoke', operationRef: 'ref', intent: 'a' }),
    JSON.stringify({ protocol: 1, action: 'get', intent: 'a', input: {} }),
  ];
  for (const key of [
    'projectPath',
    'dataDir',
    'caller',
    'rights',
    'connection',
    'config',
    'secret',
    'proof',
    'grant',
    'approve',
    'context',
  ])
    invalid.push(JSON.stringify({ ...envelope, [key]: 'attempted-authority' }));
  for (const key of ['intent', 'operationRef'])
    for (const value of ['', '../outside', 'x\ny', 'a'.repeat(129), 'кириллица'])
      invalid.push(JSON.stringify({ ...envelope, [key]: value }));
  for (const raw of invalid) safeFailure(await dispatchJobAgentJson(raw, f.ports), 'invalid');
  assert.deepEqual(f.counts(), { captures: 0, invokes: 0, gets: 0, effects: 0 });
});

test('UTF8 size, decoded strings, depth and node limits stop requests before dispatch', async () => {
  const f = fixture();
  let deep: Json = 1;
  for (let i = 0; i < 17; i++) deep = [deep];
  const invalid = [
    invoke({ text: 'a'.repeat(16 * 1024 + 1) }),
    invoke({ text: 'я'.repeat(9000) }),
    invoke({ text: 'a'.repeat(16 * 1024), next: 'a'.repeat(16 * 1024), third: 'a'.repeat(16 * 1024), fourth: 'a'.repeat(16 * 1024) }),
    invoke(deep),
    invoke(Array.from({ length: 4096 }, () => null)),
    '{"protocol":1,"action":"get","intent":"a"}' + ' '.repeat(64 * 1024),
  ];
  for (const raw of invalid) safeFailure(await dispatchJobAgentJson(raw, f.ports), 'invalid');
  assert.deepEqual(f.counts(), { captures: 0, invokes: 0, gets: 0, effects: 0 });
  const positive = await dispatchJobAgentJson(invoke({ text: 'я'.repeat(8192) }), f.ports);
  assert.ok(positive.ok);
  assert.equal(f.counts().effects, 1);
});

test('missing/malformed/async authority fails closed, and capture occurs once per request', async () => {
  const f = fixture();
  safeFailure(await dispatchJobAgentJson(get(), {} as JobAgentJsonPort), 'unavailable', 'intent-1');
  f.hooks.capture = (() => Promise.resolve({ assertCurrent: () => {} })) as unknown as () => JobAgentJsonAuthority;
  safeFailure(await dispatchJobAgentJson(invoke(), f.ports), 'unavailable', 'intent-1');
  f.hooks.capture = () => ({
    assertCurrent: async () => {
      throw new Error('SYNTHETIC_SECRET');
    },
  });
  safeFailure(await dispatchJobAgentJson(invoke(), f.ports), 'forbidden', 'intent-1');
  f.hooks.capture = () => {
    throw new Error('SYNTHETIC_SECRET');
  };
  safeFailure(await dispatchJobAgentJson(invoke(), f.ports), 'forbidden', 'intent-1');
  assert.deepEqual(f.counts(), { captures: 3, invokes: 0, gets: 0, effects: 0 });
});

test('sync caller lease is checked at dispatch and revocation never publishes a result', async () => {
  const f = fixture();
  let checks = 0;
  f.hooks.capture = () => ({
    assertCurrent: () => {
      if (++checks > 1) throw Error('SYNTHETIC_SECRET');
    },
  });
  safeFailure(await dispatchJobAgentJson(invoke(), f.ports), 'forbidden', 'intent-1');
  assert.equal(f.counts().invokes, 0);
  const revoked = fixture();
  revoked.hooks.invoke = async () => {
    revoked.revoke();
  };
  safeFailure(await dispatchJobAgentJson(invoke(), revoked.ports), 'unknown', 'intent-1');
  assert.deepEqual(revoked.counts(), { captures: 1, invokes: 1, gets: 0, effects: 1 });
  const changed = fixture();
  changed.hooks.invoke = async () => {
    changed.changeScope();
  };
  safeFailure(await dispatchJobAgentJson(invoke(), changed.ports), 'unknown', 'intent-1');
  const read = fixture();
  await dispatchJobAgentJson(invoke(), read.ports);
  read.hooks.get = async () => {
    read.revoke();
  };
  safeFailure(await dispatchJobAgentJson(get(), read.ports), 'forbidden', 'intent-1');
});

test('only synchronous undefined authorizes dispatch; boolean predicates and other values deny', async () => {
  for (const returned of [false, true, null, 0, 'allowed', {}, () => {}]) {
    const f = fixture();
    // A boolean-returning predicate is assignable to () => void in TypeScript.
    f.hooks.capture = () => ({ assertCurrent: () => returned });
    safeFailure(await dispatchJobAgentJson(invoke(), f.ports), 'forbidden', 'intent-1');
    safeFailure(await dispatchJobAgentJson(get(), f.ports), 'forbidden', 'intent-1');
    assert.deepEqual(f.counts(), { captures: 2, invokes: 0, gets: 0, effects: 0 });
  }
});

test('rejected get rechecks revoked/changed caller lease while invoke still reports unknown', async () => {
  for (const change of ['revoke', 'changeScope'] as const) {
    const f = fixture();
    await dispatchJobAgentJson(invoke(), f.ports);
    f.hooks.get = async () => {
      f[change]();
      throw Error('SYNTHETIC_SECRET transport error');
    };
    safeFailure(await dispatchJobAgentJson(get(), f.ports), 'forbidden', 'intent-1');
    assert.deepEqual(f.counts(), { captures: 2, invokes: 1, gets: 1, effects: 1 });
    const write = fixture();
    write.hooks.invoke = async () => {
      write[change]();
      throw Error('SYNTHETIC_SECRET transport error');
    };
    safeFailure(await dispatchJobAgentJson(invoke(), write.ports), 'unknown', 'intent-1');
    assert.deepEqual(write.counts(), { captures: 1, invokes: 1, gets: 0, effects: 1 });
  }
  const live = fixture();
  live.hooks.get = async () => {
    throw Error('SYNTHETIC_SECRET live transport failure');
  };
  safeFailure(await dispatchJobAgentJson(get(), live.ports), 'unavailable', 'intent-1');
});

test('nonstandard array prototypes and hidden own metadata are not public Json', async () => {
  class MetadataList extends Array<number> {}
  const hidden = Object.defineProperty([1, 2], 'units', { value: 'SYNTHETIC_SECRET', enumerable: false });
  const hiddenIndex = Object.defineProperty([1, 2], '0', { value: 1, enumerable: false });
  const differentPrototype = Object.setPrototypeOf([1, 2], {});
  for (const output of [MetadataList.of(1, 2), hidden, hiddenIndex, differentPrototype]) {
    const f = fixture();
    f.hooks.reply = { key: 'op-1', seq: 1, state: 'succeeded', output };
    safeFailure(await dispatchJobAgentJson(invoke(), f.ports), 'unknown', 'intent-1');
    safeFailure(await dispatchJobAgentJson(get(), f.ports), 'unavailable', 'intent-1');
  }
  for (const output of [[], [1, 2], Object.freeze([1, 2])]) {
    const f = fixture();
    f.hooks.reply = { key: 'op-1', seq: 1, state: 'succeeded', output };
    const response = await dispatchJobAgentJson(invoke(), f.ports);
    assert.ok(response.ok);
    assert.deepEqual(response.operation.output, output);
  }
});

test('a lost effect reply returns unknown with the same intent and never invokes status or retry', async () => {
  const f = fixture();
  f.hooks.invoke = async () => {
    throw new Error('SYNTHETIC_SECRET C:/private/caller');
  };
  safeFailure(await dispatchJobAgentJson(invoke(), f.ports), 'unknown', 'intent-1');
  assert.deepEqual(f.counts(), { captures: 1, invokes: 1, gets: 0, effects: 1 });
  f.hooks.invoke = undefined;
  const restored = await dispatchJobAgentJson(get(), f.ports);
  assert.ok(restored.ok);
  assert.equal(restored.operation.key, 'operation-1');
  assert.equal(f.counts().effects, 1);
  f.hooks.get = async () => {
    throw Error('SYNTHETIC_SECRET');
  };
  safeFailure(await dispatchJobAgentJson(get(), f.ports), 'unavailable', 'intent-1');
  assert.equal(f.counts().invokes, 1);
});

test('malformed replies never expose a journal, metadata, raw diagnostic or invalid output', async () => {
  const f = fixture();
  const valid = { key: 'op-1', seq: 1, state: 'succeeded' };
  const invalid: unknown[] = [
    undefined,
    [],
    'SYNTHETIC_SECRET',
    { ...valid, context: { caller: 'SYNTHETIC_SECRET' } },
    { ...valid, history: ['SYNTHETIC_SECRET'] },
    { ...valid, key: 'C:/private/caller' },
    { ...valid, seq: -1 },
    { ...valid, seq: 0.5 },
    { ...valid, state: 'invalid' },
    { ...valid, code: 'SYNTHETIC_SECRET with raw details' },
    { ...valid, output: Infinity },
    { ...valid, output: BigInt(1) },
    { ...valid, output: { x: undefined } },
    { ...valid, output: new Date() },
    { ...valid, output: new Array(2) },
    { ...valid, output: Object.assign([], { context: 'SYNTHETIC_SECRET' }) },
    { ...valid, output: JSON.parse('{"constructor":{"secret":"SYNTHETIC_SECRET"}}') },
    { ...valid, output: { text: 'x'.repeat(16 * 1024 + 1) } },
    { ...valid, output: Array.from({ length: 4096 }, () => null) },
  ];
  for (const reply of invalid) {
    const ports: JobAgentJsonPort = {
      ...f.ports,
      invoke: async () => reply as JobAgentJsonOperation,
      get: async () => reply as JobAgentJsonOperation,
    };
    safeFailure(await dispatchJobAgentJson(invoke(), ports), 'unknown', 'intent-1');
    safeFailure(await dispatchJobAgentJson(get(), ports), 'unavailable', 'intent-1');
  }
});

test('public operation is a fresh closed copy and does not execute output accessors', async () => {
  const f = fixture();
  const output = { data: [{ value: 7 }] };
  f.hooks.reply = { key: 'op-1', seq: 0, state: 'pending', output };
  const response = await dispatchJobAgentJson(invoke(), f.ports);
  assert.ok(response.ok);
  output.data[0].value = 99;
  assert.deepEqual(response.operation.output, { data: [{ value: 7 }] });
  assert.deepEqual(Object.keys(response).sort(), ['ok', 'operation', 'protocol']);
  assert.deepEqual(Object.keys(response.operation).sort(), ['key', 'output', 'seq', 'state']);
  let accesses = 0;
  const object = Object.defineProperty({}, 'data', {
    enumerable: true,
    get() {
      accesses++;
      throw Error('SYNTHETIC_SECRET');
    },
  });
  const array = Object.defineProperty([1], '0', {
    enumerable: true,
    get() {
      accesses++;
      throw Error('SYNTHETIC_SECRET');
    },
  });
  for (const malicious of [object, array]) {
    f.hooks.reply = { key: 'op-1', seq: 1, state: 'succeeded', output: malicious };
    safeFailure(await dispatchJobAgentJson(invoke(), f.ports), 'unknown', 'intent-1');
  }
  assert.equal(accesses, 0);
});
