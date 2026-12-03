import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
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
const digestText = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const requiredRule = (id: string, digest: string, level: 'stage' | 'project' | 'global' = 'stage') => ({
  id,
  digest,
  level,
  required: true as const,
});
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
const mutableInstructions = (registrations: Registrations) => registrations.instructions as Map<string, InstructionRegistration>;
const mutableTools = (registrations: Registrations) => registrations.tools as Map<string, ToolRegistration>;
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

test('snapshot copies and freezes every caller-owned nested policy entry', () => {
  const p: Policy = {
    ...policy(),
    roots: [{ repoId: 'repo-a', sha: 'a'.repeat(40), access: 'read-only' }],
    skills: [{ id: 'skill-a', digest: 'b'.repeat(64) }],
    memory: [{ id: 'memory-a', digest: 'c'.repeat(64), sourceId: 'source-a', grantId: 'grant-a' }],
    instructions: [{ id: 'instruction-a', digest: 'd'.repeat(64), level: 'stage' }],
  };
  const saved = freezePolicy(p, registrationsFor(p));
  p.roots[0]!.sha = 'e'.repeat(40);
  p.skills[0]!.digest = 'f'.repeat(64);
  p.memory[0]!.grantId = 'revoked-grant';
  p.instructions[0]!.level = 'global';
  assert.equal(saved.roots[0]!.sha, 'a'.repeat(40));
  assert.equal(saved.skills[0]!.digest, 'b'.repeat(64));
  assert.equal(saved.memory[0]!.grantId, 'grant-a');
  assert.equal(saved.instructions[0]!.level, 'stage');
  assert.ok(Object.isFrozen(saved.roots[0]) && Object.isFrozen(saved.skills[0]));
  assert.ok(Object.isFrozen(saved.memory[0]) && Object.isFrozen(saved.instructions[0]));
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
  const contents = new Map([
    ['skill-a', 'verified skill fixture A'],
    ['skill-b', 'verified skill fixture B'],
  ]);
  const input: Policy = {
    ...policy(),
    skills: [
      { id: 'skill-a', digest: digestText(contents.get('skill-a')!) },
      { id: 'skill-b', digest: digestText(contents.get('skill-b')!) },
    ],
  };
  const p = freezePolicy(input, registrationsFor(input));
  const contexts = resolveSelectedContext(p, '1', { skills: ['skill-a'] }, (_kind, source) => {
    const text = contents.get(source.id);
    return text === undefined ? undefined : { id: source.id, digest: digestText(text), text };
  });
  assert.deepEqual(
    contexts.skills.map((x) => x.text),
    ['verified skill fixture A'],
  );
  assert.throws(
    () => resolveSelectedContext(p, '1', { skills: ['skill-b'] }, (_kind, source) => ({ ...source, text: 'wrong' })),
    /changed/,
  );
  assert.throws(
    () => resolveSelectedContext(p, '1', { skills: ['skill-a'] }, (_kind, source) => ({ ...source, text: 'arbitrary bytes' })),
    /changed/,
  );
  assert.throws(
    () => resolveSelectedContext(p, '1', { skills: ['skill-a'] }, (_kind, source) => ({ ...source, text: 42 as never })),
    /changed/,
  );
  assert.throws(() => resolveSelectedContext(p, '1', { memory: ['memo-a'] }, () => undefined), /denied/);
});

