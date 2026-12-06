import { Orchestrator } from './orchestrator.js';
import type { CoreSettings } from './types.js';
import { createInstructionService } from './services/instructions.js';
import { HarnessInstructions } from './services/harness-instructions.js';
import { ProjectMembersService } from './services/project-members.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
async function fixture(t: TestContext, page = true, loop = false, pageSize = 3, handledFailure = false) {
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
  if (handledFailure) {
    workflow.stages.push({ ...workflow.stages[0], id: 'handled' });
    workflow.edges.push({ from: 'python', to: 'handled', on: 'fail' });
  }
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
  const members = new ProjectMembersService(data, 'git', process.env);
  await members.attachProject(fs.realpathSync.native(project));
  let instructions = createInstructionService({ dataDir: data });
  let analysisCalls = 0;
  const instructionPort = () =>
    new HarnessInstructions(
      () => members,
      () => instructions,
      undefined,
      async () => {
        analysisCalls++;
        throw new Error('Scheduled program must not invoke instruction analysis');
      },
    );
  let service = new HarnessService(data, process.env, undefined, undefined, support(), instructionPort());
  await service.saveWorkflow(project, workflow);
  journal.bindings.bind({ id: 'schedule', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' }, null, snapshot);
  let claim = journal.bindings.claimCurrent('schedule', 1, 0, 'manual')!;
  const effects: { cursor: string | null; attemptId: string }[] = [];
  let beforeReady: (() => Promise<void>) | undefined;
  let receipt = true;
  let exitCodes = [0];
  let recordCount = 5;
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
        const end = Math.min(start + pageSize, recordCount);
        const stdout = execution.page
          ? JSON.stringify({
              records: Array.from({ length: end - start }, (_, i) => ({
                id: String(start + i),
                version: '1',
                value: 'PRIVATE_PAGE_VALUE',
              })),
              nextCursor: end > start ? String(end) : null,
              done: end === recordCount,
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
    instructions.close();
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
    get instructions() {
      return instructions;
    },
    questions: (run: HarnessRun) => instructionPort().questions(project, run, run.cycle),
    get analysisCalls() {
      return analysisCalls;
    },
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
    withRecordCount: (count: number) => {
      recordCount = count;
    },
    settled,
    async reopen() {
      journal.close();
      journal = new SqliteBackgroundJournal(data);
      instructions.close();
      instructions = createInstructionService({ dataDir: data });
      service = new HarnessService(data, process.env, undefined, undefined, support(), instructionPort());
      fake(service);
    },
    refreshClaim: () => {
      claim = journal.bindings.activeClaims()[0];
    },
  };
}

async function provedBeforeSqlFixture(t: TestContext) {
  const f = await fixture(t);
  const write = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(f.service), 'writeRun')!.value.bind(f.service) as (
    run: HarnessRun,
  ) => void;
  let exact = '';
  Object.defineProperty(f.service, 'writeRun', {
    value: (run: HarnessRun) => {
      write(run);
      const command = run.attempts[0].stages[0].backgroundProgram?.commands[0];
      if (!run.storageFault && command?.state === 'proved' && command.wire && !command.wire.done)
        exact = fs.readFileSync(path.join(f.data, 'harness', 'runs', f.claim.runId + '.json'), 'utf8');
    },
  });
  Object.defineProperty(f.journal.pages, 'commitPage', {
    value: () => {
      throw new Error('synthetic crash before SQL commit');
    },
  });
  await f.service.beginClaim(f.claim, f.snapshot);
  const tasks = Reflect.get(f.service, 'backgroundTasks') as Map<string, Set<Promise<void>>>;
  while (tasks.get(f.claim.runId)?.size) await Promise.all([...tasks.get(f.claim.runId)!]);
  assert.ok(exact, 'capture the actual proof flush before any SQL page transaction');
  const file = path.join(f.data, 'harness', 'runs', f.claim.runId + '.json');
  fs.writeFileSync(file, exact);
  const old = structuredClone(f.claim);
  const proof = JSON.parse(exact) as HarnessRun;
  await f.reopen();
  return { f, old, proof, file, exact };
}

test('proved page before SQL adopts then commits a genuine null without replaying the process', async (t) => {
  const { f, old, proof } = await provedBeforeSqlFixture(t);
  const row = proof.attempts[0].stages[0];
  const program = row.backgroundProgram!;
  const command = program.commands[0];
  assert.throws(
    () =>
      f.journal.pages.readPageReceipt(old, row.executionId!, 1, program.stream!, program.passId!, command.previousCursor, command.wire!),
    /old|missing/i,
  );
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'running');
  f.refreshClaim();
  const done = await f.settled();
  assert.equal(done.run?.status, 'passed');
  assert.equal(done.safeToFinish, true);
  assert.equal(done.run!.attempts[0].stages[0].backgroundProgram!.commands[0].ref.attemptId, command.ref.attemptId);
  assert.deepEqual(
    f.effects.map((effect) => effect.cursor),
    [null, '3'],
  );
});

test('unknown receipt at a proved pre-SQL boundary prevents commit and a new process', async (t) => {
  const { f, old, proof, file, exact } = await provedBeforeSqlFixture(t);
  Object.defineProperty(f.journal.pages, 'readPageReceipt', {
    value: () => {
      throw new Error('receipt state is unknown');
    },
  });
  const phase = await f.service.recoverClaim(old, f.snapshot);
  f.refreshClaim();
  if (phase === 'running') await f.settled(); // Drain only the pre-fix synthetic counterexample.
  assert.equal(phase, 'quarantined');
  assert.equal(f.effects.length, 1);
  const row = proof.attempts[0].stages[0];
  const program = row.backgroundProgram!;
  assert.equal(f.journal.pages.openPass(f.claim, row.executionId!, program.stream!).cursor, null);
  assert.equal(fs.readFileSync(file, 'utf8'), exact);
});

test('synthetic owned graph commits 3+2 pages once and public history omits private proof', async (t) => {
  const f = await fixture(t);
  t.after(() => assert.equal(f.analysisCalls, 0));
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

test('review persisted terminal stage contradicts real owned code', async (t) => {
  const f = await fixture(t, false);
  await f.service.beginClaim(f.claim, f.snapshot);
  await f.settled();
  const file = path.join(f.data, 'harness', 'runs', f.claim.runId + '.json');
  const run = JSON.parse(fs.readFileSync(file, 'utf8'));
  run.attempts[0].stages[0].backgroundProgram.commands[0].outcome.code = 7;
  fs.writeFileSync(file, JSON.stringify(run));
  const inspected = await f.service.inspectClaim(f.claim);
  assert.equal(inspected.safeToFinish, false, 'contradictory terminal proof cannot finish');
});

test('review ordinary known failure at proof boundary retains fail route', async (t) => {
  const f = await fixture(t, false, true);
  f.withExitCodes([7, 0]);
  const write = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(f.service), 'writeRun')!.value.bind(f.service);
  let exact = '';
  const launch = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(f.service), 'launchGraphProgram')!.value.bind(f.service);
  let count = 0;
  let signal!: () => void;
  const boundary = new Promise<void>((r) => {
    signal = r;
  });
  Object.defineProperty(f.service, 'launchGraphProgram', {
    value: (...args: unknown[]) => {
      if (++count === 1) launch(...args);
      else signal();
    },
  });
  Object.defineProperty(f.service, 'writeRun', {
    value: (run: HarnessRun) => {
      write(run);
      const row = run.attempts[0].stages[0];
      if (
        row.backgroundProgram?.phase === 'issued' &&
        row.backgroundProgram.commands[0].state === 'proved' &&
        row.backgroundProgram.commands[0].outcome?.code === 7
      )
        exact = fs.readFileSync(path.join(f.data, 'harness', 'runs', f.claim.runId + '.json'), 'utf8');
    },
  });
  await f.service.beginClaim(f.claim, f.snapshot);
  await boundary;
  await delay(20);
  assert.ok(exact);
  fs.writeFileSync(path.join(f.data, 'harness', 'runs', f.claim.runId + '.json'), exact);
  const old = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'running', 'verified failure should follow unused return edge');
});

