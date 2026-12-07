import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SiteAutomationWizard } from './sites/automation-wizard.js';
import { SiteTaskClaims } from './sites/automation-task-claims.js';
import { SiteRepairIncidents } from './sites/automation-repair-incidents.js';
import { SiteRepairContinuation } from './sites/automation-repair-continuation.js';
import { compileSiteTask, hashSiteTaskValue } from './sites/automation-task-plan.js';
import {
  FileRepairTrust,
  type RepairRef,
  type RepairMandate,
  type RepairTrust,
  type RepairTrustPorts,
  type RepairProbeResult,
  type RepairProbeTarget,
} from './adapters/repair-trust.js';
import { AdapterConnectionStore } from './adapters/connections.js';
import { AdapterJournal, type AdapterJournalRecord } from './adapters/journal.js';
import { canonical } from './adapters/schema.js';
import type { AdapterContext, Json } from './model/adapters.js';
import type { SiteRepairCheckpoint, SiteRepairContinuationPorts } from './model/site-automation-repair.js';
const pin = (revision: string, char: string) => ({
  revision,
  digest: char.repeat(64),
  manifestHash: 'c'.repeat(64),
  runtimeHash: 'd'.repeat(64),
  gitSha: char.repeat(40),
});
const base = pin('r1', 'a'),
  candidate = pin('r2', 'b');
