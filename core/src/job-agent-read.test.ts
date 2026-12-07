import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JobAgentJsonResponse } from './model/job-agent-json.js';
import type { JobAgentReadAuthority, JobAgentReadPorts } from './services/job-agent-read.js';
import { dispatchJobAgentRead } from './services/job-agent-read.js';

const vacancy = { kind: 'vacancy', ref: 'vac-1', title: 'Engineer', company: 'Example', text: 'Role', accountId: 'private' };
const page = (rows: unknown[] = [vacancy]) => ({ rows, next: null, truncated: false });
function fixture() {
  let allowed = true;
  const calls: unknown[] = [];
  const hooks: { after?: () => Promise<void>; listReply?: unknown; getReply?: unknown; adapterReply?: unknown; capture?: () => unknown } =
    {};
  const ports: JobAgentReadPorts = {
    captureAuthority: () =>
      hooks.capture
        ? (hooks.capture() as JobAgentReadAuthority)
        : {
            assertCurrent: () => {
              if (!allowed) throw Error('private secret');
            },
          },
    list: async (...args) => {
      calls.push(['list', ...args]);
      await hooks.after?.();
      return hooks.listReply ?? page();
    },
    get: async (...args) => {
      calls.push(['get', ...args]);
      await hooks.after?.();
      return hooks.getReply === undefined ? vacancy : hooks.getReply;
    },
    adapterRead: async (...args) => {
      calls.push(['adapter-read', ...args]);
      await hooks.after?.();
      return (hooks.adapterReply ?? {
        protocol: 1,
        ok: true,
        operation: { key: 'op-1', seq: 2, state: 'succeeded', output: page() },
      }) as JobAgentJsonResponse;
    },
    adapterResult: async (...args) => {
      calls.push(['adapter-result', ...args]);
      await hooks.after?.();
      return (hooks.adapterReply ?? {
        protocol: 1,
        ok: true,
        operation: { key: 'op-1', seq: 2, state: 'pending' },
      }) as JobAgentJsonResponse;
    },
  };
  return {
    ports,
    calls,
    hooks,
    revoke: () => {
      allowed = false;
    },
  };
}
const req = (value: unknown) => JSON.stringify(value);

test('list/get are exact, scoped forwarding with closed projections', async () => {
  const f = fixture();
  const listed = await dispatchJobAgentRead(req({ action: 'list', collection: 'vacancy', cursor: 'cur-1', limit: 1 }), f.ports);
  assert.deepEqual(listed, {
    ok: true,
    rows: [{ kind: 'vacancy', ref: 'vac-1', title: 'Engineer', company: 'Example', text: 'Role' }],
    next: null,
    truncated: false,
  });
  assert.deepEqual(f.calls[0], ['list', 'vacancy', { cursor: 'cur-1', limit: 1, maxBytes: 65536 }]);
  assert.deepEqual(await dispatchJobAgentRead(req({ action: 'get', ref: 'vac-1' }), f.ports), {
    ok: true,
    rows: [{ kind: 'vacancy', ref: 'vac-1', title: 'Engineer', company: 'Example', text: 'Role' }],
    next: null,
    truncated: false,
  });
  f.hooks.getReply = { ...vacancy, ref: 'other' };
  assert.deepEqual(await dispatchJobAgentRead(req({ action: 'get', ref: 'vac-1' }), f.ports), { ok: false, code: 'unavailable' });
  f.hooks.getReply = null;
  assert.deepEqual(await dispatchJobAgentRead(req({ action: 'get', ref: 'foreign' }), f.ports), { ok: false, code: 'forbidden' });
});

test('all supported row kinds project only documented fields', async () => {
  const f = fixture();
  const rows = [
    {
      kind: 'recruiter-message',
      ref: 'm1',
      title: 'Recruiter',
      direction: 'incoming',
      updatedAt: '2026-12-07T10:20:30.000Z',
      text: 'Hi',
      hidden: true,
    },
    { kind: 'mail', ref: 'm2', title: 'Mail', direction: 'unknown', updatedAt: null },
    { kind: 'queue', ref: 'q1', title: 'Next', status: 'ready', nextStep: null, secret: 'x' },
    { kind: 'rules', ref: 'r1', ruleVersion: 1, recordKind: 'vacancy', category: 'fit', nextStep: 'review', debug: 3 },
  ];
  const collections = ['recruiter-message', 'mail', 'queue', 'rules'] as const;
  for (const [index, row] of rows.entries()) {
    const single = fixture();
    single.hooks.listReply = page([row]);
    assert.equal(
      (await dispatchJobAgentRead(req({ action: 'list', collection: collections[index] }), single.ports)).ok,
      true,
      String((row as { kind: string }).kind),
    );
  }
  f.hooks.listReply = page([rows[1], rows[0]]);
  const mixed = await dispatchJobAgentRead(req({ action: 'list', collection: 'mail' }), f.ports);
  assert.deepEqual(mixed, { ok: false, code: 'unavailable' });
  f.hooks.listReply = page([rows[1]]);
  const result = await dispatchJobAgentRead(req({ action: 'list', collection: 'mail' }), f.ports);
  assert.deepEqual(result, {
    ok: true,
    rows: [{ kind: 'mail', ref: 'm2', title: 'Mail', direction: 'unknown', updatedAt: null }],
    next: null,
    truncated: false,
  });
});