test('known failure proof recovery consumes the return once without replaying the completed command', async (t) => {
  const f = await fixture(t, false, true);
  f.withExitCodes([7, 0]);
  const prototype = Object.getPrototypeOf(f.service);
  const write = Object.getOwnPropertyDescriptor(prototype, 'writeRun')!.value.bind(f.service) as (run: HarnessRun) => void;
  const launch = Object.getOwnPropertyDescriptor(prototype, 'launchGraphProgram')!.value.bind(f.service) as (...args: unknown[]) => void;
  let exact = '';
  let launches = 0;
  let signal!: () => void;
  const boundary = new Promise<void>((resolve) => {
    signal = resolve;
  });
  Object.defineProperty(f.service, 'launchGraphProgram', {
    value: (...args: unknown[]) => {
      if (++launches === 1) launch(...args);
      else signal();
    },
  });
  Object.defineProperty(f.service, 'writeRun', {
    value: (run: HarnessRun) => {
      write(run);
      const row = run.attempts[0].stages[0];
      const command = row.backgroundProgram?.commands[0];
      if (row.backgroundProgram?.phase === 'issued' && command?.state === 'proved' && command.outcome?.code === 7)
        exact = fs.readFileSync(path.join(f.data, 'harness', 'runs', f.claim.runId + '.json'), 'utf8');
    },
  });
  await f.service.beginClaim(f.claim, f.snapshot);
  await boundary;
  await delay(20);
  assert.ok(exact);
  assert.equal(f.effects.length, 1);
  const oldExecutionId = (JSON.parse(exact) as HarnessRun).attempts[0].stages[0].executionId;
  fs.writeFileSync(path.join(f.data, 'harness', 'runs', f.claim.runId + '.json'), exact);
  const old = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'running');
  f.refreshClaim();
  const done = await f.settled();
  assert.equal(done.run?.status, 'passed');
  assert.equal(done.safeToFinish, true);
  const rows = done.run!.attempts[0].stages;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].executionId, oldExecutionId);
  assert.equal(rows[0].returned, true);
  assert.notEqual(rows[1].executionId, oldExecutionId);
  assert.equal(f.effects.length, 2);
  const current = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(current, f.snapshot), 'passed');
  f.refreshClaim();
  assert.equal(f.effects.length, 2, 'a consumed return remains consumed after another recovery');
});

