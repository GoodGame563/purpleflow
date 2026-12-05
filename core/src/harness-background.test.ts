import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HarnessService } from './harness.js';
import { backgroundDigest } from './background/authority.js';
import { SqliteBackgroundJournal } from './background/store.js';
import type { HarnessBackgroundSupport } from './background/graph-port.js';
import type { BackgroundClaim, BackgroundSnapshot } from './model/background.js';
import type { HarnessGraph, HarnessRun } from './model/harness.js';
import { createLocalOwnerPort, type OwnedLaunch } from './windows-receipts.js';

// These tests use synthetic command results/stop receipts, never a native helper
// or Python execution. They qualify graph bookkeeping, not Windows ownership.
async function fixture(t: TestContext, page = true, loop = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-background-'));
  const tempRoot = path.resolve(os.tmpdir());
  assert.ok(path.resolve(dir).startsWith(tempRoot + path.sep));
  const project = path.join(dir, 'project');
  const data = path.join(dir, 'data');
  fs.mkdirSync(project);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, windowsHide: true, encoding: 'utf8' }).trim();
  git('init');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Graph fixture');
  fs.writeFileSync(path.join(project, 'script.py'), '# Synthetic graph fixture; not executed\n');
  git('add', '.');
  git('commit', '-m', 'fixture');
  const workflow: HarnessGraph = {
    version: 2,
    name: 'Synthetic owned pages',
    stages: [
      {
        id: 'python',
        title: 'Python',
        role: 'checks',
        kind: 'program',
        command: process.execPath,
        args: [],
        timeoutMs: 5000,
        isolation: 'trusted-host',
        ...(page ? { pageImport: { version: 1 as const, sourceId: 's', accountId: 'a', streamId: 'records' } } : {}),
      },
    ],
    edges: loop ? [{ from: 'python', to: 'python', on: 'fail', maxReturns: 1 }] : [],
  };
  let journal = new SqliteBackgroundJournal(data);
  const owner = createLocalOwnerPort(data, randomUUID(), {
    exe: process.execPath,
    sha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex'),
  });
  const body = {
    project: fs.realpathSync.native(project),
    request: 'Synthetic command proof',
    workflow,
    baseSha: git('rev-parse', 'HEAD'),
  };
  const snapshot: BackgroundSnapshot = { ...body, digest: backgroundDigest(body) };
  let allowed = true;
  const support = (): HarnessBackgroundSupport => ({
    journal,
    owner,
    assertClaim: (claim, value) => {
      if (!allowed) throw new Error('Exact grant revoked');
      assert.deepEqual(value, journal.bindings.snapshot(claim.scheduleId, claim.revision));
      journal.bindings.claimState(claim);
    },
  });
  let service = new HarnessService(data, process.env, undefined, undefined, support());
  await service.saveWorkflow(project, workflow);
  journal.bindings.bind({ id: 'schedule', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' }, null, snapshot);
  let claim = journal.bindings.claimCurrent('schedule', 1, 0, 'manual')!;
  const effects: { cursor: string | null; attemptId: string }[] = [];
  let beforeReady: (() => Promise<void>) | undefined;
  let receipt = true;
  let exitCodes = [0];
  const fake = (target: HarnessService) =>
    Object.defineProperty(target, 'executeProgram', {
      configurable: true,
      value: async (...args: unknown[]) => {
        const execution = args[6] as { launch: OwnedLaunch; input?: string; page: boolean };
        if (beforeReady) await beforeReady();
        assert.ok(
          fs.existsSync(path.join(data, 'harness', 'runs', claim.runId + '.json.lock')),
          'existing graph lock must span READY/admission',
        );
        execution.launch.beforeSpawn();
        const cursor = execution.input ? (JSON.parse(execution.input) as { cursor: string | null }).cursor : null;
        effects.push({ cursor, attemptId: execution.launch.target.ref.attemptId });
        if (receipt)
          fs.writeFileSync(
            path.join(execution.launch.target.root, execution.launch.target.ref.attemptId + '.json'),
            JSON.stringify({ version: 1, ...execution.launch.target.ref, localStop: 'verified' }),
          );
        const start = Number(cursor ?? 0);
        const end = Math.min(start + 3, 5);
        const stdout = execution.page
          ? JSON.stringify({
              records: Array.from({ length: end - start }, (_, i) => ({
                id: String(start + i),
                version: '1',
                value: 'PRIVATE_PAGE_VALUE',
              })),
              nextCursor: end > start ? String(end) : null,
              done: end === 5,
            })
          : 'ordinary result';
        return {
          code: exitCodes.length > 1 ? exitCodes.shift()! : exitCodes[0],
          signal: null,
          stdout,
          stderr: '',
          timedOut: false,
          killed: false,
          durationMs: 1,
          localStop: 'verified',
        };
      },
    });
  fake(service);
  const settled = async () => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const state = await service.inspectClaim(claim);
      if (state.run?.status !== 'running') return state;
      await delay(10);
    }
    throw new Error('Synthetic graph did not settle');
  };
  t.after(async () => {
    try {
      if ((await service.inspectClaim(claim)).run?.status === 'running') await service.stopClaim(claim);
    } catch {
      /* Preserve original assertion. */
    }
    journal.close();
    assert.ok(path.resolve(dir).startsWith(tempRoot + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    data,
    project,
    snapshot,
    effects,
    owner,
    get service() {
      return service;
    },
    get journal() {
      return journal;
    },
    get claim() {
      return claim;
    },
    revoke: () => {
      allowed = false;
    },
    withReady: (hook: () => Promise<void>) => {
      beforeReady = hook;
    },
    withoutReceipt: () => {
      receipt = false;
    },
    withExitCodes: (codes: number[]) => {
      exitCodes = codes;
    },
    settled,
    async reopen() {
      journal.close();
      journal = new SqliteBackgroundJournal(data);
      service = new HarnessService(data, process.env, undefined, undefined, support());
      fake(service);
    },
    refreshClaim: () => {
      claim = journal.bindings.activeClaims()[0];
    },
  };
}

test('synthetic owned graph commits 3+2 pages once and public history omits private proof', async (t) => {
  const f = await fixture(t);
  const initial = await f.service.beginClaim(f.claim, f.snapshot);
  assert.equal(initial.id, f.claim.runId);
  const done = await f.settled();
  assert.equal(done.run?.status, 'passed');
  assert.equal(done.safeToFinish, true);
  assert.deepEqual(
    f.effects.map((effect) => effect.cursor),
    [null, '3'],
  );
  assert.equal(new Set(f.effects.map((effect) => effect.attemptId)).size, 2);
  const privateRun = done.run!;
  const row = privateRun.attempts[0].stages[0];
  assert.equal(row.backgroundProgram?.phase, 'finished');
  assert.equal(row.backgroundProgram?.commands.length, 2);
  const repeated = await f.service.beginClaim(f.claim, f.snapshot);
  assert.equal(repeated.id, initial.id);
  assert.equal(f.effects.length, 2);
  const publicRun = await f.service.get(initial.id);
  assert.equal(publicRun?.attempts[0].stages[0].backgroundProgram, undefined);
  assert.deepEqual(publicRun?.attempts[0].stages[0].backgroundSummary, { pages: 2, records: 5, inserted: 5 });
  assert.ok(!JSON.stringify(publicRun).includes('PRIVATE_PAGE_VALUE'));
  assert.ok(!JSON.stringify(publicRun).includes(f.effects[0].attemptId));
  assert.ok(fs.readFileSync(path.join(f.data, 'harness', 'runs', initial.id + '.json'), 'utf8').includes('PRIVATE_PAGE_VALUE'));
  f.journal.finish(f.claim.runId, 'passed');
  assert.equal((await f.service.get(initial.id))?.status, 'passed', 'history remains readable after finish');
});

test('ordinary page import admission remains unavailable even with private owner support', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.service.begin(f.project, 'Ordinary renderer request', f.snapshot.workflow), /OWNER_UNAVAILABLE/);
  await assert.rejects(f.service.start(f.project, 'Ordinary renderer request', f.snapshot.workflow), /OWNER_UNAVAILABLE/);
  assert.equal(f.effects.length, 0);
});

