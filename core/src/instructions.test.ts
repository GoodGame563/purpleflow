import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createInstructionService, strongest, type InstructionAction, type InstructionSnapshotRequest } from './services/instructions.js';

const services = new Set<ReturnType<typeof createInstructionService>>();

function fixture(t: TestContext, analyze?: Parameters<typeof createInstructionService>[0]['analyze']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-instructions-'));
  const service = createInstructionService({ dataDir: dir, analyze });
  services.add(service);
  t.after(() => {
    service.close();
    services.delete(service);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, service };
}

const request = (overrides: Partial<InstructionSnapshotRequest> = {}): InstructionSnapshotRequest => ({
  attempt: 'attempt-1',
  project: 'project-1',
  order: 'Create a report',
  plan: 'write-report then test-report',
  stages: [
    {
      id: 'write-report',
      enabled: [],
      disabled: [],
      extra: '',
      tools: ['file.write'],
      skills: ['writing'],
    },
  ],
  ...overrides,
});

test('strongest applies stage over project over global independent of input order', () => {
  const global = { doc: 'g', version: 1, level: 'global' as const, key: 'format', scope: 'report', value: 'txt', quote: 'format txt' };
  const project = { ...global, doc: 'p', level: 'project' as const, value: 'json' };
  const stage = { ...global, doc: 's', level: 'stage' as const, value: 'md' };
  assert.deepEqual(strongest([stage, global, project]), [stage]);
});

test('snapshots inherit global and project docs, allow disabling inherited docs, and bind per-stage tools and skills', (t) => {
  const { service } = fixture(t);
  const global = service.saveDocument(service.revision, {
    id: 'global-style',
    level: 'global',
    owner: 'global',
    text: 'Use plain language.',
    rules: [],
  });
  const project = service.saveDocument(service.revision, {
    id: 'project-format',
    level: 'project',
    owner: 'project-1',
    text: 'Format is markdown.',
    rules: [],
  });
  const stage = service.saveDocument(service.revision, {
    id: 'stage-private',
    level: 'stage',
    owner: 'project-1',
    stage: 'write-report',
    text: 'Use the approved template.',
    rules: [],
  });
  const snapshot = service.createSnapshot(
    service.revision,
    request({
      stages: [
        {
          id: 'write-report',
          enabled: [],
          disabled: ['global-style'],
          extra: 'Keep it concise.',
          tools: ['file.write'],
          skills: ['writing', 'reporting'],
        },
        {
          id: 'test-report',
          enabled: [],
          disabled: [],
          extra: '',
          tools: ['shell.readonly'],
          skills: ['checking'],
        },
      ],
    }),
  );
  const frozen = service.getSnapshot(snapshot.id);
  const write = frozen.stages.find((item) => item.id === 'write-report')!;
  const check = frozen.stages.find((item) => item.id === 'test-report')!;
  assert.deepEqual(
    write.activeDocs.map((doc) => doc.id).sort(),
    [project.document.id, stage.document.id, write.activeDocs.find((doc) => doc.id.startsWith('custom:'))!.id].sort(),
  );
  assert.deepEqual(write.tools, ['file.write']);
  assert.deepEqual(write.skills, ['writing', 'reporting']);
  assert.deepEqual(check.activeDocs.map((doc) => doc.id).sort(), [global.document.id, project.document.id].sort());
  assert.deepEqual(check.tools, ['shell.readonly']);
  assert.deepEqual(check.skills, ['checking']);
  assert.equal(
    write.activeDocs.some((doc) => doc.id === global.document.id),
    false,
  );
  assert.equal(
    write.activeDocs.some((doc) => doc.id === project.document.id),
    true,
  );
  assert.equal(write.activeDocs.find((doc) => doc.id === stage.document.id)?.version, 1);
});

test('document edits create versions while existing snapshots keep their exact text and hashes', (t) => {
  const { service } = fixture(t);
  const first = service.saveDocument(service.revision, {
    id: 'project-policy',
    level: 'project',
    owner: 'project-1',
    text: 'First version.',
    rules: [],
  });
  const frozen = service.createSnapshot(service.revision, request());
  const second = service.saveDocument(service.revision, {
    id: 'project-policy',
    level: 'project',
    owner: 'project-1',
    text: 'Second version.',
    rules: [],
  });
  assert.equal(first.document.version, 1);
  assert.equal(second.document.version, 2);
  assert.equal(service.getSnapshot(frozen.id).stages[0]?.activeDocs[0]?.text, 'First version.');
});

test('compatible free text creates no question and distinct actions proceed without human answers', (t) => {
  const { service } = fixture(t, () => ({ status: 'checked', conflicts: [] }));
  const snapshot = service.createSnapshot(service.revision, request());
  const first = service.gate({
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'write-1',
    scope: 'report',
    effect: { format: 'md' },
  });
  const second = service.gate({
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'write-2',
    scope: 'report',
    effect: { format: 'md' },
  });
  assert.deepEqual(first, { state: 'ready' });
  assert.deepEqual(second, { state: 'ready' });
  service.consume({
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'write-1',
    scope: 'report',
    effect: { format: 'md' },
  });
  assert.deepEqual(
    service.gate({
      attempt: 'attempt-1',
      snapshot: snapshot.id,
      stage: 'write-report',
      actionId: 'write-1',
      scope: 'report',
      effect: { format: 'md' },
    }),
    { state: 'denied', reason: 'action-already-consumed' },
  );
});

test('a cited conflict waits for its affected action, can be allowed once, and cannot be replayed', (t) => {
  let shouldConflict = true;
  const { service } = fixture(t, (input) => ({
    status: 'checked',
    conflicts: shouldConflict
      ? [
          {
            document: { id: 'global-policy', version: 1, hash: input.documents.find((doc) => doc.id === 'global-policy')!.hash },
            quote: 'Do not publish externally.',
            reason: 'This action sends the report to a public destination.',
            affectedActions: [input.action.actionId],
          },
        ]
      : [],
  }));
  service.saveDocument(service.revision, {
    id: 'global-policy',
    level: 'global',
    owner: 'global',
    text: 'Do not publish externally.',
    rules: [],
  });
  const snapshot = service.createSnapshot(service.revision, request());
  const action = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'publish-1',
    scope: 'report',
    effect: { destination: 'public' },
  };
  const gate = service.gate(action);
  assert.equal(gate.state, 'waiting');
  if (gate.state !== 'waiting') throw new Error('Expected conflict question');
  assert.match(gate.question.conflicts[0]?.quote ?? '', /Do not publish externally/);
  assert.deepEqual(gate.question.affectedActions, ['publish-1']);
  service.answer(service.revision, gate.question.id, true);
  assert.deepEqual(service.gate(action), { state: 'ready' });
  service.consume(action);
  assert.deepEqual(service.gate(action), { state: 'denied', reason: 'action-already-consumed' });
  assert.throws(() => service.answer(service.revision, gate.question.id, true), /answered/i);

  shouldConflict = false;
  const changedAction = { ...action, effect: { destination: 'internal' } };
  assert.deepEqual(service.gate(changedAction), { state: 'ready' });
});

