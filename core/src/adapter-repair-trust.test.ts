import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AdapterContext } from './model/adapters.js';
import { AdapterConnectionStore } from './adapters/connections.js';
import { AdapterPolicyStore } from './adapters/policy.js';
import {
  FileRepairTrust,
  RepairTrustError,
  type RepairMandate,
  type RepairRef,
  type RepairTrustPorts,
  type RepairVerifier,
} from './adapters/repair-trust.js';
import { canonical } from './adapters/schema.js';

const connectionId = '4f44fbc2-f6c4-48b5-a605-bda2a89a4403';
const owner: AdapterContext = { project: 'project-a', source: 'owner', principalId: 'owner' };
const pin = (revision: string) => ({
  revision,
  digest: `digest-${revision}`,
  manifestHash: `manifest-${revision}`,
  runtimeHash: 'fixed-runtime',
  gitSha: `git-${revision}`,
});
function fixture(t: test.TestContext, verifier?: RepairVerifier, liveGenerationEpoch = false, compositeEpoch = false) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-repair-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const connections = new AdapterConnectionStore(profile);
  const policies = compositeEpoch ? new AdapterPolicyStore(profile) : undefined;
  const vaultFile = path.join(profile, 'synthetic-vault-generation.json');
  const mandate: RepairMandate = {
    id: 'mandate-1',
    seq: 1,
    root: pin('r1'),
    head: pin('r1'),
    bounds: {
      project: owner.project,
      automationId: 'auto-1',
      packageId: 'reply-package',
      connectionId,
      destination: 'site-a',
      accountId: 'account-a',
      configHash: 'config',
      operationsHash: 'ops',
      secretsHash: createHash('sha256').update(canonical({}), 'utf8').digest('hex'),
      epochHash: liveGenerationEpoch
        ? createHash('sha256')
            .update(canonical([1, 1]), 'utf8')
            .digest('hex')
        : 'epoch-1',
      verifierPolicyHash: 'policy-1',
    },
  };
  connections.create({
    version: 1,
    connectionId,
    project: owner.project,
    packageId: 'reply-package',
    revision: 'r1',
    digest: 'digest-r1',
    manifestHash: 'manifest-r1',
    runtimeHash: 'fixed-runtime',
    gitSha: 'git-r1',
    destination: 'site-a',
    accountId: 'account-a',
    config: {},
    configHash: 'config',
    operationsHash: 'ops',
    epoch: 1,
    policyEpoch: 1,
    trustEpoch: 1,
    trusted: true,
    revoked: false,
    rights: [
      {
        connectionId,
        revision: 'r1',
        destination: 'site-a',
        operation: 'reply',
        capability: 'site.reply',
        mode: 'automatic',
      },
    ],
    secretRefs: {},
  });
  if (compositeEpoch) {
    const connection = connections.read(connectionId);
    connections.update(connectionId, connection.epoch, (current) => {
      current.secretRefs = {
        API_TOKEN: {
          referenceId: 'synthetic-vault-reference',
          destination: 'site-a',
          methods: ['preflight', 'execute', 'status'],
          generation: 1,
        },
      };
    });
    policies!.write(owner.project, { version: 1, epoch: 1, git: {}, trade: [] });
    fs.writeFileSync(vaultFile, JSON.stringify({ generation: 1 }));
    mandate.bounds.secretsHash = createHash('sha256')
      .update(canonical(connections.read(connectionId).secretRefs as never), 'utf8')
      .digest('hex');
  }
  let epoch = 'epoch-1';
  let afterCurrentEpochRead: (() => void) | undefined;
  const actualEpoch = () => {
    if (compositeEpoch) {
      const current = connections.read(connectionId);
      const vault = JSON.parse(fs.readFileSync(vaultFile, 'utf8')) as { generation: number };
      return createHash('sha256')
        .update(canonical([current.policyEpoch, current.trustEpoch, policies!.read(owner.project)!.epoch, vault.generation]), 'utf8')
        .digest('hex');
    }
    if (liveGenerationEpoch) {
      const current = connections.read(connectionId);
      return createHash('sha256')
        .update(canonical([current.policyEpoch, current.trustEpoch]), 'utf8')
        .digest('hex');
    }
    return epoch;
  };
  if (compositeEpoch) mandate.bounds.epochHash = actualEpoch();
  const ports: RepairTrustPorts = {
    authorizedOwner: (ctx) => ctx.source === 'owner' && ctx.project === owner.project,
    resolvePreview: async () => structuredClone(mandate),
    currentEpoch: async () => {
      const observed = actualEpoch();
      const change = afterCurrentEpochRead;
      afterCurrentEpochRead = undefined;
      if (change) queueMicrotask(change);
      return observed;
    },
    commitAuthority: { epochNow: () => actualEpoch() },
    ...(verifier ? { verifier } : {}),
  };
  const port = new FileRepairTrust(profile, ports);
  const ref: RepairRef = {
    mandateId: mandate.id,
    seq: 1,
    incidentId: 'incident-1',
    cycle: 1,
    base: pin('r1'),
    candidate: pin('r2'),
    evidenceId: 'evidence-1',
  };
  return {
    profile,
    port,
    ports,
    ref,
    setEpoch: (value: string) => (epoch = value),
    afterCurrentEpochRead: (change: () => void) => (afterCurrentEpochRead = change),
    bumpExternal: (source: 'project' | 'vault') => {
      if (source === 'project') {
        const policy = policies!.read(owner.project)!;
        policy.epoch++;
        policies!.write(owner.project, policy);
      } else {
        const vault = JSON.parse(fs.readFileSync(vaultFile, 'utf8')) as { generation: number };
        vault.generation++;
        fs.writeFileSync(vaultFile, JSON.stringify(vault));
      }
    },
  };
}

