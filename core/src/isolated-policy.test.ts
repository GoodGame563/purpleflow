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
  assert.deepEqual(authorize(saved, ref.id, '1'), ref);
  assert.throws(() => authorize(saved, ref.id, '2'), /revoked/);
  assert.throws(() => authorize(freezePolicy(p, registered), ref.id, '1'), /denied/);
  assert.ok(Object.isFrozen(saved) && Object.isFrozen(saved.tools));
});

test('empty arrays clear inherited grants and do not authorize unknown tools', () => {
  const saved = freezePolicy({ ...policy(), tools: [] }, registered);
  assert.deepEqual(saved.tools, []);
  assert.throws(() => authorize(saved, ref.id, '1'), /denied/);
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
  assert.throws(() => resolveSelectedContext(p, '1', { memory: ['memo-a'] }, () => undefined), /unavailable/);
});
