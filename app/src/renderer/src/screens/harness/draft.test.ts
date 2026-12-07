import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { HarnessWorkflow } from '@purpleflow/core';
import {
  addGraphEdge,
  buildWorkflow,
  canConvertLinearChecks,
  graphLayers,
  graphRunBounds,
  linearChecksToGraph,
  parseEvidence,
  removeGraphEdge,
  removeStageAndEdges,
  stringArray,
  updateGraphEdge,
  workflowDraft,
} from './draft';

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

test('ordinary Codex runtime round trip keeps its explicit settings separate from unchanged strict empty permissions', () => {
  const native: HarnessWorkflow = structuredClone(workflow);
  const stage = native.stages[2];
  if (stage.kind !== 'agent') throw new Error('Expected agent fixture');
  stage.role = 'executor';
  stage.runtime = {
    kind: 'purpleflow',
    model: 'gpt-6.1-sol',
    effort: 'high',
    instructions: 'Native instructions',
    windowsSandbox: 'elevated',
    access: 'builtin-workspace-write',
  };
  const draft = workflowDraft(native);
  assert.deepEqual(buildWorkflow(draft), native);
  assert.deepEqual(stage.profile.skills, []);
  assert.deepEqual(stage.profile.tools, []);
  delete draft.stages[2].runtime!.windowsSandbox;
  const unselected = buildWorkflow(draft).stages[2];
  if (unselected.kind !== 'agent') throw new Error('Expected agent');
  assert.equal(Object.hasOwn(unselected.runtime!, 'windowsSandbox'), false);
  draft.stages[2].runtime = undefined;
  const strict = buildWorkflow(draft).stages[2];
  assert.equal(strict.kind, 'agent');
  if (strict.kind !== 'agent') throw new Error('Expected strict agent');
  assert.equal(strict.runtime, undefined);
  assert.deepEqual(strict.profile, stage.profile);
  assert.equal(strict.isolation, 'read-only');
});

test('an edgeless graph stays parallel on reopen and edge rows edit one shared list', () => {
  const stages = ['a', 'b'].map((id) => ({
    id,
    title: id,
    role: 'checks' as const,
    kind: 'program' as const,
    command: 'python',
    args: ['-V'],
    timeoutMs: 1000,
    isolation: 'trusted-host' as const,
  }));
  const graph: HarnessWorkflow = { version: 2, name: 'Проверки', stages, edges: [] };
  assert.deepEqual(buildWorkflow(workflowDraft(graph)), graph);
  let edges = addGraphEdge([], { from: 'a', to: 'b', on: 'pass' });
  edges = updateGraphEdge(edges, 0, { from: 'a', to: 'b', on: 'fail', maxReturns: 2 });
  assert.deepEqual(edges, [{ from: 'a', to: 'b', on: 'fail', maxReturns: 2 }]);
  assert.deepEqual(removeGraphEdge(edges, 0), []);
});

test('graph program page import round trips, can be disabled, and rejects linear or non-program use', () => {
  const graph: HarnessWorkflow = {
    version: 2,
    name: 'Импорт страниц',
    stages: [
      {
        id: 'import',
        title: 'Получить страницы',
        role: 'checks',
        kind: 'program',
        command: 'python',
        args: ['pages.py'],
        timeoutMs: 30000,
        isolation: 'trusted-host',
        pageImport: { version: 1, sourceId: 'site', accountId: 'primary', streamId: 'inbox' },
      },
      {
        id: 'stdout',
        title: 'Обычный вывод',
        role: 'checks',
        kind: 'program',
        command: 'python',
        args: ['-c', 'print("kept")'],
        timeoutMs: 10000,
        isolation: 'trusted-host',
      },
      {
        id: 'review',
        title: 'Проверка',
        role: 'executor',
        kind: 'agent',
        adapter: 'codex',
        timeoutMs: 60000,
        isolation: 'project-only',
        profile: { model: 'gpt-6.1-sol', effort: 'high', instructions: '', skills: [], tools: [] },
        runtime: {
          kind: 'purpleflow',
          model: 'gpt-6.1-sol',
          effort: 'high',
          instructions: 'unchanged runtime',
          access: 'builtin-workspace-write',
        },
      },
    ],
    edges: [],
  };
  const draft = workflowDraft(graph);
  assert.deepEqual(buildWorkflow(draft), graph);

  draft.stages[0].pageImport = undefined;
  const disabled = buildWorkflow(draft);
  assert.equal(Object.hasOwn(disabled.stages[0], 'pageImport'), false);
  assert.deepEqual(disabled.stages[1], graph.stages[1]);
  assert.deepEqual(disabled.stages[2], graph.stages[2]);

  const linear = workflowDraft(graph);
  linear.edges = undefined;
  assert.throws(() => buildWorkflow(linear), /только для графа/);

  const nonProgram = workflowDraft(graph);
  nonProgram.stages[0].kind = 'external';
  assert.throws(() => buildWorkflow(nonProgram), /только для программы/);
});

