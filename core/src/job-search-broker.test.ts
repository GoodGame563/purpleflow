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
      getSettings: () => ({ toolPaths: { git: 'git' } }) as CoreSettings,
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
