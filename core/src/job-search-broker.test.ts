import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Orchestrator } from './orchestrator.js';
import type { CoreSettings } from './types.js';

test('owner job API binds stable projects, persists versions through Core reopen and rejects physical replacement', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-core-broker-'));
  const dataDir = path.join(dir, 'profile');
  const gitconfig = path.join(dir, 'gitconfig');
  fs.writeFileSync(gitconfig, '[user]\nname=Fixture\nemail=fixture@example.invalid\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' };
  const repository = (name: string) => {
    const root = path.join(dir, name);
    fs.mkdirSync(root);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env, windowsHide: true });
    git('init', '-q');
    fs.writeFileSync(path.join(root, 'README.md'), name);
    git('add', '.');
    git('commit', '-qm', 'Fixture');
    return root;
  };
  const firstRoot = repository('first'),
    secondRoot = repository('second');
  let runners = 0;
  const opened: Orchestrator[] = [];
  const open = () => {
    const core = new Orchestrator({
      dataDir,
      env,
      promptsDir: path.resolve('prompts'),
      getSettings: () => ({ toolPaths: { git: 'git' }, enabledAgents: ['claude'] }) as CoreSettings,
      runners: {
        codex: async () => {
          runners++;
          throw new Error('Editors must not invoke a model');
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
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let core = open();
  const first = await core.attachProject(firstRoot),
    second = await core.attachProject(secondRoot);
  await assert.rejects(async () => core.getJobSearchWorkspace(firstRoot));
  const initial = await core.getJobSearchWorkspace(first.projectId);
  assert.equal(initial.revision, 0);
  assert.equal(initial.model.state, 'unavailable');
  const input = { name: 'Owner search', directions: ['Engineering'], constraints: [], preferences: ['Remote'], notes: 'Owner GUI notes' };
  const saved = await core.applyJobSearchCommand(first.projectId, { kind: 'saveProfile', input, expectedRevision: 0 });
  assert.equal(saved.ok, true);
  assert.equal((await core.getJobSearchWorkspace(second.projectId)).profiles.length, 0);
  await core.closeBackground();
  core.kernel.closeMemoryServices();
  core = open();
  const reopened = await core.getJobSearchWorkspace(first.projectId);
  assert.equal(reopened.profiles[0].notes, input.notes);
  assert.equal(reopened.history.length, 1);
  assert.equal(reopened.projectId, first.projectId);
  fs.renameSync(path.join(firstRoot, '.git'), path.join(firstRoot, '.git-replaced'));
  await assert.rejects(async () => core.getJobSearchWorkspace(first.projectId));
  fs.renameSync(path.join(firstRoot, '.git-replaced'), path.join(firstRoot, '.git'));
  assert.equal((await core.getJobSearchWorkspace(first.projectId)).profiles[0].id, reopened.profiles[0].id);
  assert.equal(runners, 0);
});

test('owner job command reaches the existing injected Codex runner once and reuses its analysis without exposing other projects', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-core-model-'));
  const repo = path.join(dir, 'project');
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'Local model broker fixture');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture');
  let calls = 0;
  let prompt: unknown;
  const core = new Orchestrator({
    dataDir: path.join(dir, 'profile'),
    env: process.env,
    promptsDir: path.resolve('prompts'),
    getSettings: () => ({ toolPaths: { git: 'git' }, enabledAgents: ['codex'], models: {}, agentTimeoutMin: 1 }) as CoreSettings,
    runners: {
      codex: async (options) => {
        calls++;
        prompt = JSON.parse(options.prompt);
        options.onSession?.('session-core');
        options.onTerminal?.({
          startedAt: '2026-12-06T00:00:00.000Z',
          finishedAt: '2026-12-06T00:00:01.000Z',
          code: 0,
          signal: null,
          durationMs: 1000,
          killed: false,
          timedOut: false,
          turnCompleted: true,
          turnFailed: false,
        });
        return {
          ok: true,
          text: JSON.stringify({
            summary: 'Synthetic interpretation',
            score: null,
            sections: [],
            proposedConstraints: [],
            unsupportedClaims: [],
          }),
          usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 },
        };
      },
    },
  });
  t.after(async () => {
    await core.closeBackground();
    core.kernel.closeMemoryServices();
    const target = path.resolve(dir);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    fs.rmSync(target, { recursive: true, force: true });
  });
  const realTools = core.kernel.tools.bind(core.kernel);
  core.kernel.hasTool = async () => true;
  core.kernel.tools = async (need) =>
    need.includes('codex') ? ({ codex: process.execPath } as Awaited<ReturnType<typeof realTools>>) : realTools(need);
  const project = await core.attachProject(repo);
  const created = await core.applyJobSearchCommand(project.projectId, {
    kind: 'saveProfile',
    expectedRevision: 0,
    input: { name: 'Owner GUI profile', directions: ['Engineering'], constraints: [], preferences: [], notes: 'Owner-selected note' },
  });
  assert.ok(created.ok, JSON.stringify(created));
  assert.ok(created.reference);
  let view = await core.getJobSearchWorkspace(project.projectId);
  assert.equal(view.model.state, 'available');
  assert.match(view.model.reason, /не гарантируется/);
  const first = await core.applyJobSearchCommand(project.projectId, {
    kind: 'interpretProfile',
    profile: created.reference,
    expectedRevision: view.revision,
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.analysis?.runnerCalls, 1);
  assert.equal(first.analysis?.modelCalls, null);
  assert.equal(first.analysis?.measurement.inputTokens, 50);
  assert.deepEqual(Object.keys(prompt as object).sort(), ['logicVersion', 'projectId', 'task']);
  view = await core.getJobSearchWorkspace(project.projectId);
  const cached = await core.applyJobSearchCommand(project.projectId, {
    kind: 'interpretProfile',
    profile: created.reference,
    expectedRevision: view.revision,
  });
  assert.equal(cached.ok, true);
  assert.equal(cached.analysis?.runnerCalls, 0);
  assert.equal(calls, 1);
  fs.renameSync(path.join(repo, '.git'), path.join(repo, '.git-replaced'));
  await assert.rejects(
    core.applyJobSearchCommand(project.projectId, {
      kind: 'interpretProfile',
      profile: created.reference,
      expectedRevision: cached.revision,
    }),
  );
  fs.renameSync(path.join(repo, '.git-replaced'), path.join(repo, '.git'));
  assert.equal(calls, 1);
});
