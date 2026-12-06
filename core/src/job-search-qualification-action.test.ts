import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { JobCommandResult, JobWorkspaceData } from './model/job-search.js';
import type { JobSourceOperationIdentity, JobSourceQualificationResult, JobSourceRef } from './model/job-search-source-workspace.js';
import { JobSearchService, type JobSearchDependencies } from './services/job-search.js';
import { JobSearchStore } from './services/job-search-store.js';
import { JobSourceWorkspaceService } from './services/job-search-source-workspace.js';

function fixture(t: { after(fn: () => void): void }, explicitPort = true, withAuthority = explicitPort) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-qualification-action-'));
  let allowed = true,
    lookups = 0,
    qualifications = 0,
    catalogs = 0,
    captures = 0,
    membership = 1;
  let source: JobSourceRef;
  let hasProof = false;
  const hooks: {
    qualify?: () => Promise<void>;
    failGetter?: boolean;
    catalog?: () => Promise<void>;
    access?: () => void;
    asyncAccess?: boolean;
    capture?: NonNullable<NonNullable<JobSearchDependencies['sources']>['captureQualificationAuthority']>;
  } = {};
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
    hooks.access?.();
    if (!allowed || id !== 'p') throw Error('SYNTHETIC_SECRET_ACCESS');
    if (hooks.asyncAccess) return Promise.resolve();
  };
  const ports: NonNullable<JobSearchDependencies['sources']> = {
    listSourceOptions: async () => {
      catalogs++;
      await hooks.catalog?.();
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
    ...(withAuthority
      ? {
          captureQualificationAuthority: (projectId: string) => {
            captures++;
            if (hooks.capture) return hooks.capture(projectId);
            const current = membership;
            return {
              assertCurrent: () => {
                if (!allowed || projectId !== 'p' || membership !== current) throw Error('SYNTHETIC_SECRET_LEASE');
              },
            };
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
    counts: () => ({ lookups, qualifications, catalogs, captures }),
    allowProof: () => {
      hasProof = true;
    },
    revoke: () => {
      allowed = false;
    },
    changeScope: () => {
      membership++;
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
  assert.equal(f.counts().captures, 0);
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
  assert.equal(f.counts().captures, 1);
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

test('a source edit during awaited catalog prevents the old version entering the explicit port', async (t) => {
  const f = fixture(t);
  await f.setup();
  const before = f.store.read('p');
  f.hooks.catalog = async () => {
    f.hooks.catalog = undefined;
    const changed = await f.service.applyJobSearchCommand('p', {
      kind: 'saveSource',
      expectedRevision: before.revision,
      input: { id: f.source().id, address: 'https://next.example/', desiredOperations: ['apply'], existingConnectionId: null },
    });
    assert.ok(changed.ok);
  };
  const result = await f.qualify(before.revision);
  assert.ok(!result.ok);
  assert.equal(result.code, 'conflict');
  assert.equal(f.counts().qualifications, 0);
  assert.equal(f.counts().captures, 1);
  assert.equal(f.store.read('p').revision, before.revision + 1);
  assert.equal(
    f.store.read('p').data.sourceWorkspace.links.some((link) => link.kind === 'qualification'),
    false,
  );
});

for (const effect of [true, false]) {
  test(`queued revoke after the last awaited ACL cannot append ${effect ? 'explicit' : 'getter fallback'} proof`, async (t) => {
    const f = fixture(t, effect);
    await f.setup();
    if (!effect) f.allowProof();
    const before = f.store.read('p');
    let returned = false,
      crossedCatalog = false,
      checks = 0;
    f.hooks.qualify = async () => {
      returned = true;
    };
    f.hooks.catalog = async () => {
      if (returned || f.counts().lookups > 0) {
        crossedCatalog = true;
        f.hooks.catalog = undefined;
      }
    };
    f.hooks.access = () => {
      if (crossedCatalog && ++checks === 2) {
        f.hooks.access = undefined;
        queueMicrotask(f.revoke);
      }
    };
    const result = await f.qualify();
    assert.ok(!result.ok);
    assert.equal(result.code, 'forbidden');
    assert.equal(result.revision, 0);
    assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_SECRET/);
    assert.deepEqual(f.store.read('p'), before);
    assert.equal(f.counts().qualifications, effect ? 1 : 0);
  });
}

test('membership lease changes during catalog stop dispatch without a SQLite change', async (t) => {
  const f = fixture(t);
  await f.setup();
  const before = f.store.read('p');
  f.hooks.catalog = async () => {
    f.hooks.catalog = undefined;
    f.changeScope();
  };
  const result = await f.qualify();
  assert.ok(!result.ok);
  assert.equal(result.code, 'forbidden');
  assert.equal(f.counts().qualifications, 0);
  assert.deepEqual(f.store.read('p'), before);
});

test('missing effect capability or non-synchronous/false authority cannot issue a probe', async (t) => {
  const missing = fixture(t, true, false);
  await missing.setup();
  let result = await missing.qualify();
  assert.ok(!result.ok);
  assert.equal(result.code, 'unavailable');
  assert.equal(missing.counts().qualifications, 0);
  await missing.service.getJobSearchWorkspace('p');
  assert.equal(missing.counts().qualifications, 0);
  const denied = fixture(t);
  await denied.setup();
  denied.hooks.capture = () => ({ assertCurrent: () => false });
  result = await denied.qualify();
  assert.ok(!result.ok);
  assert.equal(result.code, 'forbidden');
  assert.equal(denied.counts().qualifications, 0);
  denied.hooks.capture = (() => Promise.resolve({ assertCurrent: () => {} })) as unknown as NonNullable<typeof denied.hooks.capture>;
  result = await denied.qualify();
  assert.ok(!result.ok);
  assert.equal(result.code, 'unavailable');
  assert.equal(denied.counts().qualifications, 0);
  const fallback = fixture(t, false);
  await fallback.setup();
  fallback.allowProof();
  fallback.hooks.asyncAccess = true;
  const before = fallback.store.read('p');
  result = await fallback.qualify();
  assert.ok(!result.ok);
  assert.equal(result.code, 'forbidden');
  assert.deepEqual(fallback.store.read('p'), before);
  const view = await fallback.service.getJobSearchWorkspace('p');
  assert.equal(view.sourceWorkspaceView.sources[0].operations[0].state, 'qualified');
  assert.equal(fallback.counts().qualifications, 0);
});

test('a revoke after the authorized SQLite commit still blocks public command result publication', async (t) => {
  const f = fixture(t);
  await f.setup();
  const before = f.store.read('p');
  const original = JobSearchStore.prototype.update;
  JobSearchStore.prototype.update = function <T>(projectId: string, revision: number, mutate: (data: JobWorkspaceData) => T) {
    const result = original.call(this, projectId, revision, mutate) as { revision: number; result: T };
    if (projectId === 'p' && result.revision === before.revision + 1) queueMicrotask(f.revoke);
    return result;
  };
  let result: JobCommandResult;
  try {
    result = await f.qualify();
  } finally {
    JobSearchStore.prototype.update = original;
  }
  assert.ok(!result.ok);
  assert.equal(result.code, 'forbidden');
  assert.equal(result.revision, 0);
  assert.equal(f.counts().qualifications, 1);
  // This commit preceded the revoke. It remains immutable history, but is not disclosed after loss of access.
  assert.equal(f.store.read('p').revision, before.revision + 1);
  assert.equal(
    f.store.read('p').data.sourceWorkspace.links.some((link) => link.kind === 'qualification'),
    true,
  );
});