async function fixture(t: test.TestContext, reverseHead = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-continuation-')),
    project = 'project-a',
    connectionId = randomUUID();
  let allowed = true,
    epoch = 'epoch-1',
    result: 'passed' | 'failed' = 'passed',
    activateCalls = 0,
    finishCalls = 0,
    loseActivate = false,
    loseFinish = false,
    beforeFinish = false,
    liveFinish = 0;
  let probeBarrier: Promise<void> | null = null;
  const guard = (id: string) => {
    if (!allowed || id !== project) throw Error('revoked');
  };
  const wizard = new SiteAutomationWizard(dir, { assertProject: guard });
  const brief = await wizard.saveSiteAutomation(
    project,
    {
      url: 'https://example.org/items',
      goal: 'Collect synthetic items',
      operations: [{ id: 'collect', title: 'Collect', access: 'read' }],
    },
    0,
  );
  const claims = new SiteTaskClaims(dir, { assertProject: guard });
  const incidents = new SiteRepairIncidents(dir, {
    assertProject: guard,
    drift: {
      async inspectDrift(_p, ref) {
        return {
          state: 'drift',
          projectId: project,
          automationId: brief.id,
          link: ref.link,
          briefRevision: 1,
          connectionId,
          operationId: 'collect',
          base,
          evidenceRef: 'retained-error',
          authorityHash: '1'.repeat(64),
        };
      },
      assertDriftCurrent() {
        guard(project);
      },
    },
  });
  const drift = await incidents.observeDrift(project, {
    automationId: brief.id,
    link: { runId: 'retained-run', stageId: 'collect', executionId: 'error', attempt: 1, cycle: 1 },
  });
  assert.equal(drift.state, 'drift');
  if (drift.state !== 'drift') assert.fail();
  const issued = await incidents.reserveRepair(project, drift.incident.id, 1);
  assert.equal(issued.state, 'assigned');
  if (issued.state !== 'assigned') assert.fail();
  const key = { incidentId: drift.incident.id, cycle: 1, requestKey: issued.claim.identity.requestKey };
  await claims.refreshTerminal(
    project,
    { automationId: brief.id, briefRevision: 1, requestKey: key.requestKey },
    {
      async inspectTerminal(c) {
        return {
          state: 'terminal',
          assignedRunId: c.assignedRunId,
          inputHash: c.inputHash,
          identity: c.identity,
          runRecordHash: '2'.repeat(64),
          outcome: {
            kind: 'verified-package',
            gitSha: candidate.gitSha,
            directory: compileSiteTask(c.input).directory,
            bundleHash: '3'.repeat(64),
            evidenceHash: '4'.repeat(64),
          },
        };
      },
      assertTerminalCurrent() {
        guard(project);
      },
    },
  );
  const connections = new AdapterConnectionStore(dir),
    owner: AdapterContext = { project, source: 'owner', principalId: 'owner' };
  connections.create({
    version: 1,
    connectionId,
    project,
    packageId: 'synthetic-reader',
    ...base,
    destination: 'synthetic',
    accountId: 'synthetic-account',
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
        revision: base.revision,
        destination: 'synthetic',
        operation: 'collect',
        capability: 'site.collect',
        mode: 'automatic',
      },
    ],
    secretRefs: {},
  });
  const mandate: RepairMandate = {
    id: 'mandate-1',
    seq: 1,
    root: base,
    head: reverseHead
      ? {
          gitSha: base.gitSha,
          runtimeHash: base.runtimeHash,
          manifestHash: base.manifestHash,
          digest: base.digest,
          revision: base.revision,
        }
      : base,
    bounds: {
      project,
      automationId: brief.id,
      packageId: 'synthetic-reader',
      connectionId,
      destination: 'synthetic',
      accountId: 'synthetic-account',
      configHash: 'config',
      operationsHash: 'ops',
      secretsHash: createHash('sha256').update(canonical({}), 'utf8').digest('hex'),
      epochHash: epoch,
      verifierPolicyHash: 'read-only',
    },
  };
  const ref: RepairRef = {
    mandateId: mandate.id,
    seq: 1,
    incidentId: key.incidentId,
    cycle: 1,
    base,
    candidate,
    evidenceId: 'checked-evidence',
  };
  const probeInput = Object.freeze({}),
    probeInputHash = hashSiteTaskValue(probeInput);
  let journal = new AdapterJournal(dir, true);
  const recorded = (checkpoint: SiteRepairCheckpoint, receiptId: string): RepairProbeResult | null => {
    const records = journal.list().filter((item) => item.row.call.intent === checkpoint.probeId);
    if (records.length !== 1) return null;
    const item = records[0];
    if (
      item.access !== 'read' ||
      item.row.state !== 'succeeded' ||
      item.row.context.project !== project ||
      item.row.call.connectionId !== connectionId ||
      item.row.call.operation !== 'collect' ||
      item.inputHash !== probeInputHash ||
      hashSiteTaskValue(item.row.call.input) !== probeInputHash ||
      item.digest !== candidate.digest
    )
      return null;
    const value = item.row.output as unknown as RepairProbeResult;
    if (
      value.receiptId !== receiptId ||
      value.probeId !== checkpoint.probeId ||
      value.digest !== candidate.digest ||
      !['passed', 'failed'].includes(value.result)
    )
      return null;
    return structuredClone(value);
  };
  const writeProbe = async (target: RepairProbeTarget): Promise<RepairProbeResult> => {
    const previous = journal.list().find((item) => item.row.call.intent === target.probeId);
    if (previous) {
      if (previous.row.state !== 'succeeded') throw Error('pending');
      return previous.row.output as unknown as RepairProbeResult;
    }
    const key = randomUUID();
    const record: Omit<AdapterJournalRecord, 'version'> = {
      row: {
        key,
        seq: 1,
        state: 'queued',
        context: owner,
        call: { connectionId, revision: candidate.revision, operation: 'collect', input: probeInput, intent: target.probeId },
        artifactIds: [],
      },
      inputHash: probeInputHash,
      config: {},
      digest: candidate.digest,
      policyEpoch: ['1', '1'],
      events: [],
      attempts: [],
      access: 'read',
      destination: 'synthetic',
      capability: 'site.collect',
      packageId: 'synthetic-reader',
      retry: { intervalMs: 0, limit: 0, status: false, idempotency: 'key' },
    };
    journal.create(record);
    if (probeBarrier) await probeBarrier;
    const reply: RepairProbeResult = {
      receiptId: target.receiptId,
      probeId: target.probeId,
      digest: target.candidate.digest,
      connectionEpoch: target.connectionEpoch,
      result,
    };
    const finished = journal.get(key);
    finished.row.state = 'succeeded';
    finished.row.output = reply as unknown as Json;
    finished.attempts = [
      {
        id: randomUUID(),
        method: 'preflight',
        startedAt: '2026-12-07T00:00:00.000Z',
        endedAt: '2026-12-07T00:00:01.000Z',
        code: 'OK',
        result,
      },
    ];
    journal.save(finished);
    return reply;
  };
  const trustPorts: RepairTrustPorts = {
    authorizedOwner: (ctx) => ctx.source === 'owner' && ctx.project === project,
    resolvePreview: async () => structuredClone(mandate),
    currentEpoch: async () => epoch,
    commitAuthority: { epochNow: () => epoch },
    verifier: {
      async verify(_m, value) {
        guard(project);
        assert.deepEqual(value, ref);
      },
      async probe(_receipt, target) {
        return writeProbe(target);
      },
    },
  };
  let actual = new FileRepairTrust(dir, trustPorts);
  await actual.grant(owner, 'preview');
  const trust: RepairTrust = {
    current: (id) => actual.current(id),
    lookup: (id, cycle) => actual.lookup(id, cycle),
    grant: (ctx, id) => actual.grant(ctx, id),
    revoke: (ctx, id, seq) => actual.revoke(ctx, id, seq),
    async activate(value) {
      activateCalls++;
      const receipt = await actual.activate(value);
      if (loseActivate) throw Error('lost activate ACK');
      return receipt;
    },
    async finish(id, probe) {
      finishCalls++;
      if (beforeFinish) throw Error('no dispatch');
      liveFinish++;
      try {
        const receipt = await actual.finish(id, probe);
        if (loseFinish) throw Error('lost finish ACK');
        return receipt;
      } finally {
        liveFinish--;
      }
    },
  };
  const host: SiteRepairContinuationPorts = {
    async inspect() {
      return { state: 'ready', ref: structuredClone(ref) };
    },
    assertCurrent(binding, checkpoint, current) {
      guard(project);
      assert.equal(binding.connectionId, connectionId);
      assert.deepEqual(checkpoint.repairRef, ref);
      assert.equal(current.bounds.epochHash, epoch);
    },
    async finishRecorded(_binding, checkpoint, receipt) {
      guard(project);
      if (liveFinish) return { state: 'held' };
      const cached = recorded(checkpoint, receipt.id);
      if (!cached) return { state: 'held' };
      const cacheOnly = new FileRepairTrust(dir, {
        ...trustPorts,
        verifier: {
          async verify() {
            throw Error('recorded finish cannot activate');
          },
          async probe(current, target) {
            const fresh = recorded(checkpoint, current.id);
            if (
              !fresh ||
              hashSiteTaskValue(fresh) !== hashSiteTaskValue(cached) ||
              fresh.receiptId !== target.receiptId ||
              fresh.probeId !== target.probeId ||
              fresh.digest !== target.candidate.digest ||
              fresh.connectionEpoch !== target.connectionEpoch
            )
              throw Error('cached proof mismatch');
            return fresh;
          },
        },
      });
      return { state: 'receipt', receipt: await cacheOnly.finish(receipt.id, checkpoint.probeId) };
    },
  };
  const controller = (store = incidents) => new SiteRepairContinuation({ store, trust, host });
  t.after(() => {
    journal.close();
    incidents.close();
    claims.close();
    wizard.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    project,
    key,
    ref,
    mandate,
    host,
    trust,
    trustPorts,
    incidents,
    claims,
    connections,
    controller,
    guard,
    counts: () => ({ activateCalls, finishCalls, reads: journal.list().reduce((n, r) => n + r.attempts.length, 0) }),
    setResult(value: 'passed' | 'failed') {
      result = value;
    },
    setLoss(activate: boolean, finish: boolean) {
      loseActivate = activate;
      loseFinish = finish;
    },
    setBeforeFinish(value: boolean) {
      beforeFinish = value;
    },
    setProbeBarrier(value: Promise<void> | null) {
      probeBarrier = value;
    },
    revoke() {
      allowed = false;
      epoch = 'epoch-revoked';
    },
    reopen() {
      journal.close();
      journal = new AdapterJournal(dir, true);
      actual = new FileRepairTrust(dir, trustPorts);
    },
    closeJournal() {
      journal.close();
    },
  };
}