test('a follow-rule answer is persisted and remains scoped to the exact action after restart', (t) => {
  const { dir, service } = fixture(t, (input) => ({
    status: 'checked',
    conflicts: [
      {
        document: { id: 'global-policy', version: 1, hash: input.documents.find((doc) => doc.id === 'global-policy')!.hash },
        quote: 'Do not publish externally.',
        reason: 'Public destination conflicts with the instruction.',
        affectedActions: [input.action.actionId],
      },
    ],
  }));
  service.saveDocument(service.revision, {
    id: 'global-policy',
    level: 'global',
    owner: 'global',
    text: 'Do not publish externally.',
    rules: [],
  });
  const snapshot = service.createSnapshot(service.revision, request());
  const action = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'publish-once',
    scope: 'report',
    effect: { destination: 'public' },
  };
  const gate = service.gate(action);
  assert.equal(gate.state, 'waiting');
  if (gate.state !== 'waiting') throw new Error('Expected conflict question');
  service.close();

  const reloaded = createInstructionService({ dataDir: dir, analyze: () => ({ status: 'checked', conflicts: [] }) });
  services.add(reloaded);
  t.after(() => {
    reloaded.close();
    services.delete(reloaded);
  });
  assert.equal(reloaded.gate(action).state, 'waiting');
  reloaded.answer(reloaded.revision, gate.question.id, false);
  assert.deepEqual(reloaded.gate(action), { state: 'denied', reason: 'owner-followed-rule' });
  assert.deepEqual(reloaded.gate({ ...action, effect: { destination: 'internal' } }), { state: 'ready' });
  reloaded.close();
});