test('instruction order is stage, project, global and memory requires P4m', () => {
  const instructionTexts = new Map([
    ['global', 'global instruction fixture'],
    ['project', 'project instruction fixture'],
    ['stage', 'stage instruction fixture'],
  ]);
  const input: Policy = {
    ...policy(),
    instructions: [
      { id: 'global', digest: digestText(instructionTexts.get('global')!), level: 'global' },
      { id: 'project', digest: digestText(instructionTexts.get('project')!), level: 'project' },
      { id: 'stage', digest: digestText(instructionTexts.get('stage')!), level: 'stage' },
    ],
    memory: [{ id: 'memo-a', digest: '4'.repeat(64), sourceId: 'source-a', grantId: 'grant-a' }],
  };
  const p = freezePolicy(input, registrationsFor(input));
  const result = resolveSelectedContext(p, '1', {}, (_kind, source) => {
    const text = instructionTexts.get(source.id);
    return text === undefined ? undefined : { id: source.id, digest: digestText(text), text };
  });
  assert.deepEqual(
    result.instructions.map((x) => x.id),
    ['stage', 'project', 'global'],
  );
  assert.deepEqual(result.memory, []);
  assert.throws(() => resolveSelectedContext(p, '1', { memory: ['memo-a'] }, () => undefined), /P4M_NOT_CONNECTED/);
});

test('explicit instruction selection cannot reorder or remove rules and preserves same-level snapshot order', () => {
  const ids = ['global-a', 'stage-a', 'project-a', 'stage-b', 'global-b'];
  const instructionTexts = new Map(ids.map((id) => [id, `local instruction fixture ${id}`]));
  const input: Policy = {
    ...policy(),
    instructions: [
      { id: 'global-a', digest: digestText(instructionTexts.get('global-a')!), level: 'global' },
      { id: 'stage-a', digest: digestText(instructionTexts.get('stage-a')!), level: 'stage' },
      { id: 'project-a', digest: digestText(instructionTexts.get('project-a')!), level: 'project' },
      { id: 'stage-b', digest: digestText(instructionTexts.get('stage-b')!), level: 'stage' },
      { id: 'global-b', digest: digestText(instructionTexts.get('global-b')!), level: 'global' },
    ],
  };
  const p = freezePolicy(input, registrationsFor(input));
  const resolve = (_kind: 'skill' | 'instruction' | 'memory', source: { id: string; digest: string }) => {
    const text = instructionTexts.get(source.id);
    return text === undefined ? undefined : { id: source.id, digest: digestText(text), text };
  };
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

  const instructionTexts = new Map([
    ['safety-stage', 'required stage instruction fixture'],
    ['global-note', 'global instruction fixture'],
  ]);
  const mandatory = {
    id: 'safety-stage',
    digest: digestText(instructionTexts.get('safety-stage')!),
    level: 'stage' as const,
    required: true as const,
  };
  const withRequired = {
    ...policy(),
    instructions: [{ id: 'global-note', digest: digestText(instructionTexts.get('global-note')!), level: 'global' as const }],
  };
  const regs = registrationsFor(withRequired, { requiredInstructions: [mandatory] });
  const snapshot = freezePolicy(withRequired, regs);
  assert.deepEqual(
    snapshot.instructions.map((r) => r.id),
    ['global-note', 'safety-stage'],
  );
  assert.throws(() => freezePolicy(withRequired, { ...regs, requiredInstructions: [] }), /mandatory instruction omitted from required set/);
  const resolved = resolveSelectedContext(snapshot, '1', { instructions: [] }, (_kind, source) => {
    const text = instructionTexts.get(source.id);
    return text === undefined ? undefined : { ...source, text, digest: digestText(text) };
  });
  assert.deepEqual(
    resolved.instructions.map((r) => r.id),
    ['safety-stage', 'global-note'],
  );
  assert.doesNotThrow(() => validateRegistrations(snapshot, regs));
});

test('mandatory reference is canonical, deduplicated, revalidated, and materialized from its UTF-8 digest', () => {
  const text = 'Обязательная инструкция\n🙂';
  const digest = digestText(text);
  const required = requiredRule('safety-rule', digest, 'stage');
  const input: Policy = {
    ...policy(),
    tools: [],
    instructions: [{ id: required.id, digest, level: required.level }],
  };
  const regs = registrationsFor(input, { requiredInstructions: [required] });
  mutableInstructions(regs).set('optional-rule', { digest: digestText('optional'), level: 'global', mandatory: false });

  const snapshot = freezePolicy(input, regs);
  assert.deepEqual(snapshot.instructions, [{ id: required.id, digest, level: required.level }]);
  assert.doesNotThrow(() => validateRegistrations(snapshot, regs));
  const resolved = resolveSelectedContext(snapshot, '1', { instructions: [] }, (_kind, source) => ({
    ...source,
    text,
  }));
  assert.deepEqual(resolved.instructions, [{ id: required.id, digest, level: required.level, text }]);
});

