import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  freezePolicy,
  authorize,
  resolveSelectedContext,
  validateRegistrations,
  type Policy,
  type Registrations,
  type ToolRegistration,
  type InstructionRegistration,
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
function registrationsFor(
  input: Policy,
  overrides: { tools?: ReadonlyMap<string, ToolRegistration>; requiredInstructions?: Registrations['requiredInstructions'] } = {},
): Registrations {
  return {
    models: new Map([[input.model, new Set([input.effort])]]),
    skills: new Map(input.skills.map((r) => [r.id, r.digest])),
    tools: overrides.tools ?? new Map(input.tools.map((r) => [r.id, { digest: r.digest, sourceMutation: false, programAccess: false }])),
    instructions: new Map<string, InstructionRegistration>([
      ...input.instructions.map((r) => [r.id, { digest: r.digest, level: r.level, mandatory: false }] as const),
      ...(overrides.requiredInstructions ?? []).map((r) => [r.id, { digest: r.digest, level: r.level, mandatory: true }] as const),
    ]),
    memory: new Map(input.memory.map((r) => [r.id, r.digest])),
    requiredInstructions: overrides.requiredInstructions ?? [],
  };
}
const defaultPolicy = policy();
const registered = registrationsFor(defaultPolicy);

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
  assert.throws(() => freezePolicy({ ...policy(), effort: 'unsupported' }, registered), /unregistered model or unsupported effort/);
  const noTools: Policy = { ...policy(), tools: [] };
  const noToolsSnapshot = freezePolicy(noTools, registrationsFor(noTools));
  assert.throws(
    () => validateRegistrations(noToolsSnapshot, { ...registered, models: new Map() }),
    /unregistered model or unsupported effort/,
  );
});

test('authorization is category-specific and duplicate IDs across categories are rejected', () => {
  const toolRef = { id: 'tool-a', digest: '1'.repeat(64) };
  const skillRef = { id: 'skill-a', digest: '2'.repeat(64) };
  const input: Policy = { ...policy(), tools: [toolRef], skills: [skillRef] };
  const saved = freezePolicy(input, registrationsFor(input));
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
      const collision = { ...policy(), ...refIn(left, 'collision'), ...refIn(right, 'collision') } as Policy;
      assert.throws(() => freezePolicy(collision, registrationsFor(collision)), /duplicate ID across categories/);
    }
});

