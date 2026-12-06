import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Orchestrator } from './orchestrator.js';
import type { CoreBackgroundRuntime } from './background/runtime.js';
import type { OwnedLaunch } from './windows-receipts.js';
import type { CoreSettings, HarnessGraph } from './types.js';

test('public timer owner wait keeps its claim and resumes observation through completion without another command per tick', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-owner-schedule-'));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\nname = Timer Test\nemail = test@example.invalid\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, env, windowsHide: true, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'script.py'), '# Synthetic scheduling control; never executed.\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const python = path.join(dir, 'python.exe'),
    helper = path.join(dir, 'owner.exe');
  fs.writeFileSync(python, 'Synthetic interpreter; never executed.');
  fs.writeFileSync(helper, 'Synthetic helper; never executed.');
  let wall = 180000,
    effects = 0,
    begins = 0,
    models = 0;
  const core = new Orchestrator({
    dataDir: path.join(dir, 'data'),
    promptsDir: path.resolve('core/prompts'),
    env,
    getSettings: () => ({ toolPaths: { git: 'git' } }) as CoreSettings,
    runners: {
      codex: async () => {
        models++;
        throw new Error('No model');
      },
    },
    background: {
      profileId: randomUUID(),
      ownerBinary: { exe: helper, sha256: createHash('sha256').update(fs.readFileSync(helper)).digest('hex') },
    },
  });
  const runtime = Reflect.get(core, 'backgroundRuntime') as CoreBackgroundRuntime;
  Reflect.get(runtime, 'deps').clock = () => wall;
  t.after(async () => {
    try {
      await core.closeBackground();
    } finally {
      core.kernel.closeMemoryServices();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const begin = core.harness.beginClaim.bind(core.harness);
  core.harness.beginClaim = async (...args) => {
    begins++;
    return begin(...args);
  };
  Object.defineProperty(core.harness, 'executeProgram', {
    value: async (...args: unknown[]) => {
      const launch = (args[6] as { launch: OwnedLaunch }).launch;
      launch.beforeSpawn();
      effects++;
      fs.appendFileSync(path.join(dir, 'marker'), 'x');
      fs.writeFileSync(
        path.join(launch.target.root, launch.target.ref.attemptId + '.json'),
        JSON.stringify({ version: 1, ...launch.target.ref, localStop: 'verified' }),
      );
      return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, killed: false, durationMs: 1, localStop: 'verified' };
    },
  });
  await core.attachProject(project);
  const workflow: HarnessGraph = {
    version: 2,
    name: 'Owner-controlled timer',
    stages: [
      {
        id: 'script',
        title: 'Script',
        role: 'checks',
        kind: 'program',
        command: python,
        args: ['script.py'],
        isolation: 'trusted-host',
        timeoutMs: 10000,
      },
    ],
    edges: [],
  };
  await core.saveHarnessWorkflow(project, workflow);
  await core.saveHarnessInstructionDocument(project, 0, {
    id: 'command-rule',
    level: 'global',
    text: 'Use another command.',
    rules: [{ key: 'command', scope: 'script', value: 'other', quote: 'Use another command.' }],
  });
  await core.recoverBackground();
  const preview = await core.previewBackgroundSchedule(project, 'Controlled timer');
  const id = randomUUID();
  await core.saveBackgroundSchedule(
    project,
    { id, revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' },
    null,
    preview,
    'allowExact',
  );
  const until = async (condition: () => Promise<boolean>) => {
    const end = Date.now() + 15000;
    while (!(await condition())) {
      assert.ok(Date.now() < end, 'scheduled continuation must settle');
      await delay(20);
    }
  };
  await core.tickBackground(wall);
  const original = (await core.listBackgroundSchedules(project))[0]!.state.activeRunId!;
  await until(async () => (await core.getHarnessRun(original))?.attempts[0]!.stages[0]!.instructionGate?.state === 'waiting');
  assert.equal((await core.getHarnessRun(original))!.status, 'waiting');
  assert.equal(effects, 0);
  for (let n = 0; n < 3; n++) {
    wall += 60000;
    await core.tickBackground(wall);
  }
  assert.equal(begins, 1);
  assert.equal(effects, 0);
  let view = (await core.listBackgroundSchedules(project))[0]!;
  assert.equal(view.state.activeRunId, original);
  assert.equal(view.participation.length, 0);
  let run = (await core.getHarnessRun(original))!;
  let questions = await core.getHarnessInstructionQuestions(project, original, 1);
  await core.answerHarnessInstructionQuestion(
    project,
    original,
    1,
    run.attempts[0]!.stages[0]!.executionId!,
    questions.questions[0]!.id,
    questions.revision,
    true,
  );
  await until(async () => (await core.listBackgroundSchedules(project))[0]!.state.activeRunId !== original);
  assert.equal((await core.getHarnessRun(original))!.status, 'passed');
  assert.equal(effects, 1);
  view = (await core.listBackgroundSchedules(project))[0]!;
  assert.equal(view.participation.length, 0);
  assert.notEqual(core.nextBackgroundDue(), null);
  const next = view.state.activeRunId!;
  assert.ok(next && next !== original);
  await until(async () => (await core.getHarnessRun(next))?.attempts[0]!.stages[0]!.instructionGate?.state === 'waiting');
  run = (await core.getHarnessRun(next))!;
  questions = await core.getHarnessInstructionQuestions(project, next, 1);
  await core.answerHarnessInstructionQuestion(
    project,
    next,
    1,
    run.attempts[0]!.stages[0]!.executionId!,
    questions.questions[0]!.id,
    questions.revision,
    false,
  );
  await until(async () => !(await core.listBackgroundSchedules(project))[0]!.state.activeRunId);
  view = (await core.listBackgroundSchedules(project))[0]!;
  assert.equal(view.state.paused, true);
  assert.equal(view.participation.length, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'marker'), 'utf8'), 'x');
  assert.equal(models, 0);
  assert.equal(begins, 2);
});