test('invalid citations and missing analyzers remain unavailable instead of creating false permission', (t) => {
  const bad = fixture(t, (input) => ({
    status: 'checked',
    conflicts: [
      {
        document: { id: 'missing', version: 1, hash: '0'.repeat(64) },
        quote: 'not in snapshot',
        reason: 'invalid citation',
        affectedActions: [input.action.actionId],
      },
    ],
  }));
  const snapshot = bad.service.createSnapshot(bad.service.revision, request());
  const action = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'action-1',
    scope: 'report',
    effect: { write: true },
  };
  assert.equal(bad.service.gate(action).state, 'unavailable');

  const absent = fixture(t);
  const absentSnapshot = absent.service.createSnapshot(absent.service.revision, request());
  assert.equal(absent.service.gate({ ...action, snapshot: absentSnapshot.id }).state, 'unavailable');
});

test('same-level formal conflicts ask only when the action depends on that key', (t) => {
  const { service } = fixture(t, () => ({ status: 'checked', conflicts: [] }));
  service.saveDocument(service.revision, {
    id: 'stage-format-a',
    level: 'stage',
    owner: 'project-1',
    stage: 'write-report',
    text: 'Use Markdown.',
    rules: [{ key: 'format', scope: 'report', value: 'md', quote: 'Use Markdown.' }],
  });
  service.saveDocument(service.revision, {
    id: 'stage-format-b',
    level: 'stage',
    owner: 'project-1',
    stage: 'write-report',
    text: 'Use plain text.',
    rules: [{ key: 'format', scope: 'report', value: 'txt', quote: 'Use plain text.' }],
  });
  const snapshot = service.createSnapshot(service.revision, request());
  const base = { attempt: 'attempt-1', snapshot: snapshot.id, stage: 'write-report', scope: 'report' };
  const unrelated = service.gate({ ...base, actionId: 'unrelated', effect: { filename: 'report.txt' } });
  assert.deepEqual(unrelated, { state: 'ready' });
  const dependent = service.gate({ ...base, actionId: 'format-report', effect: { format: 'md' } });
  assert.equal(dependent.state, 'waiting');
});

test('snapshot selection rejects unknown, duplicate, or conflicting enable/disable IDs', (t) => {
  const { service } = fixture(t);
  service.saveDocument(service.revision, {
    id: 'project-policy',
    level: 'project',
    owner: 'project-1',
    text: 'Project rule.',
    rules: [],
  });
  assert.throws(
    () =>
      service.createSnapshot(
        service.revision,
        request({ stages: [{ id: 'write-report', enabled: ['unknown'], disabled: [], extra: '', tools: [], skills: [] }] }),
      ),
    /document/i,
  );
  assert.throws(
    () =>
      service.createSnapshot(
        service.revision,
        request({
          stages: [{ id: 'write-report', enabled: ['project-policy'], disabled: ['project-policy'], extra: '', tools: [], skills: [] }],
        }),
      ),
    /overlap/i,
  );
});