test('synthetic known program failure follows the existing bounded graph return', async (t) => {
  const f = await fixture(t, false, true);
  f.withExitCodes([7, 0]);
  await f.service.beginClaim(f.claim, f.snapshot);
  const done = await f.settled();
  assert.equal(done.run?.status, 'passed');
  assert.equal(done.safeToFinish, true);
  assert.equal(f.effects.length, 2);
  assert.equal(done.run?.cycle, 1);
  assert.equal(done.run?.attempts[0].stages[0].returned, true);
  const old = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'passed');
  f.refreshClaim();
  assert.equal(f.effects.length, 2, 'recovery preserves the consumed graph return');
});

test('synthetic READY grant revocation admits zero target commands and retains unresolved pass', async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  let ready!: () => void;
  const entered = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.withReady(async () => {
    ready();
    await gate;
  });
  await f.service.beginClaim(f.claim, f.snapshot);
  await entered;
  f.revoke();
  release();
  const done = await f.settled();
  assert.equal(f.effects.length, 0);
  assert.equal(done.safeToFinish, false);
  assert.equal(done.run?.attempts[0].stages[0].unknown, true);
  assert.equal(await f.service.recoverClaim(f.claim, f.snapshot), 'quarantined');
});

test('stop closes target admission synchronously while a synthetic helper waits for READY', async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  let ready!: () => void;
  const entered = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.withReady(async () => {
    ready();
    await gate;
  });
  await f.service.beginClaim(f.claim, f.snapshot);
  await entered;
  const stopping = f.service.stopClaim(f.claim);
  release();
  await stopping;
  assert.equal(f.effects.length, 0);
  assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, false);
});

