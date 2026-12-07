import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { ProgramAdapters } from './services/program-adapters.js';
import { ProjectMembersService } from './services/project-members.js';
import { AdapterConnectionStore } from './adapters/connections.js';
import type { AdapterServicePorts } from './adapters/service.js';
import type { AdapterSecretPort } from './model/adapter-secrets.js';

const text = 'Harness: требуется ваше участие. Откройте центр запросов.' as const;
async function fixture(t: test.TestContext, acknowledged = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notification-adapter-')),
    profile = path.join(root, 'profile'),
    project = path.join(root, 'project'),
    directory = path.join(root, 'package');
  fs.mkdirSync(project);
  fs.mkdirSync(directory);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, windowsHide: true, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'README.md'), 'notification adapter fixture');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial');
  const members = new ProjectMembersService(profile, 'git', process.env);
  await members.attachProject(project);
  fs.writeFileSync(path.join(directory, 'main.cjs'), '// Inert package: tests inject transport; this file is never executed.');
  fs.writeFileSync(
    path.join(directory, 'adapter.json'),
    JSON.stringify({
      protocol: 1,
      id: 'notification-control',
      version: '1.0.0',
      title: 'Notification control',
      runtime: 'node',
      entry: 'main.cjs',
      files: ['main.cjs'],
      args: [],
      dependencies: [],
      secretNames: ['botToken', 'chatId'],
      config: { type: 'object', properties: {}, required: [], additionalProperties: false },
      operations: [
        {
          id: 'notify',
          title: 'Notify',
          access: 'write',
          capability: 'generic.notify',
          input: {
            type: 'object',
            properties: { requestId: { type: 'string' }, requestVersion: { type: 'integer' }, text: { type: 'string', enum: [text] } },
            required: ['requestId', 'requestVersion', 'text'],
            additionalProperties: false,
          },
          output: { type: 'object', properties: { accepted: { type: 'boolean' } }, required: ['accepted'], additionalProperties: false },
          secrets: { preflight: [], execute: ['botToken', 'chatId'], status: [] },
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
  let secretCalls = 0,
    effects = 0,
    admissions = 0,
    allowed = true,
    denyAtSecret = false;
  const secrets: AdapterSecretPort = {
    profileId: 'synthetic-profile',
    resolve: async () => {
      secretCalls++;
      if (denyAtSecret) allowed = false;
      return { botToken: 'synthetic-token-never-logged', chatId: 'synthetic-recipient-never-logged' };
    },
  };
  const service = new ProgramAdapters({
    dataDir: profile,
    authorizedHost: true,
    members: () => members,
    gitHead: async () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: project, encoding: 'utf8' }).trim(),
    secrets,
  });
  const preview = await service.inspect(project, directory, process.execPath);
  const connection = await service.register(project, {
    directory,
    runtimePath: process.execPath,
    digest: preview.digest,
    trust: true,
    destination: 'https://api.telegram.org',
    accountId: 'control-not-live',
    config: {},
    modes: { notify: 'automatic' },
  });
  const store = new AdapterConnectionStore(profile);
  store.update(connection.record.connectionId, connection.record.epoch, (record) => {
    record.secretRefs.botToken = { referenceId: 'synthetic-ref', generation: 1, destination: record.destination, methods: ['execute'] };
    record.secretRefs.chatId = { referenceId: 'synthetic-chat-ref', generation: 1, destination: record.destination, methods: ['execute'] };
  });
  const ports = (service as unknown as { operations: { ports: AdapterServicePorts } }).operations.ports;
  ports.invokeVerified = async (_preview, request, _group, _events, beforeSpawn) => {
    beforeSpawn();
    if (request.method === 'preflight')
      return {
        protocol: 1,
        method: 'preflight',
        key: request.key,
        operation: request.operation,
        state: 'ready',
        checked: ['runtime', 'config', 'connection'],
        facts: { destination: request.destination, capability: 'generic.notify' },
      };
    assert.equal(request.method, 'execute');
    effects++;
    return {
      protocol: 1,
      method: 'execute',
      key: request.key,
      operation: request.operation,
      state: 'succeeded',
      output: { accepted: acknowledged },
      artifacts: {},
    };
  };
  t.after(async () => {
    await service.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('notification-adapter-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    service,
    project,
    id: connection.record.connectionId,
    input: { requestId: 'synthetic-request', requestVersion: 1, text },
    admit: () => {
      admissions++;
      if (!allowed) throw new Error('NOTIFICATION_LEASE_CHANGED');
    },
    deny: () => {
      allowed = false;
    },
    denyDuringSecret: () => {
      denyAtSecret = true;
    },
    effects: () => effects,
    secrets: () => secretCalls,
    admissions: () => admissions,
  };
}

test('notification adapter metadata does not resolve secrets; fixed send uses existing policy/journal/final admission', async (t) => {
  const f = await fixture(t);
  assert.equal(f.service.notificationReady(f.project, f.id), true);
  assert.equal(f.secrets(), 0);
  assert.equal(f.effects(), 0);
  assert.equal(await f.service.sendNotification(f.project, f.id, f.input, 'notification-control-1', f.admit), 'delivered');
  assert.equal(f.effects(), 1);
  assert.equal(f.secrets(), 1);
  assert.ok(f.admissions() >= 2);
  const history = await f.service.history(f.project);
  assert.equal(history.length, 1);
  assert.equal(history[0].state, 'succeeded');
  assert.equal(JSON.stringify(history).includes('synthetic-token-never-logged'), false);
  assert.equal(JSON.stringify(history).includes('synthetic-recipient-never-logged'), false);
  await assert.rejects(f.service.action(f.project, history[0].key, history[0].seq, 'retry'), /NOTIFICATION_ADAPTER_ACTION_UNAVAILABLE/);
  await assert.rejects(
    f.service.sendNotification(
      f.project,
      f.id,
      { ...f.input, text: 'private arbitrary body' as typeof text },
      'notification-control-2',
      f.admit,
    ),
  );
  assert.equal(f.effects(), 1);
});

test('revoked final notification admission prevents execute and cannot be bypassed through generic owner retry', async (t) => {
  const f = await fixture(t);
  f.denyDuringSecret();
  await f.service.sendNotification(f.project, f.id, f.input, 'notification-control-denied', f.admit);
  assert.equal(f.secrets(), 1);
  assert.ok(f.admissions() >= 2);
  assert.equal(f.effects(), 0);
  const [row] = await f.service.history(f.project);
  assert.notEqual(row.state, 'succeeded');
  await assert.rejects(f.service.action(f.project, row.key, row.seq, 'retry'), /NOTIFICATION_ADAPTER_ACTION_UNAVAILABLE/);
});

test('a successful adapter state without a positive notification acknowledgement stays unknown', async (t) => {
  const f = await fixture(t, false);
  assert.equal(await f.service.sendNotification(f.project, f.id, f.input, 'notification-control-unacknowledged', f.admit), 'unknown');
  assert.equal(f.effects(), 1);
});