test('default continuation stays disabled; exact prepared ref and probe survive lost activate and finish acknowledgements', async (t) => {
  for (const loss of ['activate', 'finish'] as const)
    await t.test(loss, async (subtest) => {
      const f = await fixture(subtest);
      assert.equal((await new SiteRepairContinuation({ store: f.incidents }).resume(f.project, f.key)).state, 'unavailable');
      f.setLoss(loss === 'activate', loss === 'finish');
      assert.equal((await f.controller().resume(f.project, f.key)).state, 'unknown');
      const before = f.incidents.readCycle(f.project, f.key).checkpoint;
      assert.ok(before);
      f.setLoss(false, false);
      f.reopen();
      const restored = await f.controller().resume(f.project, f.key);
      assert.equal(restored.state, 'active');
      assert.deepEqual(restored.checkpoint?.repairRef, before.repairRef);
      assert.equal(restored.checkpoint?.probeId, before.probeId);
      assert.deepEqual((await f.controller().resume(f.project, f.key)).state, 'active');
      assert.deepEqual(f.counts(), { activateCalls: 1, finishCalls: 1, reads: 1 });
    });
});
test('two handles with a live probe issue one reading and retain the same checkpoint', async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  f.setProbeBarrier(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const second = new SiteRepairIncidents(f.dir, { assertProject: f.guard });
  try {
    const pending = f.controller().resume(f.project, f.key);
    const deadline = Date.now() + 5000;
    while (f.counts().finishCalls === 0 && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.counts().finishCalls, 1);
    const other = await f.controller(second).resume(f.project, f.key);
    assert.equal(other.state, 'held');
    assert.equal(f.counts().finishCalls, 1);
    release();
    assert.equal((await pending).state, 'active');
    assert.equal((await f.controller(second).resume(f.project, f.key)).state, 'active');
    assert.deepEqual(f.counts(), { activateCalls: 1, finishCalls: 1, reads: 1 });
  } finally {
    release();
    second.close();
  }
});
test('probe-issued before dispatch is held and a failed control read rolls back to the original head', async (t) => {
  const f = await fixture(t);
  f.setBeforeFinish(true);
  assert.equal((await f.controller().resume(f.project, f.key)).state, 'unknown');
  const saved = f.incidents.readCycle(f.project, f.key).checkpoint;
  assert.equal(saved?.phase, 'probe-issued');
  f.setBeforeFinish(false);
  f.reopen();
  assert.equal((await f.controller().resume(f.project, f.key)).state, 'held');
  assert.equal(f.counts().reads, 0);
  assert.equal(f.counts().finishCalls, 1);
  const g = await fixture(t);
  g.setResult('failed');
  const rolled = await g.controller().resume(g.project, g.key);
  assert.equal(rolled.state, 'rolled-back');
  if (rolled.state === 'rolled-back') assert.deepEqual(rolled.head, base);
  assert.equal(g.connections.read(g.mandate.bounds.connectionId).revision, base.revision);
});