test('mandatory catalog creation rejects malformed or inconsistent entries', () => {
  const cases: { name: string; expected: RegExp; prepare: (input: Policy, regs: Registrations) => void }[] = [
    {
      name: 'invalid required ID',
      expected: /mandatory instruction reference id/,
      prepare: (_input, regs) => {
        (regs.requiredInstructions[0] as { id: string }).id = 'bad id';
      },
    },
    {
      name: 'invalid required digest',
      expected: /mandatory instruction reference digest/,
      prepare: (_input, regs) => {
        (regs.requiredInstructions[0] as { digest: string }).digest = 'invalid';
      },
    },
    {
      name: 'non-canonical uppercase required digest',
      expected: /mandatory instruction reference digest/,
      prepare: (_input, regs) => {
        (regs.requiredInstructions[0] as { digest: string }).digest = 'A'.repeat(64);
      },
    },
    {
      name: 'invalid required level',
      expected: /mandatory instruction level/,
      prepare: (_input, regs) => {
        (regs.requiredInstructions[0] as { level: string }).level = 'owner';
      },
    },
    {
      name: 'non-true required flag',
      expected: /required must be true/,
      prepare: (_input, regs) => {
        (regs.requiredInstructions[0] as { required: unknown }).required = 1;
      },
    },
    {
      name: 'duplicate required IDs',
      expected: /duplicate mandatory instruction/,
      prepare: (_input, regs) => {
        (regs.requiredInstructions as object[]).push({ ...regs.requiredInstructions[0] });
      },
    },
    {
      name: 'unknown required fields',
      expected: /unknown mandatory instruction field/,
      prepare: (_input, regs) => {
        (regs.requiredInstructions[0] as Record<string, unknown>).extra = 'not-allowed';
      },
    },
    {
      name: 'unknown registration fields',
      expected: /unknown instruction registration field/,
      prepare: (_input, regs) => {
        mutableInstructions(regs).set('required-rule', {
          digest: digestText('required'),
          level: 'stage',
          mandatory: true,
          extra: 'not-allowed',
        } as never);
      },
    },
    {
      name: 'required entry without a matching registration',
      expected: /invalid mandatory instruction registration/,
      prepare: (_input, regs) => {
        mutableInstructions(regs).delete('required-rule');
      },
    },
    {
      name: 'required entry with mismatched registration digest',
      expected: /invalid mandatory instruction registration/,
      prepare: (_input, regs) => {
        mutableInstructions(regs).set('required-rule', { digest: 'f'.repeat(64), level: 'stage', mandatory: true });
      },
    },
    {
      name: 'required entry with mismatched registration level',
      expected: /invalid mandatory instruction registration/,
      prepare: (_input, regs) => {
        mutableInstructions(regs).set('required-rule', { digest: digestText('required'), level: 'global', mandatory: true });
      },
    },
    {
      name: 'required entry whose registration is optional',
      expected: /invalid mandatory instruction registration/,
      prepare: (_input, regs) => {
        mutableInstructions(regs).set('required-rule', { digest: digestText('required'), level: 'stage', mandatory: false });
      },
    },
    {
      name: 'registration with a non-boolean mandatory flag',
      expected: /mandatory flag/,
      prepare: (_input, regs) => {
        mutableInstructions(regs).set('required-rule', { digest: digestText('required'), level: 'stage', mandatory: 'true' as never });
      },
    },
    {
      name: 'registered mandatory entry omitted from required list',
      expected: /omitted from required set/,
      prepare: (_input, regs) => {
        (regs.requiredInstructions as object[]).splice(0);
      },
    },
    {
      name: 'required instruction colliding with a tool ID',
      expected: /duplicate ID across categories/,
      prepare: (input, regs) => {
        input.tools.push({ id: 'required-rule', digest: 'a'.repeat(64) });
        mutableTools(regs).set('required-rule', { digest: 'a'.repeat(64), sourceMutation: false, programAccess: false });
      },
    },
    {
      name: 'unsupported policy version',
      expected: /unsupported policy version/,
      prepare: (input) => {
        (input as { version: number }).version = 2;
      },
    },
  ];

  for (const entry of cases) {
    const input: Policy = { ...policy(), tools: [] };
    const required = requiredRule('required-rule', digestText('required'));
    const regs = registrationsFor(input, { requiredInstructions: [required] });
    entry.prepare(input, regs);
    assert.throws(() => freezePolicy(input, regs), entry.expected, entry.name);
  }
});

