import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AdapterSecretLoadState, selectedSecretMethods } from './AdapterSecretFormView';

test('replacing a saved value preserves its method scope and a new binding grants no methods implicitly', () => {
  const binding = {
    name: 'token',
    hasValue: true,
    methods: ['execute' as const],
    allowedMethods: ['preflight', 'execute', 'status'] as const,
  };
  const saved = { ...binding, allowedMethods: [...binding.allowedMethods] };
  const methods = selectedSecretMethods(saved);
  assert.deepEqual(methods, ['execute']);
  methods.push('status');
  assert.deepEqual(saved.methods, ['execute']);
  assert.deepEqual(selectedSecretMethods({ ...saved, hasValue: false, methods: [] }), []);
});

test('first load and first-load failure remain visible with a safe retry action', () => {
  const loading = renderToStaticMarkup(createElement(AdapterSecretLoadState, { error: '', pending: false, retry() {} }));
  assert.match(loading, /role="status"/);
  const failed = renderToStaticMarkup(
    createElement(AdapterSecretLoadState, { error: 'Не удалось проверить привязки секретов.', pending: false, retry() {} }),
  );
  assert.match(failed, /role="alert"/);
  assert.match(failed, /Повторить проверку/);
  assert.doesNotMatch(failed, /type="password"/);
});
