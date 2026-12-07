import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createInstructionService, type InstructionAction, type InstructionSnapshotRequest } from './services/instructions.js';
import { createMemoryRegistry } from './services/memory.js';
import {
  createSessionBroker,
  type Job,
  type SessionHandle,
  type SessionRef,
  type StopResult,
  type StrictPort,
} from './services/memorySession.js';

const contexts = new Set<{ close(): void }>();

function fixture(
  t: TestContext,
  options: {
    analyze?: Parameters<typeof createInstructionService>[0]['analyze'];
    analysisUnavailable?: boolean;
    externalPolicy?: Parameters<typeof createMemoryRegistry>[0]['externalPolicy'];
  } = {},
) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-memory-session-'));
  const memory = createMemoryRegistry({ dataDir, ...(options.externalPolicy ? { externalPolicy: options.externalPolicy } : {}) });
  const instructions = createInstructionService({
    dataDir,
    ...(!options.analysisUnavailable ? { analyze: options.analyze ?? (() => ({ status: 'checked' as const, conflicts: [] })) } : {}),
  });
  contexts.add(memory);
  contexts.add(instructions);
  t.after(() => {
    memory.close();
    instructions.close();
    contexts.delete(memory);
    contexts.delete(instructions);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, memory, instructions };
}

function addSnapshot(instructions: ReturnType<typeof createInstructionService>, attempt = 'attempt-1') {
  return instructions.createSnapshot(instructions.revision, {
    attempt,
    project: 'project-1',
    order: 'Synthetic owner request',
    plan: 'write then verify',
    stages: [{ id: 'write', enabled: [], disabled: [], extra: '', tools: ['file.write'], skills: [] }],
  } satisfies InstructionSnapshotRequest);
}

function testPort(
  options: {
    onAdmit?: (job: Job) => Promise<void> | void;
    onAssert?: (session: SessionRef, action?: InstructionAction) => void;
    stop?: (session: SessionRef) => Promise<StopResult> | StopResult;
  } = {},
): StrictPort {
  let generation = 0;
  return {
    async admit(job) {
      await options.onAdmit?.(structuredClone(job));
      generation++;
      return { attempt: job.attempt, generation: `gen-${generation}`, runtimeId: `runtime-${generation}` };
    },
    assertLive(session, action) {
      options.onAssert?.(structuredClone(session), action ? structuredClone(action) : undefined);
    },
    async stop(session) {
      return (await options.stop?.(structuredClone(session))) ?? { session: structuredClone(session), state: 'confirmed' };
    },
  };
}

function job(snapshot: string, attempt = 'attempt-1', overrides: Partial<Job> = {}): Job {
  return {
    attempt,
    project: 'project-1',
    reader: 'A',
    snapshot,
    stage: 'write',
    window: { ownSaved: true, connected: [], exact: [] },
    orderLabels: { origin: [], requires: [] },
    ...overrides,
  };
}

test('missing trusted P4 port fails before loading the saved job', async (t) => {
  const { instructions, memory } = fixture(t);
  const snapshot = addSnapshot(instructions);
  let loads = 0;
  const broker = createSessionBroker(memory, instructions, () => {
    loads++;
    return job(snapshot.id);
  });
  await assert.rejects(broker.open('attempt-1'), /STRICT_UNAVAILABLE/);
  assert.equal(loads, 0);
});

