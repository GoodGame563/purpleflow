import fs from 'node:fs';
import path from 'node:path';
import { AdapterJournal } from '../journal.js';
import { AdapterPolicyStore } from '../policy.js';
import { AdapterService, type AdapterServiceConnection } from '../service.js';
import type { AdapterContext, AdapterManifest, AdapterNotice, AdapterPreview, AdapterRequest } from '../../model/adapters.js';

const [mode, profileOrDir, keyOrEndpoint, endpointArg] = process.argv.slice(2);
const serviceConnectionId = '4f44fbc2-f6c4-48b5-a605-bda2a89a4403';
const serviceOwner: AdapterContext = { project: 'service-crash-project', source: 'owner', principalId: 'owner' };

function serviceFixture(profile: string, endpoint: string) {
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(endpoint, { recursive: true });
  const manifest: AdapterManifest = {
    protocol: 1,
    id: 'service-crash-adapter',
    version: '1.0.0',
    title: 'Service crash fixture',
    runtime: 'node',
    entry: 'index.cjs',
    files: ['index.cjs'],
    args: [],
    dependencies: [],
    secretNames: [],
    config: { type: 'object', properties: {}, required: [], additionalProperties: false },
    operations: [
      {
        id: 'reply',
        title: 'Reply',
        access: 'write',
        capability: 'site.reply',
        input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        output: { type: 'object', properties: { receipt: { type: 'string' } }, required: ['receipt'], additionalProperties: false },
        secrets: { preflight: [], execute: [], status: [] },
        timeoutMs: 10000,
        retry: { intervalMs: 0, limit: 0 },
        status: true,
        events: ['sent'],
        idempotency: 'key',
        cancelOperation: null,
        artifacts: ['receipt'],
      },
    ],
  };
  const preview: AdapterPreview = {
    manifest,
    directory: profile,
    dataDir: profile,
    runtimePath: process.execPath,
    fileHashes: [],
    runtimeHash: 'service-crash-runtime',
    digest: 'service-crash-digest',
    installedPath: path.join(profile, 'installed'),
  };
  const connection: AdapterServiceConnection = {
    preview,
    revision: 'r1',
    destination: 'service-crash-destination',
    config: {},
    digest: 'service-crash-digest',
    epoch: 'service-crash-epoch',
    rights: [
      {
        connectionId: serviceConnectionId,
        revision: 'r1',
        destination: 'service-crash-destination',
        operation: 'reply',
        capability: 'site.reply',
        mode: 'automatic',
      },
    ],
    trusted: true,
    revoked: false,
    secrets: async () => ({}),
  };
  const store = new AdapterPolicyStore(profile);
  if (!store.read(serviceOwner.project)) store.write(serviceOwner.project, { version: 1, epoch: 1, git: {}, trade: [] });
  return connection;
}

function recordAccepted(endpoint: string, key: string): void {
  const accepted = path.join(endpoint, `${key}.json`);
  try {
    const fd = fs.openSync(accepted, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({ key, accepted: true }));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.appendFileSync(path.join(endpoint, 'effects.log'), `${key}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

function servicePorts(profile: string, endpoint: string, holdExecute: boolean) {
  const connection = serviceFixture(profile, endpoint);
  const invoke = async (
    _preview: AdapterPreview,
    request: AdapterRequest,
    _group: string,
    _onEvent: (notice: AdapterNotice) => void,
    beforeSpawn: () => void,
  ) => {
    if (request.method === 'preflight')
      return {
        protocol: 1,
        method: 'preflight',
        key: request.key,
        operation: request.operation,
        state: 'ready',
        checked: ['runtime', 'config', 'connection'],
        facts: { destination: connection.destination, capability: 'site.reply' },
      } as never;
    beforeSpawn();
    if (request.method === 'execute') {
      recordAccepted(endpoint, request.key);
      process.stdout.write(`ACCEPTED ${request.key}\n`);
      if (holdExecute) await new Promise<void>(() => {});
      return { protocol: 1, method: 'execute', key: request.key, operation: request.operation, state: 'unknown' } as never;
    }
    fs.appendFileSync(path.join(endpoint, 'status.log'), `${request.key}\n`);
    if (!fs.existsSync(path.join(endpoint, `${request.key}.json`)))
      return { protocol: 1, method: 'status', key: request.key, operation: request.operation, state: 'unknown' } as never;
    return {
      protocol: 1,
      method: 'status',
      key: request.key,
      operation: request.operation,
      state: 'succeeded',
      output: { receipt: 'accepted' },
      artifacts: { receipt: 'accepted' },
    } as never;
  };
  return {
    authorizedHost: true,
    resolve: async () => connection,
    authorizeSpawn: () => undefined,
    invoke,
    invokeVerified: invoke,
  };
}

if (mode === 'lock-probe' && profileOrDir) {
  try {
    const journal = new AdapterJournal(profileOrDir, true);
    journal.close();
    process.stdout.write('OPEN\n');
    process.exitCode = 0;
  } catch (error) {
    process.stdout.write(`${(error as { code?: string }).code ?? 'ERROR'}\n`);
    process.exitCode = 2;
  }
} else if (mode === 'effect-wait' && profileOrDir && keyOrEndpoint) {
  fs.mkdirSync(profileOrDir, { recursive: true });
  const receipt = path.join(profileOrDir, `${keyOrEndpoint}.json`);
  try {
    const fd = fs.openSync(receipt, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({ key: keyOrEndpoint, accepted: true }));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.appendFileSync(path.join(profileOrDir, 'effects.log'), `${keyOrEndpoint}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  process.stdout.write('ACCEPTED\n');
  setInterval(() => {}, 1000);
} else if (mode === 'service-crash-write' && profileOrDir && keyOrEndpoint) {
  const service = new AdapterService(profileOrDir, servicePorts(profileOrDir, keyOrEndpoint, true));
  const call = {
    connectionId: serviceConnectionId,
    revision: 'r1',
    operation: 'reply',
    input: { text: 'synthetic accepted write' },
    intent: 'crash-recovery-intent',
  };
  void service.submit(serviceOwner, call).catch((error) => {
    process.stderr.write(`${(error as { code?: string }).code ?? 'SERVICE_ERROR'}\n`);
    process.exitCode = 1;
  });
} else if (mode === 'service-crash-recover' && profileOrDir && keyOrEndpoint && endpointArg) {
  const service = new AdapterService(profileOrDir, servicePorts(profileOrDir, endpointArg, false));
  void (async () => {
    try {
      await service.recover();
      const deadline = Date.now() + 7000;
      while (Date.now() < deadline) {
        const row = await service.get(serviceOwner, keyOrEndpoint);
        if (row.state === 'succeeded' || row.state === 'blocked') {
          const effects = fs.readFileSync(path.join(endpointArg, 'effects.log'), 'utf8').trim().split(/\r?\n/).length;
          const statuses = fs.existsSync(path.join(endpointArg, 'status.log'))
            ? fs.readFileSync(path.join(endpointArg, 'status.log'), 'utf8').trim().split(/\r?\n/).length
            : 0;
          process.stdout.write(JSON.stringify({ state: row.state, key: row.key, effects, statuses, artifactIds: row.artifactIds }) + '\n');
          await service.close();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      process.stderr.write('RECOVER_TIMEOUT\n');
      process.exitCode = 2;
      await service.close();
    } catch (error) {
      process.stderr.write(`${(error as { code?: string }).code ?? 'RECOVER_ERROR'}\n`);
      process.exitCode = 1;
      await service.close();
    }
  })();
} else {
  process.stderr.write('INVALID_WORKER_ARGUMENTS\n');
  process.exitCode = 64;
}
