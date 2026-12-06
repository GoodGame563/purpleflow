import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { JobSourceOperationIdentity, JobSourceQualificationResult, JobSourceRef } from './model/job-search-source-workspace.js';
import { JobSearchService, type JobSearchDependencies } from './services/job-search.js';
import { JobSearchStore } from './services/job-search-store.js';
import { JobSourceWorkspaceService } from './services/job-search-source-workspace.js';

function fixture(t: { after(fn: () => void): void }, explicitPort = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-qualification-action-'));
  let allowed = true,
    lookups = 0,
    qualifications = 0,
    catalogs = 0;
  let source: JobSourceRef;
  let hasProof = false;
  const hooks: { qualify?: () => Promise<void>; failGetter?: boolean } = {};
  const identity = (): JobSourceOperationIdentity => ({
    projectId: 'p',
    source,
    connectionId: 'control',
    revision: 'r1',
    epoch: 1,
    packageDigest: 'a'.repeat(64),
    configHash: 'b'.repeat(64),
    policyEpoch: 1,
    trustEpoch: 1,
    destination: 'https://control.jobs.harness.invalid/',
    host: 'control.jobs.harness.invalid',
    account: {
      providerId: 'fixture',
      accountId: 'control-account',
      verification: { kind: 'verified', basis: 'synthetic-fixture', evidenceRefs: ['fixture-account'] },
    },
    operation: 'apply',
    operationId: 'apply',
    capability: 'site.apply',
    access: 'write',
    logicalSourceId: 'fixture',
    streamId: 'default',
    normalizerVersion: '1',
  });
  const proof = (): JobSourceQualificationResult => ({
    state: 'qualified',
    receipt: {
      id: 'apply-control-proof',
      identity: identity(),
      contour: 'control',
      evidenceRefs: ['synthetic-proof'],
      checkedAt: '2026-12-06T00:00:00.000Z',
    },
  });
  const assertProject = (id: string) => {
    if (!allowed || id !== 'p') throw Error('SYNTHETIC_SECRET_ACCESS');
  };
  const ports: NonNullable<JobSearchDependencies['sources']> = {
    listSourceOptions: async () => {
      catalogs++;
      return {
        state: 'ready',
        options: [
          {
            optionId: 'apply-option',
            operation: 'apply',
            identity: identity(),
            state: 'available',
            reason: 'Локальная фикстура',
            manualStep: null,
          },
        ],
      };
    },
    getQualifiedJobOperation: async () => {
      lookups++;
      if (hooks.failGetter) throw Error('SYNTHETIC_SECRET C:/private/lookup');
      return hasProof ? proof() : { state: 'unavailable', reason: 'Нужна отдельная явная проверка', manualStep: null };
    },
    ...(explicitPort
      ? {
          qualifyJobOperation: async (
            ...args: Parameters<NonNullable<NonNullable<JobSearchDependencies['sources']>['qualifyJobOperation']>>
          ) => {
            qualifications++;
            assert.deepEqual(args, ['p', source, 'control', 'apply', 'apply-option']);
            await hooks.qualify?.();
            hasProof = true;
            return proof();
          },
        }
      : {}),
  };
  const service = new JobSearchService(dir, { assertProject, sources: ports });
  const store = new JobSearchStore(dir);
  t.after(() => {
    service.close();
    store.close();
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const setup = async () => {
    const saved = await service.applyJobSearchCommand('p', {
      kind: 'saveSource',
      expectedRevision: 0,
      input: { address: 'https://control.jobs.harness.invalid/', desiredOperations: ['apply'], existingConnectionId: null },
    });
    assert.ok(saved.ok && saved.reference);
    source = saved.reference;
    assert.ok(
      (
        await service.applyJobSearchCommand('p', {
          kind: 'selectSourceConnection',
          source,
          optionId: 'apply-option',
          expectedRevision: saved.revision,
        })
      ).ok,
    );
  };
  const qualify = (expectedRevision = store.read('p').revision) =>
    service.applyJobSearchCommand('p', { kind: 'qualifySource', expectedRevision, source, optionId: 'apply-option', operation: 'apply' });
  return {
    service,
    store,
    ports,
    assertProject,
    setup,
    qualify,
    hooks,
    source: () => source,
    counts: () => ({ lookups, qualifications, catalogs }),
    allowProof: () => {
      hasProof = true;
    },
    revoke: () => {
      allowed = false;
    },
  };
}

test('view, catalog selection and exact/list discovery never issue explicit qualification', async (t) => {
  const f = fixture(t);
  await f.setup();
  const before = f.store.read('p');
  await f.service.getJobSearchWorkspace('p');
  await f.service.getJobSearchWorkspace('p');
  await f.service.listCurrentJobSources('p');
  await f.service.getJobSourceRecord('p', f.source());
  assert.equal(f.counts().qualifications, 0);
  assert.ok(f.counts().lookups >= 2);
  assert.deepEqual(f.store.read('p'), before);
  f.allowProof();
  const unused = async (): Promise<never> => {
    throw Error('Unrelated port invoked');
  };
  const readonly = new JobSourceWorkspaceService({
    assertProject: f.assertProject,
    listSourceOptions: f.ports.listSourceOptions!,
    getQualifiedJobOperation: f.ports.getQualifiedJobOperation!,
    qualifyJobOperation: f.ports.qualifyJobOperation,
    getSourceProposal: unused,
    prepareSourcePackage: unused,
    lookupSourcePackageTask: unused,
  });
  const link = await readonly.qualifyOption('p', before.data.sourceWorkspace, f.source(), 'apply-option', 'apply');
  assert.equal(link.receipt.contour, 'control');
  assert.equal(f.counts().qualifications, 0);
});

test('only explicit qualifySource uses the optional port once, then persists its exact control receipt', async (t) => {
  const f = fixture(t);
  await f.setup();
  const previous = f.store.read('p');
  const before = f.counts();
  const result = await f.qualify();
  assert.ok(result.ok);
  assert.equal(f.counts().qualifications, 1);
  assert.equal(f.counts().lookups, before.lookups);
  assert.equal(result.revision, previous.revision + 1);
  const current = f.store.read('p');
  assert.equal(current.data.sourceWorkspace.sources.length, 1);
  const links = current.data.sourceWorkspace.links.filter((link) => link.kind === 'qualification');
  assert.equal(links.length, 1);
  assert.equal(links[0].receipt.id, 'apply-control-proof');
  assert.equal(links[0].receipt.contour, 'control');
  const view = await f.service.getJobSearchWorkspace('p');
  assert.equal(view.sourceWorkspaceView.sources[0].operations[0].state, 'qualified');
  assert.equal(f.counts().qualifications, 1);
});

test('missing effect dependency retains the original read-only getter fallback', async (t) => {
  const f = fixture(t, false);
  await f.setup();
  f.allowProof();
  const before = f.counts();
  const result = await f.qualify();
  assert.ok(result.ok);
  assert.equal(f.counts().qualifications, 0);
  assert.equal(f.counts().lookups, before.lookups + 1);
  assert.equal(f.store.read('p').data.sourceWorkspace.links.filter((link) => link.kind === 'qualification').length, 1);
});

test('stale entry and concurrent source edit cannot publish an explicit receipt or retry the port', async (t) => {
  const f = fixture(t);
  await f.setup();
  let result = await f.qualify(0);
  assert.ok(!result.ok);
  assert.equal(result.code, 'conflict');
  assert.equal(f.counts().qualifications, 0);
  f.hooks.qualify = async () => {
    const changed = await f.service.applyJobSearchCommand('p', {
      kind: 'saveSource',
      expectedRevision: f.store.read('p').revision,
      input: { id: f.source().id, address: 'https://changed.example/', desiredOperations: ['apply'], existingConnectionId: null },
    });
    assert.ok(changed.ok);
  };
  result = await f.qualify();
  assert.ok(!result.ok);
  assert.equal(result.code, 'conflict');
  assert.equal(f.counts().qualifications, 1);
  assert.equal(f.store.read('p').data.sourceWorkspace.links.filter((link) => link.kind === 'qualification').length, 0);
});

test('revoked project access prevents explicit receipt persistence and owner data disclosure', async (t) => {
  const f = fixture(t);
  await f.setup();
  const before = f.store.read('p');
  f.hooks.qualify = async () => {
    f.revoke();
  };
  const result = await f.qualify();
  assert.ok(!result.ok);
  assert.equal(result.code, 'forbidden');
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_SECRET/);
  assert.equal(f.counts().qualifications, 1);
  assert.deepEqual(f.store.read('p'), before);
});

test('raw explicit and fallback getter errors are safe unavailable without a saved receipt', async (t) => {
  for (const explicit of [true, false]) {
    const f = fixture(t, explicit);
    await f.setup();
    if (explicit)
      f.hooks.qualify = async () => {
        throw Error('SYNTHETIC_SECRET C:/private/qualify');
      };
    else f.hooks.failGetter = true;
    const result = await f.qualify();
    assert.ok(!result.ok);
    assert.equal(result.code, 'unavailable');
    assert.doesNotMatch(result.message, /SYNTHETIC_SECRET|private|qualify|lookup/);
    assert.equal(f.store.read('p').data.sourceWorkspace.links.filter((link) => link.kind === 'qualification').length, 0);
  }
});