test('strict request envelope and all invalid requests avoid every port', async () => {
  const f = fixture();
  for (const raw of [
    '{"action":"list","collection":"vacancy","collection":"mail"}',
    '{"action":"get","ref":"x","projectId":"p"}',
    '{"action":"list","collection":"mail","limit":0}',
    '{"action":"list","collection":"mail","limit":51}',
    '{"action":"list","collection":"mail","cursor":"../private"}',
    '{"action":"adapter-read","operationRef":"op","intent":"x","account":"a"}',
    '{"action":"adapter-result","intent":"x","intent":"y"}',
    '{"action":"wat"}',
    ' '.repeat(65537),
    '{"action":"get","ref":"x","extra":{"constructor":1}}',
  ])
    assert.deepEqual(await dispatchJobAgentRead(raw, f.ports), { ok: false, code: 'invalid' });
  assert.deepEqual(f.calls, []);
});

test('bad pages and unsafe allowed values fail closed while unrelated host fields are discarded', async () => {
  const invalidRows = [
    { ...vacancy, title: 7 },
    { ...vacancy, text: 'x'.repeat(8193) },
    { ...vacancy, ref: '../x' },
    { kind: 'queue', ref: 'q', title: 'x', status: 's', nextStep: 2 },
    { kind: 'rules', ref: 'r', ruleVersion: 0, recordKind: 'mail', category: 'x' },
    { kind: 'rules', ref: 'r', ruleVersion: -1, recordKind: 'mail', category: 'x' },
    { kind: 'rules', ref: 'r', ruleVersion: 1.5, recordKind: 'mail', category: 'x' },
    { kind: 'rules', ref: 'r', ruleVersion: Number.MAX_SAFE_INTEGER + 1, recordKind: 'mail', category: 'x' },
    { kind: 'rules', ref: 'r', ruleVersion: '', recordKind: 'mail', category: 'x' },
    { kind: 'rules', ref: 'r', ruleVersion: ' a', recordKind: 'mail', category: 'x' },
    { kind: 'rules', ref: 'r', ruleVersion: 'a/b', recordKind: 'mail', category: 'x' },
    { kind: 'rules', ref: 'r', ruleVersion: 'a\0b', recordKind: 'mail', category: 'x' },
    { kind: 'rules', ref: 'r', ruleVersion: 'v'.repeat(129), recordKind: 'mail', category: 'x' },
    { kind: 'rules', ref: 'r', ruleVersion: 1, recordKind: ['mail'], category: 'x' },
    { kind: 'mail', ref: 'm', title: 'x', direction: ['incoming'], updatedAt: null },
    { kind: 'mail', ref: 'm', title: 'x', direction: 'incoming', updatedAt: 'yesterday' },
  ];
  for (const row of invalidRows) {
    const f = fixture();
    f.hooks.listReply = page([row]);
    assert.deepEqual(await dispatchJobAgentRead(req({ action: 'list', collection: 'vacancy' }), f.ports), {
      ok: false,
      code: 'unavailable',
    });
  }
  const f = fixture();
  f.hooks.listReply = { rows: Array(21).fill(vacancy), next: null, truncated: false };
  assert.deepEqual(await dispatchJobAgentRead(req({ action: 'list', collection: 'vacancy', limit: 20 }), f.ports), {
    ok: false,
    code: 'unavailable',
  });
  const accessor = Object.defineProperty({}, 'kind', {
    enumerable: true,
    get() {
      throw Error('must not run');
    },
  });
  f.hooks.listReply = page([accessor]);
  assert.deepEqual(await dispatchJobAgentRead(req({ action: 'list', collection: 'vacancy' }), f.ports), { ok: false, code: 'unavailable' });
});