test('synthetic result without its exact stop receipt never commits or replays', async (t) => {
  const f = await fixture(t);
  f.withoutReceipt();
  await f.service.beginClaim(f.claim, f.snapshot);
  const done = await f.settled();
  assert.equal(f.effects.length, 1);
  assert.equal(done.safeToFinish, false);
  assert.equal(done.run?.attempts[0].stages[0].backgroundProgram?.commands[0].receipt, undefined);
  assert.equal(await f.service.recoverClaim(f.claim, f.snapshot), 'quarantined');
  assert.equal(f.effects.length, 1);
  await assert.rejects(f.service.retry(f.claim.runId), /current claim/);
});

test('synthetic committed page boundary resumes same execution/pass after journal adoption', async (t) => {
  const f = await fixture(t);
  const launch = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(f.service), 'launchGraphProgram')!.value.bind(f.service) as (
    ...args: unknown[]
  ) => void;
  let launches = 0;
  let boundary!: () => void;
  const reached = new Promise<void>((resolve) => {
    boundary = resolve;
  });
  Object.defineProperty(f.service, 'launchGraphProgram', {
    value: (...args: unknown[]) => {
      if (++launches === 1) launch(...args);
      else boundary();
    },
  });
  await f.service.beginClaim(f.claim, f.snapshot);
  await reached;
  await delay(20);
  const before = (await f.service.inspectClaim(f.claim)).run!;
  const execution = before.attempts[0].stages[0];
  assert.equal(execution.backgroundProgram?.phase, 'between');
  assert.equal(f.effects.length, 1);
  const oldClaim: BackgroundClaim = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(oldClaim, f.snapshot), 'running');
  f.refreshClaim();
  const done = await f.settled();
  assert.equal(done.run?.status, 'passed');
  assert.equal(done.safeToFinish, true);
  assert.deepEqual(
    f.effects.map((effect) => effect.cursor),
    [null, '3'],
  );
  assert.equal(done.run?.attempts[0].stages[0].executionId, execution.executionId);
  assert.equal(done.run?.attempts[0].stages[0].backgroundProgram?.passId, execution.backgroundProgram?.passId);
});

test('synthetic terminal proof recovers without a new process or page', async (t) => {
  const f = await fixture(t);
  await f.service.beginClaim(f.claim, f.snapshot);
  await f.settled();
  const old = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'passed');
  f.refreshClaim();
  assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, true);
  assert.equal(f.effects.length, 2);
});