test('contradictory terminal owned outcomes quarantine reads and recovery without adopting', async (t) => {
  const f = await fixture(t, false);
  await f.service.beginClaim(f.claim, f.snapshot);
  await f.settled();
  const file = path.join(f.data, 'harness', 'runs', f.claim.runId + '.json');
  const original = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessRun;
  for (const change of [
    (run: HarnessRun) => {
      run.attempts[0].stages[0].exitCode = 7;
    },
    (run: HarnessRun) => {
      run.attempts[0].stages[0].backgroundProgram!.commands[0].outcome!.timedOut = true;
    },
    (run: HarnessRun) => {
      run.stop = 'blocked';
    },
  ]) {
    const changed = structuredClone(original);
    change(changed);
    fs.writeFileSync(file, JSON.stringify(changed));
    const before = fs.readFileSync(file);
    assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, false);
    assert.ok((await f.service.get(f.claim.runId))?.quarantineReason);
    assert.equal(await f.service.recoverClaim(f.claim, f.snapshot), 'quarantined');
    assert.deepEqual(f.journal.bindings.activeClaims()[0], f.claim);
    assert.deepEqual(fs.readFileSync(file), before);
  }
});

test('review passed aggregate with a sole unhandled genuine failure', async (t) => {
  const f = await fixture(t, false, false);
  f.withExitCodes([7]);
  await f.service.beginClaim(f.claim, f.snapshot);
  const completed = await f.settled();
  assert.equal(completed.run?.status, 'failed');
  const file = path.join(f.data, 'harness', 'runs', f.claim.runId + '.json');
  const run = JSON.parse(fs.readFileSync(file, 'utf8'));
  run.status = 'passed';
  delete run.stop;
  run.candidateSha = run.baseSha;
  fs.writeFileSync(file, JSON.stringify(run));
  const checked = await f.service.inspectClaim(f.claim);
  assert.equal(checked.safeToFinish, false, 'sole unhandled failure cannot justify passed aggregate');
});

test('a handled genuine failure remains eligible for a passed aggregate', async (t) => {
  const f = await fixture(t, false, false, 3, true);
  f.withExitCodes([7, 0]);
  await f.service.beginClaim(f.claim, f.snapshot);
  const done = await f.settled();
  assert.equal(done.run?.status, 'passed');
  assert.equal(done.safeToFinish, true);
  assert.equal(done.run!.attempts[0].stages[0].status, 'failed');
  assert.equal(done.run!.attempts[0].stages[0].returned, undefined);
  const old = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'passed');
  f.refreshClaim();
  assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, true);
  assert.equal(f.effects.length, 2);
});