test('catalog rejects absent own required fields at creation and current-catalog validation', () => {
  const input: Policy = { ...policy(), tools: [] };
  const required = requiredRule('own-required-rule', digestText('own required fixture'));
  const validRegistrations = registrationsFor(input, { requiredInstructions: [required] });
  const snapshot = freezePolicy(input, validRegistrations);

  const requiredFields = ['id', 'digest', 'level', 'required'] as const;
  for (const field of requiredFields) {
    const registrations = registrationsFor(input, { requiredInstructions: [required] });
    const entry = { ...required } as Record<string, unknown>;
    delete entry[field];
    (registrations.requiredInstructions as object[])[0] = entry;
    assert.throws(() => freezePolicy(input, registrations), /missing own mandatory instruction field/);

    let resolverCalls = 0;
    assert.throws(() => {
      validateRegistrations(snapshot, registrations);
      resolveSelectedContext(snapshot, '1', {}, () => {
        resolverCalls++;
        return undefined;
      });
    }, /missing own mandatory instruction field/);
    assert.equal(resolverCalls, 0);
  }

  const registrationFields = ['digest', 'level', 'mandatory'] as const;
  for (const field of registrationFields) {
    const registrations = registrationsFor(input, { requiredInstructions: [required] });
    const entry: Record<string, unknown> = {
      digest: required.digest,
      level: required.level,
      mandatory: true,
    };
    delete entry[field];
    mutableInstructions(registrations).set(required.id, entry as never);
    assert.throws(() => freezePolicy(input, registrations), /missing own instruction registration field/);

    let resolverCalls = 0;
    assert.throws(() => {
      validateRegistrations(snapshot, registrations);
      resolveSelectedContext(snapshot, '1', {}, () => {
        resolverCalls++;
        return undefined;
      });
    }, /missing own instruction registration field/);
    assert.equal(resolverCalls, 0);
  }
});

test('null-prototype records with all required own values normalize and resolve normally', () => {
  const text = 'own-only required text\n🌱';
  const required = requiredRule('null-proto-rule', digestText(text), 'project');
  const input: Policy = { ...policy(), tools: [] };
  const registrations = registrationsFor(input, { requiredInstructions: [required] });
  const registration = Object.assign(Object.create(null), {
    digest: required.digest,
    level: required.level,
    mandatory: true,
  });
  const requiredEntry = Object.assign(Object.create(null), required);
  mutableInstructions(registrations).set(required.id, registration);
  (registrations.requiredInstructions as object[])[0] = requiredEntry;

  const snapshot = freezePolicy(input, registrations);
  assert.deepEqual(snapshot.instructions, [{ id: required.id, digest: required.digest, level: required.level }]);
  for (const field of ['id', 'digest', 'level']) assert.equal(Object.hasOwn(snapshot.instructions[0]!, field), true);
  assert.ok(Object.isFrozen(snapshot.instructions) && Object.isFrozen(snapshot.instructions[0]));
  assert.doesNotThrow(() => validateRegistrations(snapshot, registrations));

  let resolverCalls = 0;
  const resolved = resolveSelectedContext(snapshot, '1', { instructions: [] }, (_kind, source) => {
    resolverCalls++;
    return { ...source, text };
  });
  assert.equal(resolverCalls, 1);
  assert.deepEqual(resolved.instructions, [{ id: required.id, digest: required.digest, level: required.level, text }]);
});