test('synthetic final SQL commit before graph receipt save recovers its exact prior proof', async (t) => {
  const f = await fixture(t);
  const write = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(f.service), 'writeRun')!.value.bind(f.service) as (
    run: HarnessRun,
  ) => void;
  let provedImage: string | undefined;
  Object.defineProperty(f.service, 'writeRun', {
    value: (run: HarnessRun) => {
      const command = run.attempts[0].stages[0].backgroundProgram?.commands.at(-1);
      if (command?.state === 'proved' && command.wire?.done) provedImage = JSON.stringify(run);
      write(run);
    },
  });
  await f.service.beginClaim(f.claim, f.snapshot);
  await f.settled();
  assert.ok(provedImage, 'capture the real persisted pre-commit graph image');
  // Keep the successful final SQLite transaction but restore the exact graph
  // image written immediately before it. This is a synthetic crash fixture.
  fs.writeFileSync(path.join(f.data, 'harness', 'runs', f.claim.runId + '.json'), provedImage);
  const old = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'passed');
  f.refreshClaim();
  assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, true);
  assert.equal(f.effects.length, 2, 'reconcile the committed result without executing another page');
});

test('synthetic corrupted command ref and missing issued graph remain quarantined', async (t) => {
  const f = await fixture(t, false);
  await f.service.beginClaim(f.claim, f.snapshot);
  const done = await f.settled();
  const file = path.join(f.data, 'harness', 'runs', f.claim.runId + '.json');
  const run: HarnessRun = JSON.parse(fs.readFileSync(file, 'utf8'));
  run.attempts[0].stages[0].backgroundProgram!.commands[0].ref = {
    ...run.attempts[0].stages[0].backgroundProgram!.commands[0].ref,
    attemptId: randomUUID(),
  };
  fs.writeFileSync(file, JSON.stringify(run));
  assert.equal(done.safeToFinish, true);
  assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, false);
  assert.equal(await f.service.recoverClaim(f.claim, f.snapshot), 'quarantined');
  fs.renameSync(file, file + '.preserved');
  assert.equal(await f.service.recoverClaim(f.claim, f.snapshot), 'quarantined');
  assert.equal(f.effects.length, 1);
});

test('scheduled public reads quarantine ambiguous graph locks without changing proof', async (t) => {
  const f = await fixture(t, false);
  await f.service.beginClaim(f.claim, f.snapshot);
  await f.settled();
  const file = path.join(f.data, 'harness', 'runs', f.claim.runId + '.json');
  const before = fs.readFileSync(file);
  fs.writeFileSync(file + '.lock', '0\nHARNESS_GRAPH_V2');
  assert.match((await f.service.get(f.claim.runId))?.quarantineReason ?? '', /ambiguous/);
  assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, false);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.readFileSync(file + '.lock', 'utf8'), '0\nHARNESS_GRAPH_V2');
});

test('ordinary graph branch lookup failure stays inside the existing fault settlement', async (t) => {
  const f = await fixture(t, false);
  const prototype = Object.getPrototypeOf(f.service);
  const load = Object.getOwnPropertyDescriptor(prototype, 'load')!.value.bind(f.service) as (id: string) => HarnessRun | null;
  const execute = Object.getOwnPropertyDescriptor(prototype, 'executeGraphProgram')!.value.bind(f.service) as (
    id: string,
    task: unknown,
  ) => Promise<void>;
  let reserved: { id: string; task: unknown } | undefined;
  let commands = 0;
  Object.defineProperty(f.service, 'launchGraphProgram', {
    value: (id: string, task: unknown) => {
      reserved = { id, task };
    },
  });
  Object.defineProperty(f.service, 'executeProgram', {
    value: async () => {
      commands++;
      throw new Error('ordinary fixture must not spawn');
    },
  });
  const run = await f.service.begin(f.project, 'Ordinary branch read failure', f.snapshot.workflow);
  assert.ok(reserved);
  let fail = true;
  Object.defineProperty(f.service, 'load', {
    value: (id: string) => {
      if (fail) {
        fail = false;
        throw new Error('injected graph branch lookup failure');
      }
      return load(id);
    },
  });
  await assert.doesNotReject(execute(reserved.id, reserved.task));
  const settled = await f.service.get(run.id);
  assert.equal(commands, 0);
  assert.equal(settled?.status, 'interrupted');
  assert.match(settled?.storageFault ?? '', /injected graph branch lookup failure/);
});
