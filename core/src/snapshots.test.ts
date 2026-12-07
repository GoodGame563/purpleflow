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
  const leaseFile = path.join(data, 'project-leases.json'),
    beforeArtifactRead = fs.readFileSync(leaseFile);
  assert.deepEqual(
    service.artifactRoots(attached.projectId, 'run_1', 'execution_1'),
    leases.map((lease) => lease.path),
  );
  assert.throws(() => service.artifactRoots(attached.projectId, 'foreign_run', 'execution_1'), /HARNESS_ARTIFACT_UNAVAILABLE/);
  assert.deepEqual(fs.readFileSync(leaseFile), beforeArtifactRead);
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
  await assert.rejects(service.allocate('execution_1'), /уже закрыто seal/i);
  assert.deepEqual(await service.seal('execution_1'), candidate);
  assert.deepEqual(
    service.artifactRoots(attached.projectId, 'run_1', 'execution_1'),
    leases.map((lease) => lease.path),
  );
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
  await members.saveProjectAccess(attached.projectId, withTwo.version, access.accessVersion, {});
  const sealedBytes = fs.readFileSync(leaseFile);
  assert.throws(() => service.artifactRoots(attached.projectId, 'run_1', 'execution_1'), /HARNESS_ARTIFACT_UNAVAILABLE/);
  assert.deepEqual(fs.readFileSync(leaseFile), sealedBytes);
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
  const remoteRef = `refs/remotes/${lease.branch}`;
  f.g(lease.path, 'update-ref', remoteRef, pins[a.repoId]);
  f.g(lease.path, 'symbolic-ref', 'HEAD', remoteRef);
  assert.equal(await git.symbolicRef(lease.path), remoteRef);
  assert.notEqual(await git.currentBranch(lease.path), lease.branch);
  await assert.rejects(service.seal('exec2'), /Ветка или detached HEAD/i);
  f.g(lease.path, 'symbolic-ref', 'HEAD', 'refs/heads/substituted');
  await assert.rejects(service.seal('exec2'), /Ветка или detached HEAD/i);
  f.g(lease.path, 'checkout', '--detach', pins[a.repoId]);
  assert.equal(await git.symbolicRef(lease.path), null);
  await assert.rejects(service.seal('exec2'), /Ветка или detached HEAD/i);
  const notRepo = path.join(f.root, 'not-a-repository');
  fs.mkdirSync(notRepo);
  await assert.rejects(git.symbolicRef(notRepo), /symbolic-ref|not a git repository/i);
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

test('coordinator validates every full owner pin, then stage operations never inspect an ungranted participant', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    one = f.repo('one'),
    two = f.repo('two');
  const members = new ProjectMembersService(data, 'git', f.env),
    project = await members.attachProject(one),
    expanded = await members.changeMembers(project.projectId, project.version, [one, two]),
    [a, b] = expanded.members,
    git = new Git('git', f.env),
    pins = { [a.repoId]: await git.head(one), [b.repoId]: await git.head(two) },
    access = await members.saveProjectAccess(project.projectId, expanded.version, 2, { executor: { [a.repoId]: 'write' } }),
    service = new SnapshotsService(data, git, members),
    binding = {
      projectId: project.projectId,
      runId: 'r',
      stageId: 'executor',
      executionId: 'all-pins',
      memberVersion: expanded.version,
      accessVersion: access.accessVersion,
      pins,
      grants: { [a.repoId]: 'write' as const },
    };
  const before = { one: await git.head(one), two: await git.head(two), index: f.g(two, 'ls-files', '--stage') };
  await assert.rejects(
    service.bind({ ...binding, pins: { ...pins, [b.repoId]: 'f'.repeat(pins[b.repoId].length) } }),
    /OID не подтверждён/i,
  );
  assert.equal(fs.existsSync(path.join(data, 'project-leases.json')), false);
  assert.equal(await git.head(one), before.one);
  assert.equal(await git.head(two), before.two);
  assert.equal(f.g(two, 'ls-files', '--stage'), before.index);

  await service.bind(binding);
  const touched: string[] = [];
  const stageGit = new Proxy(git, {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]) => {
        const pathArg = args.find((x) => typeof x === 'string' && (x === one || x === two));
        if (typeof pathArg === 'string') touched.push(pathArg);
        return method.apply(target, args);
      };
    },
  });
  const stage = new SnapshotsService(data, stageGit, members);
  const leases = await stage.allocate('all-pins');
  const candidate = await stage.seal('all-pins');
  assert.equal(leases.length, 1);
  assert.equal(leases[0].repoId, a.repoId);
  assert.equal(candidate[b.repoId], pins[b.repoId]);
  assert.ok(touched.includes(one));
  assert.equal(touched.includes(two), false);
  assert.equal(await git.head(two), before.two);
  assert.equal(f.g(two, 'ls-files', '--stage'), before.index);
  assert.deepEqual(fs.readdirSync(two).sort(), ['.git', 'README.md']);
});