test('gate and consume keep analyzer input detached and reject caller action mutation before consume', (t) => {
  const action: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: '',
    stage: 'write-report',
    actionId: 'mutating-analysis',
    scope: 'report',
    effect: { destination: 'original' },
  };
  let mutateCaller = false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-instructions-action-'));
  let service = createInstructionService({
    dataDir: dir,
    analyze: (input) => {
      input.action.effect = { destination: 'analyzer-copy-only' };
      if (mutateCaller) {
        action.effect = { destination: 'callback-mutated' };
        mutateCaller = false;
      }
      return { status: 'checked', conflicts: [] };
    },
  });
  services.add(service);
  t.after(() => {
    service.close();
    services.delete(service);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const snapshot = service.createSnapshot(service.revision, request());
  action.snapshot = snapshot.id;
  mutateCaller = true;
  assert.throws(() => service.consume(action), /not ready/i);
  assert.deepEqual(action.effect, { destination: 'callback-mutated' });
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'instructions', 'v1.json'), 'utf8')) as {
    questions: unknown[];
    consumed: string[];
  };
  assert.equal(state.questions.length, 0);
  assert.deepEqual(state.consumed, []);

  const changedAction = { ...action, effect: { destination: 'callback-mutated' } };
  assert.deepEqual(service.gate(changedAction), { state: 'ready' });
  service.consume(changedAction);
  const originalAction = { ...action, effect: { destination: 'original' } };
  assert.deepEqual(service.gate(originalAction), { state: 'ready' });
  service.consume(originalAction);
  service.close();
  services.delete(service);

  service = createInstructionService({ dataDir: dir, analyze: () => ({ status: 'checked', conflicts: [] }) });
  services.add(service);
  assert.deepEqual(service.gate(changedAction), { state: 'denied', reason: 'action-already-consumed' });
  assert.deepEqual(service.gate(originalAction), { state: 'denied', reason: 'action-already-consumed' });
});

test('instruction analyzer cannot authorize using a stale registry revision', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-instructions-revision-'));
  const service = createInstructionService({
    dataDir: dir,
    analyze: () => {
      service.saveDocument(service.revision, {
        id: 'changed-during-analysis',
        level: 'project',
        owner: 'project-1',
        text: 'Changed during analysis.',
        rules: [],
      });
      return { status: 'checked', conflicts: [] };
    },
  });
  services.add(service);
  t.after(() => {
    service.close();
    services.delete(service);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const snapshot = service.createSnapshot(service.revision, request());
  const action = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'revision-change',
    scope: 'report',
    effect: { destination: 'local' },
  };
  assert.deepEqual(service.gate(action), { state: 'unavailable', reason: 'instruction-state-changed-during-analysis' });
  assert.throws(() => service.consume(action), /not ready/i);
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'instructions', 'v1.json'), 'utf8')) as {
    questions: unknown[];
    consumed: string[];
  };
  assert.equal(persisted.questions.length, 0);
  assert.deepEqual(persisted.consumed, []);
});

test('pure preview matches capture including precedence, compatible rules, selection and stable custom text without writes', (t) => {
  const { dir, service } = fixture(t);
  for (const [id, level, format] of [
    ['g', 'global', 'txt'],
    ['p', 'project', 'json'],
    ['s', 'stage', 'md'],
  ] as const) {
    service.saveDocument(service.revision, {
      id,
      level,
      owner: level === 'global' ? 'global' : 'project-1',
      ...(level === 'stage' ? { stage: 'write-report' } : {}),
      text: `Use ${format}. Speak Russian.`,
      rules: [
        { key: 'format', scope: 'report', value: format, quote: `Use ${format}.` },
        ...(level === 'global' ? [{ key: 'language', scope: 'report', value: 'ru', quote: 'Speak Russian.' }] : []),
      ],
    });
  }
  const req = request();
  req.stages[0]!.extra = 'Preserve executor base instructions.';
  const file = path.join(dir, 'instructions', 'v1.json');
  const before = fs.readFileSync(file, 'utf8');
  const rev = service.revision;
  const preview = service.preview(req);
  assert.deepEqual(service.preview(req), preview);
  assert.equal(service.revision, rev);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(
    preview.stages[0]!.rules.map(({ key, value }) => [key, value]),
    [
      ['format', 'md'],
      ['language', 'ru'],
    ],
  );
  assert.deepEqual(
    preview.stages[0]!.overriddenRules.map((rule) => rule.value),
    ['txt', 'json'],
  );
  assert.doesNotMatch(preview.stages[0]!.effectiveText, /Use txt|Use json/);
  assert.match(preview.stages[0]!.effectiveText, /Use md.*|Speak Russian/);
  assert.match(preview.stages[0]!.effectiveText, /Preserve executor base instructions/);
  const captured = service.getSnapshot(service.createSnapshot(rev, req).id);
  assert.deepEqual(captured.stages, preview.stages);
  req.stages[0]!.disabled = ['p'];
  const disabled = service.preview(req).stages[0]!;
  assert.equal(
    disabled.activeDocs.some((doc) => doc.id === 'p'),
    false,
  );
  assert.equal(
    disabled.availableDocs.some((doc) => doc.id === 'p'),
    true,
  );
});

