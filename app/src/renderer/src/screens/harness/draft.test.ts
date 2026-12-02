import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { HarnessWorkflow } from '@purpleflow/core';
import { buildWorkflow, parseEvidence, stringArray, workflowDraft } from './draft';

const workflow: HarnessWorkflow = {
  version: 1,
  name: 'Проверка проекта',
  stages: [
    {
      id: 'check',
      title: 'Тесты',
      role: 'checks',
      kind: 'program',
      command: 'node',
      args: ['-e', 'console.log("with spaces")', ''],
      timeoutMs: 1500,
      isolation: 'trusted-host',
    },
    {
      id: 'review',
      title: 'Ревью',
      role: 'reviewer',
      kind: 'external',
      timeoutMs: 600000,
      profile: {
        model: 'gpt-6.2-astra',
        effort: 'high',
        instructions: 'Проверь точный коммит\nБез изменений',
        skills: ['review'],
        tools: ['git diff', 'read'],
      },
    },
    {
      id: 'local',
      title: 'Чтение',
      role: 'planner',
      kind: 'agent',
      adapter: 'codex',
      timeoutMs: 600000,
      isolation: 'read-only',
      profile: { model: 'gpt-6.1-sol', effort: 'high', instructions: '', skills: [], tools: [] },
    },
  ],
};

test('workflow editing round trip preserves exact arguments, instructions, profiles and fractional seconds', () => {
  assert.deepEqual(buildWorkflow(workflowDraft(workflow)), workflow);
});

test('millisecond timeout round trips without binary floating point loss', () => {
  for (const timeoutMs of [1, 1001, 1003, 1005, 2007, 86400000]) {
    const source: HarnessWorkflow = structuredClone(workflow);
    source.stages[0].timeoutMs = timeoutMs;
    assert.deepEqual(buildWorkflow(workflowDraft(source)), source);
  }
  const draft = workflowDraft(workflow);
  for (const seconds of ['1.0001', '0.0001', '86400.001', '999999999999999999999', '1e3']) {
    draft.stages[0].seconds = seconds;
    assert.throws(() => buildWorkflow(draft), /время должно/);
  }
});

test('argument input is a JSON string array, never shell text or implicit numbers', () => {
  for (const value of ['node -e test', '{}', '["ok", 2]', 'null'])
    assert.throws(() => stringArray(value, 'Аргументы'), /JSON-массив строк/);
  assert.deepEqual(stringArray('["C:\\\\Program Files\\\\node.exe", "", "a b"]', 'Аргументы'), ['C:\\Program Files\\node.exe', '', 'a b']);
});

test('invalid drafts cannot become start requests and remain unchanged after validation', () => {
  const draft = workflowDraft(workflow);
  draft.stages[0].args = '[unfinished';
  assert.throws(() => buildWorkflow(draft), /Этап 1, аргументы/);
  assert.equal(draft.stages[0].args, '[unfinished');
  draft.stages[0].args = '[]';
  for (const seconds of ['', '0', '-1', 'NaN', 'Infinity']) {
    draft.stages[0].seconds = seconds;
    assert.throws(() => buildWorkflow(draft), /время должно/);
  }
});

test('changing a read-only agent to program does not grant host permissions', () => {
  const draft = workflowDraft(workflow);
  draft.stages[2].kind = 'program';
  draft.stages[2].command = 'node';
  const converted = buildWorkflow(draft).stages[2];
  assert.equal(converted.kind, 'program');
  if (converted.kind === 'program') assert.equal(converted.isolation, 'project-only');
});

const evidence = {
  cycle: 2,
  actor: 'review-session',
  model: 'gpt-6.2-astra',
  effort: 'high',
  sha: 'a'.repeat(40),
  verdict: 'pass',
  summary: 'Проверена ревизия и результаты тестов',
  artifacts: ['review.md'],
};
test('external report requires real actor, model, full SHA, verdict and typed artifacts', () => {
  assert.deepEqual(parseEvidence(JSON.stringify(evidence)), evidence);
  for (const patch of [
    { cycle: '2' },
    { cycle: 0 },
    { actor: ' ' },
    { model: '' },
    { effort: '' },
    { sha: 'abcdef' },
    { verdict: true },
    { summary: '' },
    { artifacts: [3] },
    { artifacts: [''] },
  ]) {
    assert.throws(() => parseEvidence(JSON.stringify({ ...evidence, ...patch })));
  }
  assert.throws(() => parseEvidence('[]'), /JSON-объект/);
  assert.throws(() => parseEvidence('{'), /неверный JSON/);
});