test('current mandatory catalog is checked before resolution and stale snapshots fail closed', () => {
  const emptyInput: Policy = { ...policy(), tools: [] };
  const regs = registrationsFor(emptyInput);
  const snapshot = freezePolicy(emptyInput, regs);

  const invalidCurrentRequired = requiredRule('invalid-current-rule', 'invalid');
  const invalidCurrentCatalog = registrationsFor(emptyInput, { requiredInstructions: [invalidCurrentRequired] });
  let invalidCatalogCalls = 0;
  assert.throws(() => {
    validateRegistrations(snapshot, invalidCurrentCatalog);
    resolveSelectedContext(snapshot, '1', {}, () => {
      invalidCatalogCalls++;
      return undefined;
    });
  }, /digest/);
  assert.equal(invalidCatalogCalls, 0);

  const newRule = requiredRule('new-required-rule', digestText('new required text'), 'project');
  mutableInstructions(regs).set(newRule.id, { digest: newRule.digest, level: newRule.level, mandatory: true });

  let calls = 0;
  const resolve = (_kind: 'skill' | 'instruction' | 'memory', source: { id: string; digest: string }) => {
    calls++;
    return { ...source, text: 'new required text' };
  };
  assert.throws(() => {
    validateRegistrations(snapshot, regs);
    resolveSelectedContext(snapshot, '1', {}, resolve);
  }, /omitted from required set/);
  assert.equal(calls, 0);

  (regs.requiredInstructions as object[]).push(newRule);
  assert.throws(() => {
    validateRegistrations(snapshot, regs);
    resolveSelectedContext(snapshot, '1', {}, resolve);
  }, /missing mandatory instruction/);
  assert.equal(calls, 0);

  const fresh = freezePolicy(emptyInput, regs);
  assert.deepEqual(fresh.instructions, [{ id: newRule.id, digest: newRule.digest, level: newRule.level }]);
  assert.doesNotThrow(() => validateRegistrations(fresh, regs));
  assert.throws(
    () => resolveSelectedContext(fresh, '1', { instructions: [newRule.id, 'unauthorized-final-selection'] }, resolve),
    /denied/,
  );
  assert.equal(calls, 0);
  assert.equal(resolveSelectedContext(fresh, '1', {}, resolve).instructions[0]!.text, 'new required text');
  assert.equal(calls, 1);

  assert.throws(() => {
    validateRegistrations(fresh, regs);
    resolveSelectedContext(fresh, '1', {}, (_kind, source) => {
      calls++;
      return { ...source, text: 'different bytes' };
    });
  }, /changed/);
  assert.equal(calls, 2);

  const changedDigest = digestText('changed required text');
  mutableInstructions(regs).set(newRule.id, { digest: changedDigest, level: newRule.level, mandatory: true });
  (regs.requiredInstructions as object[]).splice(0, 1, requiredRule(newRule.id, changedDigest, newRule.level));
  assert.throws(() => validateRegistrations(fresh, regs), /unregistered instruction/);

  mutableInstructions(regs).set(newRule.id, { digest: newRule.digest, level: 'global', mandatory: true });
  (regs.requiredInstructions as object[]).splice(0, 1, requiredRule(newRule.id, newRule.digest, 'global'));
  assert.throws(() => validateRegistrations(fresh, regs), /unregistered instruction/);
});