test('a process crash after a durable read result resumes only through the cache-only verifier, including epoch and input mismatch refusal', async (t) => {
  for (const variant of ['recorded success', 'foreign epoch', 'foreign input'])
    await t.test(variant, async (subtest) => {
      const wrongEpoch = variant === 'foreign epoch',
        wrongInput = variant === 'foreign input';
      const f = await fixture(subtest);
      f.setBeforeFinish(true);
      assert.equal((await f.controller().resume(f.project, f.key)).state, 'unknown');
      f.setBeforeFinish(false);
      const checkpoint = f.incidents.readCycle(f.project, f.key).checkpoint;
      assert.ok(checkpoint);
      const receipt = await f.trust.lookup(f.key.incidentId, 1);
      assert.equal(receipt?.state, 'probing');
      assert.ok(receipt);
      f.closeJournal();
      const trustModule = new URL('./adapters/repair-trust.ts', import.meta.url).href,
        journalModule = new URL('./adapters/journal.ts', import.meta.url).href;
      const script = `import{FileRepairTrust}from${JSON.stringify(trustModule)};import{AdapterJournal}from${JSON.stringify(journalModule)};import{randomUUID,createHash}from'node:crypto';
      const [profile,probeId,receiptId,raw,wrong,foreignInput]=process.argv.slice(1),m=JSON.parse(raw),owner={project:m.bounds.project,source:'owner',principalId:'owner'},input=foreignInput==='true'?{page:'different'}:{};
      const trust=new FileRepairTrust(profile,{authorizedOwner(){return true},resolvePreview:async()=>m,currentEpoch:async()=>m.bounds.epochHash,commitAuthority:{epochNow:()=>m.bounds.epochHash},verifier:{async verify(){throw Error('cache test cannot activate')},async probe(_receipt,target){
        const journal=new AdapterJournal(profile,true),key=randomUUID(),reply={receiptId:target.receiptId,probeId:target.probeId,digest:target.candidate.digest,connectionEpoch:target.connectionEpoch+(wrong==='true'?1:0),result:'passed'};
        journal.create({row:{key,seq:1,state:'succeeded',context:owner,call:{connectionId:m.bounds.connectionId,revision:target.candidate.revision,operation:'collect',input,intent:probeId},artifactIds:[],output:reply},inputHash:createHash('sha256').update(JSON.stringify(input)).digest('hex'),config:{},digest:target.candidate.digest,policyEpoch:['1','1'],events:[],attempts:[{id:randomUUID(),method:'preflight',startedAt:'2026-12-07T00:00:00Z',endedAt:'2026-12-07T00:00:01Z',code:'OK',result:'passed'}],access:'read',destination:m.bounds.destination,capability:'site.collect',packageId:m.bounds.packageId,retry:{intervalMs:0,limit:0,status:false,idempotency:'key'}});
        process.exit(53);
      }}});await trust.finish(receiptId,probeId);process.exit(2);`;
      const child = spawnSync(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          '--input-type=module',
          '-e',
          script,
          f.dir,
          checkpoint.probeId,
          receipt.id,
          JSON.stringify(f.mandate),
          String(wrongEpoch),
          String(wrongInput),
        ],
        { encoding: 'utf8', timeout: 15000 },
      );
      assert.equal(child.status, 53, child.stderr);
      f.reopen();
      const recovered = await f.controller().resume(f.project, f.key);
      assert.equal(recovered.state, wrongEpoch ? 'unknown' : wrongInput ? 'held' : 'active');
      assert.equal(f.counts().reads, 1);
      assert.equal(f.counts().finishCalls, 1);
      const saved = f.incidents.readCycle(f.project, f.key).checkpoint;
      assert.equal(saved?.probeId, checkpoint.probeId);
      assert.deepEqual(saved?.repairRef, checkpoint.repairRef);
      assert.equal(saved?.phase, wrongEpoch || wrongInput ? 'probe-issued' : 'settled');
      if (wrongEpoch) assert.equal((await f.trust.lookup(f.key.incidentId, 1))?.state, 'blocked');
      if (wrongInput) assert.equal((await f.trust.lookup(f.key.incidentId, 1))?.state, 'probing');
    });
});

