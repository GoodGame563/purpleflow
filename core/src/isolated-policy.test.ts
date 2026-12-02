import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  freezePolicy,
  authorize,
  resolveSelectedContext,
  validateRegistrations,
  type Policy,
  type Registrations,
} from './isolated/policy.js';

const ref = { id: 'harness_read', digest: 'a'.repeat(64) };
const policy = (): Policy => ({
  version: 1,
  executionId: 'e1',
  epoch: '1',
  model: 'gpt-6-luna',
  effort: 'high',
  access: 'read-only',
  roots: [],
  skills: [],
  tools: [ref],
  memory: [],
  instructions: [],
});
const registered: Registrations = {
  models: new Set(['gpt-6-luna']),
  efforts: new Set(['high']),
  skills: new Set(['skill-a', 'skill-b']),
  tools: new Set(['harness_read']),
};

test('policy snapshot is deep, immutable, and revocation is checked on every authorization', () => {
  const p = policy();
  const saved = freezePolicy(p, registered);
  p.tools.length = 0;
  assert.deepEqual(authorize(saved, 'tool', ref.id, '1'), ref);
  assert.throws(() => authorize(saved, 'tool', ref.id, '2'), /revoked/);
  assert.throws(() => authorize(freezePolicy(p, registered), 'tool', ref.id, '1'), /denied/);
  assert.ok(Object.isFrozen(saved) && Object.isFrozen(saved.tools));
});

test('empty arrays clear inherited grants and do not authorize unknown tools', () => {
  const saved = freezePolicy({ ...policy(), tools: [] }, registered);
  assert.deepEqual(saved.tools, []);
  assert.throws(() => authorize(saved, 'tool', ref.id, '1'), /denied/);
});

test('rejects duplicate, unknown, malformed, and unregistered policy entries', () => {
  assert.throws(() => freezePolicy({ ...policy(), tools: [ref, ref] }, registered), /duplicate/);
  assert.throws(() => freezePolicy({ ...policy(), tools: [{ ...ref, other: true } as never] }, registered), /unknown/);
  assert.throws(() => freezePolicy({ ...policy(), tools: [{ ...ref, digest: 'bad' }] }, registered), /digest/);
  assert.throws(() => freezePolicy({ ...policy(), tools: [{ ...ref, id: 'shell_command' }] }, registered), /unregistered tool/);
  assert.throws(() => freezePolicy({ ...policy(), effort: 'unsupported' }, registered), /unsupported effort/);
  assert.throws(
    () => validateRegistrations(freezePolicy({ ...policy(), tools: [] }), { ...registered, models: new Set() }),
    /unregistered model/,
  );
});

test('authorization is category-specific and duplicate IDs across categories are rejected', () => {
  const toolRef = { id: 'tool-a', digest: '1'.repeat(64) };
  const skillRef = { id: 'skill-a', digest: '2'.repeat(64) };
  const saved = freezePolicy({
    ...policy(),
    tools: [toolRef],
    skills: [skillRef],
  });
  assert.deepEqual(authorize(saved, 'tool', toolRef.id, '1'), toolRef);
  assert.deepEqual(authorize(saved, 'skill', skillRef.id, '1'), skillRef);
  assert.throws(() => authorize(saved, 'tool', skillRef.id, '1'), /denied/);
  assert.throws(() => authorize(saved, 'skill', toolRef.id, '1'), /denied/);

  const kinds = ['tool', 'skill', 'instruction', 'memory'] as const;
  const refIn = (kind: (typeof kinds)[number], id: string) => {
    if (kind === 'tool') return { tools: [{ id, digest: '3'.repeat(64) }] };
    if (kind === 'skill') return { skills: [{ id, digest: '3'.repeat(64) }] };
    if (kind === 'instruction') return { instructions: [{ id, digest: '3'.repeat(64), level: 'stage' as const }] };
    return { memory: [{ id, digest: '3'.repeat(64), sourceId: 'source', grantId: 'grant' }] };
  };
  for (const left of kinds)
    for (const right of kinds) {
      if (left === right) continue;
      assert.throws(
        () => freezePolicy({ ...policy(), ...refIn(left, 'collision'), ...refIn(right, 'collision') }),
        /duplicate ID across categories/,
      );
    }
});