test('validates every selected category before invoking any resolver', () => {
  const input: Policy = {
    ...policy(),
    skills: [{ id: 'skill-a', digest: 'b'.repeat(64) }],
    instructions: [{ id: 'stage-a', digest: 'c'.repeat(64), level: 'stage' }],
    memory: [{ id: 'memo-a', digest: 'd'.repeat(64), sourceId: 'source-a', grantId: 'grant-a' }],
  };
  const p = freezePolicy(input, registrationsFor(input));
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
  const input: Policy = {
    ...policy(),
    skills: [
      { id: 'skill-a', digest: 'b'.repeat(64) },
      { id: 'skill-b', digest: 'c'.repeat(64) },
    ],
  };
  const p = freezePolicy(input, registrationsFor(input));
  const contexts = resolveSelectedContext(p, '1', { skills: ['skill-a'] }, (_kind, source) => ({
    id: source.id,
    digest: source.digest,
    text: 'content:' + source.id,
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

test('instruction order is stage, project, global and memory requires P4m', () => {
  const input: Policy = {
    ...policy(),
    instructions: [
      { id: 'global', digest: '1'.repeat(64), level: 'global' },
      { id: 'project', digest: '2'.repeat(64), level: 'project' },
      { id: 'stage', digest: '3'.repeat(64), level: 'stage' },
    ],
    memory: [{ id: 'memo-a', digest: '4'.repeat(64), sourceId: 'source-a', grantId: 'grant-a' }],
  };
  const p = freezePolicy(input, registrationsFor(input));
  const result = resolveSelectedContext(p, '1', {}, (_kind, source) => ({ id: source.id, digest: source.digest, text: source.id }));
  assert.deepEqual(
    result.instructions.map((x) => x.id),
    ['stage', 'project', 'global'],
  );
  assert.deepEqual(result.memory, []);
  assert.throws(() => resolveSelectedContext(p, '1', { memory: ['memo-a'] }, () => undefined), /P4M_NOT_CONNECTED/);
});

test('explicit instruction selection cannot reorder or remove rules and preserves same-level snapshot order', () => {
  const input: Policy = {
    ...policy(),
    instructions: [
      { id: 'global-a', digest: '1'.repeat(64), level: 'global' },
      { id: 'stage-a', digest: '2'.repeat(64), level: 'stage' },
      { id: 'project-a', digest: '3'.repeat(64), level: 'project' },
      { id: 'stage-b', digest: '4'.repeat(64), level: 'stage' },
      { id: 'global-b', digest: '5'.repeat(64), level: 'global' },
    ],
  };
  const p = freezePolicy(input, registrationsFor(input));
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

test('read-only ceilings reject writable roots, source mutations, and program access', () => {
  const roRoot = { repoId: 'repo-ro', sha: 'a'.repeat(40), access: 'read-only' as const };
  const rwRoot = { repoId: 'repo-rw', sha: 'b'.repeat(40), access: 'project-only' as const };
  const roOnly: Policy = { ...policy(), roots: [roRoot] };
  const projectRo: Policy = { ...policy(), access: 'project-only', roots: [roRoot] };
  const projectRw: Policy = { ...policy(), access: 'project-only', roots: [rwRoot] };
  const roAndRw: Policy = { ...policy(), roots: [rwRoot] };
  assert.doesNotThrow(() => freezePolicy(roOnly, registrationsFor(roOnly)));
  assert.doesNotThrow(() => freezePolicy(projectRo, registrationsFor(projectRo)));
  assert.doesNotThrow(() => freezePolicy(projectRw, registrationsFor(projectRw)));
  assert.throws(() => freezePolicy(roAndRw, registrationsFor(roAndRw)), /read-only policy contains writable root/);

  const writerRef = { id: 'harness_write', digest: 'c'.repeat(64) };
  const programRef = { id: 'syntax_check', digest: 'd'.repeat(64) };
  const mutating: Policy = { ...policy(), tools: [writerRef] };
  const program: Policy = { ...policy(), tools: [programRef] };
  const projectTools: Policy = { ...policy(), access: 'project-only', tools: [writerRef, programRef] };
  const accessRegs = registrationsFor(
    { ...policy(), tools: [] },
    {
      tools: new Map([
        [writerRef.id, { digest: writerRef.digest, sourceMutation: true, programAccess: false }],
        [programRef.id, { digest: programRef.digest, sourceMutation: false, programAccess: true }],
      ]),
    },
  );
  assert.throws(() => freezePolicy(mutating, accessRegs), /mutating tool or program/);
  assert.throws(() => freezePolicy(program, accessRegs), /mutating tool or program/);
  assert.doesNotThrow(() => freezePolicy(projectTools, accessRegs));
  assert.throws(() => freezePolicy({ ...mutating, tools: [{ ...writerRef, digest: 'e'.repeat(64) }] }, accessRegs), /unregistered tool/);
});

test('requires model-specific effort registration and retains mandatory instructions', () => {
  const effortPolicy = { ...policy(), model: 'gpt-6-luna', effort: 'high' };
  const unsupportedEffort: Registrations = {
    ...registrationsFor(effortPolicy),
    models: new Map([['gpt-6-luna', new Set(['low'])]]),
  };
  assert.throws(() => freezePolicy(effortPolicy, unsupportedEffort), /unregistered model or unsupported effort/);

  const mandatory = { id: 'safety-stage', digest: 'f'.repeat(64), level: 'stage' as const, required: true as const };
  const withRequired = { ...policy(), instructions: [{ id: 'global-note', digest: 'e'.repeat(64), level: 'global' as const }] };
  const regs = registrationsFor(withRequired, { requiredInstructions: [mandatory] });
  const snapshot = freezePolicy(withRequired, regs);
  assert.deepEqual(
    snapshot.instructions.map((r) => r.id),
    ['global-note', 'safety-stage'],
  );
  assert.throws(() => freezePolicy(withRequired, { ...regs, requiredInstructions: [] }), /mandatory instruction omitted from required set/);
  const resolved = resolveSelectedContext(snapshot, '1', { instructions: [] }, (_kind, source) => ({ ...source, text: source.id }));
  assert.deepEqual(
    resolved.instructions.map((r) => r.id),
    ['safety-stage', 'global-note'],
  );
  assert.doesNotThrow(() => validateRegistrations(snapshot, regs));
});