test('revocation while normal finish returns a durably blocked receipt cannot publish the checkpoint', async (t) => {
  const f = await fixture(t),
    finish = f.trust.finish;
  f.trust.finish = async (id, probe) => {
    await f.trust.revoke({ project: f.project, source: 'owner', principalId: 'owner' }, f.mandate.id, f.mandate.seq);
    const receipt = await finish(id, probe);
    assert.equal(receipt.state, 'blocked');
    f.revoke();
    return receipt;
  };
  assert.deepEqual(await f.controller().resume(f.project, f.key), { state: 'unknown', checkpoint: null });
});

test('inspect permits only the closed ready/unknown/unavailable shapes and cannot certify active without a receipt', async (t) => {
  const f = await fixture(t);
  for (const answer of [null, { state: 'active' }, { state: 'held' }, { state: 'unknown', extra: 'untrusted' }]) {
    f.host.inspect = async () => answer as never;
    assert.deepEqual(await f.controller().resume(f.project, f.key), { state: 'unknown', checkpoint: null });
  }
  for (const state of ['unknown', 'unavailable'] as const) {
    f.host.inspect = async () => ({ state });
    assert.deepEqual(await f.controller().resume(f.project, f.key), { state, checkpoint: null });
  }
  assert.equal(await f.trust.lookup(f.key.incidentId, 1), null);
  assert.deepEqual(f.counts(), { activateCalls: 0, finishCalls: 0, reads: 0 });
});