test('an exhausted bounded failure cannot become a passed aggregate by changing only the header', async (t) => {
  const f = await fixture(t, false, true);
  f.withExitCodes([7]);
  await f.service.beginClaim(f.claim, f.snapshot);
  assert.equal((await f.settled()).run?.status, 'failed');
  const file = path.join(f.data, 'harness', 'runs', f.claim.runId + '.json');
  const run = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessRun;
  run.status = 'passed';
  delete run.stop;
  run.candidateSha = run.baseSha;
  fs.writeFileSync(file, JSON.stringify(run));
  assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, false);
  assert.equal(await f.service.recoverClaim(f.claim, f.snapshot), 'quarantined');
  assert.equal(f.effects.length, 2);
});

test('review committed graph receipt conflicts with actual SQLite receipt', async (t) => {
  const f = await fixture(t);
  await f.service.beginClaim(f.claim, f.snapshot);
  await f.settled();
  const file = path.join(f.data, 'harness', 'runs', f.claim.runId + '.json');
  const run: HarnessRun = JSON.parse(fs.readFileSync(file, 'utf8'));
  const row = run.attempts[0].stages[0];
  const e = row.backgroundProgram!;
  const [first, final] = e.commands;
  assert.ok(final.wire!.done);
  const sql = f.journal.pages.readPageReceipt(
    f.claim,
    row.executionId!,
    final.pageNo,
    e.stream!,
    e.passId!,
    first.wire!.nextCursor!,
    final.wire!,
  );
  assert.equal(sql?.insertedCount, 2);
  final.receipt!.insertedCount = 0;
  fs.writeFileSync(file, JSON.stringify(run));
  const old = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'quarantined', 'conflicting SQLite/graph receipt must not pass');
});

test('all committed JSON page receipts must match SQLite before finish or claim adoption', async (t) => {
  const f = await fixture(t);
  await f.service.beginClaim(f.claim, f.snapshot);
  assert.equal((await f.settled()).safeToFinish, true, 'genuine nonterminal and terminal receipts verify');
  const file = path.join(f.data, 'harness', 'runs', f.claim.runId + '.json');
  const original = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessRun;
  for (const index of [0, 1]) {
    const changed = structuredClone(original);
    changed.attempts[0].stages[0].backgroundProgram!.commands[index].receipt!.insertedCount = 0;
    fs.writeFileSync(file, JSON.stringify(changed));
    assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, false);
  }
  const old = structuredClone(f.claim);
  await f.reopen();
  const before = fs.readFileSync(file);
  const claims = f.journal.bindings.activeClaims();
  const database = fs.readFileSync(path.join(f.data, 'background.sqlite'));
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'quarantined');
  assert.deepEqual(f.journal.bindings.activeClaims(), claims);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readFileSync(path.join(f.data, 'background.sqlite')), database);
  assert.equal(f.effects.length, 2);
});

test('one-page nonempty finals retain their exact nonzero input cursor', async (t) => {
  const f = await fixture(t, true, false, 5);
  await f.service.beginClaim(f.claim, f.snapshot);
  assert.equal((await f.settled()).safeToFinish, true);
  f.journal.finish(f.claim.runId, 'passed');
  f.withRecordCount(10);
  f.journal.bindings.claimCurrent('schedule', 1, 1, 'manual');
  f.refreshClaim();
  await f.service.beginClaim(f.claim, f.snapshot);
  const done = await f.settled();
  assert.equal(done.safeToFinish, true);
  const command = done.run!.attempts[0].stages[0].backgroundProgram!.commands[0];
  assert.equal(command.previousCursor, '5');
  assert.equal(command.wire!.nextCursor, '10');
  assert.equal(command.wire!.done, true);
  const old = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'passed');
  f.refreshClaim();
  assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, true);
  assert.deepEqual(
    f.effects.map((effect) => effect.cursor),
    [null, '5'],
  );
});

test('abandoned page prefixes remain verifiable after a bounded fail return and adoption', async (t) => {
  const f = await fixture(t, true, true);
  f.withExitCodes([0, 7, 0]);
  await f.service.beginClaim(f.claim, f.snapshot);
  const done = await f.settled();
  assert.equal(done.run?.status, 'passed');
  assert.equal(done.safeToFinish, true);
  const rows = done.run!.attempts[0].stages;
  assert.equal(rows[0].returned, true);
  assert.equal(rows[0].backgroundProgram!.phase, 'abandoned');
  assert.equal(rows[0].backgroundProgram!.commands[0].receipt!.insertedCount, 3);
  assert.equal(rows[1].backgroundProgram!.commands[0].previousCursor, '3');
  assert.deepEqual(
    f.effects.map((effect) => effect.cursor),
    [null, '3', '3'],
  );
  const old = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'passed');
  f.refreshClaim();
  assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, true);
  assert.equal(f.effects.length, 3);
});

