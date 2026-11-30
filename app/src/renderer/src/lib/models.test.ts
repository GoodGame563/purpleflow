import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MODEL_OPTIONS, mergeModelOptions } from './models';

test('CLI suggestions keep native model hints without remote catalogs', () => {
  const options = mergeModelOptions();
  assert.deepEqual(options, MODEL_OPTIONS);
  assert.ok(
    Object.values(options)
      .flat()
      .every((o) => !o.badge),
  );
});

test('discovered provider models are deduplicated and do not leak between CLIs', () => {
  const options = mergeModelOptions(['local/fast', 'local/fast', 'custom/strong'], ['gemini-local-high', 'gemini-local-high']);
  assert.deepEqual(
    options.opencode.map((o) => o.value),
    ['local/fast', 'custom/strong'],
  );
  assert.deepEqual(
    options.agy.map((o) => o.value),
    ['gemini-local-high'],
  );
  assert.deepEqual(options.claude, MODEL_OPTIONS.claude);
  assert.deepEqual(options.codex, MODEL_OPTIONS.codex);
  assert.deepEqual(MODEL_OPTIONS.opencode, []);
});