test('a full 64-character SHA-256 pin is validated as a commit before binding', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    repo = path.join(f.root, 'sha256');
  fs.mkdirSync(repo);
  try {
    f.g(repo, 'init', '-q', '--object-format=sha256', '-b', 'main');
  } catch {
    t.skip('установленный Git не поддерживает репозиторий SHA-256');
    return;
  }
  fs.writeFileSync(path.join(repo, 'README.md'), 'sha256 fixture\n');
  f.g(repo, 'add', '--', 'README.md');
  f.g(repo, 'commit', '-q', '-m', 'fixture');
  const members = new ProjectMembersService(data, 'git', f.env),
    project = await members.attachProject(repo),
    member = project.members[0],
    git = new Git('git', f.env),
    base = await git.head(repo),
    access = await members.saveProjectAccess(project.projectId, project.version, 1, { executor: { [member.repoId]: 'write' } }),
    service = new SnapshotsService(data, git, members),
    binding = {
      projectId: project.projectId,
      runId: 'sha256',
      stageId: 'executor',
      executionId: 'sha256-run',
      memberVersion: project.version,
      accessVersion: access.accessVersion,
      pins: { [member.repoId]: base },
      grants: { [member.repoId]: 'write' as const },
    };
  assert.equal(base.length, 64);
  await assert.rejects(service.bind({ ...binding, pins: { [member.repoId]: 'f'.repeat(64) } }), /OID не подтверждён/i);
  assert.equal(fs.existsSync(path.join(data, 'project-leases.json')), false);
  await service.bind(binding);
  assert.equal((await service.allocate('sha256-run')).length, 1);
});

test('a membership change invalidates a registered binding before allocation reads Git', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    one = f.repo('one'),
    two = f.repo('two');
  const members = new ProjectMembersService(data, 'git', f.env),
    project = await members.attachProject(one),
    id = project.members[0].repoId,
    git = new Git('git', f.env),
    pins = { [id]: await git.head(one) },
    access = await members.saveProjectAccess(project.projectId, project.version, 1, { executor: { [id]: 'write' } }),
    binding = {
      projectId: project.projectId,
      runId: 'membership',
      stageId: 'executor',
      executionId: 'membership-run',
      memberVersion: project.version,
      accessVersion: access.accessVersion,
      pins,
      grants: { [id]: 'write' as const },
    };
  await new SnapshotsService(data, git, members).bind(binding);
  await members.changeMembers(project.projectId, project.version, [one, two]);
  let gitCalls = 0;
  const guardedGit = new Proxy(git, {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]) => {
        gitCalls++;
        return method.apply(target, args);
      };
    },
  });
  const afterChange = new SnapshotsService(data, guardedGit, members);
  await assert.rejects(afterChange.allocate('membership-run'), /Состав или права изменились/i);
  assert.equal(gitCalls, 0);
  assert.equal(fs.existsSync(path.join(data, 'project-worktrees')), false);
});