test('missing, altered or oversized input cursors quarantine without inferring legacy proof', async (t) => {
  const f = await fixture(t);
  await f.service.beginClaim(f.claim, f.snapshot);
  await f.settled();
  const file = path.join(f.data, 'harness', 'runs', f.claim.runId + '.json');
  const original = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessRun;
  for (const cursor of [undefined, 'wrong', 'x'.repeat(16 * 1024 + 1)]) {
    const run = structuredClone(original);
    const command = run.attempts[0].stages[0].backgroundProgram!.commands[1];
    if (cursor === undefined) delete (command as Partial<typeof command>).previousCursor;
    else command.previousCursor = cursor;
    fs.writeFileSync(file, JSON.stringify(run));
    const before = fs.readFileSync(file);
    assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, false);
    assert.equal(await f.service.recoverClaim(f.claim, f.snapshot), 'quarantined');
    assert.deepEqual(f.journal.bindings.activeClaims()[0], f.claim);
    assert.deepEqual(fs.readFileSync(file), before);
  }
});

test('public scheduled owner answer returns the same sanitized projection as history after a private page receipt', async (t) => {
  const f = await fixture(t);
  f.instructions.saveDocument(f.instructions.revision, {
    id: 'page-rule',
    level: 'global',
    owner: 'global',
    text: 'Only page one is pre-authorized.',
    rules: [{ key: 'page', scope: 'python', value: '1', quote: 'Only page one is pre-authorized.' }],
  });
  await f.service.beginClaim(f.claim, f.snapshot);
  const waiting = (await f.settled()).run!;
  assert.equal(waiting.attempts[0]!.stages[0]!.instructionGate?.state, 'waiting');
  assert.equal(f.effects.length, 1);
  const questions = await f.questions(waiting);
  const question = questions.questions.find((question) => question.status === 'pending')!;
  const core = new Orchestrator({
    dataDir: f.data,
    env: process.env,
    promptsDir: path.resolve('core/prompts'),
    getSettings: () => ({ toolPaths: { git: 'git' } }) as CoreSettings,
  });
  // Use the real bound scheduled service with its inert owner fixture. No new
  // helper or second journal is created by the public facade in this probe.
  Object.defineProperty(core, 'harness', { value: f.service });
  try {
    const result = await core.answerHarnessInstructionQuestion(
      f.project,
      waiting.id,
      1,
      waiting.attempts[0]!.stages[0]!.executionId!,
      question.id,
      questions.revision,
      true,
    );
    const row = result.attempts[0]!.stages[0]!;
    assert.equal(row.backgroundProgram, undefined);
    assert.ok(row.backgroundSummary && row.backgroundSummary.pages >= 1);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PAGE_VALUE|previousCursor|localStop/);
    assert.match(fs.readFileSync(path.join(f.data, 'harness', 'runs', waiting.id + '.json'), 'utf8'), /PRIVATE_PAGE_VALUE/);
    assert.equal((await f.settled()).run!.status, 'passed');
    assert.equal(f.effects.length, 2);
    assert.equal(f.analysisCalls, 0);
  } finally {
    core.kernel.closeMemoryServices();
  }
});

