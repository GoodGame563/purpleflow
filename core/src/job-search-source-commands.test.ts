import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { JobCommandInput, JobVersionRef } from './model/job-search.js';
import type {
  JobSourceOperationIdentity,
  JobSourceRef,
  JobSourceTaskRef,
  JobSourceWorkspaceDependencies,
} from './model/job-search-source-workspace.js';
import { JobSearchService } from './services/job-search.js';
import { JobSourceWorkspaceError } from './services/job-search-source-workspace.js';

const input = { address: 'https://synthetic.example', desiredOperations: ['search', 'apply'] as const, existingConnectionId: null };
function fixture(
  t: { after(fn: () => void): void },
  overrides: Partial<Omit<JobSourceWorkspaceDependencies, 'assertProject' | 'getSourceProposal'>> = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-source-command-'));
  let allowed = true,
    epoch = 1,
    creates = 0,
    lookups = 0;
  const identity = (projectId: string, source: JobSourceRef): JobSourceOperationIdentity => ({
    projectId,
    source: { id: source.id, version: source.version },
    connectionId: 'connection',
    revision: 'r1',
    epoch,
    packageDigest: 'a'.repeat(64),
    configHash: 'b'.repeat(64),
    policyEpoch: 1,
    trustEpoch: 1,
    destination: 'https://synthetic.example/',
    host: 'synthetic.example',
    account: {
      providerId: 'fixture',
      accountId: 'public',
      verification: { kind: 'anonymous', basis: 'local-control', evidenceRefs: ['fixture-control'] },
    },
    operation: 'search',
    operationId: 'search',
    capability: 'site.read',
    access: 'read',
    logicalSourceId: 'fixture-search',
    streamId: 'fixture-default',
    normalizerVersion: 'fixture-v1',
  });
  const tasks = new Map<string, JobSourceTaskRef>();
  const sources: Omit<JobSourceWorkspaceDependencies, 'assertProject' | 'getSourceProposal'> = {
    listSourceOptions: async (project, source) => ({
      state: 'ready',
      options: [
        {
          optionId: 'search-option',
          operation: 'search',
          identity: identity(project, source),
          state: 'available',
          reason: 'Local registered read fixture',
          manualStep: null,
        },
      ],
    }),
    getQualifiedJobOperation: async (project, source) => {
      return {
        state: 'qualified',
        receipt: {
          id: 'control-receipt',
          identity: identity(project, source),
          contour: 'control',
          evidenceRefs: ['fixture-control'],
          checkedAt: '2026-12-06T00:00:00.000Z',
        },
      };
    },
    prepareSourcePackage: async (_project, request) => {
      creates++;
      const task: JobSourceTaskRef = { kind: 'chat', id: request.requestKey, state: 'running', resultSha: null };
      tasks.set(request.requestKey, task);
      return { state: 'linked', task };
    },
    lookupSourcePackageTask: async (_project, _source, requestKey) => {
      lookups++;
      const task = tasks.get(requestKey);
      return task ? { state: 'linked', task } : { state: 'missing', reason: 'No existing task' };
    },
    ...overrides,
  };
  const opened: JobSearchService[] = [];
  const open = () => {
    const s = new JobSearchService(dir, {
      assertProject: (id) => {
        if (!allowed || !['p', 'q'].includes(id)) throw new Error('denied');
      },
      sources,
    });
    opened.push(s);
    return s;
  };
  let service = open();
  t.after(() => {
    for (const s of opened) {
      try {
        s.close();
      } catch {
        /* Closed for restart. */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const apply = async (command: JobCommandInput, project = 'p') =>
    service.applyJobSearchCommand(project, { ...command, expectedRevision: (await service.getJobSearchWorkspace(project)).revision });
  const save = async (): Promise<JobVersionRef> => {
    const result = await apply({ kind: 'saveSource', input });
    assert.ok(result.ok && result.reference, JSON.stringify(result));
    return result.reference;
  };
  return {
    dir,
    identity,
    apply,
    save,
    get: (project = 'p') => service.getJobSearchWorkspace(project),
    raw: () => service,
    restart: () => {
      service.close();
      service = open();
    },
    changeEpoch: () => {
      epoch++;
    },
    revoke: () => {
      allowed = false;
    },
    restore: () => {
      allowed = true;
    },
    creates: () => creates,
    lookups: () => lookups,
  };
}

test('source input and references use workspace CAS; unchanged save preserves source version, links do not bump it', async (t) => {
  const f = fixture(t);
  const source = await f.save();
  const before = await f.get();
  const same = await f.apply({ kind: 'saveSource', input: { ...input, id: source.id } });
  assert.ok(same.ok);
  assert.deepEqual(same.reference, source);
  assert.equal((await f.get()).revision, before.revision);
  const selected = await f.apply({ kind: 'selectSourceConnection', source, optionId: 'search-option' });
  assert.ok(selected.ok, JSON.stringify(selected));
  assert.equal((await f.get()).sourceWorkspace.sources.length, 1);
  const stale = await f
    .raw()
    .applyJobSearchCommand('p', { kind: 'saveSource', input: { ...input, id: source.id }, expectedRevision: before.revision });
  assert.ok(!stale.ok && stale.code === 'conflict');
  const cross = await f.apply({ kind: 'selectSourceConnection', source, optionId: 'search-option' }, 'q');
  assert.ok(!cross.ok);
  f.restart();
  assert.deepEqual((await f.get()).sourceWorkspace.sources[0], before.sourceWorkspace.sources[0]);
});

test('absent package host is explicitly unavailable and does not reserve a phantom preparation', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-source-no-host-'));
  const service = new JobSearchService(dir, { assertProject: () => {} });
  t.after(() => {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const source = await service.applyJobSearchCommand('p', { kind: 'saveSource', expectedRevision: 0, input });
  assert.ok(source.ok && source.reference);
  const result = await service.applyJobSearchCommand('p', {
    kind: 'prepareSourcePackage',
    expectedRevision: source.revision,
    source: source.reference,
    reason: 'New source',
  });
  assert.ok(!result.ok && result.code === 'unavailable');
  const view = await service.getJobSearchWorkspace('p');
  assert.equal(view.sourceWorkspace.links.length, 0);
  assert.match(result.message, /не создан/);
});

test('proposal links resolve only matching saved model inputs and remain advisory after restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-source-proposal-'));
  let service = new JobSearchService(dir, {
    assertProject: () => {},
    model: {
      authorize: async () => {},
      run: async () => ({
        output: { summary: 'Fixture proposal', score: null, sections: [], proposedConstraints: [], unsupportedClaims: [] },
        measurement: { modelCalls: null, inputTokens: null, outputTokens: null, costUsd: null },
      }),
    },
  });
  t.after(() => {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const source = await service.applyJobSearchCommand('p', { kind: 'saveSource', expectedRevision: 0, input });
  assert.ok(source.ok && source.reference);
  const proposal = await service.applyJobSearchCommand('p', {
    kind: 'proposeSource',
    expectedRevision: source.revision,
    url: input.address,
    operations: [...input.desiredOperations],
  });
  assert.ok(proposal.ok && proposal.analysis);
  const linked = await service.applyJobSearchCommand('p', {
    kind: 'linkSourceProposal',
    expectedRevision: proposal.revision,
    source: source.reference,
    analysisKey: proposal.analysis.key,
  });
  assert.ok(linked.ok, JSON.stringify(linked));
  const before = await service.getJobSearchWorkspace('p');
  assert.equal(before.sourceWorkspace.sources.length, 1);
  const bad = await service.applyJobSearchCommand('p', {
    kind: 'linkSourceProposal',
    expectedRevision: before.revision,
    source: source.reference,
    analysisKey: 'd'.repeat(64),
  });
  assert.ok(!bad.ok);
  service.close();
  service = new JobSearchService(dir, { assertProject: () => {} });
  const after = await service.getJobSearchWorkspace('p');
  assert.equal(after.sourceWorkspaceView.sources[0].proposalKey, proposal.analysis.key);
  assert.ok(after.sourceWorkspaceView.sources[0].operations.every((op) => op.state !== 'qualified'));
});

test('read qualification is operation-bound and stale epochs never grant application rights', async (t) => {
  const f = fixture(t);
  const source = await f.save();
  await f.apply({ kind: 'selectSourceConnection', source, optionId: 'search-option' });
  const result = await f.apply({ kind: 'qualifySource', source, optionId: 'search-option', operation: 'search' });
  assert.ok(result.ok, JSON.stringify(result));
  const first = (await f.get()).sourceWorkspaceView.sources[0];
  assert.equal(first.operations.find((item) => item.operation === 'search')?.state, 'qualified');
  assert.notEqual(first.operations.find((item) => item.operation === 'apply')?.state, 'qualified');
  f.changeEpoch();
  assert.notEqual(
    (await f.get()).sourceWorkspaceView.sources[0].operations.find((item) => item.operation === 'search')?.state,
    'qualified',
  );
});

test('package reservation survives restart and repeated request uses lookup without another task creation', async (t) => {
  const f = fixture(t);
  const source = await f.save();
  const first = await f.apply({ kind: 'prepareSourcePackage', source, reason: 'New source package' });
  assert.ok(first.ok, JSON.stringify(first));
  const tasks = (await f.get()).sourceWorkspace.links.filter((item) => item.kind === 'task');
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].state, 'requested');
  assert.equal(tasks[1].state, 'linked');
  assert.equal(tasks[0].requestKey, tasks[1].requestKey);
  f.restart();
  await f.apply({ kind: 'prepareSourcePackage', source, reason: 'Repeated button press' });
  assert.equal(f.creates(), 1);
  assert.ok(f.lookups() >= 1);
});

test('pending task completion retains its reserved older source version during a concurrent owner edit', async (t) => {
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(t, {
    prepareSourcePackage: async (_project, request) => {
      entered();
      await blocked;
      return { state: 'linked', task: { kind: 'chat', id: request.requestKey, state: 'running', resultSha: null } };
    },
  });
  const source = await f.save();
  const pending = f.apply({ kind: 'prepareSourcePackage', source, reason: 'New source' });
  await started;
  const changed = await f.apply({ kind: 'saveSource', input: { ...input, id: source.id, address: 'https://changed.example' } });
  assert.ok(changed.ok);
  release();
  assert.ok((await pending).ok);
  const data = (await f.get()).sourceWorkspace;
  assert.equal(data.sources.length, 2);
  assert.equal(data.links.filter((item) => item.kind === 'task').at(-1)?.source.version, 1);
});

test('lost task result remains unknown and a project revocation does not attach or expose host completion', async (t) => {
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(t, {
    prepareSourcePackage: async (_project, request) => {
      entered();
      await blocked;
      return { state: 'linked', task: { kind: 'chat', id: request.requestKey, state: 'ready', resultSha: 'c'.repeat(40) } };
    },
  });
  const source = await f.save();
  const pending = f.apply({ kind: 'prepareSourcePackage', source, reason: 'New source' });
  await started;
  f.revoke();
  release();
  const denied = await pending;
  assert.ok(!denied.ok && denied.code === 'forbidden');
  f.restore();
  const links = (await f.get()).sourceWorkspace.links.filter((item) => item.kind === 'task');
  assert.equal(links.length, 1);
  assert.equal(links[0].state, 'requested');
  assert.equal(links[0].task, null);
});

test('a late initial task response cannot downgrade a completed same-key reconciliation', async (t) => {
  let created = false;
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(t, {
    prepareSourcePackage: async (_project, request) => {
      created = true;
      entered();
      await blocked;
      return { state: 'linked', task: { kind: 'chat', id: request.requestKey, state: 'running', resultSha: null } };
    },
    lookupSourcePackageTask: async (_project, _source, requestKey) =>
      created
        ? {
            state: 'linked',
            task: { kind: 'chat', id: requestKey, state: 'ready', resultSha: 'c'.repeat(40) },
          }
        : { state: 'missing', reason: 'No existing task' },
  });
  const source = await f.save();
  const pending = f.apply({ kind: 'prepareSourcePackage', source, reason: 'New source' });
  await started;
  assert.ok((await f.apply({ kind: 'prepareSourcePackage', source, reason: 'Reconcile' })).ok);
  release();
  assert.ok((await pending).ok);
  const last = (await f.get()).sourceWorkspace.links.filter((item) => item.kind === 'task').at(-1)!;
  assert.equal(last.task?.state, 'ready');
});

test('a concurrent unknown observation closes a stale requested reservation before the first host start', async (t) => {
  let release!: () => void,
    entered!: () => void,
    reads = 0;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(t, {
    lookupSourcePackageTask: async () => {
      reads++;
      if (reads === 1) {
        entered();
        await blocked;
        return { state: 'missing', reason: 'No task' };
      }
      return { state: 'unknown', reason: 'Status uncertain' };
    },
  });
  const source = await f.save();
  const pending = f.apply({ kind: 'prepareSourcePackage', source, reason: 'New source' });
  await started;
  assert.ok((await f.apply({ kind: 'prepareSourcePackage', source, reason: 'Reconcile' })).ok);
  release();
  assert.ok((await pending).ok);
  assert.equal(f.creates(), 0);
  assert.equal((await f.get()).sourceWorkspace.links.filter((item) => item.kind === 'task').at(-1)?.state, 'unknown');
});

test('a late lost preparation reply preserves the confirmed task identity and result after host disconnect', async (t) => {
  let release!: () => void,
    entered!: () => void,
    reads = 0,
    creates = 0,
    offline = false;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(t, {
    prepareSourcePackage: async () => {
      creates++;
      entered();
      await blocked;
      throw new Error('lost host reply');
    },
    lookupSourcePackageTask: async () =>
      offline
        ? { state: 'unavailable', reason: 'Host offline' }
        : ++reads === 1
          ? { state: 'missing', reason: 'No task' }
          : { state: 'linked', task: { kind: 'chat', id: 'confirmed-task', state: 'ready', resultSha: 'c'.repeat(40) } },
  });
  const source = await f.save();
  const pending = f.apply({ kind: 'prepareSourcePackage', source, reason: 'New source' });
  await started;
  assert.ok((await f.apply({ kind: 'prepareSourcePackage', source, reason: 'Reconcile' })).ok);
  release();
  assert.ok((await pending).ok);
  const latest = (await f.get()).sourceWorkspace.links.filter((item) => item.kind === 'task').at(-1)!;
  assert.equal(latest.task?.id, 'confirmed-task');
  assert.equal(latest.task?.state, 'ready');
  assert.equal(latest.task?.resultSha, 'c'.repeat(40));
  assert.equal(creates, 1);
  offline = true;
  const unavailable = await f.get();
  assert.equal(unavailable.sourceWorkspaceView.sources[0].taskRef?.id, 'confirmed-task');
  assert.equal(unavailable.sourceWorkspaceView.sources[0].taskRef?.resultSha, 'c'.repeat(40));
});

test('GET rejects source qualification built on links replaced while its trusted receipt was pending', async (t) => {
  let release!: () => void,
    entered!: () => void,
    first = true,
    mode: 'control' | 'live' = 'live';
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(t, {
    getQualifiedJobOperation: async (project, source) => {
      if (first) {
        first = false;
        entered();
        await blocked;
        return {
          state: 'qualified',
          receipt: {
            id: 'fixed-receipt',
            identity: bound(project, source),
            contour: 'live',
            evidenceRefs: ['fixture-live'],
            checkedAt: '2026-12-06T00:00:00.000Z',
          },
        };
      }
      return {
        state: 'qualified',
        receipt: {
          id: 'fixed-receipt',
          identity: bound(project, source),
          contour: mode,
          evidenceRefs: [`fixture-${mode}`],
          checkedAt: '2026-12-06T00:00:00.000Z',
        },
      };
    },
  });
  const bound = f.identity;
  const source = await f.save();
  assert.ok((await f.apply({ kind: 'selectSourceConnection', source, optionId: 'search-option' })).ok);
  const pending = f.get();
  await started;
  mode = 'control';
  const accepted = await f.apply({ kind: 'qualifySource', source, optionId: 'search-option', operation: 'search' });
  assert.ok(accepted.ok, JSON.stringify(accepted));
  const stale = assert.rejects(pending, (error: unknown) => error instanceof JobSourceWorkspaceError && error.code === 'stale');
  release();
  await stale;
  const current = await f.get();
  const operation = current.sourceWorkspaceView.sources[0].operations.find((item) => item.operation === 'search')!;
  assert.equal(operation.state, 'qualified');
  assert.equal(operation.receipt?.contour, 'control');
  assert.deepEqual(operation.receipt?.evidenceRefs, ['fixture-control']);
  mode = 'live';
  const changed = await f.get();
  assert.equal(changed.sourceWorkspaceView.sources[0].operations.find((item) => item.operation === 'search')?.state, 'unavailable');
});

test('a concurrent unrelated profile write preserves a consistent GET snapshot and valid source control', async (t) => {
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(t, {
    getQualifiedJobOperation: async (project, source) => {
      entered();
      await blocked;
      return {
        state: 'qualified',
        receipt: {
          id: 'valid-control',
          identity: bound(project, source),
          contour: 'control',
          evidenceRefs: ['fixture-control'],
          checkedAt: '2026-12-06T00:00:00.000Z',
        },
      };
    },
  });
  const bound = f.identity;
  const source = await f.save();
  const selected = await f.apply({ kind: 'selectSourceConnection', source, optionId: 'search-option' });
  assert.ok(selected.ok);
  const pending = f.get();
  await started;
  const saved = await f.raw().applyJobSearchCommand('p', {
    kind: 'saveProfile',
    expectedRevision: selected.revision,
    input: { name: 'Concurrent profile', directions: [], constraints: [], preferences: [], notes: 'Owner notes' },
  });
  assert.ok(saved.ok);
  release();
  const original = await pending;
  assert.equal(original.revision, selected.revision);
  assert.equal(original.profiles.length, 0);
  assert.equal(original.sourceWorkspaceView.sources[0].operations.find((item) => item.operation === 'search')?.state, 'qualified');
  const current = await f.get();
  assert.equal(current.revision, saved.revision);
  assert.equal(current.profiles[0].name, 'Concurrent profile');
});