test('lease directory identity survives restart and rejects a copied .git pointer before Git reads', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    repo = f.repo('one');
  const members = new ProjectMembersService(data, 'git', f.env),
    project = await members.attachProject(repo),
    id = project.members[0].repoId,
    git = new Git('git', f.env),
    base = await git.head(repo),
    access = await members.saveProjectAccess(project.projectId, project.version, 1, { executor: { [id]: 'read' } }),
    binding = {
      projectId: project.projectId,
      runId: 'identity',
      stageId: 'executor',
      executionId: 'identity-run',
      memberVersion: project.version,
      accessVersion: access.accessVersion,
      pins: { [id]: base },
      grants: { [id]: 'read' as const },
    };
  const service = new SnapshotsService(data, git, members);
  await service.bind(binding);
  const [lease] = await service.allocate('identity-run');
  const journalPath = path.join(data, 'project-leases.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
    entries: { leases: { path: string; identity?: { path: string; dev: string; ino: string } }[] }[];
  };
  const identity = journal.entries[0].leases[0].identity;
  assert.ok(identity);
  assert.deepEqual(identity, {
    path: fs.realpathSync.native(lease.path),
    dev: String(fs.statSync(lease.path).dev),
    ino: String(fs.statSync(lease.path).ino),
  });
  const restarted = new SnapshotsService(data, git, members);
  assert.deepEqual(await restarted.allocate('identity-run'), [lease]);
  assert.deepEqual(await restarted.seal('identity-run'), binding.pins);
  await assert.rejects(restarted.allocate('identity-run'), /уже закрыто seal/i);
  assert.deepEqual(await restarted.seal('identity-run'), binding.pins);
  const sealedJournal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as { entries: { candidate: Record<string, string> }[] };
  sealedJournal.entries[0].candidate[id] = '0'.repeat(base.length);
  fs.writeFileSync(journalPath, JSON.stringify(sealedJournal));
  await assert.rejects(restarted.seal('identity-run'), /Закрытый кандидат изменился/i);
  sealedJournal.entries[0].candidate[id] = base;
  fs.writeFileSync(journalPath, JSON.stringify(sealedJournal));

  let gitCalls = 0;
  const guardedGit = new Proxy(git, {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]) => {
        gitCalls++;
        return method.apply(target, args);
      };
    },
  });
  const afterRestart = new SnapshotsService(data, guardedGit, members);
  journal.entries[0].leases[0].identity = undefined;
  fs.writeFileSync(journalPath, JSON.stringify(journal));
  await assert.rejects(afterRestart.allocate('identity-run'), /Физическая идентичность аренды не подтверждена/i);
  await assert.rejects(afterRestart.seal('identity-run'), /Физическая идентичность аренды не подтверждена/i);
  assert.equal(gitCalls, 0);
  journal.entries[0].leases[0].identity = identity;
  fs.writeFileSync(journalPath, JSON.stringify(journal));

  const moved = `${lease.path}.moved`;
  fs.renameSync(lease.path, moved);
  fs.cpSync(moved, lease.path, { recursive: true });
  await assert.rejects(afterRestart.allocate('identity-run'), /Физическая идентичность аренды изменилась/i);
  assert.equal(gitCalls, 0);
  await assert.rejects(afterRestart.seal('identity-run'), /Физическая идентичность аренды изменилась/i);
  assert.equal(gitCalls, 0);
});