test('document identity cannot be moved to another project or level by reusing its ID', (t) => {
  const { service } = fixture(t);
  const original = { id: 'private', level: 'project' as const, owner: 'project-1', text: 'Private source.', rules: [] };
  service.saveDocument(0, original);
  assert.throws(() => service.saveDocument(service.revision, { ...original, owner: 'project-2' }), /immutable/);
  assert.throws(() => service.saveDocument(service.revision, { ...original, owner: 'global', level: 'global' }), /immutable/);
  assert.equal(service.listDocuments('project-2').length, 0);
});

test('ambiguous owner quotation is rejected without erasing compatible prose from the effective input', (t) => {
  const { service } = fixture(t);
  assert.throws(
    () =>
      service.saveDocument(0, {
        id: 'export-format',
        level: 'global',
        owner: 'global',
        text: 'Export TXT. Archive TXT unchanged.',
        rules: [{ key: 'format', scope: 'export', value: 'txt', quote: 'TXT' }],
      }),
    /ambiguous/,
  );
  assert.equal(service.revision, 0);
  service.saveDocument(0, {
    id: 'export-format',
    level: 'global',
    owner: 'global',
    text: 'Export TXT. Archive TXT unchanged.',
    rules: [{ key: 'format', scope: 'export', value: 'txt', quote: 'Export TXT.' }],
  });
  service.saveDocument(service.revision, {
    id: 'stage-format',
    level: 'stage',
    owner: 'project-1',
    stage: 'write-report',
    text: 'Export MD.',
    rules: [{ key: 'format', scope: 'export', value: 'md', quote: 'Export MD.' }],
  });
  const projected = service.preview(request()).stages[0]!;
  assert.match(projected.effectiveText, /Archive TXT unchanged\./);
  assert.match(projected.effectiveText, /Export MD\./);
  assert.doesNotMatch(projected.effectiveText, /Export TXT\./);
  assert.equal(projected.overriddenRules[0]!.quote, 'Export TXT.');
});

test('unversioned historical projection stays byte-exact while new captures declare their calculation version', (t) => {
  const { dir, service } = fixture(t);
  const captured = service.getSnapshot(service.createSnapshot(0, request()).id);
  assert.equal(captured.stages[0]!.projectionVersion, 2);
  const file = path.join(dir, 'instructions', 'v1.json');
  const prior = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete prior.snapshots[0].stages[0].projectionVersion;
  prior.snapshots[0].stages[0].effectiveText = 'Exact historical rendered text from its older algorithm.';
  const bytes = JSON.stringify(prior, null, 2) + '\n';
  service.close();
  fs.writeFileSync(file, bytes);
  const reopened = createInstructionService({ dataDir: dir });
  try {
    assert.deepEqual(reopened.getSnapshot(captured.id), prior.snapshots[0]);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
    const next = reopened.getSnapshot(reopened.createSnapshot(reopened.revision, request({ attempt: 'new-attempt' })).id);
    assert.equal(next.stages[0]!.projectionVersion, 2);
    assert.deepEqual(reopened.getSnapshot(captured.id), prior.snapshots[0]);
  } finally {
    reopened.close();
  }
});

test('formal operation gate never calls semantic analysis and one-off answers cannot bypass final authority', (t) => {
  let analyzed = 0;
  const { service } = fixture(t, () => {
    analyzed++;
    throw new Error('No model for formal actions');
  });
  service.saveDocument(0, {
    id: 'command-rule',
    level: 'global',
    owner: 'global',
    text: 'Use Python.',
    rules: [{ key: 'command', scope: 'write-report', value: 'python', quote: 'Use Python.' }],
  });
  const snapshot = service.createSnapshot(service.revision, request());
  const action: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'actual-command',
    scope: 'write-report',
    effect: { command: 'node' },
  };
  const waiting = service.gateFormal(action);
  assert.equal(waiting.state, 'waiting');
  if (waiting.state !== 'waiting') throw new Error('Question expected');
  service.answer(service.revision, waiting.question.id, true);
  assert.deepEqual(
    service.guardedFormal(action, () => false),
    { state: 'unavailable', reason: 'instruction-guard-rejected' },
  );
  assert.deepEqual(
    service.guardedFormal(action, () => true),
    { state: 'ready' },
  );
  assert.deepEqual(
    service.guardedFormal(action, () => true),
    { state: 'denied', reason: 'action-already-consumed' },
  );
  assert.equal(analyzed, 0);
});

