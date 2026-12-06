import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ProjectMembersService } from './services/project-members.js';
import { captureJobSourceReadAuthority } from './services/job-source-read-authority.js';
import { HarnessService, defaultHarnessWorkflow } from './harness.js';

test('source-read lease synchronously rejects a changed real project access generation and physical replacement', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-read-authority-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const root = path.join(dir, 'project');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  fs.writeFileSync(path.join(root, 'README.md'), 'Source read project fixture');
  execFileSync('git', ['add', '.'], { cwd: root, windowsHide: true });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture'], {
    cwd: root,
    windowsHide: true,
  });
  const members = new ProjectMembersService(path.join(dir, 'profile'), 'git', process.env);
  const project = await members.attachProject(root);
  let open = true;
  const capture = () => captureJobSourceReadAuthority(members, project.projectId, () => assert.equal(open, true));
  const original = capture();
  original.assertCurrent();
  const access = members.getProjectAccess(project.projectId);
  await members.saveProjectAccess(project.projectId, project.version, access.accessVersion, {
    checks: { [project.members[0].repoId]: 'read' },
  });
  assert.throws(() => original.assertCurrent(), /JOB_SOURCE_PROJECT_CHANGED/);
  const current = capture();
  current.assertCurrent();
  open = false;
  assert.throws(() => current.assertCurrent());
  open = true;
  fs.renameSync(path.join(root, '.git'), path.join(root, '.git-replaced'));
  assert.throws(() => current.assertCurrent());
});

test('workflow save calls its private final guard after project resolution and writes no config or trust when refused', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-read-save-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const root = path.join(dir, 'project');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  const profile = path.join(dir, 'profile');
  const service = new HarnessService(profile);
  let checked = false;
  await assert.rejects(
    service.saveWorkflow(root, defaultHarnessWorkflow(), () => {
      checked = true;
      throw new Error('Membership changed during project lookup');
    }),
    /Membership changed/,
  );
  assert.equal(checked, true);
  assert.equal(fs.existsSync(path.join(root, '.harness')), false);
  assert.equal(fs.existsSync(path.join(profile, 'harness', 'trusted-workflows')), false);
});
