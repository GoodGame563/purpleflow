import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ProjectMembersService } from './services/project-members.js';

function fixture(t: { after(fn: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-members-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const global = path.join(root, 'gitconfig');
  fs.writeFileSync(global, '[user]\n\tname = Synthetic Owner\n\temail = synthetic@example.invalid\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const repo = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'README.md'), 'synthetic fixture\n');
    git(dir, 'add', '--', 'README.md');
    git(dir, 'commit', '-q', '-m', 'fixture');
    return dir;
  };
  return { root, env, git, repo, service: (dataDir = path.join(root, 'data')) => new ProjectMembersService(dataDir, 'git', env) };
}

test('create child commits only its two owned files and rejects collisions', async (t) => {
  const f = fixture(t);
  const parent = path.join(f.root, 'parent');
  fs.mkdirSync(parent);
  const registry = f.service();
  const project = await registry.createProject({ parent, name: 'Пример', direction: 'code' });
  assert.equal(project.version, 1);
  assert.equal(project.members.length, 1);
  const root = project.members[0].root;
  assert.deepEqual(f.git(root, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').sort(), ['.gitignore', '.harness/project.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.harness', 'project.json'), 'utf8')), { version: 1, direction: 'code' });
  await assert.rejects(registry.createProject({ parent, name: 'Пример', direction: 'code' }), /существует/i);
  assert.equal(registry.getMembers(project.projectId).members[0].identity, project.members[0].identity);
});

test('attach preserves a dirty source index and rejects the same Git through a worktree', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    root = f.repo(path.join(f.root, 'source'));
  fs.writeFileSync(path.join(root, 'dirty.txt'), 'user work\n');
  f.git(root, 'add', '--', 'dirty.txt');
  const head = f.git(root, 'rev-parse', 'HEAD');
  const before = f.git(root, 'status', '--porcelain');
  const registry = f.service(data);
  const project = await registry.attachProject(root);
  assert.equal(f.git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(f.git(root, 'status', '--porcelain'), before);
  const second = path.join(f.root, 'same-history');
  f.git(root, 'worktree', 'add', '--detach', second, head);
  await assert.rejects(registry.attachProject(second), /уже зарегистрирован|того же Git/i);
  await assert.rejects(registry.changeMembers(project.projectId, 0, [root]), /устарела/i);
});

test('membership rejects nesting against every other project before inspecting the candidate repository', async (t) => {
  const f = fixture(t),
    registry = f.service(),
    outer = f.repo(path.join(f.root, 'outer'));
  const first = await registry.attachProject(outer),
    nested = path.join(outer, 'nested');
  fs.mkdirSync(nested);
  const secondRoot = f.repo(path.join(f.root, 'second'));
  const second = await registry.attachProject(secondRoot);
  await assert.rejects(registry.changeMembers(second.projectId, second.version, [nested]), /вложен в участника другого проекта/i);
  assert.deepEqual(
    registry.getMembers(first.projectId).members.map((m) => m.root),
    [outer],
  );
  assert.deepEqual(
    registry.getMembers(second.projectId).members.map((m) => m.root),
    [secondRoot],
  );
});

test('member replacement gives a new identity and never transfers removed access by path', async (t) => {
  const f = fixture(t),
    reg = f.service();
  const one = f.repo(path.join(f.root, 'one'));
  const project = await reg.attachProject(one);
  const two = f.repo(path.join(f.root, 'two'));
  const changed = await reg.changeMembers(project.projectId, project.version, [two]);
  assert.notEqual(changed.members[0].repoId, project.members[0].repoId);
  assert.equal(changed.version, 2);
  assert.equal(reg.getProjectAccess(project.projectId).stages.executor?.[project.members[0].repoId], undefined);
});

test('create requires a configured Git author and validates Windows path components before mkdir', async (t) => {
  const f = fixture(t);
  const parent = path.join(f.root, 'parent');
  fs.mkdirSync(parent);
  const emptyConfig = path.join(f.root, 'empty-gitconfig');
  fs.writeFileSync(emptyConfig, '');
  const noAuthor = new ProjectMembersService(path.join(f.root, 'no-author-data'), 'git', {
    ...f.env,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: '1',
  });
  await assert.rejects(noAuthor.createProject({ parent, name: 'NoAuthor', direction: 'code' }), /user\.name и user\.email/i);
  assert.equal(fs.existsSync(path.join(parent, 'NoAuthor')), false);

  const registry = f.service();
  const before = fs.readdirSync(parent);
  for (const name of ['..', 'CON', 'folder/name', 'trailing.']) {
    await assert.rejects(registry.createProject({ parent, name, direction: 'code' }), /имя проекта/i);
    assert.deepEqual(fs.readdirSync(parent), before);
  }
});

test('create ignores configured Git templates and hooks while preserving only its two-file commit', async (t) => {
  const f = fixture(t),
    parent = path.join(f.root, 'parent'),
    template = path.join(f.root, 'hostile-template');
  fs.mkdirSync(parent);
  fs.mkdirSync(path.join(template, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(template, 'template-marker'), 'must not be copied');
  fs.writeFileSync(path.join(template, 'hooks', 'post-commit'), 'echo hook-ran > "$GIT_DIR/hook-marker"');
  fs.appendFileSync(path.join(f.root, 'gitconfig'), `[init]\n\ttemplateDir = ${template.replace(/\\/g, '/')}\n`);
  const before = fs.readFileSync(path.join(f.root, 'gitconfig'), 'utf8');
  const project = await f.service().createProject({ parent, name: 'Safe', direction: 'code' });
  const root = project.members[0].root;
  assert.deepEqual(f.git(root, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').sort(), ['.gitignore', '.harness/project.json']);
  assert.equal(fs.existsSync(path.join(root, '.git', 'template-marker')), false);
  assert.equal(fs.existsSync(path.join(root, '.git', 'hook-marker')), false);
  assert.equal(fs.readFileSync(path.join(f.root, 'gitconfig'), 'utf8'), before);
});