test('preparing leases resume safely, active leases redeliver descendants, and seal is terminal', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    one = f.repo('one'),
    two = f.repo('two');
  const members = new ProjectMembersService(data, 'git', f.env),
    project = await members.attachProject(one),
    expanded = await members.changeMembers(project.projectId, project.version, [one, two]),
    git = new Git('git', f.env),
    pins = Object.fromEntries(await Promise.all(expanded.members.map(async (m) => [m.repoId, await git.head(m.root)]))),
    access = await members.saveProjectAccess(project.projectId, expanded.version, 2, {
      executor: Object.fromEntries(expanded.members.map((m) => [m.repoId, 'write'])),
    }),
    binding = {
      projectId: project.projectId,
      runId: 'lifecycle',
      stageId: 'executor',
      executionId: 'lifecycle-run',
      memberVersion: expanded.version,
      accessVersion: access.accessVersion,
      pins,
      grants: Object.fromEntries(expanded.members.map((m) => [m.repoId, 'write' as const])),
    };
  await new SnapshotsService(data, git, members).bind(binding);

  let additions = 0;
  const failSecondCreate = new Proxy(git, {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver);
      if (key !== 'addWorktree' || typeof method !== 'function') return method;
      return (...args: unknown[]) => {
        additions++;
        if (additions === 2) throw new Error('synthetic second worktree failure');
        return method.apply(target, args);
      };
    },
  });
  await assert.rejects(new SnapshotsService(data, failSecondCreate, members).allocate('lifecycle-run'), /synthetic second/);
  const journalPath = path.join(data, 'project-leases.json');
  const preparing = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
    entries: { state: string; leases: { identity?: unknown }[] }[];
  };
  assert.equal(preparing.entries[0].state, 'preparing');
  assert.equal(preparing.entries[0].leases.filter((lease) => lease.identity).length, 1);

  const restarted = new SnapshotsService(data, git, members),
    leases = await restarted.allocate('lifecycle-run');
  assert.equal(leases.length, 2);
  const active = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as { entries: { state: string }[] };
  assert.equal(active.entries[0].state, 'active');
  const changed = leases[0];
  fs.writeFileSync(path.join(changed.path, 'advance.txt'), 'descendant\n');
  await git.commitAll(changed.path, 'clean descendant');
  const descendant = await git.head(changed.path);
  assert.notEqual(descendant, pins[changed.repoId]);
  assert.deepEqual(await new SnapshotsService(data, git, members).allocate('lifecycle-run'), leases);
  await assert.rejects(restarted.bind({ ...binding, pins: { ...pins, [changed.repoId]: descendant } }), /executionId уже связан/i);
  assert.deepEqual(JSON.parse(fs.readFileSync(journalPath, 'utf8')).entries[0].binding.pins, pins);

  fs.writeFileSync(path.join(changed.path, 'dirty.txt'), 'uncommitted\n');
  await assert.rejects(restarted.allocate('lifecycle-run'), /чистым потомком/i);
  fs.rmSync(path.join(changed.path, 'dirty.txt'));
  f.g(changed.path, 'update-ref', 'refs/heads/foreign', descendant);
  f.g(changed.path, 'symbolic-ref', 'HEAD', 'refs/heads/foreign');
  await assert.rejects(restarted.allocate('lifecycle-run'), /Ветка или detached HEAD/i);
  f.g(changed.path, 'symbolic-ref', 'HEAD', `refs/heads/${changed.branch}`);

  const moved = `${changed.path}.moved`;
  fs.renameSync(changed.path, moved);
  fs.cpSync(moved, changed.path, { recursive: true });
  await assert.rejects(restarted.allocate('lifecycle-run'), /Физическая идентичность аренды изменилась/i);
  fs.rmSync(changed.path, { recursive: true, force: true });
  fs.renameSync(moved, changed.path);

  const candidate = await restarted.seal('lifecycle-run');
  assert.equal(candidate[changed.repoId], descendant);
  const sealed = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as { entries: { state: string; candidate: Record<string, string> }[] };
  assert.equal(sealed.entries[0].state, 'sealed');
  assert.deepEqual(sealed.entries[0].candidate, candidate);
  await assert.rejects(new SnapshotsService(data, git, members).allocate('lifecycle-run'), /уже закрыто seal/i);
  assert.deepEqual(await new SnapshotsService(data, git, members).seal('lifecycle-run'), candidate);
});

