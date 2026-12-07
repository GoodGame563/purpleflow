import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { detectCodexRuntime } from './codex-runtime.js';
import type { ToolInfo } from './types.js';

function fixture(t: { after(fn: () => void): void }) {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-codex-runtime-'));
  t.after(() => fs.rmSync(local, { recursive: true, force: true }));
  const versions = new Map<string, string | Error>();
  const calls: string[] = [];
  const add = (hash: string, version: string | Error) => {
    const file = path.join(local, 'OpenAI', 'Codex', 'bin', hash, 'codex.exe');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    versions.set(file, version);
    return file;
  };
  const pathCli = path.join(local, 'PATH', 'codex.cmd');
  fs.mkdirSync(path.dirname(pathCli));
  fs.writeFileSync(pathCli, '');
  const probe = async (file: string): Promise<ToolInfo> => {
    calls.push(file);
    const value = versions.get(file);
    assert.notEqual(value, undefined, `unexpected probe: ${file}`);
    return value instanceof Error
      ? { name: 'codex', path: file, version: null, error: value.message }
      : { name: 'codex', path: file, version: value! };
  };
  const env = { LOCALAPPDATA: local };
  const detect = (manual?: string) => detectCodexRuntime({ env, pathCandidate: pathCli, manual, platform: 'win32' }, probe);
  return { local, env, add, pathCli, versions, calls, probe, detect };
}

test('Codex manual path is authoritative, including missing or broken overrides', async (t) => {
  const f = fixture(t);
  f.versions.set(f.pathCli, '0.146.0');
  const desktop = f.add('aaaaaaaaaaaaaaaa', '0.171.0-alpha.13.2');
  const explicit = path.join(f.local, 'my-codex.exe');
  fs.writeFileSync(explicit, '');
  f.versions.set(explicit, '0.100.0');
  assert.equal((await f.detect(` ${explicit} `)).path, explicit);
  assert.deepEqual(f.calls, [explicit]);
  f.calls.length = 0;
  const missing = await f.detect(path.join(f.local, 'missing.exe'));
  assert.match(missing.error ?? '', /Файл не существует/);
  assert.equal(f.calls.length, 0);
  f.versions.set(explicit, new Error('manual CLI failed'));
  const broken = await f.detect(explicit);
  assert.equal(broken.error, 'manual CLI failed');
  assert.deepEqual(f.calls, [explicit]);
  assert.ok(!f.calls.includes(desktop));
});

test('Codex automatic selection keeps a newer PATH CLI and prefers it on equal versions', async (t) => {
  const f = fixture(t);
  f.versions.set(f.pathCli, '0.200.0');
  const desktop = f.add('aaaaaaaaaaaaaaaa', '0.171.0-alpha.13.2');
  assert.equal((await f.detect()).path, f.pathCli);
  f.versions.set(desktop, '0.200.0');
  assert.equal((await f.detect()).path, f.pathCli);
  f.versions.set(desktop, '0.200.0-alpha.20');
  assert.equal((await f.detect()).path, f.pathCli, 'stable version outranks prerelease with the same base');
});

test('Codex automatic selection finds the newest workable desktop version and detects an installed update', async (t) => {
  const f = fixture(t);
  f.versions.set(f.pathCli, '0.146.0');
  f.add('aaaaaaaaaaaaaaaa', '0.169.0');
  const selected = f.add('bbbbbbbbbbbbbbbb', '0.171.0-alpha.13.2');
  f.add('cccccccccccccccc', new Error('executable failed'));
  f.add('dddddddddddddddd', 'not a version');
  const info = await f.detect();
  assert.equal(info.path, selected);
  assert.equal(info.version, '0.171.0-alpha.13.2');
  const updated = f.add('eeeeeeeeeeeeeeee', '0.171.0-alpha.14.1');
  assert.equal((await f.detect()).path, updated);
  f.versions.set(f.pathCli, new Error('PATH CLI failed'));
  assert.equal((await f.detect()).path, updated, 'broken PATH candidate does not hide a working desktop runtime');
});

test('Codex desktop discovery is optional, bounded to Windows and handles missing PATH', async (t) => {
  const f = fixture(t);
  f.versions.set(f.pathCli, '0.146.0');
  assert.equal((await f.detect()).path, f.pathCli);
  const missing = await detectCodexRuntime({ env: f.env, pathCandidate: null, platform: 'win32' }, f.probe);
  assert.equal(missing.path, null);
  assert.ok(missing.error);
  const desktop = f.add('aaaaaaaaaaaaaaaa', '0.171.0-alpha.13.2');
  assert.equal((await detectCodexRuntime({ env: f.env, pathCandidate: null, platform: 'win32' }, f.probe)).path, desktop);
  assert.equal((await detectCodexRuntime({ env: f.env, pathCandidate: f.pathCli, platform: 'linux' }, f.probe)).path, f.pathCli);
});

test('Codex malformed desktop version never displaces a known PATH version', async (t) => {
  const f = fixture(t);
  f.versions.set(f.pathCli, '0.146.0');
  const desktop = f.add('aaaaaaaaaaaaaaaa', 'unknown');
  assert.equal((await f.detect()).path, f.pathCli);
  const onlyMalformed = await detectCodexRuntime({ env: f.env, pathCandidate: null, platform: 'win32' }, f.probe);
  assert.ok(onlyMalformed.error, 'an unidentified bundled executable is not an automatic runtime choice');
  f.versions.set(desktop, '0.171.0-alpha.13.2');
  f.versions.set(f.pathCli, 'custom banner');
  assert.equal((await f.detect()).path, desktop, 'known desktop version is preferable to an unrankable PATH version');
});