function probeResult(target: Parameters<RepairVerifier['probe']>[1], result: 'passed' | 'failed') {
  return {
    receiptId: target.receiptId,
    probeId: target.probeId,
    digest: target.candidate.digest,
    connectionEpoch: target.connectionEpoch,
    result,
  };
}

test('repair cycles six to seven keep one incident and exact receipts across rollback, restart and successful retry', async (t) => {
  let result: 'passed' | 'failed' = 'failed',
    verified = 0,
    probed = 0;
  const f = fixture(
    t,
    {
      async verify() {
        verified++;
      },
      async probe(_receipt, target) {
        probed++;
        return probeResult(target, result);
      },
    },
    false,
    true,
  );
  const granted = await f.port.grant(owner, 'preview-unlimited');
  const before = new AdapterConnectionStore(f.profile).read(connectionId);
  const sixth: RepairRef = { ...f.ref, cycle: 6 };
  const failed = await f.port.activate(sixth);
  assert.equal((await f.port.finish(failed.id, 'probe-six')).state, 'rolled-back');
  const mandate = await f.port.current(granted.id);
  assert.ok(mandate);
  const seventh: RepairRef = {
    ...f.ref,
    seq: mandate.seq,
    cycle: 7,
    base: mandate.head,
    candidate: pin('r3'),
    evidenceId: 'evidence-seven',
  };
  result = 'passed';
  const pending = await new FileRepairTrust(f.profile, f.ports).activate(seventh);
  assert.equal(pending.state, 'probing');
  assert.equal(pending.ref.incidentId, sixth.incidentId);
  assert.deepEqual(await f.port.activate(seventh), pending);
  await assert.rejects(
    f.port.activate({ ...seventh, candidate: pin('foreign-candidate') }),
    (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_CONFLICT',
  );
  const reopened = new FileRepairTrust(f.profile, f.ports);
  assert.deepEqual(await reopened.lookup(seventh.incidentId, 7), pending);
  const active = await reopened.finish(pending.id, 'probe-seven');
  assert.equal(active.state, 'active');
  assert.deepEqual(active.ref, seventh);
  assert.deepEqual(await new FileRepairTrust(f.profile, f.ports).activate(seventh), active);
  assert.deepEqual(await reopened.lookup(sixth.incidentId, 6), {
    ...failed,
    state: 'rolled-back',
    probeId: 'probe-six',
    probeResult: 'failed',
  });
  assert.equal(verified, 2);
  assert.equal(probed, 2);
  const current = await reopened.current(granted.id);
  assert.ok(current);
  assert.deepEqual(current.head, pin('r3'));
  const after = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.equal(after.trusted, true);
  assert.equal(after.revision, 'r3');
  assert.equal(after.policyEpoch, before.policyEpoch);
  assert.equal(after.trustEpoch, before.trustEpoch);
  assert.deepEqual(
    after.rights.map((right) => ({ ...right, revision: 'original' })),
    before.rights.map((right) => ({ ...right, revision: 'original' })),
  );
  assert.deepEqual(
    (after.repair as unknown as { receipts: { ref: RepairRef }[] }).receipts.map((row) => row.ref.cycle),
    [6, 7],
  );
});

test('repair cycles accept the maximum safe positive integer and reject invalid counters before verification or publication', async (t) => {
  let verified = 0;
  const f = fixture(t, {
    async verify() {
      verified++;
    },
    async probe(_receipt, target) {
      return probeResult(target, 'passed');
    },
  });
  await f.port.grant(owner, 'preview-counters');
  const store = new AdapterConnectionStore(f.profile),
    before = store.read(connectionId);
  for (const cycle of [0, -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(
      f.port.activate({ ...f.ref, cycle }),
      (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_STALE',
    );
    assert.deepEqual(store.read(connectionId), before);
    assert.equal(verified, 0);
  }
  const ref = { ...f.ref, cycle: Number.MAX_SAFE_INTEGER };
  const receipt = await f.port.activate(ref);
  assert.deepEqual(await new FileRepairTrust(f.profile, f.ports).lookup(ref.incidentId, ref.cycle), receipt);
  assert.equal((await f.port.finish(receipt.id, 'max-safe-probe')).state, 'active');
  assert.equal(verified, 1);
});

test('repair activation publishes its owned full input after caller edits across verification await', async (t) => {
  for (const mutation of ['fraction', 'different-cycle', 'all-fields'] as const) {
    await t.test(mutation, async (subtest) => {
      let verified!: RepairRef,
        start!: () => void,
        resume!: () => void,
        calls = 0;
      const entered = new Promise<void>((resolve) => {
          start = resolve;
        }),
        paused = new Promise<void>((resolve) => {
          resume = resolve;
        });
      const f = fixture(subtest, {
        async verify(_mandate, ref) {
          calls++;
          verified = structuredClone(ref);
          start();
          await paused;
        },
        async probe(_receipt, target) {
          return probeResult(target, 'passed');
        },
      });
      await f.port.grant(owner, 'preview-input');
      const form: RepairRef = { ...structuredClone(f.ref), cycle: 7 },
        submitted = structuredClone(form);
      const pending = f.port.activate(form);
      await entered;
      if (mutation === 'all-fields') {
        form.mandateId = 'other-mandate';
        form.seq = 99;
        form.incidentId = 'other-incident';
        form.evidenceId = 'other-evidence';
        form.base.revision = 'other-base';
        form.base.digest = 'other-base-digest';
        form.candidate.revision = 'unverified-candidate';
        form.candidate.digest = 'unverified-digest';
      }
      form.cycle = mutation === 'fraction' ? 7.5 : 8;
      resume();
      const receipt = await pending;
      assert.deepEqual(verified, submitted);
      assert.deepEqual(receipt.ref, submitted);
      const record = new AdapterConnectionStore(f.profile).read(connectionId);
      assert.deepEqual((record.repair as unknown as { receipts: { ref: RepairRef }[] }).receipts[0].ref, submitted);
      assert.equal(record.digest, submitted.candidate.digest);
      const reopened = new FileRepairTrust(f.profile, f.ports);
      assert.deepEqual(await reopened.lookup(submitted.incidentId, 7), receipt);
      assert.equal(await reopened.lookup(submitted.incidentId, 8), null);
      assert.deepEqual(await reopened.activate(submitted), receipt);
      assert.equal(calls, 1);
      assert.equal((await reopened.finish(receipt.id, 'owned-input-probe')).state, 'active');
      assert.deepEqual((await reopened.current(submitted.mandateId))?.head, submitted.candidate);
    });
  }
});

test('repair commit rejects project and vault epochs changed after the final async snapshot', async (t) => {
  for (const phase of ['activate', 'finish'] as const) {
    for (const source of ['project', 'vault'] as const) {
      await t.test(`${phase} / ${source}`, async (subtest) => {
        const result: 'passed' | 'failed' = 'passed';
        const verifier: RepairVerifier = {
          verify: async () => undefined,
          probe: async (_receipt, target) => probeResult(target, result),
        };
        const f = fixture(subtest, verifier, false, true);
        const granted = await f.port.grant(owner, 'preview-1');
        const before = new AdapterConnectionStore(f.profile).read(connectionId);
        let receipt: Awaited<ReturnType<typeof f.port.activate>> | undefined;
        if (phase === 'finish') receipt = await f.port.activate(f.ref);
        f.afterCurrentEpochRead(() => f.bumpExternal(source));
        await assert.rejects(
          phase === 'activate' ? f.port.activate(f.ref) : f.port.finish(receipt!.id, 'late-epoch'),
          (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_STALE',
        );
        const persisted = new AdapterConnectionStore(f.profile).read(connectionId);
        assert.equal(await f.port.current(granted.id), null);
        if (phase === 'activate') {
          assert.equal(persisted.revision, 'r1');
          assert.equal(persisted.trusted, true);
          assert.equal(persisted.epoch, before.epoch);
          const repair = persisted.repair as { receipts: unknown[]; pendingReceiptId?: string };
          assert.deepEqual(repair.receipts, []);
          assert.equal(repair.pendingReceiptId, undefined);
        } else {
          const repair = persisted.repair as { receipts: Array<{ state: string }>; pendingReceiptId?: string };
          assert.equal(repair.receipts[0]?.state, 'blocked');
          assert.equal(repair.pendingReceiptId, undefined);
          assert.equal(persisted.revision, 'r2');
          assert.equal(persisted.trusted, false);
          assert.equal(result, 'passed');
        }
      });
    }
  }
});

test('repair uses a live composite authority across restart, rollback and a second repair', async (t) => {
  let probeResultKind: 'passed' | 'failed' = 'failed';
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => probeResult(target, probeResultKind),
  };
  const f = fixture(t, verifier, false, true);
  const mandate = await f.port.grant(owner, 'preview-1');
  const initial = new AdapterConnectionStore(f.profile).read(connectionId);
  const first = await f.port.activate(f.ref);
  assert.equal(new AdapterConnectionStore(f.profile).read(connectionId).revision, 'r2');
  const duringProbe = new FileRepairTrust(f.profile, f.ports);
  assert.equal((await duringProbe.finish(first.id, 'composite-rollback')).state, 'rolled-back');
  assert.equal(new AdapterConnectionStore(f.profile).read(connectionId).revision, 'r1');

  probeResultKind = 'passed';
  const afterRollback = await duringProbe.current(mandate.id);
  assert.ok(afterRollback);
  const secondRef: RepairRef = {
    ...f.ref,
    seq: afterRollback.seq,
    incidentId: 'incident-after-rollback',
    cycle: 2,
    base: afterRollback.head,
    candidate: pin('r3'),
  };
  const second = await duringProbe.activate(secondRef);
  const restarted = new FileRepairTrust(f.profile, f.ports);
  assert.equal((await restarted.finish(second.id, 'composite-restart')).state, 'active');
  const finalConnection = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.equal(finalConnection.revision, 'r3');
  assert.equal(finalConnection.rights[0]?.revision, 'r3');
  assert.equal(finalConnection.trusted, true);
  assert.equal(finalConnection.policyEpoch, initial.policyEpoch);
  assert.equal(finalConnection.trustEpoch, initial.trustEpoch);
  assert.ok(finalConnection.epoch > initial.epoch);
  assert.equal(f.ports.commitAuthority!.epochNow(afterRollback.bounds), afterRollback.bounds.epochHash);
});

test('revocation invalidates the old composite mandate and a newly trusted connection needs a fresh grant', async (t) => {
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => probeResult(target, 'passed'),
  };
  const f = fixture(t, verifier, false, true);
  const oldMandate = await f.port.grant(owner, 'preview-old');
  await f.port.revoke(owner, oldMandate.id, oldMandate.seq);
  assert.equal(await f.port.current(oldMandate.id), null);

  const store = new AdapterConnectionStore(f.profile);
  const revoked = store.read(connectionId);
  const restored = store.update(connectionId, revoked.epoch, (connection) => {
    connection.trusted = true;
    connection.revoked = false;
    connection.trustEpoch++;
  });
  const newMandate: RepairMandate = {
    ...oldMandate,
    id: 'mandate-after-revocation',
    seq: 1,
    bounds: {
      ...oldMandate.bounds,
      secretsHash: createHash('sha256')
        .update(canonical(restored.secretRefs as never), 'utf8')
        .digest('hex'),
      epochHash: f.ports.commitAuthority!.epochNow(oldMandate.bounds)!,
    },
  };
  f.ports.resolvePreview = async () => structuredClone(newMandate);
  const fresh = new FileRepairTrust(f.profile, f.ports);
  assert.equal((await fresh.grant(owner, 'preview-new')).id, newMandate.id);
  assert.equal((await fresh.current(newMandate.id))?.id, newMandate.id);
  assert.equal(await fresh.current(oldMandate.id), null);
});

test('repair commit fails closed for missing, asynchronous, throwing and reentrant authority ports', async (t) => {
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => probeResult(target, 'passed'),
  };
  const noPort = fixture(t, verifier);
  let previewCalls = 0;
  const missing = new FileRepairTrust(noPort.profile, {
    ...noPort.ports,
    resolvePreview: async () => {
      previewCalls++;
      return noPort.ports.resolvePreview('preview-1', owner);
    },
    commitAuthority: undefined,
  });
  await assert.rejects(
    missing.grant(owner, 'preview-1'),
    (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN',
  );
  assert.equal(previewCalls, 0);
  assert.equal(new AdapterConnectionStore(noPort.profile).read(connectionId).repair, undefined);

  await t.test('missing authority after restart blocks the probing candidate', async (subtest) => {
    const f = fixture(subtest, verifier);
    await f.port.grant(owner, 'preview-1');
    const receipt = await f.port.activate(f.ref);
    const restarted = new FileRepairTrust(f.profile, { ...f.ports, commitAuthority: undefined });
    await assert.rejects(
      restarted.finish(receipt.id, 'missing-authority'),
      (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN',
    );
    const connection = new AdapterConnectionStore(f.profile).read(connectionId);
    const repair = connection.repair as { receipts: Array<{ state: string }>; pendingReceiptId?: string };
    assert.equal(repair.receipts[0]?.state, 'blocked');
    assert.equal(repair.pendingReceiptId, undefined);
    assert.equal(connection.trusted, false);
  });

  for (const [label, authority] of [
    ['promise', () => Promise.resolve('epoch-1')],
    ['thenable', () => ({ then: () => assert.fail('epochNow must not assimilate a thenable') })],
    [
      'throw',
      () => {
        throw new Error('synthetic authority failure');
      },
    ],
  ] as const) {
    await t.test(label, async (subtest) => {
      const f = fixture(subtest, verifier);
      const port = new FileRepairTrust(f.profile, {
        ...f.ports,
        commitAuthority: { epochNow: authority as never },
      });
      await assert.rejects(
        port.grant(owner, 'preview-1'),
        (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN',
      );
      assert.equal(new AdapterConnectionStore(f.profile).read(connectionId).repair, undefined);
    });
  }

  await t.test('source changes during synchronous read', async (subtest) => {
    const f = fixture(subtest, verifier, false, true);
    f.ports.commitAuthority = {
      epochNow: () => {
        f.bumpExternal('vault');
        return null;
      },
    };
    await assert.rejects(
      f.port.grant(owner, 'preview-1'),
      (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN',
    );
    assert.equal(new AdapterConnectionStore(f.profile).read(connectionId).repair, undefined);
  });

  await t.test('reentrant activate invalidates grant', async (subtest) => {
    const f = fixture(subtest, verifier);
    let nestedCode = '';
    const port = new FileRepairTrust(f.profile, {
      ...f.ports,
      commitAuthority: {
        epochNow: () => {
          void port.activate(f.ref).catch((error: unknown) => {
            nestedCode = error instanceof RepairTrustError ? error.code : 'unexpected';
          });
          return 'epoch-1';
        },
      },
    });
    await assert.rejects(
      port.grant(owner, 'preview-1'),
      (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(nestedCode, 'REPAIR_UNPROVEN');
    assert.equal(new AdapterConnectionStore(f.profile).read(connectionId).repair, undefined);
  });
});

test('profile-wide repair guard poisons cross-instance reentry through physical path aliases', async (t) => {
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => probeResult(target, 'passed'),
  };
  const aliases = [
    { name: 'pre-created second instance, exact path', path: (profile: string) => profile, precreate: true },
    { name: 'instance created inside epochNow through dot alias', path: (profile: string) => `${profile}${path.sep}.`, precreate: false },
    ...(process.platform === 'win32'
      ? [
          {
            name: 'instance created inside epochNow through case alias',
            path: (profile: string) => profile.toUpperCase(),
            precreate: false,
          },
        ]
      : []),
  ];
  for (const alias of aliases) {
    await t.test(alias.name, async (subtest) => {
      const f = fixture(subtest, verifier, false, true);
      await f.port.grant(owner, 'preview-1');
      const liveEpochNow = f.ports.commitAuthority!.epochNow;
      let nestedCode = '';
      let nestedPort: FileRepairTrust | undefined;
      if (alias.precreate) nestedPort = new FileRepairTrust(alias.path(f.profile), f.ports);
      const outerPorts: RepairTrustPorts = {
        ...f.ports,
        commitAuthority: {
          epochNow: (bounds) => {
            const inner = nestedPort ?? new FileRepairTrust(alias.path(f.profile), f.ports);
            void inner.activate(f.ref).catch((error: unknown) => {
              nestedCode = error instanceof RepairTrustError ? error.code : 'unexpected';
            });
            return liveEpochNow(bounds);
          },
        },
      };
      const outer = new FileRepairTrust(f.profile, outerPorts);
      await assert.rejects(
        outer.activate(f.ref),
        (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN',
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(nestedCode, 'REPAIR_UNPROVEN');
      const persisted = new AdapterConnectionStore(f.profile).read(connectionId);
      assert.equal(persisted.revision, 'r1');
      assert.equal(persisted.trusted, true);
      const repair = persisted.repair as { receipts: unknown[]; pendingReceiptId?: string };
      assert.deepEqual(repair.receipts, []);
      assert.equal(repair.pendingReceiptId, undefined);

      f.ports.commitAuthority = { epochNow: (bounds) => liveEpochNow(bounds) };
      const reopened = new FileRepairTrust(f.profile, f.ports);
      const retry = await reopened.activate(f.ref);
      assert.equal(retry.state, 'probing');
      assert.equal((await reopened.finish(retry.id, 'after-reentry')).state, 'active');
    });
  }
  if (process.platform === 'win32') {
    await t.test('junction path resolves to the same physical profile section', async (subtest) => {
      const f = fixture(subtest, verifier, false, true);
      await f.port.grant(owner, 'preview-1');
      const aliasRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-repair-junction-alias-'));
      const aliasPath = path.join(aliasRoot, 'profile-junction');
      fs.symlinkSync(f.profile, aliasPath, 'junction');
      subtest.after(() => {
        fs.rmdirSync(aliasPath);
        fs.rmSync(aliasRoot, { recursive: true, force: true });
      });
      const liveEpochNow = f.ports.commitAuthority!.epochNow;
      let nestedCode = '';
      const outer = new FileRepairTrust(f.profile, {
        ...f.ports,
        commitAuthority: {
          epochNow: (bounds) => {
            const inner = new FileRepairTrust(aliasPath, f.ports);
            void inner.activate(f.ref).catch((error: unknown) => {
              nestedCode = error instanceof RepairTrustError ? error.code : 'unexpected';
            });
            return liveEpochNow(bounds);
          },
        },
      });
      await assert.rejects(
        outer.activate(f.ref),
        (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN',
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(nestedCode, 'REPAIR_UNPROVEN');
      const connection = new AdapterConnectionStore(f.profile).read(connectionId);
      assert.equal(connection.revision, 'r1');
      const repair = connection.repair as { receipts: unknown[]; pendingReceiptId?: string };
      assert.deepEqual(repair.receipts, []);
      assert.equal(repair.pendingReceiptId, undefined);
    });
  }
});

test('profile-wide guard covers a second connection but leaves an independent profile usable', async (t) => {
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => probeResult(target, 'passed'),
  };
  await t.test('nested finish for another connection in the same profile is rejected', async (subtest) => {
    const f = fixture(subtest, verifier, false, true);
    const mandate = await f.port.grant(owner, 'preview-1');
    const secondConnectionId = '5f44fbc2-f6c4-48b5-a605-bda2a89a4403';
    const store = new AdapterConnectionStore(f.profile);
    const secondConnection = structuredClone(store.read(connectionId));
    secondConnection.connectionId = secondConnectionId;
    secondConnection.epoch = 1;
    secondConnection.rights = secondConnection.rights.map((right) => ({ ...right, connectionId: secondConnectionId }));
    delete secondConnection.repair;
    store.create(secondConnection);
    const secondMandate: RepairMandate = {
      ...mandate,
      id: 'mandate-second-connection',
      bounds: { ...mandate.bounds, connectionId: secondConnectionId },
    };
    const secondPorts: RepairTrustPorts = {
      ...f.ports,
      resolvePreview: async () => structuredClone(secondMandate),
    };
    const secondTrust = new FileRepairTrust(f.profile, secondPorts);
    await secondTrust.grant(owner, 'second-connection-preview');
    const secondRef: RepairRef = {
      ...f.ref,
      mandateId: secondMandate.id,
      incidentId: 'incident-second-connection',
    };
    const secondReceipt = await secondTrust.activate(secondRef);

    const liveEpochNow = f.ports.commitAuthority!.epochNow;
    let nestedCode = '';
    const outerPorts: RepairTrustPorts = {
      ...f.ports,
      commitAuthority: {
        epochNow: (bounds) => {
          void secondTrust.finish(secondReceipt.id, 'nested-finish').catch((error: unknown) => {
            nestedCode = error instanceof RepairTrustError ? error.code : 'unexpected';
          });
          return liveEpochNow(bounds);
        },
      },
    };
    const outer = new FileRepairTrust(f.profile, outerPorts);
    await assert.rejects(outer.activate(f.ref), (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(nestedCode, 'REPAIR_UNPROVEN');
    assert.equal(new AdapterConnectionStore(f.profile).read(connectionId).revision, 'r1');
    const secondRecord = new AdapterConnectionStore(f.profile).read(secondConnectionId);
    assert.equal(secondRecord.revision, 'r2');
    assert.equal(secondRecord.trusted, true);
    const secondRepair = secondRecord.repair as { receipts: Array<{ state: string }>; pendingReceiptId?: string };
    assert.equal(secondRepair.receipts[0]?.state, 'probing');
    assert.equal(secondRepair.pendingReceiptId, secondReceipt.id);
  });

  await t.test('nested operation in another profile succeeds independently', async (subtest) => {
    const first = fixture(subtest, verifier, false, true);
    const second = fixture(subtest, verifier, false, true);
    await first.port.grant(owner, 'first-preview');
    await second.port.grant(owner, 'second-preview');
    const liveEpochNow = first.ports.commitAuthority!.epochNow;
    let nested!: Promise<Awaited<ReturnType<typeof second.port.activate>>>;
    first.ports.commitAuthority = {
      epochNow: (bounds) => {
        nested = second.port.activate(second.ref);
        nested.catch(() => undefined);
        return liveEpochNow(bounds);
      },
    };
    const outer = new FileRepairTrust(first.profile, first.ports);
    const outerReceipt = await outer.activate(first.ref);
    assert.equal(outerReceipt.state, 'probing');
    const nestedReceipt = await nested;
    assert.equal(nestedReceipt.state, 'probing');
    assert.equal(new AdapterConnectionStore(first.profile).read(connectionId).revision, 'r2');
    assert.equal(new AdapterConnectionStore(second.profile).read(connectionId).revision, 'r2');
  });
});

test('repair trust rejects missing or replaced physical profile identity before authority callbacks', async (t) => {
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => probeResult(target, 'passed'),
  };
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-repair-missing-identity-'));
  fs.rmSync(profile, { recursive: true, force: true });
  const callbacks: string[] = [];
  const port = new FileRepairTrust(profile, {
    authorizedOwner: () => {
      callbacks.push('owner');
      return true;
    },
    resolvePreview: async () => {
      callbacks.push('preview');
      throw new Error('must not resolve preview without a physical profile');
    },
    currentEpoch: async () => 'epoch-1',
    commitAuthority: {
      epochNow: () => {
        callbacks.push('commit');
        return 'epoch-1';
      },
    },
    verifier,
  });
  await assert.rejects(
    port.grant(owner, 'missing-profile'),
    (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN',
  );
  assert.deepEqual(callbacks, []);

  const f = fixture(t, verifier);
  await f.port.grant(owner, 'bind-profile-identity');
  const movedProfile = `${f.profile}.moved`;
  t.after(() => fs.rmSync(movedProfile, { recursive: true, force: true }));
  fs.renameSync(f.profile, movedProfile);
  fs.mkdirSync(f.profile);
  let authorityCalls = 0;
  f.ports.commitAuthority = {
    epochNow: () => {
      authorityCalls++;
      return 'epoch-1';
    },
  };
  await assert.rejects(f.port.activate(f.ref), (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN');
  assert.equal(authorityCalls, 0);
  assert.deepEqual(fs.readdirSync(f.profile), []);
});

test('repair trust rejects a profile volume without stable device and inode identity', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-repair-unsupported-identity-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const originalStatSync = fs.statSync;
  const callbacks: string[] = [];
  const port = new FileRepairTrust(profile, {
    authorizedOwner: () => {
      callbacks.push('owner');
      return true;
    },
    resolvePreview: async () => {
      callbacks.push('preview');
      throw new Error('must not resolve preview without a stable physical profile identity');
    },
    currentEpoch: async () => 'epoch-1',
    commitAuthority: {
      epochNow: () => {
        callbacks.push('commit');
        return 'epoch-1';
      },
    },
  });
  Object.defineProperty(fs, 'statSync', {
    configurable: true,
    value: (filePath: fs.PathLike, options?: { bigint?: boolean }) => {
      const actual = originalStatSync(filePath, options as { bigint?: boolean });
      if (!actual) throw new Error('test profile should exist');
      return Object.assign(Object.create(actual), { dev: 0n, ino: 0n });
    },
  });
  try {
    await assert.rejects(
      port.grant(owner, 'unsupported-volume'),
      (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN',
    );
  } finally {
    Object.defineProperty(fs, 'statSync', { configurable: true, value: originalStatSync });
  }
  assert.deepEqual(callbacks, []);
});

test('reentrant revoke invalidates publication and a binding switch cannot be overwritten', async (t) => {
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => probeResult(target, 'passed'),
  };
  await t.test('reentrant revoke remains applied', async (subtest) => {
    const f = fixture(subtest, verifier);
    const mandate = await f.port.grant(owner, 'preview-1');
    const outer = new FileRepairTrust(f.profile, f.ports);
    const inner = new FileRepairTrust(f.profile, f.ports);
    f.ports.commitAuthority = {
      epochNow: () => {
        void inner.revoke(owner, mandate.id, mandate.seq);
        return 'epoch-1';
      },
    };
    await assert.rejects(outer.activate(f.ref), (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_UNPROVEN');
    const connection = new AdapterConnectionStore(f.profile).read(connectionId);
    assert.equal(connection.revoked, true);
    assert.equal(connection.trusted, false);
    const repair = connection.repair as { receipts: unknown[]; pendingReceiptId?: string };
    assert.equal(repair.pendingReceiptId, undefined);
    assert.deepEqual(repair.receipts, []);
  });

  await t.test('foreign binding remains and candidate is not published', async (subtest) => {
    const f = fixture(subtest, verifier);
    await f.port.grant(owner, 'preview-1');
    const port = new FileRepairTrust(f.profile, f.ports);
    f.ports.commitAuthority = {
      epochNow: () => {
        const store = new AdapterConnectionStore(f.profile);
        const current = store.read(connectionId);
        store.update(connectionId, current.epoch, (record) => {
          record.revision = 'r3';
          record.digest = 'digest-r3';
          record.manifestHash = 'manifest-r3';
          record.gitSha = 'git-r3';
          record.rights = record.rights.map((right) => ({ ...right, revision: 'r3', mode: 'ask' }));
        });
        return 'epoch-1';
      },
    };
    await assert.rejects(port.activate(f.ref), (error: unknown) => error instanceof RepairTrustError && error.code === 'REPAIR_STALE');
    const connection = new AdapterConnectionStore(f.profile).read(connectionId);
    assert.equal(connection.revision, 'r3');
    assert.equal(connection.rights[0]?.mode, 'ask');
    const repair = connection.repair as { receipts: unknown[]; pendingReceiptId?: string };
    assert.equal(repair.pendingReceiptId, undefined);
    assert.deepEqual(repair.receipts, []);
  });
});

test('repair trust refuses creation and activation without the trusted P8w verifier', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.port.grant(owner, 'preview-1'), (e: unknown) => e instanceof RepairTrustError && e.code === 'REPAIR_UNAVAILABLE');
  await assert.rejects(f.port.activate(f.ref), (e: unknown) => e instanceof RepairTrustError && e.code === 'REPAIR_UNAVAILABLE');
  assert.equal(new AdapterConnectionStore(f.profile).read(connectionId).repair, undefined);
});

test('repair trust persists one verified probing receipt and advances only after stored successful probe', async (t) => {
  const verifier: RepairVerifier = { verify: async () => undefined, probe: async (_receipt, target) => probeResult(target, 'passed') };
  const f = fixture(t, verifier);
  const granted = await f.port.grant(owner, 'preview-1');
  assert.equal(granted.id, 'mandate-1');
  const receipt = await f.port.activate(f.ref);
  assert.equal(receipt.state, 'probing');
  assert.equal(new AdapterConnectionStore(f.profile).read(connectionId).revision, 'r2');
  assert.equal(new AdapterConnectionStore(f.profile).read(connectionId).rights[0]?.revision, 'r2');
  assert.deepEqual(await f.port.lookup(f.ref.incidentId, f.ref.cycle), receipt);
  assert.deepEqual(await f.port.activate(f.ref), receipt);
  const restarted = new FileRepairTrust(f.profile, {
    ...f.ports,
    authorizedOwner: () => true,
    resolvePreview: async () => granted,
    currentEpoch: async () => 'epoch-1',
    verifier,
  });
  const result = await restarted.finish(receipt.id, 'probe-1');
  assert.equal(result.state, 'active');
  assert.equal((await restarted.finish(receipt.id, 'probe-1')).state, 'active');
  assert.equal((await restarted.current(granted.id))?.head.revision, 'r2');
  const updated = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.equal(updated.rights[0]?.revision, 'r2');
  assert.equal(updated.rights[0]?.mode, 'automatic');
});

test('repair probe receives the exact installed candidate and a failed probe atomically restores the base', async (t) => {
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => {
      assert.equal(target.candidate.revision, 'r2');
      assert.equal(target.candidate.digest, 'digest-r2');
      assert.equal(target.rights[0]?.revision, 'r2');
      assert.equal(target.secretRefs.API_TOKEN, undefined);
      return probeResult(target, 'failed');
    },
  };
  const f = fixture(t, verifier);
  const mandate = await f.port.grant(owner, 'preview-1');
  const receipt = await f.port.activate(f.ref);
  const probing = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.equal(probing.revision, 'r2');
  assert.equal(probing.trusted, true);
  assert.equal(probing.rights[0]?.revision, 'r2');
  assert.equal((await f.port.current(mandate.id))?.head.revision, 'r1');
  const done = await f.port.finish(receipt.id, 'read-probe');
  assert.equal(done.state, 'rolled-back');
  const restored = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.equal(restored.revision, 'r1');
  assert.equal(restored.digest, 'digest-r1');
  assert.equal(restored.rights[0]?.revision, 'r1');
  assert.equal(restored.rights[0]?.mode, 'automatic');
});

test('repair epoch change during candidate probe persists blocked and disables only that candidate', async (t) => {
  const epochControl: { change: () => void } = { change: () => undefined };
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => {
      epochControl.change();
      return probeResult(target, 'passed');
    },
  };
  const f = fixture(t, verifier);
  epochControl.change = () => f.setEpoch('epoch-2');
  const mandate = await f.port.grant(owner, 'preview-1');
  const receipt = await f.port.activate(f.ref);
  await assert.rejects(
    f.port.finish(receipt.id, 'probe-epoch'),
    (e: unknown) => e instanceof RepairTrustError && e.code === 'REPAIR_STALE',
  );
  const blocked = await f.port.lookup(f.ref.incidentId, f.ref.cycle);
  assert.equal(blocked?.state, 'blocked');
  const restarted = new FileRepairTrust(f.profile, {
    ...f.ports,
    authorizedOwner: () => true,
    resolvePreview: async () => mandate,
    currentEpoch: async () => 'epoch-2',
    verifier,
  });
  assert.equal((await restarted.lookup(f.ref.incidentId, f.ref.cycle))?.state, 'blocked');
  const connection = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.equal(connection.revision, 'r2');
  assert.equal(connection.trusted, false);
  assert.equal(connection.rights[0]?.mode, 'automatic');
});

test('repair probe preserves a newer binding and its rights when its receipt becomes stale', async (t) => {
  let profile = '';
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => {
      const store = new AdapterConnectionStore(profile);
      store.update(target.connectionId, target.connectionEpoch, (connection) => {
        connection.revision = 'r3';
        connection.digest = 'digest-r3';
        connection.manifestHash = 'manifest-r3';
        connection.gitSha = 'git-r3';
        connection.rights = connection.rights.map((right) => ({ ...right, revision: 'r3', mode: 'ask' }));
      });
      return probeResult(target, 'passed');
    },
  };
  const f = fixture(t, verifier);
  profile = f.profile;
  const mandate = await f.port.grant(owner, 'preview-1');
  const receipt = await f.port.activate(f.ref);
  await assert.rejects(
    f.port.finish(receipt.id, 'probe-new-binding'),
    (e: unknown) => e instanceof RepairTrustError && e.code === 'REPAIR_STALE',
  );
  assert.equal((await f.port.lookup(f.ref.incidentId, f.ref.cycle))?.state, 'blocked');
  const connection = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.equal(connection.revision, 'r3');
  assert.equal(connection.digest, 'digest-r3');
  assert.equal(connection.trusted, true);
  assert.equal(connection.rights[0]?.revision, 'r3');
  assert.equal(connection.rights[0]?.mode, 'ask');
  const reopened = new FileRepairTrust(f.profile, {
    ...f.ports,
    authorizedOwner: () => true,
    resolvePreview: async () => mandate,
    currentEpoch: async () => 'epoch-1',
    verifier,
  });
  assert.equal((await reopened.lookup(f.ref.incidentId, f.ref.cycle))?.state, 'blocked');
});

test('repair activation, restart, rollback and second repair preserve live authorization generations', async (t) => {
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => probeResult(target, 'passed'),
  };
  const f = fixture(t, verifier, true);
  const granted = await f.port.grant(owner, 'preview-1');
  const first = await f.port.activate(f.ref);
  const candidate = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.equal(candidate.revision, 'r2');
  assert.equal(candidate.policyEpoch, 1);
  assert.equal(candidate.trustEpoch, 1);

  const reopened = new FileRepairTrust(f.profile, {
    ...f.ports,
    authorizedOwner: () => true,
    resolvePreview: async () => granted,
    currentEpoch: async () => {
      const current = new AdapterConnectionStore(f.profile).read(connectionId);
      return createHash('sha256')
        .update(canonical([current.policyEpoch, current.trustEpoch]), 'utf8')
        .digest('hex');
    },
    verifier,
  });
  assert.equal((await reopened.finish(first.id, 'live-generation-probe-1')).state, 'active');
  const afterFirst = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.equal(afterFirst.revision, 'r2');
  assert.equal(afterFirst.policyEpoch, 1);
  assert.equal(afterFirst.trustEpoch, 1);
  const currentMandate = await reopened.current(granted.id);
  assert.equal(currentMandate?.head.revision, 'r2');

  const secondRef: RepairRef = {
    ...f.ref,
    seq: 2,
    incidentId: 'incident-2',
    cycle: 2,
    base: pin('r2'),
    candidate: pin('r3'),
  };
  const second = await reopened.activate(secondRef);
  assert.equal(new AdapterConnectionStore(f.profile).read(connectionId).revision, 'r3');
  assert.equal((await reopened.finish(second.id, 'live-generation-probe-2')).state, 'active');
  const finalConnection = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.equal(finalConnection.revision, 'r3');
  assert.equal(finalConnection.policyEpoch, 1);
  assert.equal(finalConnection.trustEpoch, 1);
  assert.equal((await reopened.current(granted.id))?.head.revision, 'r3');
});

test('failed repair rollback preserves live authorization generations and cannot revive old consent epoch', async (t) => {
  let probeResultKind: 'passed' | 'failed' = 'failed';
  const verifier: RepairVerifier = {
    verify: async () => undefined,
    probe: async (_receipt, target) => probeResult(target, probeResultKind),
  };
  const f = fixture(t, verifier, true);
  const mandate = await f.port.grant(owner, 'preview-1');
  const first = await f.port.activate(f.ref);
  assert.equal((await f.port.finish(first.id, 'live-rollback')).state, 'rolled-back');
  const restored = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.equal(restored.revision, 'r1');
  assert.equal(restored.policyEpoch, 1);
  assert.equal(restored.trustEpoch, 1);

  probeResultKind = 'passed';
  const retryRef: RepairRef = { ...f.ref, seq: 2, incidentId: 'incident-2', cycle: 2 };
  const second = await f.port.activate(retryRef);
  assert.equal((await f.port.finish(second.id, 'live-retry')).state, 'active');
  const current = await f.port.current(mandate.id);
  assert.equal(current?.head.revision, 'r2');
  const latest = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.ok(latest.epoch > restored.epoch);
  assert.equal(latest.policyEpoch, 1);
  assert.equal(latest.trustEpoch, 1);
});

test('repair trust discards async verification if policy epoch changes before activation', async (t) => {
  let release!: () => void;
  const verifier: RepairVerifier = {
    verify: async () => new Promise<void>((resolve) => (release = resolve)),
    probe: async (_receipt, target) => probeResult(target, 'passed'),
  };
  const f = fixture(t, verifier);
  await f.port.grant(owner, 'preview-1');
  const activation = f.port.activate(f.ref);
  while (!release) await new Promise((resolve) => setTimeout(resolve, 0));
  f.setEpoch('epoch-2');
  release();
  await assert.rejects(activation, (e: unknown) => e instanceof RepairTrustError && e.code === 'REPAIR_STALE');
  assert.equal(await f.port.lookup(f.ref.incidentId, f.ref.cycle), null);
});

test('secret references accept manifest aliases, preserve method scope, and reject malformed aliases', (t) => {
  const f = fixture(t);
  const store = new AdapterConnectionStore(f.profile);
  const initial = store.read(connectionId);
  const updated = store.update(connectionId, initial.epoch, (record) => {
    record.secretRefs = {
      API_TOKEN: { referenceId: 'opaque-ref-1', destination: 'site-a', methods: ['execute'], generation: 1 },
      'Mixed_Key-2': { referenceId: 'opaque-ref-2', destination: 'site-a', methods: ['preflight', 'status'], generation: 2 },
    };
  });
  const reopened = new AdapterConnectionStore(f.profile).read(connectionId);
  assert.deepEqual(reopened.secretRefs, updated.secretRefs);
  assert.equal(JSON.stringify(reopened).includes('secret-value'), false);

  assert.throws(
    () =>
      store.update(connectionId, reopened.epoch, (record) => {
        record.secretRefs = { 'bad.name': { referenceId: 'opaque', destination: 'site-a', methods: ['execute'], generation: 1 } };
      }),
    (error: unknown) => error instanceof Error && error.message === 'CONNECTION_CORRUPT',
  );
  assert.throws(
    () =>
      store.update(connectionId, reopened.epoch, (record) => {
        record.secretRefs = {
          API_TOKEN: { referenceId: 'opaque', destination: 'site-a', methods: ['execute', 'unknown' as never], generation: 1 },
        };
      }),
    (error: unknown) => error instanceof Error && error.message === 'CONNECTION_CORRUPT',
  );
});

test('connection repair publication cleans only its owned staging file after rename failure', (t) => {
  const f = fixture(t);
  const store = new AdapterConnectionStore(f.profile);
  const before = store.read(connectionId);
  const staging = path.join(f.profile, 'adapters', 'connections', '.staging');
  const foreign = path.join(staging, 'foreign.tmp');
  fs.writeFileSync(foreign, 'foreign');
  const originalRename = fs.renameSync;
  let inject = true;
  Object.defineProperty(fs, 'renameSync', {
    configurable: true,
    value: ((from: fs.PathLike, to: fs.PathLike) => {
      if (inject && String(to).endsWith(`${connectionId}.json`)) {
        inject = false;
        const error = new Error('injected EIO') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalRename(from, to);
    }) as typeof fs.renameSync,
  });
  try {
    assert.throws(() =>
      store.update(connectionId, before.epoch, (record) => {
        record.revision = 'r2';
        record.trusted = false;
      }),
    );
  } finally {
    Object.defineProperty(fs, 'renameSync', { configurable: true, value: originalRename });
  }
  assert.deepEqual(new AdapterConnectionStore(f.profile).read(connectionId), before);
  assert.deepEqual(fs.readdirSync(staging), ['foreign.tmp']);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign');
  assert.deepEqual(new AdapterConnectionStore(f.profile).list(), [before]);
});