test('validates every selected category before invoking any resolver', () => {
  const p = freezePolicy({
    ...policy(),
    skills: [{ id: 'skill-a', digest: 'b'.repeat(64) }],
    instructions: [{ id: 'stage-a', digest: 'c'.repeat(64), level: 'stage' }],
    memory: [{ id: 'memo-a', digest: 'd'.repeat(64), sourceId: 'source-a', grantId: 'grant-a' }],
  });
  let calls = 0;
  const resolver = () => {
    calls++;
    return undefined;
  };
  assert.throws(() => resolveSelectedContext(p, '1', { skills: ['skill-a'], instructions: ['not-an-instruction'] }, resolver), /denied/);
  assert.equal(calls, 0);
  assert.throws(() => resolveSelectedContext(p, '1', { skills: ['skill-a'], memory: ['memo-a'] }, resolver), /P4M_NOT_CONNECTED/);
  assert.equal(calls, 0);
});

test('resolves only selected skill content, validates digest, and never accepts parent context', () => {
  const p = freezePolicy(
    {
      ...policy(),
      skills: [
        { id: 'skill-a', digest: 'b'.repeat(64) },
        { id: 'skill-b', digest: 'c'.repeat(64) },
      ],
    },
    registered,
  );
  const contexts = resolveSelectedContext(p, '1', { skills: ['skill-a'] }, (_kind, source) => ({
    id: source.id,
    digest: source.digest,
    text: `content:${source.id}`,
  }));
  assert.deepEqual(
    contexts.skills.map((x) => x.text),
    ['content:skill-a'],
  );
  assert.throws(
    () =>
      resolveSelectedContext(p, '1', { skills: ['skill-b'] }, (_kind, source) => ({ ...source, text: 'wrong', digest: 'd'.repeat(64) })),
    /changed/,
  );
  assert.throws(() => resolveSelectedContext(p, '1', { memory: ['memo-a'] }, () => undefined), /denied/);
});

test('instruction order is stage, project, global and memory requires a real resolver', () => {
  const p = freezePolicy({
    ...policy(),
    instructions: [
      { id: 'global', digest: '1'.repeat(64), level: 'global' },
      { id: 'project', digest: '2'.repeat(64), level: 'project' },
      { id: 'stage', digest: '3'.repeat(64), level: 'stage' },
    ],
    memory: [{ id: 'memo-a', digest: '4'.repeat(64), sourceId: 'source-a', grantId: 'grant-a' }],
  });
  const result = resolveSelectedContext(p, '1', {}, (_kind, source) => ({ id: source.id, digest: source.digest, text: source.id }));
  assert.deepEqual(
    result.instructions.map((x) => x.id),
    ['stage', 'project', 'global'],
  );
  assert.deepEqual(result.memory, []);
  assert.throws(() => resolveSelectedContext(p, '1', { memory: ['memo-a'] }, () => undefined), /P4M_NOT_CONNECTED/);
});

test('explicit instruction selection cannot reorder or remove rules and preserves same-level snapshot order', () => {
  const p = freezePolicy({
    ...policy(),
    instructions: [
      { id: 'global-a', digest: '1'.repeat(64), level: 'global' },
      { id: 'stage-a', digest: '2'.repeat(64), level: 'stage' },
      { id: 'project-a', digest: '3'.repeat(64), level: 'project' },
      { id: 'stage-b', digest: '4'.repeat(64), level: 'stage' },
      { id: 'global-b', digest: '5'.repeat(64), level: 'global' },
    ],
  });
  const resolve = (_kind: 'skill' | 'instruction' | 'memory', source: { id: string; digest: string }) => ({
    id: source.id,
    digest: source.digest,
    text: source.id,
  });
  const explicit = resolveSelectedContext(p, '1', { instructions: ['global-b', 'stage-b', 'global-a'] }, resolve);
  assert.deepEqual(
    explicit.instructions.map((x) => x.id),
    ['stage-a', 'stage-b', 'project-a', 'global-a', 'global-b'],
  );
  const empty = resolveSelectedContext(p, '1', { instructions: [] }, resolve);
  assert.deepEqual(
    empty.instructions.map((x) => x.id),
    ['stage-a', 'stage-b', 'project-a', 'global-a', 'global-b'],
  );
});