test('broker binds session to saved job and uses exact memory refs and instruction gate', async (t) => {
  const { instructions, memory } = fixture(t);
  const snapshot = addSnapshot(instructions);
  const seed = memory.openLease('B', 'seed');
  const allowed = memory.appendOwn(seed, 0, 'selected canary');
  memory.appendOwn(seed, 1, 'closed canary');
  memory.setGrant(memory.revision, 'A', 'B', { mode: 'saved' });
  const saved = job(snapshot.id, 'attempt-1', { window: { ownSaved: true, connected: [], exact: [allowed] } });
  let admitted: Job | undefined;
  let admittedRef: SessionRef | undefined;
  let assertCalls = 0;
  const port = testPort({
    onAdmit: (value) => {
      admitted = value;
    },
    onAssert: (value) => {
      admittedRef = value;
      assertCalls++;
    },
  });
  const broker = createSessionBroker(memory, instructions, () => structuredClone(saved), port);
  const session = await broker.open('attempt-1');
  assert.equal(Object.keys(session).length, 0);
  assert.equal(Object.isFrozen(session), true);
  assert.equal(admitted?.attempt, 'attempt-1');
  assert.deepEqual(
    broker.search(session, 'canary').items.map((item) => item.ref),
    [allowed],
  );
  assert.deepEqual(
    broker.selected(session).map((item) => item.ref),
    [allowed],
  );
  assert.equal(broker.search(session, 'closed canary').items.length, 0);
  const labels = broker.labels(session);
  assert.deepEqual(labels.requires, [allowed]);
  broker.readDerived(session, labels);
  assert.throws(() => broker.readDerived(session, { ...labels, requires: [] }), /not issued/);

  const action: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write',
    actionId: 'write-file',
    scope: 'report',
    effect: { filename: 'report.md' },
  };
  assert.deepEqual(broker.authorize(session, action), { state: 'ready' });
  assert.deepEqual(broker.authorize(session, action), { state: 'denied', reason: 'action-already-consumed' });
  const forged = structuredClone(admittedRef) as unknown as SessionHandle;
  const priorAssertCalls = assertCalls;
  assert.throws(() => broker.search(forged, ''), /invalid, revoked, or stale/);
  assert.equal(assertCalls, priorAssertCalls);
  const lesson = broker.finishLesson(session, 0, 'synthetic derived lesson');
  assert.equal(memory.select(memory.openLease('A', 'owner'), 'synthetic derived lesson').items[0]?.ref.id, lesson.id);
  const stops = await broker.invalidate('attempt-1');
  assert.deepEqual(
    stops.map((result) => result.state),
    ['confirmed'],
  );
  assert.throws(() => broker.search(session, 'selected'), /invalid, revoked, or stale/);
});

test('saved instruction snapshot mismatch is rejected before strict admission', async (t) => {
  const { instructions, memory } = fixture(t);
  const snapshot = addSnapshot(instructions, 'some-other-attempt');
  let admitted = false;
  const broker = createSessionBroker(
    memory,
    instructions,
    () => job(snapshot.id, 'attempt-1'),
    testPort({
      onAdmit: () => {
        admitted = true;
      },
    }),
  );
  await assert.rejects(broker.open('attempt-1'), /does not match/);
  assert.equal(admitted, false);
});

test('unavailable instruction analysis blocks authorization even with a test session port', async (t) => {
  const { instructions, memory } = fixture(t, { analysisUnavailable: true });
  const snapshot = addSnapshot(instructions);
  const broker = createSessionBroker(memory, instructions, () => job(snapshot.id), testPort());
  const session = await broker.open('attempt-1');
  const action: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write',
    actionId: 'write-file',
    scope: 'report',
    effect: { filename: 'report.md' },
  };
  assert.equal(broker.authorize(session, action).state, 'unavailable');
});

test('mismatched stop confirmation keeps the attempt unavailable for retry', async (t) => {
  const { instructions, memory } = fixture(t);
  const snapshot = addSnapshot(instructions);
  let stoppedRef: SessionRef | undefined;
  const port = testPort({
    stop: (session) => {
      stoppedRef = structuredClone(session);
      return { session: { ...session, runtimeId: 'other-runtime' }, state: 'confirmed' };
    },
  });
  const broker = createSessionBroker(memory, instructions, () => job(snapshot.id), port);
  const session = await broker.open('attempt-1');
  assert.deepEqual(await broker.invalidate('attempt-1'), [{ session: stoppedRef, state: 'unknown' }]);
  await assert.rejects(broker.open('attempt-1'), /already has a session/);
  assert.throws(() => broker.selected(session), /invalid, revoked, or stale/);
});