test('first imported instruction refusal releases only the exact unissued pass and fences late use', async (t) => {
  const f = await fixture(t);
  f.instructions.saveDocument(f.instructions.revision, {
    id: 'command-rule',
    level: 'global',
    owner: 'global',
    text: 'Use only another command.',
    rules: [{ key: 'command', scope: 'python', value: 'another-command', quote: 'Use only another command.' }],
  });
  await f.service.beginClaim(f.claim, f.snapshot);
  const waiting = (await f.settled()).run!;
  const row = waiting.attempts[0]!.stages[0]!;
  assert.equal(waiting.status, 'waiting');
  assert.equal(row.backgroundProgram!.commands.length, 0);
  assert.equal(row.backgroundProgram!.nextPage, 1);
  const q = await f.questions(waiting);
  const question = q.questions.find((entry) => entry.status === 'pending')!;
  const file = path.join(f.data, 'harness', 'runs', waiting.id + '.json');
  const original = fs.readFileSync(file);
  // Neither an issued nor an unknown row can use this no-command proof.
  for (const change of [
    (value: typeof row) => {
      value.launchState = 'issued';
    },
    (value: typeof row) => {
      value.unknown = true;
    },
  ]) {
    const altered = structuredClone(waiting);
    change(altered.attempts[0]!.stages[0]!);
    fs.writeFileSync(file, JSON.stringify(altered));
    await assert.rejects(() => f.service.answerInstruction(f.project, waiting.id, 1, row.executionId!, question.id, q.revision, false));
    assert.equal(f.instructions.revision, q.revision);
    assert.equal(f.effects.length, 0);
    fs.writeFileSync(file, original);
  }
  const result = await f.service.answerInstruction(f.project, waiting.id, 1, row.executionId!, question.id, q.revision, false);
  assert.equal(result.status, 'blocked');
  const inspected = await f.service.inspectClaim(f.claim);
  assert.equal(inspected.safeToFinish, true);
  assert.equal(inspected.run!.attempts[0]!.stages[0]!.backgroundProgram!.phase, 'abandoned');
  const execution = row.backgroundProgram!;
  assert.throws(() => f.journal.pages.openPass(f.claim, row.executionId!, execution.stream!), /abandon|current|unfinished/i);
  assert.throws(
    () =>
      f.journal.pages.commitPage(f.claim, row.executionId!, 1, execution.stream!, execution.passId!, execution.cursor, {
        records: [],
        nextCursor: null,
        done: true,
      }),
    /abandon|current|unfinished/i,
  );
  await assert.rejects(() =>
    f.service.answerInstruction(f.project, waiting.id, 1, row.executionId!, question.id, f.instructions.revision, true),
  );
  assert.equal(f.effects.length, 0);
  const old = structuredClone(f.claim);
  await f.reopen();
  assert.equal((await f.service.inspectClaim(old)).safeToFinish, true);
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'paused');
  assert.equal(f.effects.length, 0);
  assert.equal(f.analysisCalls, 0);
});

async function instructionWaitingImport(t: TestContext) {
  const f = await fixture(t);
  f.instructions.saveDocument(f.instructions.revision, {
    id: 'command-rule',
    level: 'global',
    owner: 'global',
    text: 'Use only another command.',
    rules: [{ key: 'command', scope: 'python', value: 'another-command', quote: 'Use only another command.' }],
  });
  await f.service.beginClaim(f.claim, f.snapshot);
  const run = (await f.settled()).run!;
  assert.equal(run.status, 'waiting');
  const row = run.attempts[0]!.stages[0]!;
  assert.equal(row.backgroundProgram!.commands.length, 0);
  const history = await f.questions(run);
  const question = history.questions.find((entry) => entry.status === 'pending')!;
  return { f, run, row, history, question, file: path.join(f.data, 'harness', 'runs', run.id + '.json') };
}

test('unissued refusal restores its exact historical release after graph-checkpoint loss and generation adoption', async (t) => {
  const { f, run, row, history, question, file } = await instructionWaitingImport(t);
  const waiting = fs.readFileSync(file);
  await f.service.answerInstruction(f.project, run.id, 1, row.executionId!, question.id, history.revision, false);
  const db = new DatabaseSync(path.join(f.data, 'background.sqlite'));
  try {
    const released = db.prepare('SELECT * FROM graph_pass_abandonments WHERE run_id=?').get(run.id);
    const cursor = db.prepare('SELECT cursor FROM streams').all();
    const old = structuredClone(f.claim);
    fs.writeFileSync(file, waiting); // decision + SQL committed; graph checkpoint was interrupted.
    await f.reopen();
    assert.equal(await f.service.recoverClaim(old, f.snapshot), 'waiting');
    f.refreshClaim();
    assert.notEqual(f.claim.generation, old.generation);
    const current = (await f.service.inspectClaim(f.claim)).run!;
    const recoveredHistory = await f.questions(current);
    assert.equal(recoveredHistory.questions.find((entry) => entry.id === question.id)!.status, 'follow-rule');
    assert.throws(
      () =>
        f.journal.pages.abandonUnissuedPass(
          old,
          row.executionId!,
          row.backgroundProgram!.stream!,
          row.backgroundProgram!.passId!,
          () => true,
        ),
      /Stale background claim/,
    );
    await f.service.answerInstruction(f.project, run.id, 1, row.executionId!, question.id, recoveredHistory.revision, false);
    assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, true);
    assert.deepEqual(db.prepare('SELECT * FROM graph_pass_abandonments WHERE run_id=?').get(run.id), released);
    assert.deepEqual(db.prepare('SELECT cursor FROM streams').all(), cursor);
    assert.equal(db.prepare('SELECT count(*) AS n FROM current_imports').get()?.n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get()?.n, 0);
    await assert.rejects(() =>
      f.service.answerInstruction(f.project, run.id, 1, row.executionId!, question.id, f.instructions.revision, false),
    );
    const adopted = structuredClone(f.claim);
    await f.reopen();
    assert.equal(await f.service.recoverClaim(adopted, f.snapshot), 'paused');
    assert.deepEqual(db.prepare('SELECT * FROM graph_pass_abandonments WHERE run_id=?').get(run.id), released);
    assert.equal(f.effects.length, 0);
    assert.equal(f.analysisCalls, 0);
  } finally {
    db.close();
  }
});

