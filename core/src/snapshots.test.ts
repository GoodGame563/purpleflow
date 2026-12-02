import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Git } from './git.js';
import { ProjectMembersService } from './services/project-members.js';
import { pinKey, SnapshotsService } from './services/snapshots.js';

function fixture(t: { after(fn: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-snapshots-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const global = path.join(root, 'gitconfig');
  fs.writeFileSync(global, '[user]\n\tname = Synthetic Owner\n\temail = synthetic@example.invalid\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' };
  const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const repo = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    g(dir, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
    g(dir, 'add', '--', 'README.md');
    g(dir, 'commit', '-q', '-m', 'fixture');
    return dir;
  };
  return { root, env, g, repo };
}

test('pinKey canonicalizes ID order and requires complete commit OIDs', () => {
  const a = 'a'.repeat(40),
    b = 'b'.repeat(40);
  assert.equal(pinKey({ api: a, ui: b }), pinKey({ ui: b, api: a }));
  assert.notEqual(pinKey({ api: a, ui: b }), pinKey({ api: b, ui: a }));
  assert.throws(() => pinKey({ api: 'abcdef' }), /полный commit OID/i);
});

test('pin, write/read leases, and seal retain exact bases without touching user trees', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data');
  const one = f.repo('one'),
    two = f.repo('two');
  const members = new ProjectMembersService(data, 'git', f.env);
  const attached = await members.attachProject(one);
  const withTwo = await members.changeMembers(attached.projectId, attached.version, [one, two]);
  const refs = Object.fromEntries(
    await Promise.all(withTwo.members.map(async (m) => [m.repoId, await new Git('git', f.env).head(m.root)] as const)),
  );
  const git = new Git('git', f.env),
    service = new SnapshotsService(data, git, members);
  const pins = await service.pin(attached.projectId, refs);
  const [write, read] = withTwo.members;
  const leases = await service.allocate(attached.projectId, 'execution_1', pins, { [write.repoId]: 'write', [read.repoId]: 'read' });
  const recovered = await service.allocate(attached.projectId, 'execution_1', pins, { [write.repoId]: 'write', [read.repoId]: 'read' });
  assert.deepEqual(recovered, leases);
  assert.notEqual(leases[0].path, leases[1].path);
  assert.equal(await git.currentBranch(leases[0].path), leases[0].branch);
  assert.equal(await git.currentBranch(leases[1].path), null);
  assert.equal(await git.head(one), pins[write.repoId]);
  assert.equal(await git.head(two), pins[read.repoId]);
  fs.writeFileSync(path.join(leases[0].path, 'change.txt'), 'candidate\n');
  await git.commitAll(leases[0].path, 'candidate');
  const candidate = await service.seal(attached.projectId, 'execution_1', pins);
  assert.notEqual(candidate[write.repoId], pins[write.repoId]);
  assert.equal(candidate[read.repoId], pins[read.repoId]);
  await assert.rejects(
    service.allocate(
      attached.projectId,
      'execution_1',
      { ...pins, [read.repoId]: 'c'.repeat(40) },
      { [write.repoId]: 'write', [read.repoId]: 'read' },
    ),
    /другим снимком/i,
  );
});

test('revoked or unregistered participants cannot be pinned or leased', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    repo = f.repo('one');
  const members = new ProjectMembersService(data, 'git', f.env),
    project = await members.attachProject(repo);
  const git = new Git('git', f.env),
    snapshots = new SnapshotsService(data, git, members);
  await assert.rejects(snapshots.pin(project.projectId, { attacker: await git.head(repo) }), /незарегистрированный/i);
  const id = project.members[0].repoId,
    pins = { [id]: await git.head(repo) };
  await assert.rejects(snapshots.allocate(project.projectId, '../escape', pins, { [id]: 'write' }), /executionId/i);
});