test('session handle identity is private to its broker and each new attempt gets a new handle', async (t) => {
  const { instructions, memory } = fixture(t);
  const firstSnapshot = addSnapshot(instructions, 'attempt-1');
  const secondSnapshot = addSnapshot(instructions, 'attempt-2');
  const port = testPort();
  const firstBroker = createSessionBroker(
    memory,
    instructions,
    (attempt) => job(attempt === 'attempt-1' ? firstSnapshot.id : secondSnapshot.id, attempt),
    port,
  );
  const firstHandle = await firstBroker.open('attempt-1');
  const forgedCopy = structuredClone(firstHandle) as SessionHandle;
  assert.throws(() => firstBroker.search(forgedCopy, 'anything'), /invalid, revoked, or stale/);

  await firstBroker.invalidate('attempt-1');
  const secondHandle = await firstBroker.open('attempt-2');
  assert.notEqual(secondHandle, firstHandle);
  assert.throws(() => firstBroker.search(firstHandle, 'anything'), /invalid, revoked, or stale/);

  const secondBroker = createSessionBroker(memory, instructions, () => job(firstSnapshot.id), testPort());
  assert.throws(() => secondBroker.search(secondHandle, 'anything'), /invalid, revoked, or stale/);
});

test('broker rejects caller action mutation in a live callback without consuming the original action', async (t) => {
  let analyzedAction: InstructionAction | undefined;
  const { instructions, memory } = fixture(t, {
    analyze: ({ action }) => {
      analyzedAction = structuredClone(action);
      return { status: 'checked', conflicts: [] };
    },
  });
  const snapshot = addSnapshot(instructions);
  const seed = memory.openLease('B', 'seed');
  const selected = memory.appendOwn(seed, 0, 'captured dependency marker');
  const originalAction: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write',
    actionId: 'write-file',
    scope: 'report',
    effect: { filename: 'original.md' },
  };
  let labelsToMutate: ReturnType<typeof memory.currentLabels> | undefined;
  let actionToMutate: InstructionAction | undefined;
  const port = testPort({
    onAssert: () => {
      if (labelsToMutate) {
        labelsToMutate.requires = [];
        labelsToMutate = undefined;
      }
      if (actionToMutate) {
        actionToMutate.effect = { filename: 'changed-by-callback.md' };
        actionToMutate = undefined;
      }
    },
  });
  memory.setGrant(memory.revision, 'A', 'B', { mode: 'saved' });
  const broker = createSessionBroker(
    memory,
    instructions,
    () => job(snapshot.id, 'attempt-1', { reader: 'A', window: { ownSaved: false, connected: ['B'], exact: [] } }),
    port,
  );
  const handle = await broker.open('attempt-1');
  broker.search(handle, 'captured dependency');
  const labels = broker.labels(handle);
  assert.deepEqual(labels.requires, [selected]);
  labelsToMutate = labels;
  broker.readDerived(handle, labels);
  assert.deepEqual(broker.labels(handle).requires, [selected]);

  actionToMutate = originalAction;
  const before = instructions.revision;
  assert.equal(broker.authorize(handle, originalAction).state, 'unavailable');
  assert.equal(instructions.revision, before);
  assert.deepEqual(originalAction.effect, { filename: 'changed-by-callback.md' });
  originalAction.effect = { filename: 'original.md' };
  assert.deepEqual(broker.authorize(handle, originalAction), { state: 'ready' });
  assert.equal(instructions.revision, before + 1);
  assert.deepEqual(analyzedAction?.effect, { filename: 'original.md' });
});

