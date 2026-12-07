import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { HarnessService } from './harness.js';
import { Orchestrator } from './orchestrator.js';
import { ProjectMembersService } from './services/project-members.js';
import type { HarnessNotificationStore } from './background/notification-delivery.js';
import type { CoreSettings, HarnessRun, HarnessWindowsEnvelope, HarnessArtifactProof } from './types.js';

async function fixture(t: test.TestContext, worktree = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notification-host-'));
  const project = path.join(root, 'project'),
    dataDir = path.join(root, 'profile');
  const seed = worktree ? path.join(root, 'seed') : project;
  fs.mkdirSync(seed);
  const env = { ...process.env };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: seed, env, windowsHide: true, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(seed, 'README.md'), 'Notification host fixture');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial');
  if (worktree) git('worktree', 'add', '--detach', project, 'HEAD');
  const members = new ProjectMembersService(dataDir, 'git', env);
  const registration = await members.attachProject(project);
  const service = new HarnessService(dataDir, env);
  const started = await service.start(project, 'Synthetic owner report', {
    version: 1,
    name: 'Notification host',
    stages: [
      {
        id: 'review',
        title: 'Review',
        role: 'reviewer',
        kind: 'external',
        timeoutMs: 1000,
        profile: { model: 'gpt-6.2-astra', effort: 'low', instructions: 'Synthetic fixture', skills: [], tools: [] },
      },
    ],
  });
  let saved: HarnessRun | null = null;
  for (let n = 0; n < 100; n++) {
    saved = await service.get(started.id);
    if (saved?.status === 'waiting') break;
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(saved?.status, 'waiting');
  const exe = fileURLToPath(new URL('../../app/native-bin/win32-x64/ProcessOwner.exe', import.meta.url));
  const sent: HarnessWindowsEnvelope[] = [];
  let models = 0;
  const opened: Orchestrator[] = [];
  const open = (send?: (input: HarnessWindowsEnvelope) => Promise<'delivered' | 'failed' | 'unknown'>) => {
    const core = new Orchestrator({
      dataDir,
      promptsDir: path.resolve('prompts'),
      env,
      getSettings: () => ({ toolPaths: { git: 'git' }, enabledAgents: ['codex'], agentTimeoutMin: 1 }) as CoreSettings,
      background: {
        profileId: randomUUID(),
        ownerBinary: { exe, sha256: createHash('sha256').update(fs.readFileSync(exe)).digest('hex') },
      },
      windowsNotifications: {
        available: async () => true,
        send: async (input) => {
          sent.push(input);
          return send ? send(input) : 'delivered';
        },
      },
      runners: {
        codex: async () => {
          models++;
          throw new Error('No model is permitted in notification control');
        },
      },
    });
    opened.push(core);
    return core;
  };
  t.after(async () => {
    for (const core of opened) {
      await core.closeBackground();
      core.kernel.closeMemoryServices();
    }
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('notification-host-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, project, dataDir, members, registration, saved: saved!, open, sent, models: () => models };
}

test('real Core recovers saved owner wait, navigates exact row, dispatches once and preserves delivered after restart', async (t) => {
  const f = await fixture(t);
  let core = f.open();
  assert.equal((await core.getHarnessNotifications(f.project)).requests.length, 0);
  await core.recoverBackground();
  const view = await core.getHarnessNotifications(f.project);
  assert.equal(view.requests.length, 1);
  assert.deepEqual((await core.getHarnessNotifications(f.project.replaceAll('\\', '/'))).requests, view.requests);
  const request = view.requests[0];
  assert.deepEqual(await core.openHarnessNotification(f.project, request.ref), {
    projectPath: f.project,
    runId: f.saved.id,
    cycle: 1,
    executionId: request.blocker.link!.executionId,
  });
  assert.equal(f.sent.length, 0);
  await core.configureHarnessNotifications(f.project, 0, {
    center: true,
    windows: true,
    telegramEnabled: false,
    telegramConnectionId: null,
  });
  assert.equal(f.sent.length, 0);
  await core.tickBackground();
  await core.tickBackground();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(Object.keys(f.sent[0]).sort(), ['requestId', 'requestVersion', 'text']);
  assert.equal(f.sent[0].text, 'Harness: требуется ваше участие. Откройте центр запросов.');
  assert.equal((await core.getHarnessNotifications(f.project)).deliveries.find((row) => row.channel === 'windows')?.state, 'delivered');
  // Synthetic retained history: navigation remains read-only after the waiting row is no longer active.
  const savedFile = path.join(f.dataDir, 'harness', 'runs', f.saved.id + '.json');
  const historical = JSON.parse(fs.readFileSync(savedFile, 'utf8')) as HarnessRun;
  historical.status = 'passed';
  historical.attempts[0].stages[0].status = 'passed';
  fs.writeFileSync(savedFile, JSON.stringify(historical));
  await core.recoverBackground();
  const retained = (await core.getHarnessNotifications(f.project)).requests.find((item) => item.ref.id === request.ref.id)!;
  assert.notEqual(retained.state, 'open');
  const historyTarget = await core.openHarnessNotification(f.project, retained.ref);
  assert.ok('runId' in historyTarget);
  assert.equal(historyTarget.runId, f.saved.id);
  await core.closeBackground();
  core.kernel.closeMemoryServices();
  core = f.open();
  await core.recoverBackground();
  await core.tickBackground();
  assert.equal(f.sent.length, 1);
  assert.equal(f.models(), 0);
  await assert.rejects(core.openHarnessNotification(f.project, request.ref));
  await assert.rejects(core.openHarnessNotification(f.project, { ...retained.ref, version: retained.ref.version + 1 }));
});

test('private Core artifact navigation uses exact persisted attempt/current project and never allocates a lease', async (t) => {
  const f = await fixture(t),
    core = f.open();
  await core.recoverBackground();
  const request = (await core.getHarnessNotifications(f.project)).requests[0];
  const file = path.join(f.dataDir, 'harness', 'runs', f.saved.id + '.json');
  const run = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessRun;
  fs.writeFileSync(path.join(f.project, 'report.txt'), 'synthetic artifact');
  run.attempts[0].stages[0].artifacts = ['report.txt'];
  fs.writeFileSync(file, JSON.stringify(run));
  const command = {
    action: 'artifact' as const,
    runId: run.id,
    cycle: 1,
    executionId: request.blocker.link!.executionId,
    artifactIndex: 0,
  };
  const proof = core.harnessOwner(command) as HarnessArtifactProof;
  assert.equal(proof.path, fs.realpathSync.native(path.join(f.project, 'report.txt')));
  assert.equal(proof.ino, String(fs.lstatSync(proof.path, { bigint: true }).ino));
  assert.equal(fs.existsSync(path.join(f.dataDir, 'project-leases.json')), false);
  assert.throws(() => core.harnessOwner({ ...command, cycle: 2 }), /HARNESS_ARTIFACT_UNAVAILABLE/);
  fs.writeFileSync(path.join(f.root, 'outside.txt'), 'outside');
  run.attempts[0].stages[0].artifacts = ['../outside.txt'];
  fs.writeFileSync(file, JSON.stringify(run));
  assert.throws(() => core.harnessOwner(command), /HARNESS_ARTIFACT_UNAVAILABLE/);
  const access = f.members.getProjectAccess(f.registration.projectId);
  await f.members.saveProjectAccess(f.registration.projectId, access.memberVersion, access.accessVersion, {});
  const lease = (core as unknown as { notificationAuthority(project: string): { assertCurrent(): void } }).notificationAuthority(f.project);
  await f.members.saveProjectAccess(f.registration.projectId, access.memberVersion, access.accessVersion + 1, {});
  assert.throws(() => lease.assertCurrent(), /NOTIFICATION_PROJECT_DENIED/);
  assert.equal(f.models(), 0);
  assert.equal(f.sent.length, 0);
});

test('projection failure is visible without erasing a saved question, and the existing internal tick retries only projection', async (t) => {
  const f = await fixture(t),
    core = f.open();
  const notifications = (core as unknown as { notificationJournal: { notifications: HarnessNotificationStore } }).notificationJournal
    .notifications;
  const original = notifications.projectionSequence;
  notifications.projectionSequence = () => {
    throw new Error('Synthetic SQLite projection failure');
  };
  await core.recoverBackground();
  await assert.rejects(core.getHarnessNotifications(f.project), /PARTICIPATION_PROJECTION_UNAVAILABLE/);
  assert.notEqual(core.nextBackgroundDue(), null);
  assert.equal(core.harness.savedRun(f.saved.id)?.status, 'waiting');
  assert.equal(f.sent.length, 0);
  notifications.projectionSequence = original;
  await core.tickBackground();
  assert.equal((await core.getHarnessNotifications(f.project)).requests.length, 1);
  assert.equal(f.sent.length, 0);
  assert.equal(f.models(), 0);
});

test('Core shutdown drains an already issued notification acknowledgement before closing the shared journal', async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  const acknowledged = new Promise<'delivered'>((resolve) => {
    release = () => resolve('delivered');
  });
  let core = f.open(() => acknowledged);
  await core.recoverBackground();
  await core.configureHarnessNotifications(f.project, 0, {
    center: true,
    windows: true,
    telegramEnabled: false,
    telegramConnectionId: null,
  });
  const tick = core.tickBackground();
  for (let n = 0; n < 100 && f.sent.length === 0; n++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.sent.length, 1);
  const closing = core.closeBackground();
  release();
  await Promise.all([tick, closing]);
  core.kernel.closeMemoryServices();
  core = f.open();
  await core.recoverBackground();
  assert.equal((await core.getHarnessNotifications(f.project)).deliveries.find((row) => row.channel === 'windows')?.state, 'delivered');
  await core.tickBackground();
  assert.equal(f.sent.length, 1);
  assert.equal(f.models(), 0);
});

test('cheap due checks never authorize a changed Git association at the public read or Windows boundary', async (t) => {
  const f = await fixture(t, true),
    core = f.open();
  await core.recoverBackground();
  await core.configureHarnessNotifications(f.project, 0, {
    center: true,
    windows: true,
    telegramEnabled: false,
    telegramConnectionId: null,
  });
  const pointer = path.join(f.project, '.git'),
    original = fs.readFileSync(pointer);
  const other = path.join(f.root, 'other');
  fs.mkdirSync(other);
  execFileSync('git', ['init', '-q'], { cwd: other, windowsHide: true });
  fs.unlinkSync(pointer);
  fs.writeFileSync(pointer, `gitdir: ${path.join(other, '.git')}\n`);
  // The cheap check intentionally proves only the unchanged registered directory identities.
  f.members.verifyMemberPhysical(f.registration.members[0]);
  await assert.rejects(core.getHarnessNotifications(f.project), /NOTIFICATION_PROJECT_UNAVAILABLE/);
  await core.tickBackground();
  assert.equal(f.sent.length, 0);
  fs.unlinkSync(pointer);
  fs.writeFileSync(pointer, original);
  assert.equal((await core.getHarnessNotifications(f.project)).requests.length, 1);
  assert.equal(f.models(), 0);
});

test('one unreadable run is isolated, never sends, and re-enters notification projection only after source recovery', async (t) => {
  const f = await fixture(t);
  let core = f.open();
  await core.recoverBackground();
  await core.configureHarnessNotifications(f.project, 0, {
    center: true,
    windows: true,
    telegramEnabled: false,
    telegramConnectionId: null,
  });
  const file = path.join(f.dataDir, 'harness', 'runs', f.saved.id + '.json'),
    original = fs.readFileSync(file);
  await core.closeBackground();
  core.kernel.closeMemoryServices();
  fs.writeFileSync(file, '{');
  core = f.open();
  await core.recoverBackground();
  await core.tickBackground();
  const blocked = await core.getHarnessNotifications(f.project);
  assert.equal(blocked.requests.length, 0);
  assert.equal(blocked.projectionError, 'PARTICIPATION_PROJECTION_UNAVAILABLE');
  assert.equal(f.sent.length, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  fs.writeFileSync(file, original);
  await core.tickBackground();
  const restored = await core.getHarnessNotifications(f.project);
  assert.equal(restored.requests.length, 1);
  assert.equal(restored.projectionError, null);
  assert.equal(f.sent.length, 1);
  assert.equal(f.models(), 0);
});

test('the real outer timer preserves A deadline while B is locally offline; storage errors remain observable', async (t) => {
  const { createBackgroundTimer } = await import(new URL('../../app/src/main/background-timer.ts', import.meta.url).href);
  const f = await fixture(t),
    core = f.open();
  await core.recoverBackground();
  await core.tickBackground();
  fs.writeFileSync(path.join(f.project, 'script.py'), 'print("not executed")\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: f.project, windowsHide: true, stdio: 'ignore' });
  git('add', 'script.py');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'future timer');
  const interpreter = path.join(f.root, 'python.exe');
  fs.writeFileSync(interpreter, 'never executed');
  await core.saveHarnessWorkflow(f.project, {
    version: 2,
    name: 'future',
    stages: [
      {
        id: 'p',
        title: 'program',
        role: 'checks',
        kind: 'program',
        command: interpreter,
        args: ['script.py'],
        isolation: 'trusted-host',
        timeoutMs: 1000,
      },
    ],
    edges: [],
  });
  const preview = await core.previewBackgroundSchedule(f.project, 'future'),
    due = Date.now() + 600000;
  await core.saveBackgroundSchedule(
    f.project,
    { id: randomUUID(), revision: 1, enabled: true, firstDue: due, periodMs: 60000, timeZone: 'UTC' },
    null,
    preview,
    'allowExact',
  );
  const other = path.join(f.root, 'other');
  execFileSync('git', ['clone', '-q', '--local', f.project, other], { windowsHide: true, stdio: 'ignore' });
  await f.members.attachProject(other);
  const service = new HarnessService(f.dataDir, process.env),
    otherRun = await service.start(other, 'other wait', f.saved.workflow);
  for (let n = 0; n < 100; n++) {
    if ((await service.get(otherRun.id))?.status === 'waiting') break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  await core.recoverBackground();
  await core.configureHarnessNotifications(other, 0, { center: true, windows: true, telegramEnabled: false, telegramConnectionId: null });
  const timers = new Map<number, number>(),
    reports: unknown[] = [];
  let sequence = 0;
  const timer = createBackgroundTimer(
    core,
    {
      now: Date.now,
      set: (ms: number) => {
        timers.set(++sequence, ms);
        return sequence;
      },
      clear: (id: number) => timers.delete(id),
    },
    (error: unknown) => reports.push(error),
  );
  await timer.start();
  assert.equal(timers.size, 1);
  const moved = path.join(f.root, 'other-offline');
  fs.renameSync(other, moved);
  await core.recoverBackground();
  timer.changed();
  assert.equal(timers.size, 1);
  assert.equal(reports.length, 0);
  assert.ok([...timers.values()][0] > 0);
  await core.tickBackground();
  assert.equal(f.sent.length, 0);
  assert.equal((await core.getHarnessNotifications(f.project)).requests.length, 1);
  await assert.rejects(core.getHarnessNotifications(other), /UNAVAILABLE/);
  fs.renameSync(moved, other);
  await core.recoverBackground();
  const store = (core as unknown as { notificationJournal: { notifications: HarnessNotificationStore } }).notificationJournal.notifications;
  const original = store.settings;
  store.settings = (project) => {
    if (project === other) throw new Error('injected SQLite read failure');
    return original(project);
  };
  assert.throws(() => core.nextBackgroundDue(), /NOTIFICATION_COORDINATOR_UNAVAILABLE/);
  timer.changed();
  assert.equal(reports.length, 1);
  store.settings = original;
  timer.changed();
  assert.equal(timers.size, 1);
  await timer.close();
  assert.equal(timers.size, 0);
  assert.equal(f.models(), 0);
});
