import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { handleJobAgentMcp, type JobAgentMcpPort } from './job-agent-mcp';
import { JobAgentTurns, JOB_AGENT_TOKEN_ENV } from '../../../core/src/services/job-agent-turns';

const token = 'a'.repeat(43);
async function fixture(t: { after(fn: () => void | Promise<void>): void }, capture: () => JobAgentMcpPort | null) {
  const server = http.createServer((req, res) =>
    req.url === '/mcp/jobs' ? handleJobAgentMcp(req, res, capture) : res.writeHead(404).end(),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
  const port = (server.address() as { port: number }).port;
  return (body: string, headers: Record<string, string> = {}, route = '/mcp/jobs') =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: route,
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            ...headers,
          },
        },
        (res) => {
          let output = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            output += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode!, body: output }));
        },
      );
      req.on('error', reject);
      req.end(body);
    });
}
const rpc = (method: string, params?: unknown) =>
  JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) });
test('real loopback JSON-RPC discovery and retained read use a real ephemeral turn bearer; revocation forbids old token', async (t) => {
  let dispatches = 0;
  const turns = new JobAgentTurns({
    endpoint: () => 'http://127.0.0.1:1234/mcp/jobs',
    capture: async () => ({
      instructions: 'Scoped',
      ports: {
        captureAuthority: () => ({ assertCurrent: () => undefined }),
        list: async () => {
          dispatches++;
          return { rows: [{ kind: 'vacancy', ref: 'ref-a', title: 'Control', company: '' }], next: null, truncated: false };
        },
        get: async () => null,
        adapterRead: async () => ({ protocol: 1, ok: false, code: 'unavailable' }),
        adapterResult: async () => ({ protocol: 1, ok: false, code: 'unknown' }),
      },
    }),
  });
  const binding = await turns.begin({
    chatId: 'chat',
    answerId: 'answer',
    projectPath: 'D:/control',
    assertCurrent: () => undefined,
    selection: { sources: [], collections: ['vacancy'], includeText: false },
  });
  t.after(() => turns.close());
  const post = await fixture(t, () => ({
    assertCurrent: () => undefined,
    call: async (value, raw) => (raw === undefined ? turns.current(value) : turns.read(value, raw)),
  }));
  const headers = { authorization: `Bearer ${binding.env[JOB_AGENT_TOKEN_ENV]}` };
  const initialized = await post(
    rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'local-control', version: '1' } }),
    headers,
  );
  assert.equal(initialized.status, 200);
  assert.equal(JSON.parse(initialized.body).result.serverInfo.name, 'purpleflow-jobs');
  const tools = await post(rpc('tools/list'), headers);
  assert.deepEqual(
    JSON.parse(tools.body).result.tools.map((row: { name: string }) => row.name),
    ['jobs_read'],
  );
  assert.equal(dispatches, 0);
  const read = await post(
    rpc('tools/call', { name: 'jobs_read', arguments: { action: 'list', collection: 'vacancy', limit: 1 } }),
    headers,
  );
  assert.equal(JSON.parse(JSON.parse(read.body).result.content[0].text).rows[0].title, 'Control');
  assert.equal(dispatches, 1);
  binding.close();
  assert.equal((await post(rpc('tools/list'), headers)).status, 401);
  assert.equal(dispatches, 1);
});
test('duplicate envelopes, authority fields, wrong tools/routes, browser Origin and missing bearer never dispatch a tool', async (t) => {
  let calls = 0,
    dispatches = 0;
  const post = await fixture(t, () => ({
    assertCurrent: () => undefined,
    call: async (_token, raw) => {
      calls++;
      if (raw !== undefined) dispatches++;
      return raw === undefined ? true : { ok: false, code: 'invalid' };
    },
  }));
  assert.equal((await post('{"jsonrpc":"2.0","id":1,"method":"ping","method":"tools/call"}')).status, 400);
  assert.equal(calls, 0);
  assert.equal((await post(rpc('ping'), { origin: 'https://untrusted.invalid' })).status, 403);
  assert.equal((await post(rpc('ping'), { authorization: '' })).status, 401);
  assert.equal((await post(rpc('ping'), {}, '/mcp/jobs?token=forbidden')).status, 404);
  await post(rpc('tools/call', { name: 'design_set', arguments: {} }));
  await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', projectId: 'foreign' }));
  assert.equal(dispatches, 0);
});
test('host replacement after dispatch and synchronous-lease violations produce bounded errors, not private results', async (t) => {
  let current = true,
    release!: (value: unknown) => void,
    entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const post = await fixture(t, () => ({
    assertCurrent: () => {
      if (!current) throw new Error('PRIVATE_PATH');
    },
    call: async (_token, raw) => {
      if (raw === undefined) return true;
      entered();
      return new Promise((resolve) => {
        release = resolve as (v: unknown) => void;
      });
    },
  }));
  const pending = post(
    rpc('tools/call', { name: 'jobs_read', arguments: { action: 'adapter-read', operationRef: 'op-a', intent: 'intent-a' } }),
  );
  await enteredPromise;
  current = false;
  release({ ok: true, rows: [{ secret: 'PRIVATE_RESPONSE' }] });
  const reply = await pending;
  assert.deepEqual(JSON.parse(JSON.parse(reply.body).result.content[0].text), { ok: false, code: 'unknown', intent: 'intent-a' });
  assert.equal(reply.body.includes('PRIVATE'), false);
  const bad = await fixture(t, () => ({
    assertCurrent: (async () => {
      throw new Error('PRIVATE');
    }) as () => void,
    call: async () => {
      throw new Error('must not dispatch');
    },
  }));
  assert.equal((await bad(rpc('ping'))).body.includes('PRIVATE'), false);
  await new Promise((resolve) => setImmediate(resolve));
});
