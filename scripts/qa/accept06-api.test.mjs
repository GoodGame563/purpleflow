// Pure regression controls: no worker, Core, child process, fixture endpoint, or Native starts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as api from './accept06-api-coordinator.mjs';

test('worker disconnects after one rejected close response', async () => {
  const source = fs.readFileSync(new URL('./accept06-api-worker.mjs', import.meta.url), 'utf8');
  let handler,
    closes = 0,
    disconnected = 0,
    exitCode;
  const messages = [];
  const process = {
    connected: true,
    on(_name, fn) {
      handler = fn;
    },
    send(value, callback) {
      messages.push(value);
      callback?.();
    },
    disconnect() {
      disconnected++;
    },
    exit(code) {
      exitCode = code;
    },
  };
  vm.runInNewContext(source.slice(source.indexOf("process.on('message'")), {
    assert,
    process,
    closed: false,
    agentCalls: 0,
    core: {
      async closeBackground() {
        closes++;
        throw new Error('injected close refusal');
      },
    },
    project: null,
  });
  await handler({ id: 1, method: 'close' });
  assert.equal(closes, 1);
  assert.equal(messages[0].ok, false);
  assert.equal(disconnected, 1);
  assert.equal(exitCode, 1);
});

test('owned close refusal kills only its handle and waits for observed exit once', async () => {
  assert.equal(typeof api.closeOwnedActor, 'function');
  let resolveExit,
    requests = 0;
  const killed = [];
  const owned = {
    exited: new Promise((resolve) => {
      resolveExit = resolve;
    }),
    child: {
      kill(signal) {
        killed.push(signal);
        resolveExit({ code: null, signal });
        return true;
      },
    },
  };
  const request = async () => {
    requests++;
    throw new Error('close refused');
  };
  const result = await api.closeOwnedActor(owned, request, 2);
  assert.equal(result.exited, true);
  assert.equal(result.graceful, false);
  assert.deepEqual(killed, ['SIGKILL']);
  assert.deepEqual(await api.closeOwnedActor(owned, request, 2), result);
  assert.equal(requests, 1);
});

test('missing exit after close is bounded and cannot claim workerClosed', async () => {
  assert.equal(typeof api.closeOwnedActor, 'function');
  let kills = 0;
  const result = await api.closeOwnedActor(
    {
      exited: new Promise(() => {}),
      child: {
        kill() {
          kills++;
          return false;
        },
      },
    },
    async () => {},
    1,
  );
  assert.equal(kills, 1);
  assert.equal(result.exited, false);
  assert.equal(result.graceful, false);
});

const expected = { connectionId: 'connection', revision: 'revision' };
const connection = { record: { ...expected, revoked: true, trusted: false, epoch: 2 } };
const row = { state: 'unknown', code: 'STATUS_ADAPTER_ACCESS', call: { ...expected, operation: 'reply' } };
test('revocation requires exact flags, binding and access diagnostic', () => {
  assert.equal(typeof api.assertRevokedOutcome, 'function');
  api.assertRevokedOutcome(connection, row, expected);
  for (const code of ['STATUS_UNAVAILABLE', 'LOCAL_STOP_UNVERIFIED', 'OTHER'])
    assert.throws(() => api.assertRevokedOutcome(connection, { ...row, code }, expected));
  assert.throws(() => api.assertRevokedOutcome({ record: { ...connection.record, revoked: false } }, row, expected));
  assert.throws(() => api.assertRevokedOutcome(connection, { ...row, call: { ...expected, connectionId: 'other' } }, expected));
  assert.throws(() => api.assertRevokedOutcome(connection, { ...row, call: { ...row.call, operation: 'reply-no-status' } }, expected));
});

const cases = [{ key: 'known', execute: 1, status: 1 }];
const snapshot = () => ({
  execute: ['known'],
  effects: ['known'],
  started: ['known'],
  status: ['known'],
  calls: [
    { key: 'ready', method: 'preflight' },
    { key: 'known', method: 'execute' },
    { key: 'known', method: 'status' },
  ],
  acks: [{ key: 'known', accepted: true }],
});
test('final endpoint closure rejects unknown keys and duplicate late operations', () => {
  assert.equal(typeof api.assertEndpointSnapshot, 'function');
  api.assertEndpointSnapshot(snapshot(), cases, 'ready', true);
  const unknown = snapshot();
  unknown.execute.push('unknown');
  assert.throws(() => api.assertEndpointSnapshot(unknown, cases, 'ready', true));
  const duplicate = snapshot();
  duplicate.execute.push('known');
  duplicate.calls.push({ key: 'known', method: 'execute' });
  assert.throws(() => api.assertEndpointSnapshot(duplicate, cases, 'ready', true));
  const late = snapshot();
  late.calls.push({ key: 'known', method: 'preflight' });
  assert.equal(typeof api.assertEndpointUnchanged, 'function');
  assert.throws(() => api.assertEndpointUnchanged(snapshot(), late));
});

test('GUI registration spelling and digest differ from fork execPath spelling', () => {
  assert.equal(api.tools.runtimePath, 'C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe');
  assert.equal(api.tools.packageDigest, 'd89a2f1137eca794dbeb920b34127045f9acac975b1247c79707aa29655610a6');
  assert.ok(api.tools.node.includes('\\'));
});
