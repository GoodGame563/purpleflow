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
  const pins = refs;
  const [write, read] = withTwo.members;
  const access = await members.saveProjectAccess(attached.projectId, withTwo.version, 2, {
    executor: { [write.repoId]: 'write', [read.repoId]: 'read' },
  });
  await service.bind({
    projectId: attached.projectId,
    runId: 'run_1',
    stageId: 'executor',
    executionId: 'execution_1',
    memberVersion: withTwo.version,
    accessVersion: access.accessVersion,
    pins,
    grants: { [write.repoId]: 'write', [read.repoId]: 'read' },
  });
  const leases = await service.allocate('execution_1');
  const recovered = await service.allocate('execution_1');
  assert.deepEqual(recovered, leases);
  assert.notEqual(leases[0].path, leases[1].path);
  const writeLease = leases.find((l) => l.repoId === write.repoId)!;
  const readLease = leases.find((l) => l.repoId === read.repoId)!;
  assert.equal(await git.currentBranch(writeLease.path), `harness/execution_1/${write.repoId}`);
  assert.equal(await git.currentBranch(readLease.path), null);
  assert.equal(await git.head(one), pins[write.repoId]);
  assert.equal(await git.head(two), pins[read.repoId]);
  fs.writeFileSync(path.join(writeLease.path, 'change.txt'), 'candidate\n');
  await git.commitAll(writeLease.path, 'candidate');
  const candidate = await service.seal('execution_1');
  assert.notEqual(candidate[write.repoId], pins[write.repoId]);
  assert.equal(candidate[read.repoId], pins[read.repoId]);
  await assert.rejects(
    service.bind({
      projectId: attached.projectId,
      runId: 'run_1',
      stageId: 'executor',
      executionId: 'execution_1',
      memberVersion: withTwo.version,
      accessVersion: access.accessVersion,
      pins: { ...pins, [read.repoId]: 'c'.repeat(40) },
      grants: { [write.repoId]: 'write', [read.repoId]: 'read' },
    }),
    /другой стадией|другим снимком/i,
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
  const attackerPins = { attacker: await git.head(repo) };
  await assert.rejects(
    snapshots.bind({
      projectId: project.projectId,
      runId: 'r',
      stageId: 'executor',
      executionId: 'exec1',
      memberVersion: project.version,
      accessVersion: 1,
      pins: attackerPins,
      grants: { attacker: 'write' },
    }),
    /точные SHA/i,
  );
  const id = project.members[0].repoId,
    pins = { [id]: await git.head(repo) };
  await assert.rejects(
    snapshots.bind({
      projectId: project.projectId,
      runId: 'r',
      stageId: 'executor',
      executionId: '../escape',
      memberVersion: project.version,
      accessVersion: 1,
      pins,
      grants: { [id]: 'write' },
    }),
    /привязк|executionId/i,
  );
});

test('binding rejects caller write above saved read ceiling before any Git read and leaves source unchanged', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    repo = f.repo('one');
  const members = new ProjectMembersService(data, 'git', f.env),
    project = await members.attachProject(repo),
    id = project.members[0].repoId;
  const git = new Git('git', f.env),
    base = await git.head(repo),
    index = f.g(repo, 'ls-files', '--stage');
  const access = await members.saveProjectAccess(project.projectId, project.version, 1, { executor: { [id]: 'read' } });
  let gitCalls = 0;
  const guarded = new Proxy(git, {
    get(target, key, receiver) {
      const v = Reflect.get(target, key, receiver);
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        gitCalls++;
        return v.apply(target, args);
      };
    },
  });
  const service = new SnapshotsService(data, guarded, members);
  await assert.rejects(
    service.bind({
      projectId: project.projectId,
      runId: 'r1',
      stageId: 'executor',
      executionId: 'exec1',
      memberVersion: project.version,
      accessVersion: access.accessVersion,
      pins: { [id]: base },
      grants: { [id]: 'write' },
    }),
    /не разрешает write/i,
  );
  assert.equal(gitCalls, 0);
  assert.equal(await git.head(repo), base);
  assert.equal(f.g(repo, 'ls-files', '--stage'), index);
  assert.deepEqual(fs.readdirSync(repo).sort(), ['.git', 'README.md']);
  assert.equal(fs.existsSync(path.join(data, 'project-worktrees')), false);
});

