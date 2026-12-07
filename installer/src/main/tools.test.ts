import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installTools, checkTools, type ToolRuntime } from './tools';
import { selectedTools } from '../shared/tools';
import type { StepState } from '../shared/types';

test('untrusted IDs cannot select arbitrary npm packages; duplicates install once', async () => {
  const installed: string[] = [];
  const versions = new Map<string, string>();
  const runtime: ToolRuntime = {
    version: async (command) => versions.get(command),
    async install(command, pkg) {
      installed.push(pkg);
      versions.set(command, '1.0.0');
      return { ok: true, path: `/tools/${command}` };
    },
  };
  const states: StepState[] = [];
  await installTools(['codex', 'arbitrary-package', 'codex', { id: 'claude' }], runtime, (state) => states.push(state));
  assert.deepEqual(installed, ['@openai/codex']);
  assert.deepEqual(
    states.map((s) => s.status),
    ['running', 'done'],
  );
  assert.deepEqual(selectedTools(null), []);
});

test('installed tools are kept; failed packages do not block later selected tools', async () => {
  const installed: string[] = [];
  const versions = new Map([['claude', '2.0.0']]);
  const states: StepState[] = [];
  await installTools(
    ['claude', 'codex', 'opencode'],
    {
      version: async (command) => versions.get(command),
      async install(command, pkg) {
        installed.push(pkg);
        if (command === 'codex') return { ok: false, error: 'npm offline' };
        versions.set(command, '1.0.0');
        return { ok: true, path: `/tools/${command}` };
      },
    },
    (state) => states.push(state),
  );
  assert.deepEqual(installed, ['@openai/codex', 'opencode-ai']);
  assert.equal(states.find((s) => s.id === 'claude')?.status, 'ok');
  assert.equal(states.find((s) => s.id === 'codex' && s.status === 'failed')?.detail, 'npm offline');
  assert.equal(states.at(-1)?.status, 'done');
});

test('Pi requires a compatible system Node before npm runs', async () => {
  const states: StepState[] = [];
  await installTools(
    ['pi'],
    {
      version: async (command) => (command === 'node' ? 'v22.18.0' : undefined),
      async install() {
        assert.fail('npm must not run with unsupported Node');
      },
    },
    (state) => states.push(state),
  );
  assert.equal(states[0]?.status, 'failed');
  assert.match(states[0]!.detail!, /22\.19\.0/);
});

test('scan only checks versions; installation must produce a usable command', async () => {
  const runtime: ToolRuntime = {
    version: async () => undefined,
    install: async () => ({ ok: true, path: '/tools/codex' }),
  };
  assert.ok((await checkTools(runtime)).every((state) => state.status === 'missing'));
  const states: StepState[] = [];
  await installTools(['codex'], runtime, (state) => states.push(state));
  assert.equal(states.at(-1)?.status, 'failed');
});