test('linear checks convert to pass edges; deleting a stage removes incident edges', () => {
  const draft = workflowDraft({ ...workflow, stages: workflow.stages.slice(0, 1).map((stage) => ({ ...stage, role: 'checks' })) });
  draft.stages.push({ ...draft.stages[0], id: 'check-2', title: 'Вторая проверка' });
  const graphDraft = linearChecksToGraph(draft);
  assert.deepEqual(graphDraft.edges, [{ from: 'check', to: 'check-2', on: 'pass' }]);
  assert.equal(buildWorkflow(graphDraft).version, 2);
  const withBranches = { ...graphDraft, edges: [...graphDraft.edges!, { from: 'check-2', to: 'check', on: 'fail' as const }] };
  const deleted = removeStageAndEdges(withBranches, 'check-2');
  assert.equal(deleted.stages.length, 1);
  assert.deepEqual(deleted.edges, []);
  assert.equal(canConvertLinearChecks(draft), true);
  draft.stages[0].isolation = 'project-only';
  assert.equal(canConvertLinearChecks(draft), false);
});

test('graph canvas layers branch peers together and cycles fall back to draft order', () => {
  const draft = {
    name: 'graph',
    stages: ['gate', 'left', 'right', 'join'].map((id) => ({ ...workflowDraft(workflow).stages[0], id, title: id })),
    edges: [
      { from: 'gate', to: 'left', on: 'pass' as const },
      { from: 'gate', to: 'right', on: 'pass' as const },
      { from: 'left', to: 'join', on: 'pass' as const },
      { from: 'right', to: 'join', on: 'pass' as const },
    ],
  };
  assert.deepEqual(graphLayers(draft, ['gate', 'left', 'right', 'join']), [['gate'], ['left', 'right'], ['join']]);
  draft.edges.push({ from: 'join', to: 'gate', on: 'pass' });
  assert.deepEqual(graphLayers(draft), [['gate', 'left', 'right', 'join']]);
});

test('return allowance applies to each node in its contiguous pass segment', () => {
  const source = workflowDraft(workflow);
  source.stages = ['first', 'middle', 'last', 'outside'].map((id) => ({ ...source.stages[0], id, title: id, role: 'checks' }));
  source.edges = [
    { from: 'first', to: 'middle', on: 'pass' },
    { from: 'middle', to: 'last', on: 'pass' },
    { from: 'last', to: 'first', on: 'fail', maxReturns: 3 },
  ];
  assert.deepEqual(
    [...graphRunBounds(source)],
    [
      ['first', '9'],
      ['middle', '9'],
      ['last', '9'],
      ['outside', '6'],
    ],
  );
  source.edges = [{ from: 'first', to: 'first', on: 'fail', maxReturns: Number.MAX_SAFE_INTEGER }];
  assert.equal(graphRunBounds(source).get('first'), '9007199254740997');
  source.edges = [{ from: 'first', to: 'first', on: 'fail', maxReturns: 1.5 }];
  assert.equal(graphRunBounds(source).get('first'), '6');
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

test('external report preserves an explicitly supplied execution ID', () => {
  assert.equal(parseEvidence(JSON.stringify({ ...evidence, executionId: 'old-execution-7' })).executionId, 'old-execution-7');
});

test('stage document selection and custom instruction survive the editor round trip without changing legacy profiles', () => {
  const selected = structuredClone(workflow);
  selected.stages[0]!.instructionChoice = { enabled: ['project-style'], disabled: ['global-style'], extra: 'Only this stage.' };
  const draft = workflowDraft(selected);
  assert.deepEqual(buildWorkflow(draft), selected);
  draft.stages[0]!.instructionChoice!.disabled.push('other');
  assert.deepEqual(selected.stages[0]!.instructionChoice!.disabled, ['global-style']);
  assert.deepEqual(buildWorkflow(workflowDraft(workflow)), workflow);
});
