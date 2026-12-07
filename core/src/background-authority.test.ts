import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BackgroundAuthority, backgroundDigest, resolveBackgroundExecutable } from './background/authority.js';
import { SqliteBackgroundJournal } from './background/store.js';
import { HarnessService } from './harness.js';
import { which } from './env.js';
import type { HarnessGraph } from './model/harness.js';

test('background preview measures exact committed Python graph without running Python or model tools', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'background-authority-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'repo');
  fs.mkdirSync(project);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\nname=Background Fixture\nemail=fixture@example.invalid\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { env, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'script.py'), 'print("not executed by preview")\n');
  git('add', '.');
  git('commit', '-qm', 'script');
  const python = which('python', env) || which('python3', env);
  assert.ok(python, 'local Python file is required for measured preview');
  const graph: HarnessGraph = {
    version: 2,
    name: 'Measured Python',
    stages: [
      {
        id: 'python',
        title: 'Python',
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
  const service = new HarnessService(path.join(root, 'data'), env);
  await service.saveWorkflow(project, graph);
  const authority = new BackgroundAuthority(service, env);
  const first = await authority.preview(project, 'Preview only');
  assert.equal(first.snapshot.baseSha, git('rev-parse', 'HEAD'));
  assert.equal(first.programs[0].script.path, fs.realpathSync.native(path.join(project, 'script.py')));
  assert.equal(
    first.snapshot.digest,
    backgroundDigest({
      project: first.snapshot.project,
      request: first.snapshot.request,
      workflow: graph,
      baseSha: first.snapshot.baseSha,
    }),
  );
  assert.deepEqual(await authority.preview(project, 'Preview only'), first);
  const journal = new SqliteBackgroundJournal(path.join(root, 'journal'));
  try {
    journal.bindings.bind(
      { id: 'preview-identity', revision: 1, enabled: true, firstDue: 0, periodMs: 60000, timeZone: 'UTC' },
      null,
      first.snapshot,
    );
    assert.deepEqual(journal.bindings.snapshot('preview-identity', 1), first.snapshot);
  } finally {
    journal.close();
  }

  const sourceBytes = fs.readFileSync(path.join(project, 'script.py'));
  for (const [setFlag, clearFlag] of [
    ['--assume-unchanged', '--no-assume-unchanged'],
    ['--skip-worktree', '--no-skip-worktree'],
  ]) {
    git('update-index', setFlag, 'script.py');
    try {
      fs.writeFileSync(path.join(project, 'script.py'), 'print("hidden uncommitted bytes")\n');
      assert.equal(git('status', '--porcelain'), '');
      await assert.rejects(authority.preview(project, 'Preview only'), /bytes do not match.*HEAD/);
    } finally {
      fs.writeFileSync(path.join(project, 'script.py'), sourceBytes);
      git('update-index', clearFlag, 'script.py');
    }
  }
  git('update-index', '--assume-unchanged', 'script.py');
  try {
    fs.writeFileSync(path.join(project, 'script.py'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), sourceBytes]));
    await assert.rejects(authority.preview(project, 'Preview only'), /bytes do not match.*HEAD/);
  } finally {
    fs.writeFileSync(path.join(project, 'script.py'), sourceBytes);
    git('update-index', '--no-assume-unchanged', 'script.py');
  }
  git('config', 'core.autocrlf', 'true');
  fs.writeFileSync(path.join(project, 'script.py'), sourceBytes.toString('utf8').replace(/\n/g, '\r\n'));
  git('add', '--renormalize', 'script.py');
  assert.equal(git('diff', '--cached', '--name-only'), '', 'line endings must preserve HEAD blob');
  const converted = await authority.preview(project, 'Preview only');
  assert.equal(converted.snapshot.baseSha, first.snapshot.baseSha);
  assert.notEqual(converted.programs[0].script.sha256, first.programs[0].script.sha256);
  fs.writeFileSync(path.join(project, 'script.py'), sourceBytes);
  git('config', '--unset', 'core.autocrlf');
  git('add', '--renormalize', 'script.py');
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.throws(() => authority.inspect(project, 'Preview only', { ...graph, memoryRoute: null }), /STRICT_UNAVAILABLE/);
  const shell = structuredClone(graph);
  if (shell.stages[0].kind !== 'program') throw new Error('program');
  shell.stages[0].command = process.execPath;
  assert.throws(() => authority.inspect(project, 'Preview only', shell), /Python interpreter/);
  const inline = structuredClone(graph);
  if (inline.stages[0].kind !== 'program') throw new Error('program');
  inline.stages[0].args = ['-c', 'print(1)'];
  assert.throws(() => authority.inspect(project, 'Preview only', inline), /committed script/);
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'python.exe'), 'SYNTHETIC resolver-only file, never executed');
  assert.equal(resolveBackgroundExecutable('python.exe', { PATH: binDir }), path.join(binDir, 'python.exe'));
  if (process.platform === 'win32') {
    assert.throws(() => resolveBackgroundExecutable('\\python.exe', { PATH: binDir }), /fully qualified/);
    assert.throws(() => resolveBackgroundExecutable('python.exe', { PATH: binDir.slice(2) }), /not on.*PATH/);
  }

  const relativeName = 'python-cwd-collision';
  const cwdCollision = path.join(root, relativeName);
  fs.writeFileSync(cwdCollision, 'never executed');
  const previousCwd = process.cwd();
  try {
    process.chdir(root);
    assert.throws(() => resolveBackgroundExecutable(relativeName, { PATH: '' }), /not on.*PATH/);
  } finally {
    process.chdir(previousCwd);
  }
  fs.appendFileSync(path.join(project, 'script.py'), '# changed\n');
  await assert.rejects(authority.preview(project, 'Preview only'), /clean committed/);
  git('add', '.');
  git('commit', '-qm', 'new script');
  const next = await authority.preview(project, 'Preview only');
  assert.notEqual(next.snapshot.baseSha, first.snapshot.baseSha);
  assert.notEqual(next.programs[0].script.sha256, first.programs[0].script.sha256);
  assert.notEqual(next.grantDigest, first.grantDigest);
  fs.writeFileSync(path.join(project, 'literal1.py'), 'print("tracked different filename")\n');
  git('add', 'literal1.py');
  git('commit', '-qm', 'literal control');
  fs.appendFileSync(path.join(project, '.git', 'info', 'exclude'), '\nliteral*\n');
  fs.writeFileSync(path.join(project, 'literal[1].py'), 'print("untracked ignored file")\n');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('ls-files', '--error-unmatch', '--', 'literal[1].py'), 'literal1.py', 'old pathspec query accepts a different file');
  const literal = structuredClone(graph);
  if (literal.stages[0].kind !== 'program') throw new Error('program');
  literal.stages[0].args = ['literal[1].py'];
  assert.throws(() => authority.inspect(project, 'Literal identity', literal), /no exact regular-file entry at HEAD/);
});