test('binding equality fixes stage, run, complete pins, grants and versions across retries', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    repo = f.repo('one');
  const members = new ProjectMembersService(data, 'git', f.env),
    project = await members.attachProject(repo),
    id = project.members[0].repoId;
  const git = new Git('git', f.env),
    base = await git.head(repo),
    access = await members.saveProjectAccess(project.projectId, project.version, 1, { executor: { [id]: 'write' } });
  const service = new SnapshotsService(data, git, members),
    binding = {
      projectId: project.projectId,
      runId: 'r1',
      stageId: 'executor',
      executionId: 'exec1',
      memberVersion: project.version,
      accessVersion: access.accessVersion,
      pins: { [id]: base },
      grants: { [id]: 'write' as const },
    };
  await service.bind(binding);
  await assert.rejects(service.bind({ ...binding, runId: 'r2' }), /executionId уже связан/i);
  await assert.rejects(service.bind({ ...binding, grants: {} }), /не выдан/i);
  const leases = await service.allocate('exec1');
  assert.equal(leases.length, 1);
  const updatedAccess = await members.saveProjectAccess(project.projectId, project.version, access.accessVersion, {
    executor: { [id]: 'read' },
  });
  const before = await git.head(repo);
  await assert.rejects(service.seal('exec1'), /отозвано/i);
  assert.equal(await git.head(repo), before);
  assert.equal(updatedAccess.accessVersion, access.accessVersion + 1);
});

test('seal rejects branch changes and keeps complete unchanged pins', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    one = f.repo('one'),
    two = f.repo('two');
  const members = new ProjectMembersService(data, 'git', f.env),
    project = await members.attachProject(one),
    expanded = await members.changeMembers(project.projectId, project.version, [one, two]);
  const git = new Git('git', f.env),
    [a, b] = expanded.members,
    pins = { [a.repoId]: await git.head(one), [b.repoId]: await git.head(two) };
  const access = await members.saveProjectAccess(project.projectId, expanded.version, 2, { executor: { [a.repoId]: 'write' } });
  const service = new SnapshotsService(data, git, members),
    binding = {
      projectId: project.projectId,
      runId: 'r',
      stageId: 'executor',
      executionId: 'exec2',
      memberVersion: expanded.version,
      accessVersion: access.accessVersion,
      pins,
      grants: { [a.repoId]: 'write' as const },
    };
  await service.bind(binding);
  const [lease] = await service.allocate('exec2');
  assert.equal((await service.seal('exec2'))[b.repoId], pins[b.repoId]);
  f.g(lease.path, 'symbolic-ref', 'HEAD', 'refs/heads/substituted');
  await assert.rejects(service.seal('exec2'), /Ветка или detached HEAD/i);
});

test('a tampered lease path cannot redirect seal to a foreign worktree', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    repo = f.repo('one'),
    foreign = f.repo('foreign');
  const members = new ProjectMembersService(data, 'git', f.env),
    project = await members.attachProject(repo),
    id = project.members[0].repoId,
    git = new Git('git', f.env),
    pins = { [id]: await git.head(repo) },
    access = await members.saveProjectAccess(project.projectId, project.version, 1, { executor: { [id]: 'read' } }),
    service = new SnapshotsService(data, git, members);
  await service.bind({
    projectId: project.projectId,
    runId: 'r',
    stageId: 'executor',
    executionId: 'exec3',
    memberVersion: project.version,
    accessVersion: access.accessVersion,
    pins,
    grants: { [id]: 'read' },
  });
  await service.allocate('exec3');
  const journalPath = path.join(data, 'project-leases.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as { entries: { leases: { path: string }[] }[] };
  journal.entries[0].leases[0].path = foreign;
  fs.writeFileSync(journalPath, JSON.stringify(journal));
  const before = await git.head(foreign);
  await assert.rejects(service.seal('exec3'), /журнал рабочих копий старый или повреждён/i);
  assert.equal(await git.head(foreign), before);
  assert.equal(await git.cleanWorktree(foreign), true);
});