test('rule versions preserve exact legacy integers and opaque strings across list/get', async () => {
  const versions: (number | string)[] = [1, 'v1', '01', '1'];
  const rows = versions.map((ruleVersion, index) => ({
    kind: 'rules',
    ref: `rule-${index}`,
    ruleVersion,
    recordKind: 'vacancy',
    category: 'version-check',
  }));
  const f = fixture();
  f.hooks.listReply = page(rows);
  const listed = await dispatchJobAgentRead(req({ action: 'list', collection: 'rules' }), f.ports);
  assert.deepEqual(listed, {
    ok: true,
    rows,
    next: null,
    truncated: false,
  });
  for (const [index, row] of rows.entries()) {
    f.hooks.getReply = row;
    assert.deepEqual(await dispatchJobAgentRead(req({ action: 'get', ref: `rule-${index}` }), f.ports), {
      ok: true,
      rows: [row],
      next: null,
      truncated: false,
    });
  }
});

test('adapter read forwards exact host-issued values and accepts only safe operation and page', async () => {
  const f = fixture();
  const result = await dispatchJobAgentRead(req({ action: 'adapter-read', operationRef: 'search-v2', intent: 'intent-1' }), f.ports);
  assert.deepEqual(f.calls[0], ['adapter-read', 'search-v2', 'intent-1']);
  assert.deepEqual(result, {
    ok: true,
    operation: {
      key: 'op-1',
      seq: 2,
      state: 'succeeded',
      output: {
        rows: [{ kind: 'vacancy', ref: 'vac-1', title: 'Engineer', company: 'Example', text: 'Role' }],
        next: null,
        truncated: false,
      },
    },
  });
  const denied = fixture();
  denied.hooks.adapterReply = { protocol: 1, ok: false, code: 'forbidden', intent: 'other-intent', debug: 'private' };
  assert.deepEqual(await dispatchJobAgentRead(req({ action: 'adapter-result', intent: 'intent-2' }), denied.ports), {
    ok: false,
    code: 'forbidden',
    intent: 'intent-2',
  });
  assert.deepEqual(denied.calls[0], ['adapter-result', 'intent-2']);
  const malformed = fixture();
  malformed.hooks.adapterReply = {
    protocol: 1,
    ok: true,
    operation: { key: 'op', seq: 1, state: 'succeeded', output: { rows: [], next: null, truncated: false, rawAdapterOutput: 'private' } },
  };
  assert.deepEqual(await dispatchJobAgentRead(req({ action: 'adapter-result', intent: 'intent-1' }), malformed.ports), {
    ok: false,
    code: 'unavailable',
    intent: 'intent-1',
  });
});

test('authority is captured once; revocation forbids retained reads and makes late invocation unknown without retry', async () => {
  const stale = fixture();
  stale.hooks.after = async () => stale.revoke();
  assert.deepEqual(await dispatchJobAgentRead(req({ action: 'list', collection: 'vacancy' }), stale.ports), {
    ok: false,
    code: 'forbidden',
  });
  const late = fixture();
  late.hooks.after = async () => late.revoke();
  assert.deepEqual(await dispatchJobAgentRead(req({ action: 'adapter-read', operationRef: 'op', intent: 'intent-1' }), late.ports), {
    ok: false,
    code: 'unknown',
    intent: 'intent-1',
  });
  assert.equal(late.calls.filter((call) => Array.isArray(call) && call[0] === 'adapter-read').length, 1);
  assert.equal(
    late.calls.some((call) => Array.isArray(call) && call[0] === 'adapter-result'),
    false,
  );
});

test('thenable captures and assertion results are rejected, with async rejection observed', async () => {
  for (const capture of [() => Promise.reject(new Error('private'))]) {
    const f = fixture();
    f.hooks.capture = capture;
    assert.deepEqual(await dispatchJobAgentRead(req({ action: 'list', collection: 'vacancy' }), f.ports), {
      ok: false,
      code: 'unavailable',
    });
    assert.deepEqual(f.calls, []);
  }
  for (const authority of [{ assertCurrent: () => Promise.reject(new Error('private')) }, { assertCurrent: () => true }]) {
    const f = fixture();
    f.hooks.capture = () => authority;
    assert.deepEqual(await dispatchJobAgentRead(req({ action: 'list', collection: 'vacancy' }), f.ports), { ok: false, code: 'forbidden' });
    assert.deepEqual(f.calls, []);
  }
});