test('owner stop preserves the pre-stop unissued proof without releasing issued or unknown import passes', async (t) => {
  const { f, run, row, question, file } = await instructionWaitingImport(t);
  const original = fs.readFileSync(file);
  let stoppedBeforeCheckpoint: Buffer | undefined;
  const write = Reflect.get(f.service, 'writeRun').bind(f.service) as (run: HarnessRun) => void;
  Object.defineProperty(f.service, 'writeRun', {
    value: (current: HarnessRun) => {
      write(current);
      if (current.stop && current.attempts[0]!.stages[0]!.backgroundProgram?.phase === 'between')
        stoppedBeforeCheckpoint = fs.readFileSync(file);
    },
  });
  const db = new DatabaseSync(path.join(f.data, 'background.sqlite'));
  try {
    for (const change of [
      (value: typeof row) => {
        value.launchState = 'issued';
      },
      (value: typeof row) => {
        value.unknown = true;
      },
    ]) {
      const altered = structuredClone(run);
      change(altered.attempts[0]!.stages[0]!);
      fs.writeFileSync(file, JSON.stringify(altered));
      await f.service.stopClaim(f.claim);
      assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, false);
      assert.equal(db.prepare('SELECT count(*) AS n FROM graph_pass_abandonments').get()?.n, 0);
      assert.equal(db.prepare('SELECT pass_id FROM current_imports').get()?.pass_id, row.backgroundProgram!.passId);
      fs.writeFileSync(file, original);
    }
    await f.service.stopClaim(f.claim);
    const stopped = await f.service.inspectClaim(f.claim);
    assert.equal(stopped.safeToFinish, true);
    assert.equal(stopped.run!.attempts[0]!.stages[0]!.backgroundProgram!.phase, 'abandoned');
    const release = db.prepare('SELECT * FROM graph_pass_abandonments').all();
    assert.equal(release.length, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM current_imports').get()?.n, 0);
    assert.equal(db.prepare('SELECT cursor FROM streams').get()?.cursor, null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get()?.n, 0);
    await f.service.stopClaim(f.claim);
    assert.deepEqual(db.prepare('SELECT * FROM graph_pass_abandonments').all(), release);
    await assert.rejects(() =>
      f.service.answerInstruction(f.project, run.id, 1, row.executionId!, question.id, f.instructions.revision, true),
    );
    const claim = structuredClone(f.claim);
    assert.ok(stoppedBeforeCheckpoint);
    fs.writeFileSync(file, stoppedBeforeCheckpoint); // SQL release survived; final graph checkpoint did not.
    await f.reopen();
    assert.equal(await f.service.recoverClaim(claim, f.snapshot), 'paused');
    f.refreshClaim();
    assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, true);
    assert.deepEqual(db.prepare('SELECT * FROM graph_pass_abandonments').all(), release);
    assert.equal(f.effects.length, 0);
    assert.equal(f.analysisCalls, 0);
  } finally {
    db.close();
  }
});