test('execution IDs are global across SHA-1/SHA-256 projects, concurrent binds and ambiguous journals fail closed', async (t) => {
  const f = fixture(t),
    data = path.join(f.root, 'data'),
    one = f.repo('one'),
    two = f.repo('two'),
    sha256 = path.join(f.root, 'sha256');
  fs.mkdirSync(sha256);
  try {
    f.g(sha256, 'init', '-q', '-b', 'main', '--object-format=sha256');
  } catch {
    t.skip('установленный Git не поддерживает репозиторий SHA-256');
    return;
  }
  fs.writeFileSync(path.join(sha256, 'README.md'), 'sha256\n');
  f.g(sha256, 'add', '--', 'README.md');
  f.g(sha256, 'commit', '-q', '-m', 'sha256 fixture');

  const members = new ProjectMembersService(data, 'git', f.env),
    first = await members.attachProject(one),
    projectA = await members.changeMembers(first.projectId, first.version, [one, two]),
    projectB = await members.attachProject(sha256),
    git = new Git('git', f.env);
  const ordered = <T>(entries: Record<string, T>) => Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
  const pinsA = ordered(
    Object.fromEntries(await Promise.all(projectA.members.map(async (m) => [m.repoId, await git.head(m.root)] as const))),
  );
  const pinsB = ordered({ [projectB.members[0].repoId]: await git.head(sha256) });
  assert.equal(Object.values(pinsA)[0].length, 40);
  assert.equal(Object.values(pinsB)[0].length, 64);
  const grantsA = ordered(Object.fromEntries(projectA.members.map((m) => [m.repoId, 'write' as const])));
  const grantsB = { [projectB.members[0].repoId]: 'write' as const };
  const accessA = await members.saveProjectAccess(projectA.projectId, projectA.version, 2, { executor: grantsA });
  const accessB = await members.saveProjectAccess(projectB.projectId, projectB.version, 1, { executor: grantsB });
  const bindingA = (executionId: string) => ({
    projectId: projectA.projectId,
    runId: 'run_a',
    stageId: 'executor',
    executionId,
    memberVersion: projectA.version,
    accessVersion: accessA.accessVersion,
    pins: pinsA,
    grants: grantsA,
  });
  const bindingB = (executionId: string) => ({
    projectId: projectB.projectId,
    runId: 'run_b',
    stageId: 'executor',
    executionId,
    memberVersion: projectB.version,
    accessVersion: accessB.accessVersion,
    pins: pinsB,
    grants: grantsB,
  });
  const service = (g = git, m = members) => new SnapshotsService(data, g, m);

  const firstA = Object.keys(pinsA)[0];
  await service().bind(bindingA('unique_a'));
  await service().bind(bindingA('unique_a'));
  await assert.rejects(
    service().bind({ ...bindingA('unique_a'), pins: { ...pinsA, [firstA]: '0'.repeat(pinsA[firstA].length) } }),
    /executionId уже связан/i,
  );
  await service().bind(bindingB('unique_b'));
  const leasesA = await service().allocate('unique_a'),
    leasesB = await service().allocate('unique_b');
  assert.deepEqual(leasesA.map((l) => l.repoId).sort(), Object.keys(pinsA).sort());
  assert.deepEqual(
    leasesB.map((l) => l.repoId),
    Object.keys(pinsB),
  );
  assert.ok(leasesA.every((l) => l.path.includes(projectA.projectId)));
  assert.ok(leasesB.every((l) => l.path.includes(projectB.projectId)));
  assert.deepEqual(await service().seal('unique_a'), pinsA);
  assert.deepEqual(await service().seal('unique_b'), pinsB);

  let gitCalls = 0,
    verifyCalls = 0;
  const countedGit = new Proxy(git, {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]) => {
        gitCalls++;
        return method.apply(target, args);
      };
    },
  });
  const countedMembers = new Proxy(members, {
    get(target, key) {
      if (key === 'verifyMember')
        return (member: Parameters<ProjectMembersService['verifyMember']>[0]) => {
          verifyCalls++;
          return target.verifyMember(member);
        };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await service().bind(bindingA('global_collision'));
  await assert.rejects(service(countedGit, countedMembers).bind(bindingB('global_collision')), /executionId уже занят другим проектом/i);
  assert.equal(gitCalls, 0);
  assert.equal(verifyCalls, 0);

  let creates = 0;
  const failSecond = new Proxy(git, {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver);
      if (key !== 'addWorktree' || typeof method !== 'function') return method;
      return (...args: unknown[]) => {
        creates++;
        if (creates === 2) throw new Error('synthetic partial allocation failure');
        return method.apply(target, args);
      };
    },
  });
  await assert.rejects(service(failSecond).allocate('global_collision'), /synthetic partial allocation failure/);
  await assert.rejects(service(countedGit, countedMembers).bind(bindingB('global_collision')), /executionId уже занят другим проектом/i);
  assert.equal(gitCalls, 0);
  assert.equal(verifyCalls, 0);
  const resumed = await service().allocate('global_collision');
  assert.equal(resumed.length, 2);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(data, 'project-leases.json'), 'utf8')).entries.find(
      (e: { binding: { executionId: string } }) => e.binding.executionId === 'global_collision',
    ).binding.pins,
    pinsA,
  );
  const advance = resumed[0];
  fs.writeFileSync(path.join(advance.path, 'advance.txt'), 'descendant\n');
  await git.commitAll(advance.path, 'advance A');
  const candidateA = await service().seal('global_collision');
  assert.equal(candidateA[advance.repoId], await git.head(advance.path));
  assert.deepEqual(await service().seal('global_collision'), candidateA);
  await assert.rejects(service().allocate('global_collision'), /уже закрыто seal/i);
  await assert.rejects(service(countedGit, countedMembers).bind(bindingB('global_collision')), /executionId уже занят другим проектом/i);
  assert.equal(gitCalls, 0);
  assert.equal(verifyCalls, 0);

  const raceA = bindingA('concurrent_collision'),
    raceB = bindingB('concurrent_collision');
  const observe = () => {
    let gitCount = 0,
      memberCount = 0;
    const observedGit = new Proxy(git, {
      get(target, key, receiver) {
        const method = Reflect.get(target, key, receiver);
        if (typeof method !== 'function') return method;
        return (...args: unknown[]) => {
          gitCount++;
          return method.apply(target, args);
        };
      },
    });
    const observedMembers = new Proxy(members, {
      get(target, key) {
        if (key === 'verifyMember')
          return (member: Parameters<ProjectMembersService['verifyMember']>[0]) => {
            memberCount++;
            return target.verifyMember(member);
          };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return { git: observedGit, members: observedMembers, counts: () => ({ gitCount, memberCount }) };
  };
  const observedA = observe(),
    observedB = observe();
  const outcomes = await Promise.allSettled([
    service(observedA.git, observedA.members).bind(raceA),
    service(observedB.git, observedB.members).bind(raceB),
  ]);
  assert.equal(outcomes.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter((x) => x.status === 'rejected').length, 1);
  const winnerIndex = outcomes[0].status === 'fulfilled' ? 0 : 1,
    winnerCounts = winnerIndex === 0 ? observedA.counts() : observedB.counts(),
    loserCounts = winnerIndex === 0 ? observedB.counts() : observedA.counts();
  assert.ok(winnerCounts.gitCount > 0);
  assert.ok(winnerCounts.memberCount > 0);
  assert.deepEqual(loserCounts, { gitCount: 0, memberCount: 0 });
  const winner = outcomes[0].status === 'fulfilled' ? raceA : raceB;
  const winnerLeases = await service().allocate('concurrent_collision');
  assert.deepEqual(winnerLeases.map((l) => l.repoId).sort(), Object.keys(winner.pins).sort());
  assert.deepEqual(await service().seal('concurrent_collision'), winner.pins);

  await service().bind(bindingA('duplicate_source_a'));
  await service().bind(bindingB('duplicate_source_b'));
  const journalPath = path.join(data, 'project-leases.json'),
    originalBytes = fs.readFileSync(journalPath, 'utf8'),
    original = JSON.parse(originalBytes) as {
      version: number;
      entries: { binding: { executionId: string }; leases: unknown[]; state: string }[];
    };
  const firstEntry = original.entries.find((e) => e.binding.executionId === 'duplicate_source_a')!,
    secondEntry = original.entries.find((e) => e.binding.executionId === 'duplicate_source_b')!;
  secondEntry.binding.executionId = 'duplicate_source_a';
  const duplicateEntries = [firstEntry, secondEntry];
  for (const entries of [duplicateEntries, [...duplicateEntries].reverse()]) {
    const bytes = `${JSON.stringify({ version: original.version, entries }, null, 2)}\n`;
    fs.writeFileSync(journalPath, bytes);
    gitCalls = 0;
    verifyCalls = 0;
    for (const attempt of [
      () => service(countedGit, countedMembers).bind(bindingA('duplicate_source_a')),
      () => service(countedGit, countedMembers).bind(bindingB('duplicate_source_a')),
      () => service(countedGit, countedMembers).allocate('duplicate_source_a'),
      () => service(countedGit, countedMembers).seal('duplicate_source_a'),
    ])
      await assert.rejects(attempt(), /Журнал рабочих копий старый или повреждён/i);
    assert.equal(gitCalls, 0);
    assert.equal(verifyCalls, 0);
    assert.equal(fs.readFileSync(journalPath, 'utf8'), bytes);
    assert.equal(fs.existsSync(path.join(data, 'project-worktrees', projectA.projectId, 'duplicate_source_a')), false);
    assert.equal(fs.existsSync(path.join(data, 'project-worktrees', projectB.projectId, 'duplicate_source_a')), false);
  }
  fs.writeFileSync(journalPath, originalBytes);
  await members.saveProjectAccess(projectA.projectId, projectA.version, accessA.accessVersion, { executor: {} });
  await assert.rejects(service().bind(bindingA('global_collision')), /Права проекта изменились/i);
});