test('the real stored mandate uses semantic pin equality independently of JSON key order', async (t) => {
  const f = await fixture(t, true),
    current = await f.trust.current(f.ref.mandateId);
  assert.ok(current);
  assert.deepEqual(current.head, f.ref.base);
  assert.notDeepEqual(Object.keys(current.head), Object.keys(f.ref.base));
  assert.equal((await f.controller().resume(f.project, f.key)).state, 'active');
  assert.deepEqual(f.counts(), { activateCalls: 1, finishCalls: 1, reads: 1 });
});

test('foreign references and revocation across inspection cannot publish or issue another action', async (t) => {
  const f = await fixture(t);
  f.host.inspect = async () => ({ state: 'ready', ref: { ...f.ref, incidentId: 'foreign' } });
  assert.equal((await f.controller().resume(f.project, f.key)).state, 'unknown');
  assert.equal(f.counts().activateCalls, 0);
  assert.equal(f.incidents.readCycle(f.project, f.key).checkpoint, null);
  const g = await fixture(t);
  g.setLoss(true, false);
  await g.controller().resume(g.project, g.key);
  g.setLoss(false, false);
  const lookup = g.trust.lookup;
  g.trust.lookup = async (id, cycle) => {
    const receipt = await lookup(id, cycle);
    return receipt ? { ...receipt, ref: { ...receipt.ref, evidenceId: 'foreign' } } : null;
  };
  assert.equal((await g.controller().resume(g.project, g.key)).state, 'unknown');
  assert.equal(g.counts().finishCalls, 0);
  g.trust.lookup = lookup;
  assert.equal((await g.controller().resume(g.project, g.key)).state, 'active');
  const h = await fixture(t);
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
      release = resolve;
    }),
    seen = new Promise<void>((resolve) => {
      entered = resolve;
    });
  h.host.inspect = async () => {
    entered();
    await waiting;
    return { state: 'ready', ref: structuredClone(h.ref) };
  };
  const pending = h.controller().resume(h.project, h.key);
  await seen;
  h.revoke();
  release();
  assert.equal((await pending).state, 'unknown');
  assert.equal(h.counts().activateCalls, 0);
});