test('formal path exposes unresolved prose and unknown operation keys while no-doc actions remain model-free', (t) => {
  let analyzed = 0;
  const { service } = fixture(t, () => {
    analyzed++;
    throw new Error('No model');
  });
  const snapshot = service.createSnapshot(0, request());
  const action: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'program',
    scope: 'write-report',
    effect: { command: 'node' },
  };
  assert.deepEqual(service.gateFormal(action), { state: 'ready' });
  service.saveDocument(service.revision, {
    id: 'unknown',
    level: 'global',
    owner: 'global',
    text: 'Do not publish externally.',
    rules: [],
  });
  const unclear = service.createSnapshot(service.revision, request({ attempt: 'unclear' }));
  assert.match(
    (service.gateFormal({ ...action, attempt: 'unclear', snapshot: unclear.id }) as { reason: string }).reason,
    /needs-content-review/,
  );
  service.saveDocument(service.revision, {
    id: 'format-only',
    level: 'global',
    owner: 'global',
    text: 'Write Markdown.',
    rules: [{ key: 'format', scope: 'write-report', value: 'md', quote: 'Write Markdown.' }],
  });
  const known = service.createSnapshot(
    service.revision,
    request({ attempt: 'known', stages: [{ ...request().stages[0]!, disabled: ['unknown'] }] }),
  );
  assert.match(
    (service.gateFormal({ ...action, attempt: 'known', snapshot: known.id }) as { reason: string }).reason,
    /unknown-effect-key/,
  );
  assert.deepEqual(service.gateFormal({ ...action, attempt: 'known', snapshot: known.id, scope: 'independent' }), { state: 'ready' });
  assert.equal(analyzed, 0);
});

test('checked receipt is bound to the exact effect and survives restart without another analyzer', (t) => {
  const { dir, service } = fixture(t);
  service.saveDocument(0, { id: 'policy', level: 'global', owner: 'global', text: 'Do not publish.', rules: [] });
  const snapshot = service.createSnapshot(service.revision, request());
  const action: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'publish',
    scope: 'write-report',
    effect: { target: 'external' },
  };
  assert.equal(service.gate(action).state, 'unavailable');
  const input = service.analysisInput(action);
  const doc = input.documents[0]!;
  service.recordAnalysis(
    service.revision,
    action,
    {
      status: 'checked',
      conflicts: [
        {
          document: { id: doc.id, version: doc.version, hash: doc.hash },
          quote: doc.text,
          reason: 'Publishing contradicts the selected document.',
          affectedActions: [action.actionId],
        },
      ],
    },
    { model: 'synthetic-model', session: 'synthetic-session', checkedAt: new Date().toISOString() },
  );
  const waiting = service.gate(action);
  assert.equal(waiting.state, 'waiting');
  if (waiting.state !== 'waiting') throw new Error('Question expected');
  service.close();
  const reopened = createInstructionService({ dataDir: dir });
  try {
    assert.deepEqual(reopened.gate(action), waiting);
    assert.equal(reopened.gate({ ...action, effect: { target: 'different' } }).state, 'unavailable');
    reopened.answer(reopened.revision, waiting.question.id, true);
    assert.deepEqual(
      reopened.guarded(action, () => true),
      { state: 'ready' },
    );
    assert.deepEqual(reopened.gate(action), { state: 'denied', reason: 'action-already-consumed' });
    assert.equal(reopened.questions(snapshot.id).questions[0]!.status, 'allowed-once');
    assert.equal(reopened.getSnapshot(snapshot.id).stages[0]!.activeDocs[0]!.text, 'Do not publish.');
  } finally {
    reopened.close();
  }
});