test('broker detects caller mutation by analyzer callbacks but ignores detached callback copy mutation', async (t) => {
  let callerAction: InstructionAction | undefined;
  let mutateCaller = true;
  let mutateCopy = true;
  const { instructions, memory } = fixture(t, {
    analyze: ({ action }) => {
      if (mutateCopy) {
        (action.effect as Record<string, unknown>).nested = { changed: true };
        mutateCopy = false;
      }
      if (mutateCaller && callerAction) {
        callerAction.scope = 'other-scope';
        callerAction.actionId = 'changed-tool';
        const effect = callerAction.effect as Record<string, unknown>;
        effect.argv = ['changed-argument'];
        effect.nested = { value: 'changed-nested-effect' };
        callerAction = undefined;
      }
      return { status: 'checked', conflicts: [] };
    },
  });
  const snapshot = addSnapshot(instructions);
  const original: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write',
    actionId: 'write-file',
    scope: 'report',
    effect: { filename: 'original.md', nested: { value: 'original' } },
  };
  let mutateDuringPort = false;
  const actionDuringPort: { current?: InstructionAction } = {};
  const port = testPort({
    onAssert: () => {
      if (mutateDuringPort && actionDuringPort.current) {
        actionDuringPort.current.actionId = 'changed-action';
        mutateDuringPort = false;
      }
    },
  });
  const broker = createSessionBroker(memory, instructions, () => job(snapshot.id), port);
  const handle = await broker.open('attempt-1');
  callerAction = original;
  const beforeAnalyzerMutation = instructions.revision;
  assert.equal(broker.authorize(handle, original).state, 'unavailable');
  assert.equal(instructions.revision, beforeAnalyzerMutation);
  original.scope = 'report';
  mutateCaller = false;
  const beforeCopyOnly = instructions.revision;
  assert.deepEqual(broker.authorize(handle, original), { state: 'ready' });
  assert.equal(instructions.revision, beforeCopyOnly + 1);

  const secondSnapshot = addSnapshot(instructions, 'attempt-2');
  const secondBroker = createSessionBroker(memory, instructions, () => job(secondSnapshot.id, 'attempt-2'), port);
  const secondHandle = await secondBroker.open('attempt-2');
  const secondAction = { ...original, attempt: 'attempt-2', snapshot: secondSnapshot.id, actionId: 'write-file' };
  actionDuringPort.current = secondAction;
  mutateDuringPort = true;
  const beforePortMutation = instructions.revision;
  assert.equal(secondBroker.authorize(secondHandle, secondAction).state, 'unavailable');
  assert.equal(instructions.revision, beforePortMutation);
  secondAction.actionId = 'write-file';
  assert.deepEqual(secondBroker.authorize(secondHandle, secondAction), { state: 'ready' });
});

test('broker rechecks caller fingerprint after memory label policy callbacks and leaves authorization unconsumed', async (t) => {
  let actionToMutate: InstructionAction | undefined;
  let armed = false;
  const { instructions, memory } = fixture(t, {
    externalPolicy: {
      revision: () => {
        if (armed && actionToMutate) {
          (actionToMutate.effect as Record<string, unknown>).argv = ['mutated-by-label-callback'];
          actionToMutate = undefined;
        }
        return 'stable-policy-revision';
      },
      allowed: () => true,
    },
  });
  const snapshot = addSnapshot(instructions);
  const broker = createSessionBroker(memory, instructions, () => job(snapshot.id), testPort());
  const handle = await broker.open('attempt-1');
  const action: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write',
    actionId: 'write-file',
    scope: 'report',
    effect: { filename: 'original.md', argv: ['original'] },
  };
  actionToMutate = action;
  armed = true;
  const before = instructions.revision;
  assert.equal(broker.authorize(handle, action).state, 'unavailable');
  assert.equal(instructions.revision, before);
  action.effect = { filename: 'original.md', argv: ['original'] };
  assert.deepEqual(broker.authorize(handle, action), { state: 'ready' });
  assert.equal(instructions.revision, before + 1);
});