test('durable owner stop recovers when interrupted before the unissued SQL release', async (t) => {
  const { f, file } = await instructionWaitingImport(t);
  Object.defineProperty(f.journal.pages, 'abandonUnissuedPass', {
    value: () => {
      throw new Error('synthetic interruption before release');
    },
  });
  await assert.rejects(() => f.service.stopClaim(f.claim), /synthetic interruption/);
  const stopped = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessRun;
  assert.equal(stopped.stop, 'interrupted');
  assert.equal(stopped.attempts[0]!.stages[0]!.backgroundProgram!.phase, 'between');
  const old = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(old, f.snapshot), 'paused');
  f.refreshClaim();
  assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, true);
  assert.equal(f.effects.length, 0);
  assert.equal(f.analysisCalls, 0);
});

test('historical refusal checkpoint is read-only after another claim opens and completes the same stream', async (t) => {
  const { f, run, row, history, question, file } = await instructionWaitingImport(t);
  const lostCheckpoint = fs.readFileSync(file);
  await f.service.answerInstruction(f.project, run.id, 1, row.executionId!, question.id, history.revision, false);
  fs.writeFileSync(file, lostCheckpoint);
  const oldClaim = structuredClone(f.claim);
  await f.reopen();
  assert.equal(await f.service.recoverClaim(oldClaim, f.snapshot), 'waiting');
  f.refreshClaim();
  const recoveredWaiting = fs.readFileSync(file);
  const stream = row.backgroundProgram!.stream!,
    passId = row.backgroundProgram!.passId!,
    executionId = row.executionId!;
  f.journal.bindings.bind(
    { id: 'next-schedule', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' },
    null,
    f.snapshot,
  );
  const nextClaim = f.journal.bindings.claimCurrent('next-schedule', 1, 0, 'manual')!;
  const nextPass = f.journal.pages.openPass(nextClaim, 'next-import', stream);
  const db = new DatabaseSync(path.join(f.data, 'background.sqlite'));
  const capture = () => ({
    current: db.prepare('SELECT * FROM current_imports').all(),
    head: db.prepare('SELECT * FROM background_stream_heads').all(),
    streams: db.prepare('SELECT * FROM streams').all(),
    records: db.prepare('SELECT * FROM records').all(),
    receipts: db.prepare('SELECT * FROM graph_page_receipts').all(),
    passes: db.prepare('SELECT * FROM import_passes').all(),
    releases: db.prepare('SELECT * FROM graph_pass_abandonments').all(),
  });
  try {
    const opened = capture();
    assert.throws(
      () => f.journal.pages.acknowledgeUnissuedPass(oldClaim, executionId, stream, passId, () => true),
      /Stale background claim/,
    );
    assert.throws(
      () => f.journal.pages.acknowledgeUnissuedPass(f.claim, executionId, stream, nextPass.passId, () => true),
      /not proven unissued/,
    );
    assert.throws(() => f.journal.pages.acknowledgeUnissuedPass(f.claim, executionId, stream, passId, () => false), /not proven unissued/);
    assert.equal(
      f.journal.pages.acknowledgeUnissuedPass(nextClaim, executionId, stream, passId, () => true),
      null,
    );
    assert.throws(
      () => f.journal.pages.abandonUnissuedPass(f.claim, executionId, stream, passId, () => true),
      /newer|current|generation|claim/,
    );
    assert.deepEqual(capture(), opened);
    const acknowledge = async () => {
      const current = (await f.service.inspectClaim(f.claim)).run!;
      const q = await f.questions(current);
      await f.service.answerInstruction(f.project, run.id, 1, executionId, question.id, q.revision, false);
      assert.equal((await f.service.inspectClaim(f.claim)).safeToFinish, true);
    };
    await acknowledge();
    assert.deepEqual(capture(), opened, 'old graph checkpoint must not touch the new active pass');
    f.journal.pages.commitPage(nextClaim, 'next-import', 1, stream, nextPass.passId, nextPass.cursor, {
      records: [{ id: 'next', version: '1', value: 'next owner' }],
      nextCursor: '2',
      done: true,
    });
    const completed = capture();
    assert.equal(db.prepare('SELECT cursor FROM streams').get()?.cursor, '2');
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get()?.n, 1);
    fs.writeFileSync(file, recoveredWaiting); // Same old checkpoint can be restored after the next import finished.
    await acknowledge();
    assert.deepEqual(capture(), completed, 'old graph checkpoint must not touch the completed import/cursor/ledger');
    await assert.rejects(() => f.service.answerInstruction(f.project, run.id, 1, executionId, question.id, f.instructions.revision, false));
    assert.equal(f.effects.length, 0);
    assert.equal(f.analysisCalls, 0);
  } finally {
    db.close();
  }
});