test('checkpoint CAS rejects retargeted references and strict async authority, preserving the old ref on failed publication', async (t) => {
  const f = await fixture(t);
  f.setLoss(true, false);
  await f.controller().resume(f.project, f.key);
  f.setLoss(false, false);
  const before = f.incidents.readCycle(f.project, f.key).checkpoint;
  assert.ok(before);
  assert.throws(() => f.incidents.checkpoint(f.project, f.key, before.revision, { ...before, probeId: 'retargeted' }, () => {}), /STALE/);
  for (const guard of [() => false, () => Promise.reject(Error('not sync authority'))]) {
    assert.throws(
      () =>
        f.incidents.checkpoint(
          f.project,
          f.key,
          before.revision,
          { ...before, phase: 'probe-ready', receiptId: randomUUID() },
          guard as never,
        ),
      /ACCESS/,
    );
  }
  assert.deepEqual(f.incidents.readCycle(f.project, f.key).checkpoint, before);
});

test('checkpoint publication denial before commit rolls back; lost publication after commit retains the exact prepared ref', async (t) => {
  const f = await fixture(t),
    binding = f.incidents.readCycle(f.project, f.key).binding;
  const draft = {
    bindingHash: hashSiteTaskValue(binding),
    boundsHash: hashSiteTaskValue(f.mandate.bounds),
    repairRef: f.ref,
    probeId: randomUUID(),
    phase: 'prepared' as const,
    receiptId: null,
  };
  for (const deniedAt of [3, 4]) {
    let calls = 0;
    assert.throws(
      () =>
        f.incidents.checkpoint(f.project, f.key, 0, draft, () => {
          if (++calls === deniedAt) throw Error('revoked');
        }),
      /ACCESS/,
    );
    const saved = f.incidents.readCycle(f.project, f.key).checkpoint;
    if (deniedAt === 3) assert.equal(saved, null);
    else {
      assert.equal(saved?.probeId, draft.probeId);
      assert.deepEqual(saved?.repairRef, f.ref);
      assert.equal(saved?.phase, 'prepared');
    }
  }
  const reopened = new SiteRepairIncidents(f.dir, { assertProject: f.guard });
  try {
    assert.equal(reopened.readCycle(f.project, f.key).checkpoint?.probeId, draft.probeId);
    assert.equal((await f.controller(reopened).resume(f.project, f.key)).state, 'active');
    assert.deepEqual(f.counts(), { activateCalls: 1, finishCalls: 1, reads: 1 });
  } finally {
    reopened.close();
  }
});

test('schema4 copy migrates in the incident domain without changing old history, selection or terminal bytes', async (t) => {
  const f = await fixture(t),
    source = path.join(f.dir, 'site-automations.sqlite'),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-continuation-copy-')),
    file = path.join(dir, 'site-automations.sqlite');
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const digest = () => createHash('sha256').update(fs.readFileSync(source)).digest('hex'),
    original = digest();
  fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
  const db = new DatabaseSync(file);
  try {
    db.exec('ALTER TABLE site_repair_cycles DROP COLUMN checkpoint; UPDATE site_task_schema SET version=4');
    const tables = ['site_briefs', 'site_task_claims', 'site_repair_incidents', 'site_repair_events', 'site_repair_cycles'];
    const columns = tables.map((table) =>
      db
        .prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid')
        .all(table)
        .map((row) => row.name as string),
    );
    const snapshot = () =>
      tables.map((table, i) => db.prepare(`SELECT ${columns[i].join(',')} FROM ${table} ORDER BY ${columns[i].join(',')}`).all());
    const old = snapshot();
    const migrated = new SiteRepairIncidents(dir, { assertProject: f.guard });
    try {
      assert.deepEqual(snapshot(), old);
      assert.equal(db.prepare('SELECT version FROM site_task_schema').get()?.version, 5);
      assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1);
      const current = migrated.readCycle(f.project, f.key);
      assert.equal(current.checkpoint, null);
      assert.deepEqual(current.binding, f.incidents.readCycle(f.project, f.key).binding);
    } finally {
      migrated.close();
    }
    assert.equal(digest(), original);
  } finally {
    db.close();
  }
});
