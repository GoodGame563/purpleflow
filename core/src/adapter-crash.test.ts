import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterJournal } from './adapters/journal.js';
import type { AdapterJournalRecord } from './adapters/journal.js';
import { canonical } from './adapters/schema.js';

const key = '23456789-abcd-4abc-8def-0123456789ab';
function record(): Omit<AdapterJournalRecord, 'version'> {
  const input = { text: 'hello' };
  return {
    row: {
      key,
      seq: 1,
      state: 'dispatching',
      call: {
        connectionId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
        revision: 'r1',
        operation: 'reply',
        input,
        intent: 'crash-fixture',
      },
      context: { project: 'p1', source: 'owner', principalId: 'owner' },
      artifactIds: [],
    },
    inputHash: createHash('sha256').update(canonical(input), 'utf8').digest('hex'),
    config: {},
    digest: 'digest',
    policyEpoch: ['epoch'],
    events: [],
    attempts: [{ method: 'execute', startedAt: new Date().toISOString() }],
    access: 'write',
    destination: 'site-a',
    capability: 'site.reply',
    packageId: 'reply-package',
    retry: { intervalMs: 1, limit: 3, status: true, idempotency: 'key' },
  };
}
function waitLine(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error('worker acceptance timed out')), timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      text += chunk;
      if (text.includes('\n')) {
        clearTimeout(timer);
        resolve(text.trim());
      }
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

test('crashed accepted write recovers unknown and independent endpoint records exactly one effect', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-crash-profile-'));
  const endpoint = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-crash-endpoint-'));
  t.after(() => {
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(endpoint, { recursive: true, force: true });
  });
  const journal = new AdapterJournal(profile, true);
  journal.create(record());
  journal.close();
  const workerFile = path.resolve('src/adapters/testing/worker.ts');
  const child = spawn(process.execPath, ['--import', 'tsx', workerFile, 'effect-wait', endpoint, key], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  assert.equal(await waitLine(child, 5000), 'ACCEPTED');
  child.kill('SIGKILL');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker exit timed out')), 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  const recovered = new AdapterJournal(profile, true);
  t.after(() => recovered.close());
  const row = recovered.get(key);
  assert.equal(row.row.state, 'unknown');
  assert.equal(row.row.code, 'OUTCOME_UNKNOWN');
  assert.equal(row.attempts[0]?.localStop, 'unverified');
  assert.equal(fs.readFileSync(path.join(endpoint, 'effects.log'), 'utf8').trim().split(/\r?\n/).length, 1);
  assert.equal(fs.existsSync(path.join(endpoint, `${key}.json`)), true);
});

test('real AdapterService restart reconciles accepted write without replay and finalizes artifacts', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-service-crash-profile-'));
  const endpoint = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-service-crash-endpoint-'));
  t.after(() => {
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(endpoint, { recursive: true, force: true });
  });
  const workerFile = path.resolve('src/adapters/testing/worker.ts');
  const start = spawn(process.execPath, ['--import', 'tsx', workerFile, 'service-crash-write', profile, endpoint], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (start.exitCode === null && start.signalCode === null) start.kill('SIGKILL');
  });
  const acceptedLine = await waitLine(start, 10000);
  const accepted = /^ACCEPTED ([0-9a-f-]{36})$/.exec(acceptedLine);
  assert.ok(accepted, `unexpected acceptance barrier: ${acceptedLine}`);
  const operationKey = accepted[1]!;
  start.kill('SIGKILL');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('service worker exit timed out')), 5000);
    start.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });

  const recover = spawn(process.execPath, ['--import', 'tsx', workerFile, 'service-crash-recover', profile, operationKey, endpoint], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (recover.exitCode === null && recover.signalCode === null) recover.kill('SIGKILL');
  });
  const recoveryLine = await waitLine(recover, 10000);
  const result = JSON.parse(recoveryLine) as {
    state: string;
    key: string;
    effects: number;
    statuses: number;
    artifactIds: string[];
  };
  assert.equal(result.state, 'succeeded');
  assert.equal(result.key, operationKey);
  assert.equal(result.effects, 1);
  assert.equal(result.statuses, 1);
  assert.deepEqual(result.artifactIds, ['receipt']);
  assert.equal(fs.readFileSync(path.join(profile, 'adapters', 'artifacts', operationKey, 'receipt.txt'), 'utf8'), 'accepted');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('recovery worker exit timed out')), 5000);
    recover.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`recovery worker exited with ${code}`));
    });
  });
});