test('transmission question precedes semantic disclosure and its one-off answer grants only that exact transmission', (t) => {
  const { service } = fixture(t);
  service.saveDocument(0, {
    id: 'local-only',
    level: 'global',
    owner: 'global',
    text: 'Keep analysis local.',
    rules: [{ key: 'transport', scope: 'instruction-analysis', value: 'local', quote: 'Keep analysis local.' }],
  });
  const snapshot = service.createSnapshot(service.revision, request());
  const transfer: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'run:instruction-analysis',
    scope: 'instruction-analysis',
    effect: { transport: 'model', target: 'codex' },
  };
  const gate = service.gateDisclosure(transfer);
  assert.equal(gate.state, 'waiting');
  if (gate.state !== 'waiting') throw new Error('Expected transmission question');
  service.answer(service.revision, gate.question.id, true);
  assert.equal(service.guardedDisclosure(transfer, () => true).state, 'ready');
  assert.equal(service.gateDisclosure(transfer).state, 'denied');
  assert.equal(
    service.gate({ ...transfer, actionId: 'actual-operation', scope: 'write-report', effect: { command: 'node' } }).state,
    'unavailable',
  );
});

test('answers stay mode-bound for the same action while consumption forbids replay across all modes', (t) => {
  const { dir, service } = fixture(t);
  service.saveDocument(0, {
    id: 'command',
    level: 'global',
    owner: 'global',
    text: 'Use Python.',
    rules: [{ key: 'command', scope: 'write-report', value: 'python', quote: 'Use Python.' }],
  });
  const snapshot = service.createSnapshot(service.revision, request());
  const action: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'identical-action',
    scope: 'write-report',
    effect: { command: 'node' },
  };
  const formal = service.gateFormal(action);
  assert.equal(formal.state, 'waiting');
  if (formal.state !== 'waiting') throw new Error('Expected formal question');
  service.answer(service.revision, formal.question.id, true);
  assert.equal(service.gate(action).state, 'unavailable', 'formal answer cannot stand in for semantic evidence');
  const disclosure = service.gateDisclosure(action);
  assert.equal(disclosure.state, 'waiting');
  if (disclosure.state !== 'waiting') throw new Error('Expected a separate disclosure question');
  assert.notEqual(disclosure.question.id, formal.question.id);
  assert.equal(disclosure.question.mode, 'disclosure');
  assert.equal(formal.question.mode, 'formal');
  assert.deepEqual(
    service.guardedFormal(action, () => true),
    { state: 'ready' },
  );
  for (const gate of [service.gate(action), service.gateFormal(action), service.gateDisclosure(action)])
    assert.deepEqual(gate, { state: 'denied', reason: 'action-already-consumed' });
  service.close();
  const reopened = createInstructionService({ dataDir: dir });
  try {
    assert.deepEqual(reopened.gateDisclosure(action), { state: 'denied', reason: 'action-already-consumed' });
    assert.deepEqual(reopened.gate(action), { state: 'denied', reason: 'action-already-consumed' });
    assert.equal(reopened.questions(snapshot.id).questions.length, 2);
  } finally {
    reopened.close();
  }
});

test('formal and disclosure facts reject arrays, objects and null rather than flattening them into scalar strings', (t) => {
  const { service } = fixture(t);
  service.saveDocument(0, {
    id: 'arguments',
    level: 'global',
    owner: 'global',
    text: 'Use exact arguments.',
    rules: [{ key: 'arguments', scope: 'write-report', value: 'a,b,c', quote: 'Use exact arguments.' }],
  });
  const snapshot = service.createSnapshot(service.revision, request());
  const base: InstructionAction = {
    attempt: 'attempt-1',
    snapshot: snapshot.id,
    stage: 'write-report',
    actionId: 'typed-facts',
    scope: 'write-report',
    effect: {},
  };
  for (const value of [['a,b', 'c'], ['a', 'b,c'], { to: 'a,b,c' }, null]) {
    assert.equal(service.gateFormal({ ...base, effect: { arguments: value } }).state, 'unavailable');
    assert.equal(service.gateDisclosure({ ...base, effect: { arguments: value } }).state, 'unavailable');
  }
  assert.deepEqual(service.gateFormal({ ...base, effect: { arguments: 'a,b,c' } }), { state: 'ready' });
});
