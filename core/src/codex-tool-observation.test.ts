import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codexToolObservation, runCodex, type CodexToolObservation } from './agents/codex.js';

test('CLI lifecycle facts contain no arguments, paths, output or display text', () => {
  const item = { id: 'item_1', type: 'command_execution', command: 'secret /private/me', aggregated_output: 'secret', exit_code: 0 };
  assert.deepEqual(codexToolObservation(item, 'started'), { id: 'item_1', operation: 'shell', phase: 'started' });
  assert.deepEqual(codexToolObservation(item, 'completed'), { id: 'item_1', operation: 'shell', phase: 'completed', ok: true });
});

test('only known tool classes and bounded opaque IDs are projected', () => {
  for (const type of ['agent_message', 'reasoning', 'todo_list', '__proto__', 'constructor'])
    assert.equal(codexToolObservation({ id: 'item', type }, 'completed'), null);
  for (const id of ['', 'path/private', 'secret=value', 'x'.repeat(201)])
    assert.equal(codexToolObservation({ id, type: 'file_change' }, 'completed'), null);
});

test('missing outcome remains unknown; failure and completion are explicit', () => {
  assert.deepEqual(codexToolObservation({ id: 'f', type: 'file_change' }, 'completed'), {
    id: 'f',
    operation: 'file-change',
    phase: 'completed',
  });
  assert.equal(codexToolObservation({ id: 'm', type: 'mcp_tool_call', error: { message: 'secret' } }, 'completed')?.ok, false);
  assert.equal(codexToolObservation({ id: 'w', type: 'web_search', status: 'completed' }, 'completed')?.ok, true);
  assert.equal(codexToolObservation({ id: 'c', type: 'command_execution', exit_code: 4 }, 'completed')?.ok, false);
});

test('ordinary CLI parser invokes the lifecycle callback only for actual start/completion events', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-tool-lifecycle-'));
  t.after(() => {
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const script = path.join(dir, 'fixture.cjs'),
    bin = path.join(dir, process.platform === 'win32' ? 'fixture.cmd' : 'fixture');
  fs.writeFileSync(
    bin,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 },
  );
  const events = [
    { type: 'thread.started', thread_id: 'fixture' },
    { type: 'item.started', item: { type: 'command_execution', id: 'call', command: 'SECRET/private/path' } },
    { type: 'item.updated', item: { type: 'command_execution', id: 'call', command: 'SECRET/private/path' } },
    { type: 'item.completed', item: { type: 'command_execution', id: 'call', command: 'SECRET/private/path', exit_code: 0 } },
    {
      type: 'item.completed',
      item: { type: 'file_change', id: 'only-result', status: 'completed', changes: [{ path: 'SECRET/private/path' }] },
    },
    { type: 'item.completed', item: { type: 'agent_message', text: 'fixture result' } },
    { type: 'turn.completed' },
  ];
  fs.writeFileSync(
    script,
    `process.stdin.resume();process.stdin.on('end',()=>{for(const event of ${JSON.stringify(events)})console.log(JSON.stringify(event));});`,
  );
  const observed: CodexToolObservation[] = [];
  const result = await runCodex({
    bin,
    cwd: dir,
    env: process.env,
    prompt: 'fixture',
    sandbox: 'read-only',
    group: 'fixture-lifecycle',
    timeoutMs: 10000,
    onOutput: () => {},
    onToolObservation: (event) => observed.push(event),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(observed, [
    { id: 'call', operation: 'shell', phase: 'started' },
    { id: 'call', operation: 'shell', phase: 'completed', ok: true },
    { id: 'only-result', operation: 'file-change', phase: 'completed', ok: true },
  ]);
  assert.ok(!JSON.stringify(observed).includes('SECRET'));
});