test('revoking a parent while admission waits cancels the exact returned session before activation', async (t) => {
  const { instructions, memory } = fixture(t);
  const snapshot = addSnapshot(instructions);
  let releaseAdmission!: () => void;
  const waiting = new Promise<void>((resolve) => {
    releaseAdmission = resolve;
  });
  const stopped: SessionRef[] = [];
  const port = testPort({
    onAdmit: () => waiting,
    stop: (session) => {
      stopped.push(session);
      return { session, state: 'confirmed' };
    },
  });
  const broker = createSessionBroker(memory, instructions, () => job(snapshot.id), port);
  const opening = broker.open('attempt-1');
  const revoked = broker.invalidate('attempt-1');
  releaseAdmission();
  await assert.rejects(opening, /revoked while waiting/);
  assert.deepEqual(
    (await revoked).map((result) => result.state),
    [],
  );
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0]?.attempt, 'attempt-1');
});

test('revocation inside live validation prevents search from returning data, independent session remains usable', async (t) => {
  const { instructions, memory } = fixture(t);
  const firstSnapshot = addSnapshot(instructions, 'attempt-1');
  const secondSnapshot = addSnapshot(instructions, 'attempt-2');
  const seed = memory.openLease('B', 'seed');
  memory.appendOwn(seed, 0, 'revocation canary');
  memory.setGrant(memory.revision, 'A', 'B', { mode: 'saved' });
  const brokerHolder: { current?: ReturnType<typeof createSessionBroker> } = {};
  let revoke = false;
  let stopCompletion: Promise<StopResult[]> | undefined;
  const port = testPort({
    onAssert: (session) => {
      if (revoke && session.attempt === 'attempt-1') {
        revoke = false;
        stopCompletion = brokerHolder.current!.invalidate('attempt-1');
      }
    },
  });
  const broker = createSessionBroker(
    memory,
    instructions,
    (attempt) =>
      job(attempt === 'attempt-1' ? firstSnapshot.id : secondSnapshot.id, attempt, {
        window: { ownSaved: false, connected: ['B'], exact: [] },
      }),
    port,
  );
  brokerHolder.current = broker;
  const first = await broker.open('attempt-1');
  const second = await broker.open('attempt-2');
  revoke = true;
  assert.throws(() => broker.search(first, 'canary'), /revoked/);
  assert.equal((await stopCompletion)?.[0]?.state, 'confirmed');
  assert.equal(broker.search(second, 'canary').items.length, 1);
});

test('child delegation carries only selected refs and invalidation stops the whole branch', async (t) => {
  const { instructions, memory } = fixture(t);
  const parentSnapshot = addSnapshot(instructions, 'parent-attempt');
  const childSnapshot = addSnapshot(instructions, 'child-attempt');
  const seed = memory.openLease('B', 'seed');
  const exact = memory.appendOwn(seed, 0, 'one selected child marker');
  memory.appendOwn(seed, 1, 'unselected child marker');
  memory.setGrant(memory.revision, 'A', 'B', { mode: 'saved' });
  const stopped: SessionRef[] = [];
  const port = testPort({
    stop: (session) => {
      stopped.push(session);
      return { session, state: 'confirmed' };
    },
  });
  const broker = createSessionBroker(
    memory,
    instructions,
    (attempt) =>
      attempt === 'parent-attempt'
        ? job(parentSnapshot.id, attempt, { window: { ownSaved: false, connected: ['B'], exact: [] } })
        : job(childSnapshot.id, attempt, {
            reader: 'D',
            parentAttempt: 'parent-attempt',
            window: { ownSaved: false, connected: [], exact: [exact] },
          }),
    port,
  );
  const parent = await broker.open('parent-attempt');
  const child = await broker.delegate(parent, 'child-attempt');
  assert.deepEqual(
    broker.search(child, 'child marker').items.map((item) => item.ref),
    [exact],
  );
  assert.deepEqual(
    broker.selected(child).map((item) => item.ref),
    [exact],
  );
  assert.deepEqual(
    (await broker.invalidate('parent-attempt')).map((result) => result.state),
    ['confirmed', 'confirmed'],
  );
  assert.deepEqual(stopped.map((session) => session.attempt).sort(), ['child-attempt', 'parent-attempt']);
  assert.throws(() => broker.selected(child), /invalid, revoked, or stale/);
});
