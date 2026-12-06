import assert from 'node:assert/strict';
import test from 'node:test';
import { codexToolObservation } from './agents/codex.js';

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
