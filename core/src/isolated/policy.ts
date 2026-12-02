import type { IsolatedPolicy, IsolatedRef } from '../model/harness.js';

export type Ref = { id: string; digest: string };
export type Policy = {
  version: 1;
  executionId: string;
  epoch: string;
  model: string;
  effort: string;
  access: 'read-only' | 'project-only';
  roots: Array<{ repoId: string; sha: string; access: 'read-only' | 'project-only' }>;
  skills: Ref[];
  tools: Ref[];
  memory: Array<Ref & { sourceId: string; grantId: string }>;
  instructions: Array<Ref & { level: 'stage' | 'project' | 'global' }>;
};

export type Registrations = Readonly<{
  models: ReadonlySet<string>;
  efforts: ReadonlySet<string>;
  skills: ReadonlySet<string>;
  tools: ReadonlySet<string>;
}>;

export type ResolvedText = Readonly<{ id: string; digest: string; text: string }>;
export type SourceResolver = (kind: 'skill' | 'instruction' | 'memory', ref: Ref & Record<string, string>) => ResolvedText | undefined;

const DIGEST = /^[a-f\d]{64}$/;
const SHA = /^(?:[a-f\d]{40}|[a-f\d]{64})$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid ${label}`);
  return value as Record<string, unknown>;
}

function keys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`unknown ${label} field: ${key}`);
}

function string(value: unknown, label: string, pattern?: RegExp): string {
  if (typeof value !== 'string' || !value.trim() || (pattern && !pattern.test(value))) throw new Error(`invalid ${label}`);
  return value;
}

function ref(value: unknown, label: string, extras: readonly string[] = []): Record<string, string> {
  const obj = record(value, label);
  keys(obj, ['id', 'digest', ...extras], label);
  const result: Record<string, string> = {
    id: string(obj.id, `${label} id`, ID),
    digest: string(obj.digest, `${label} digest`, DIGEST),
  };
  for (const key of extras) result[key] = string(obj[key], `${label} ${key}`, ID);
  return result;
}

function freezeDeep<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

/** Validate, deep-copy and freeze a stage policy so later GUI edits cannot mutate it. */
export function freezePolicy(input: Policy, registrations?: Registrations): IsolatedPolicy {
  const p = record(input, 'policy');
  keys(p, ['version', 'executionId', 'epoch', 'model', 'effort', 'access', 'roots', 'skills', 'tools', 'memory', 'instructions'], 'policy');
  if (p.version !== 1) throw new Error('unsupported policy version');
  const access = p.access;
  if (access !== 'read-only' && access !== 'project-only') throw new Error('invalid policy access');
  const model = string(p.model, 'model', ID);
  const effort = string(p.effort, 'effort', ID);
  if (registrations && (!registrations.models.has(model) || !registrations.efforts.has(effort)))
    throw new Error('unregistered model or unsupported effort');
  const roots = array(p.roots, 'roots').map((item) => {
    const r = record(item, 'root');
    keys(r, ['repoId', 'sha', 'access'], 'root');
    if (r.access !== 'read-only' && r.access !== 'project-only') throw new Error('invalid root access');
    return {
      repoId: string(r.repoId, 'repoId', ID),
      sha: string(r.sha, 'root sha', SHA),
      access: r.access as 'read-only' | 'project-only',
    };
  });
  if (new Set(roots.map((r) => r.repoId)).size !== roots.length) throw new Error('duplicate root');
  const skills = refArray(p.skills, 'skills');
  const tools = refArray(p.tools, 'tools');
  if (registrations) {
    for (const r of skills) if (!registrations.skills.has(r.id)) throw new Error(`unregistered skill: ${r.id}`);
    for (const r of tools) if (!registrations.tools.has(r.id)) throw new Error(`unregistered tool: ${r.id}`);
  }
  const memory = array(p.memory, 'memory').map((v) => ref(v, 'memory ref', ['sourceId', 'grantId'])) as Array<
    Ref & { sourceId: string; grantId: string }
  >;
  const instructions = array(p.instructions, 'instructions').map((v) => {
    const i = ref(v, 'instruction ref', ['level']);
    if (!['stage', 'project', 'global'].includes(i.level)) throw new Error('invalid instruction level');
    return i as Ref & { level: 'stage' | 'project' | 'global' };
  });
  assertUnique(skills, 'skill');
  assertUnique(tools, 'tool');
  assertUnique(memory, 'memory');
  assertUnique(instructions, 'instruction');
  const copied: Policy = {
    version: 1,
    executionId: string(p.executionId, 'executionId', ID),
    epoch: string(p.epoch, 'epoch', ID),
    model,
    effort,
    access,
    roots,
    skills,
    tools,
    memory,
    instructions,
  };
  return freezeDeep(copied) as unknown as IsolatedPolicy;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`invalid ${label}`);
  return value;
}
function refArray(value: unknown, label: string): Ref[] {
  return array(value, label).map((v) => ref(v, label) as Ref);
}
function assertUnique(refs: readonly Ref[], label: string): void {
  if (new Set(refs.map((r) => r.id)).size !== refs.length) throw new Error(`duplicate ${label}`);
}

/** Verify the epoch and return exactly the granted content-addressed reference. */
export function authorize(p: IsolatedPolicy, id: string, currentEpoch: string): Ref {
  if (p.epoch !== currentEpoch) throw new Error('revoked: policy epoch changed');
  const found = [...p.tools, ...p.skills, ...p.memory, ...p.instructions].find((r) => r.id === id);
  if (!found) throw new Error(`denied: ${id}`);
  return { id: found.id, digest: found.digest };
}

/** Resolve only explicitly selected, authorized context; no parent conversation is accepted here. */
export function resolveSelectedContext(
  p: IsolatedPolicy,
  currentEpoch: string,
  selection: Readonly<{ skills?: readonly string[]; instructions?: readonly string[]; memory?: readonly string[] }>,
  resolve: SourceResolver,
): Readonly<{ skills: readonly ResolvedText[]; instructions: readonly ResolvedText[]; memory: readonly ResolvedText[] }> {
  const materialize = (kind: 'skill' | 'instruction' | 'memory', ids: readonly string[] = []) =>
    ids.map((id) => {
      const authorized = authorize(p, id, currentEpoch);
      const source = [...p.skills, ...p.instructions, ...p.memory].find((x) => x.id === id)!;
      const metadata = { ...source } as Ref & Record<string, string>;
      if (kind === 'memory' && !('sourceId' in metadata && 'grantId' in metadata)) throw new Error(`denied: ${id} is not granted memory`);
      const result = resolve(kind, metadata);
      if (!result || result.id !== authorized.id || result.digest !== authorized.digest)
        throw new Error(`source unavailable or changed: ${id}`);
      return Object.freeze({ ...result });
    });
  return Object.freeze({
    skills: Object.freeze(materialize('skill', selection.skills)),
    // Keep instructions in policy order: stage, then project, then global.
    instructions: Object.freeze(
      selection.instructions
        ? materialize('instruction', selection.instructions)
        : [...p.instructions]
            .sort((a, b) => ['stage', 'project', 'global'].indexOf(a.level) - ['stage', 'project', 'global'].indexOf(b.level))
            .map((r) => {
              authorize(p, r.id, currentEpoch);
              const result = resolve('instruction', { ...r });
              if (!result || result.id !== r.id || result.digest !== r.digest) throw new Error(`source unavailable or changed: ${r.id}`);
              return Object.freeze({ ...result });
            }),
    ),
    // A non-empty memory selection requires a resolver which returns the same granted source version.
    memory: Object.freeze(materialize('memory', selection.memory)),
  });
}

/** Fail closed when policy IDs were not issued by the current registries. */
export function validateRegistrations(p: IsolatedPolicy, registrations: Registrations): void {
  if (!registrations.models.has(p.model) || !registrations.efforts.has(p.effort))
    throw new Error('unregistered model or unsupported effort');
  for (const r of p.skills) if (!registrations.skills.has(r.id)) throw new Error(`unregistered skill: ${r.id}`);
  for (const r of p.tools) if (!registrations.tools.has(r.id)) throw new Error(`unregistered tool: ${r.id}`);
}

export type { IsolatedRef };
