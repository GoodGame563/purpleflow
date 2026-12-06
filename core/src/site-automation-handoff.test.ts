import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { SqliteBackgroundJournal } from './background/store.js';
import { SiteAutomationWizard } from './sites/automation-wizard.js';
import {
  observeHalt,
  SiteAutomationHandoff,
  SiteHandoffCheckpoints,
  SiteHandoffError,
  type SiteHaltPins,
  type SiteManualHost,
} from './sites/automation-handoff.js';

const dirs: string[] = [];
const resources = new Set<{ close(): void }>();
function close(resource: { close(): void }) {
  resource.close();
  resources.delete(resource);
}
afterEach(() => {
  for (const resource of resources) resource.close();
  resources.clear();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const script = (reason = 'captcha') =>
  JSON.stringify({
    version: 1,
    operation: 'collect',
    access: 'read',
    capability: 'site.read',
    routes: [{ id: 'list', origin: 'https://control.example', path: '/items', method: 'GET', effect: 'read' }],
    steps: [
      { kind: 'request', route: 'list', next: 1 },
      { kind: 'branch', check: 'authentication-needed', yes: 2, no: 3 },
      { kind: 'halt', reason },
      { kind: 'assert', check: 'list-ready', next: 4 },
      { kind: 'done' },
    ],
  });
function pins(reason = 'captcha'): SiteHaltPins {
  const scriptSource = script(reason);
  return {
    briefRevision: 1,
    sourceId: 'control-source',
    sourceRevision: '1.0.0',
    connectionId: 'connection-1',
    connectionRevision: 'revision-1',
    connectionEpoch: 1,
    packageDigest: hash('package'),
    origin: 'https://control.example',
    providerId: 'control-provider',
    accountRef: 'synthetic-account',
    authBindingGeneration: 1,
    scriptSource,
    scriptDigest: hash(scriptSource),
    step: 2,
    issuedOperationKey: 'prior-issued-key',
    link: { runId: 'run-1', cycle: 1, stageId: 'collect', executionId: 'execution-1', attempt: 1 },
    scheduleId: 'schedule-1',
    policyHash: hash('policy'),
  };
}
async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-handoff-'));
  dirs.push(dir);
  const allowed = new Set(['project-a', 'project-b']);
  const guard = (project: string) => {
    if (!allowed.has(project)) throw new Error('revoked');
  };
  const wizard = new SiteAutomationWizard(dir, { assertProject: guard });
  resources.add(wizard);
  const brief = await wizard.saveSiteAutomation(
    'project-a',
    { url: 'https://control.example', goal: 'Проверять новости', operations: [{ id: 'collect', title: 'Сбор', access: 'read' }] },
    0,
  );
  const journal = new SqliteBackgroundJournal(dir);
  resources.add(journal);
  const checkpoints = new SiteHandoffCheckpoints(dir, guard);
  resources.add(checkpoints);
  return { dir, allowed, guard, wizard, brief, journal, checkpoints };
}
const code = (expected: SiteHandoffError['code']) => (error: unknown) => error instanceof SiteHandoffError && error.code === expected;

test('real parsed login/OTP/CAPTCHA halts commit exact pins and idempotently project one existing participation request', async () => {
  const f = await fixture();
  for (const reason of ['login', 'otp', 'captcha']) {
    const brief = await f.wizard.saveSiteAutomation('project-a', { url: f.brief.url, goal: reason, operations: f.brief.operations }, 0);
    const checkpoint = f.checkpoints.commitHalt('project-a', brief.id, 0, pins(reason));
    const request = observeHalt(f.checkpoints, 'project-a', checkpoint.ref, f.journal.participation, 100);
    const repeated = observeHalt(f.checkpoints, 'project-a', checkpoint.ref, f.journal.participation, 101);
    assert.deepEqual(repeated.ref, request.ref);
    assert.equal(request.blocker.reason, 'auth');
    assert.equal(request.blocker.bindingDigest, checkpoint.bindingDigest);
    assert.deepEqual(request.blocker.link, checkpoint.pins.link);
    assert.equal(request.blocker.policyHash, checkpoint.pins.policyHash);
    assert.equal(request.blocker.scheduleId, checkpoint.pins.scheduleId);
    assert.equal(checkpoint.reason, reason);
    assert.deepEqual(f.checkpoints.commitHalt('project-a', brief.id, checkpoint.ref.expectedRevision, pins(reason)), checkpoint);
  }
  assert.equal(f.journal.participation.list('project-a', 102).length, 3);
});
test('restart in the checkpoint-to-request gap recovers the same checkpoint and ref without another effect or request', async () => {
  const f = await fixture();
  const checkpoint = f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins());
  close(f.checkpoints);
  close(f.journal);
  const first = new SiteHandoffCheckpoints(f.dir, f.guard);
  resources.add(first);
  const journal = new SqliteBackgroundJournal(f.dir);
  resources.add(journal);
  assert.deepEqual(first.current('project-a', checkpoint.ref), checkpoint);
  const request = observeHalt(first, 'project-a', checkpoint.ref, journal.participation, 100);
  close(first);
  close(journal);
  const second = new SiteHandoffCheckpoints(f.dir, f.guard);
  resources.add(second);
  const reopened = new SqliteBackgroundJournal(f.dir);
  resources.add(reopened);
  const repeated = observeHalt(second, 'project-a', checkpoint.ref, reopened.participation, 101);
  assert.deepEqual(repeated.ref, request.ref);
  assert.equal(reopened.participation.list('project-a', 102).length, 1);
  assert.equal(second.current('project-a', checkpoint.ref).pins.issuedOperationKey, 'prior-issued-key');
});
test('new run and changed rights/script pins supersede the old request and reject stale CAS/reference', async () => {
  const f = await fixture();
  const a = f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins());
  const original = observeHalt(f.checkpoints, 'project-a', a.ref, f.journal.participation, 100);
  await f.wizard.saveSiteAutomation(
    'project-a',
    { id: f.brief.id, url: f.brief.url, goal: 'Обновлённая заявка', operations: f.brief.operations },
    1,
  );
  const nextPins = {
    ...pins(),
    briefRevision: 2,
    connectionEpoch: 2,
    policyHash: hash('new-policy'),
    link: { ...pins().link, runId: 'run-2', executionId: 'execution-2' },
  };
  const b = f.checkpoints.commitHalt('project-a', f.brief.id, 1, nextPins);
  assert.notEqual(a.ref.checkpointId, b.ref.checkpointId);
  assert.equal(b.sourceSeq, 2);
  const replacement = observeHalt(f.checkpoints, 'project-a', b.ref, f.journal.participation, 101);
  assert.notEqual(replacement.ref.id, original.ref.id);
  assert.equal(f.journal.participation.list('project-a', 102).find((row) => row.ref.id === original.ref.id)?.state, 'superseded');
  assert.throws(() => observeHalt(f.checkpoints, 'project-a', a.ref, f.journal.participation, 103), code('STALE'));
  assert.throws(() => f.checkpoints.commitHalt('project-a', f.brief.id, 1, pins()), code('STALE'));
  assert.throws(
    () => f.checkpoints.commitHalt('project-a', f.brief.id, 2, pins()),
    code('STALE'),
    'an old execution/step cannot be resurrected',
  );
  const changed = f.checkpoints.commitHalt('project-a', f.brief.id, 2, { ...nextPins, policyHash: hash('another-policy') });
  assert.equal(changed.ref.checkpointId, b.ref.checkpointId);
  assert.equal(changed.ref.expectedRevision, 3);
  assert.notEqual(changed.bindingDigest, b.bindingDigest);
});
test('no host preserves the request and denies all program actions; open/recheck cannot resolve it', async () => {
  const f = await fixture();
  const checkpoint = f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins());
  const handoff = new SiteAutomationHandoff(f.checkpoints, f.journal.participation);
  const view = handoff.view('project-a', checkpoint.ref, 100);
  assert.equal(view.manualSession, 'unavailable');
  assert.equal(view.program, 'held');
  assert.equal(view.resume, 'unavailable');
  let actions = 0;
  assert.throws(() => {
    handoff.assertProgramMayContinue('project-a', checkpoint.ref);
    actions++;
  }, code('MANUAL_WAITING'));
  assert.equal(actions, 0);
  assert.equal(await handoff.openManual('project-a', checkpoint.ref, view.request.ref, 101), 'unavailable');
  assert.equal(await handoff.recheckManual('project-a', checkpoint.ref, view.request.ref, 102), 'unavailable');
  assert.equal(handoff.view('project-a', checkpoint.ref, 103).request.state, 'open');
  assert.equal(f.journal.participation.list('project-a', 103)[0].decisions.length, 0);
});
test('reference-only callbacks do not grant resume, reject forged request and hold after revocation or a changed checkpoint', async () => {
  const f = await fixture();
  const checkpoint = f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins());
  let opens = 0,
    checks = 0;
  const host: SiteManualHost = {
    async openManual(_project, ref) {
      opens++;
      assert.equal(Object.isFrozen(ref), true);
      return 'opened';
    },
    async recheckManual() {
      checks++;
      return 'verified' as never;
    },
  };
  const handoff = new SiteAutomationHandoff(f.checkpoints, f.journal.participation, host);
  const view = handoff.view('project-a', checkpoint.ref, 100);
  assert.equal(await handoff.openManual('project-a', checkpoint.ref, { ...view.request.ref, version: 9 }, 101), 'unknown');
  assert.equal(opens, 0);
  assert.equal(await handoff.openManual('project-a', checkpoint.ref, view.request.ref, 102), 'opened');
  assert.equal(await handoff.recheckManual('project-a', checkpoint.ref, view.request.ref, 103), 'unknown');
  assert.equal(checks, 1);
  assert.equal(handoff.view('project-a', checkpoint.ref, 104).request.state, 'open');
  assert.throws(() => handoff.assertProgramMayContinue('project-a', checkpoint.ref), code('MANUAL_WAITING'));
  f.allowed.delete('project-a');
  assert.equal(await handoff.openManual('project-a', checkpoint.ref, view.request.ref, 105), 'unknown');
  assert.equal(await handoff.recheckManual('project-a', checkpoint.ref, view.request.ref, 106), 'unknown');
  assert.deepEqual([opens, checks], [1, 1]);
});
test('pending host result cannot validate a newly replaced checkpoint or settle the old request', async () => {
  const f = await fixture();
  const checkpoint = f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins());
  let resolve!: (value: 'waiting') => void;
  const host: SiteManualHost = {
    async openManual() {
      return 'opened';
    },
    recheckManual: () =>
      new Promise((done) => {
        resolve = done;
      }),
  };
  const handoff = new SiteAutomationHandoff(f.checkpoints, f.journal.participation, host);
  const view = handoff.view('project-a', checkpoint.ref, 100);
  const pending = handoff.recheckManual('project-a', checkpoint.ref, view.request.ref, 101);
  const replacement = f.checkpoints.commitHalt('project-a', f.brief.id, 1, { ...pins(), connectionEpoch: 2 });
  resolve('waiting');
  assert.equal(await pending, 'unknown');
  assert.equal(handoff.view('project-a', replacement.ref, 102).request.state, 'open');
  assert.equal(f.journal.participation.list('project-a', 102).find((row) => row.ref.id === view.request.ref.id)?.state, 'superseded');
});
test('a copied existing profile keeps briefs and participation history when checkpoint storage is introduced', async () => {
  const original = fs.mkdtempSync(path.join(os.tmpdir(), 'site-handoff-old-'));
  dirs.push(original);
  const guard = () => undefined;
  const oldWizard = new SiteAutomationWizard(original, { assertProject: guard });
  resources.add(oldWizard);
  const brief = await oldWizard.saveSiteAutomation(
    'project-a',
    { url: 'https://control.example', goal: 'Сохранённая заявка', operations: [{ id: 'collect', title: 'Сбор', access: 'read' }] },
    0,
  );
  const oldJournal = new SqliteBackgroundJournal(original);
  resources.add(oldJournal);
  const request = oldJournal.participation.observe(
    { project: 'project-a', kind: 'adapter', id: 'existing-operation' },
    12,
    { reason: 'auth', bindingDigest: hash('previous-binding'), link: pins().link, scheduleId: null, policyHash: null, expiresAt: null },
    100,
  )!;
  close(oldJournal);
  close(oldWizard);
  const sourceBytes = fs.readFileSync(path.join(original, 'site-automations.sqlite'));
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'site-handoff-copy-'));
  dirs.push(copy);
  for (const file of ['site-automations.sqlite', 'background.sqlite', 'owner.sqlite'])
    fs.copyFileSync(path.join(original, file), path.join(copy, file));
  const wizard = new SiteAutomationWizard(copy, { assertProject: guard });
  resources.add(wizard);
  const checkpoints = new SiteHandoffCheckpoints(copy, guard);
  resources.add(checkpoints);
  const journal = new SqliteBackgroundJournal(copy);
  resources.add(journal);
  assert.deepEqual(await wizard.listSiteAutomations('project-a'), [brief]);
  assert.deepEqual(journal.participation.list('project-a', 101)[0].ref, request.ref);
  const checkpoint = checkpoints.commitHalt('project-a', brief.id, 0, pins());
  observeHalt(checkpoints, 'project-a', checkpoint.ref, journal.participation, 102);
  assert.equal(journal.participation.list('project-a', 103).length, 2);
  assert.deepEqual(
    fs.readFileSync(path.join(original, 'site-automations.sqlite')),
    sourceBytes,
    'trial on copy did not mutate the source profile',
  );
});
test('non-auth script steps, altered script hashes, foreign projects and persisted corruption fail closed', async () => {
  const f = await fixture();
  for (const invalid of [{ ...pins(), step: 0 }, { ...pins('drift') }, { ...pins(), scriptDigest: hash('not-the-script') }])
    assert.throws(() => f.checkpoints.commitHalt('project-a', f.brief.id, 0, invalid), code('INVALID'));
  const checkpoint = f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins());
  assert.throws(() => f.checkpoints.current('project-b', checkpoint.ref), code('STALE'));
  const db = new DatabaseSync(path.join(f.dir, 'site-automations.sqlite'));
  try {
    db.prepare('UPDATE site_handoff_checkpoints SET step=4').run();
  } finally {
    db.close();
  }
  assert.throws(() => f.checkpoints.current('project-a', checkpoint.ref), code('CORRUPT'));
  assert.equal(f.journal.participation.list('project-a', 100).length, 0);
});
test('lost commit acknowledgement recovers by execution/script/step and replays the original expected revision', async () => {
  const f = await fixture();
  f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins()); // caller loses the generated ref before observe
  close(f.checkpoints);
  const reopened = new SiteHandoffCheckpoints(f.dir, f.guard);
  resources.add(reopened);
  const recovered = reopened.recoverHalt('project-a', f.brief.id, {
    executionId: pins().link.executionId,
    scriptDigest: pins().scriptDigest,
    step: 2,
  });
  assert.deepEqual(reopened.commitHalt('project-a', f.brief.id, 0, pins()), recovered);
  const first = observeHalt(reopened, 'project-a', recovered.ref, f.journal.participation, 100);
  const again = reopened.recoverHalt('project-a', f.brief.id, {
    executionId: pins().link.executionId,
    scriptDigest: pins().scriptDigest,
    step: 2,
  });
  assert.deepEqual(observeHalt(reopened, 'project-a', again.ref, f.journal.participation, 101).ref, first.ref);
  assert.equal(f.journal.participation.list('project-a', 101).length, 1);
});
test('a foreign automation or invented/obsolete brief revision cannot create or expose a checkpoint', async () => {
  const f = await fixture();
  assert.throws(() => f.checkpoints.commitHalt('project-b', f.brief.id, 0, pins()), code('STALE'));
  assert.throws(() => f.checkpoints.commitHalt('project-a', f.brief.id, 0, { ...pins(), briefRevision: 99 }), code('STALE'));
  const checkpoint = f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins());
  await f.wizard.saveSiteAutomation(
    'project-a',
    { id: f.brief.id, url: f.brief.url, goal: 'Новая версия', operations: f.brief.operations },
    1,
  );
  assert.throws(() => f.checkpoints.current('project-a', checkpoint.ref), code('STALE'));
  assert.throws(() => f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins()), code('STALE'));
  assert.equal(f.journal.participation.list('project-b', 100).length, 0);
});
test('metadata updates cannot erase an issued key and later executions retain all issued-key lineage', async () => {
  const f = await fixture();
  const checkpoint = f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins());
  const request = observeHalt(f.checkpoints, 'project-a', checkpoint.ref, f.journal.participation, 100);
  assert.throws(
    () => f.checkpoints.commitHalt('project-a', f.brief.id, 1, { ...pins(), connectionEpoch: 2, issuedOperationKey: null }),
    code('STALE'),
  );
  assert.deepEqual(f.checkpoints.current('project-a', checkpoint.ref), checkpoint);
  assert.equal(f.journal.participation.list('project-a', 101)[0].state, 'open');
  const next = f.checkpoints.commitHalt('project-a', f.brief.id, 1, {
    ...pins(),
    issuedOperationKey: null,
    link: { ...pins().link, executionId: 'execution-2', runId: 'run-2' },
  });
  assert.deepEqual(next.issuedOperationKeys, ['prior-issued-key']);
  assert.equal(observeHalt(f.checkpoints, 'project-a', next.ref, f.journal.participation, 102).state, 'open');
  assert.equal(f.journal.participation.list('project-a', 103).find((row) => row.ref.id === request.ref.id)?.state, 'superseded');
});
test('caller mutation cannot retarget an in-flight open or recheck to a replacement checkpoint/request', async () => {
  for (const action of ['openManual', 'recheckManual'] as const) {
    const f = await fixture();
    const checkpoint = f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins());
    let release!: () => void;
    const pause = () =>
      new Promise<void>((done) => {
        release = done;
      });
    const host: SiteManualHost = {
      async openManual(_project, ref) {
        assert.equal(Object.isFrozen(ref), true);
        await pause();
        return 'opened';
      },
      async recheckManual(_project, ref) {
        assert.equal(Object.isFrozen(ref), true);
        await pause();
        return 'waiting';
      },
    };
    const handoff = new SiteAutomationHandoff(f.checkpoints, f.journal.participation, host);
    const view = handoff.view('project-a', checkpoint.ref, 100);
    const callerRef = { ...checkpoint.ref },
      callerRequest = { ...view.request.ref };
    const pending = handoff[action]('project-a', callerRef, callerRequest, 101);
    const replacement = f.checkpoints.commitHalt('project-a', f.brief.id, 1, { ...pins(), connectionEpoch: 2 });
    const next = handoff.view('project-a', replacement.ref, 102);
    Object.assign(callerRef, replacement.ref);
    Object.assign(callerRequest, next.request.ref);
    release();
    assert.equal(await pending, 'unknown');
    assert.equal(handoff.view('project-a', replacement.ref, 103).request.state, 'open');
    assert.throws(() => handoff.assertProgramMayContinue('project-a', replacement.ref), code('MANUAL_WAITING'));
  }
});
test('legacy checkpoint payloads reopen with retained issued lineage and the original participation binding', async () => {
  const f = await fixture();
  const checkpoint = f.checkpoints.commitHalt('project-a', f.brief.id, 0, pins());
  const legacy = {
    ...checkpoint,
    bindingDigest: hash(
      JSON.stringify(['project-a', f.brief.id, checkpoint.ref.checkpointId, checkpoint.ref.expectedRevision, checkpoint.pins]),
    ),
  } as Partial<typeof checkpoint>;
  delete legacy.issuedOperationKeys;
  const db = new DatabaseSync(path.join(f.dir, 'site-automations.sqlite'));
  try {
    db.prepare('UPDATE site_handoff_checkpoints SET payload=?').run(JSON.stringify(legacy));
  } finally {
    db.close();
  }
  const restored = f.checkpoints.current('project-a', checkpoint.ref);
  assert.deepEqual(restored.issuedOperationKeys, ['prior-issued-key']);
  const request = observeHalt(f.checkpoints, 'project-a', restored.ref, f.journal.participation, 100);
  close(f.checkpoints);
  const reopened = new SiteHandoffCheckpoints(f.dir, f.guard);
  resources.add(reopened);
  assert.deepEqual(observeHalt(reopened, 'project-a', restored.ref, f.journal.participation, 101).ref, request.ref);
});
test('multiple legacy executions contribute their keys without rewriting the active binding or importing foreign scope', async () => {
  const f = await fixture();
  const other = await f.wizard.saveSiteAutomation(
    'project-a',
    { url: f.brief.url, goal: 'Другая автоматизация', operations: f.brief.operations },
    0,
  );
  const foreign = await f.wizard.saveSiteAutomation(
    'project-b',
    { url: f.brief.url, goal: 'Другой проект', operations: f.brief.operations },
    0,
  );
  const db = new DatabaseSync(path.join(f.dir, 'site-automations.sqlite'));
  const legacy = (project: string, automationId: string, revision: number, key: string) => {
    const ref = { automationId, checkpointId: `legacy-${project}-${revision}-${key}`, expectedRevision: revision };
    const p = {
      ...pins(),
      issuedOperationKey: key,
      link: { ...pins().link, executionId: `legacy-execution-${key}`, runId: `legacy-run-${key}` },
    };
    const payload = {
      projectId: project,
      ref,
      sourceSeq: revision,
      bindingDigest: hash(JSON.stringify([project, automationId, ref.checkpointId, revision, p])),
      pins: p,
      reason: 'captcha',
    };
    db.prepare(
      'INSERT INTO site_handoff_checkpoints(project,automation,checkpoint_id,revision,execution_id,script_digest,step,payload) VALUES(?,?,?,?,?,?,?,?)',
    ).run(project, automationId, ref.checkpointId, revision, p.link.executionId, p.scriptDigest, p.step, JSON.stringify(payload));
    return payload;
  };
  try {
    legacy('project-a', f.brief.id, 1, 'issued-A');
    const b = legacy('project-a', f.brief.id, 2, 'issued-B');
    legacy('project-a', other.id, 1, 'other-automation-key');
    legacy('project-b', foreign.id, 1, 'other-project-key');
    const before = db
      .prepare('SELECT payload FROM site_handoff_checkpoints WHERE project=? AND automation=? ORDER BY revision')
      .all('project-a', f.brief.id);
    const oldRequest = f.journal.participation.observe(
      { project: 'project-a', kind: 'adapter', id: `site-handoff:${hash(f.brief.id)}` },
      2,
      {
        reason: 'auth',
        bindingDigest: b.bindingDigest,
        link: b.pins.link,
        scheduleId: b.pins.scheduleId,
        policyHash: b.pins.policyHash,
        expiresAt: null,
      },
      100,
    )!;
    const recovered = f.checkpoints.recoverHalt('project-a', f.brief.id, {
      executionId: b.pins.link.executionId,
      scriptDigest: b.pins.scriptDigest,
      step: b.pins.step,
    });
    assert.deepEqual(recovered.issuedOperationKeys, ['issued-A', 'issued-B']);
    assert.equal(recovered.bindingDigest, b.bindingDigest);
    assert.deepEqual(observeHalt(f.checkpoints, 'project-a', recovered.ref, f.journal.participation, 101).ref, oldRequest.ref);
    assert.deepEqual(
      db
        .prepare('SELECT payload FROM site_handoff_checkpoints WHERE project=? AND automation=? ORDER BY revision')
        .all('project-a', f.brief.id),
      before,
      'restoration did not rewrite historical bindings',
    );
    const next = f.checkpoints.commitHalt('project-a', f.brief.id, 2, {
      ...pins(),
      issuedOperationKey: 'issued-C',
      link: { ...pins().link, executionId: 'legacy-execution-C', runId: 'legacy-run-C' },
    });
    assert.deepEqual(next.issuedOperationKeys, ['issued-A', 'issued-B', 'issued-C']);
    assert.equal(
      f.journal.participation.list('project-a', 102).find((row) => row.ref.id === oldRequest.ref.id)?.state,
      'open',
      'new checkpoint does not decide the old external outcome',
    );
    const stored = JSON.parse(
      (db.prepare('SELECT payload FROM site_handoff_checkpoints WHERE checkpoint_id=?').get(next.ref.checkpointId) as { payload: string })
        .payload,
    );
    assert.deepEqual(stored.issuedOperationKeys, next.issuedOperationKeys);
    assert.equal(
      stored.bindingDigest,
      hash(JSON.stringify(['project-a', f.brief.id, next.ref.checkpointId, 3, next.pins, next.issuedOperationKeys])),
    );
    db.prepare("UPDATE site_handoff_checkpoints SET payload='{}' WHERE project=? AND automation=? AND revision=1").run(
      'project-a',
      f.brief.id,
    );
    assert.throws(
      () => f.checkpoints.current('project-a', next.ref),
      code('CORRUPT'),
      'invalid historical lineage is not silently discarded',
    );
  } finally {
    db.close();
  }
});
