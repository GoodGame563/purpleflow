import type { IsolatedPolicy, IsolatedRef } from '../model/harness.js';
import { createHash } from 'node:crypto';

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
  models: ReadonlyMap<string, ReadonlySet<string>>;
  skills: ReadonlyMap<string, string>;
  tools: ReadonlyMap<string, ToolRegistration>;
  instructions: ReadonlyMap<string, InstructionRegistration>;
  memory: ReadonlyMap<string, string>;
  requiredInstructions: readonly (Readonly<{ id: string; digest: string; level: 'stage' | 'project' | 'global' }> & { required: true })[];
}>;
export type ToolRegistration = Readonly<{
  digest: string;
  sourceMutation: boolean;
  programAccess: boolean;
}>;
export type InstructionRegistration = Readonly<{ digest: string; level: 'stage' | 'project' | 'global'; mandatory: boolean }>;
type RequiredInstruction = Readonly<{ id: string; digest: string; level: 'stage' | 'project' | 'global'; required: true }>;

export type ResolvedText = Readonly<{ id: string; digest: string; text: string }>;
export type SourceResolver = (kind: 'skill' | 'instruction' | 'memory', ref: Ref & Record<string, string>) => ResolvedText | undefined;
export type Kind = 'tool' | 'skill' | 'instruction' | 'memory';

const DIGEST = /^[a-f\d]{64}$/;
const SHA = /^(?:[a-f\d]{40}|[a-f\d]{64})$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const INSTRUCTION_REGISTRATION_FIELDS = ['digest', 'level', 'mandatory'] as const;
const REQUIRED_INSTRUCTION_FIELDS = ['id', 'digest', 'level', 'required'] as const;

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

function instructionLevel(value: unknown, label: string): 'stage' | 'project' | 'global' {
  const level = string(value, label, ID);
  if (level !== 'stage' && level !== 'project' && level !== 'global') throw new Error(`invalid ${label}`);
  return level;
}

/** Enforce a one-to-one relationship between mandatory catalog entries and instruction registrations. */
function validateMandatoryInstructionCatalog(registrations: Registrations): RequiredInstruction[] {
  if (!(registrations.instructions instanceof Map) || !Array.isArray(registrations.requiredInstructions)) {
    throw new Error('registration required');
  }
  const instructionRegistrations = new Map<string, InstructionRegistration>();
  for (const [rawId, rawRegistration] of registrations.instructions) {
    const id = string(rawId, 'instruction registration id', ID);
    const value = record(rawRegistration, `instruction registration ${id}`);
    keys(value, INSTRUCTION_REGISTRATION_FIELDS, 'instruction registration');
    for (const field of INSTRUCTION_REGISTRATION_FIELDS) {
      if (!Object.hasOwn(value, field)) throw new Error(`missing own instruction registration field: ${field}`);
    }
    const digest = string(value.digest, `instruction registration ${id} digest`, DIGEST);
    const level = instructionLevel(value.level, `instruction registration ${id} level`);
    if (typeof value.mandatory !== 'boolean') throw new Error(`invalid instruction registration mandatory flag: ${id}`);
    instructionRegistrations.set(id, { digest, level, mandatory: value.mandatory });
  }

  const requiredById = new Map<string, RequiredInstruction>();
  const requiredInstructions = registrations.requiredInstructions.map((raw, index) => {
    const value = record(raw, `mandatory instruction ${index}`);
    keys(value, REQUIRED_INSTRUCTION_FIELDS, 'mandatory instruction');
    for (const field of REQUIRED_INSTRUCTION_FIELDS) {
      if (!Object.hasOwn(value, field)) throw new Error(`missing own mandatory instruction field: ${field}`);
    }
    if (value.required !== true) throw new Error('invalid mandatory instruction: required must be true');
    const reference = ref({ id: value.id, digest: value.digest }, 'mandatory instruction reference');
    const required: RequiredInstruction = {
      id: reference.id!,
      digest: reference.digest!,
      level: instructionLevel(value.level, 'mandatory instruction level'),
      required: true,
    };
    if (requiredById.has(required.id)) throw new Error(`duplicate mandatory instruction: ${required.id}`);
    const registration = instructionRegistrations.get(required.id);
    if (!registration || !registration.mandatory || registration.digest !== required.digest || registration.level !== required.level) {
      throw new Error(`invalid mandatory instruction registration: ${required.id}`);
    }
    requiredById.set(required.id, required);
    return required;
  });

  for (const [id, registration] of instructionRegistrations) {
    if (registration.mandatory && !requiredById.has(id)) throw new Error(`mandatory instruction omitted from required set: ${id}`);
  }
  return requiredInstructions;
}

function freezeDeep<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

/** Validate, deep-copy and freeze a stage policy so later GUI edits cannot mutate it. */
export function freezePolicy(input: Policy, registrations: Registrations): IsolatedPolicy {
  const p = record(input, 'policy');
  keys(p, ['version', 'executionId', 'epoch', 'model', 'effort', 'access', 'roots', 'skills', 'tools', 'memory', 'instructions'], 'policy');
  if (p.version !== 1) throw new Error('unsupported policy version');
  const access = p.access;
  if (access !== 'read-only' && access !== 'project-only') throw new Error('invalid policy access');
  const model = string(p.model, 'model', ID);
  const effort = string(p.effort, 'effort', ID);
  if (
    !registrations ||
    !(registrations.models instanceof Map) ||
    !(registrations.skills instanceof Map) ||
    !(registrations.tools instanceof Map) ||
    !(registrations.instructions instanceof Map) ||
    !(registrations.memory instanceof Map) ||
    !Array.isArray(registrations.requiredInstructions)
  ) {
    throw new Error('registration required');
  }
  const requiredInstructions = validateMandatoryInstructionCatalog(registrations);
  const modelEfforts = registrations.models.get(model);
  if (!modelEfforts || !modelEfforts.has(effort)) throw new Error('unregistered model or unsupported effort');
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
  if (access === 'read-only' && roots.some((root) => root.access !== 'read-only')) {
    throw new Error('incompatible access: read-only policy contains writable root');
  }
  const skills = refArray(p.skills, 'skills');
  const tools = refArray(p.tools, 'tools');
  for (const r of skills) if (registrations.skills.get(r.id) !== r.digest) throw new Error(`unregistered skill: ${r.id}`);
  for (const r of tools) {
    const registration = registrations.tools.get(r.id);
    if (!registration || registration.digest !== r.digest) throw new Error(`unregistered tool: ${r.id}`);
    if (access === 'read-only' && (registration.sourceMutation || registration.programAccess)) {
      throw new Error(`incompatible access: read-only policy grants mutating tool or program: ${r.id}`);
    }
  }
  const memory = array(p.memory, 'memory').map((v) => ref(v, 'memory ref', ['sourceId', 'grantId'])) as Array<
    Ref & { sourceId: string; grantId: string }
  >;
  const requestedInstructions = array(p.instructions, 'instructions').map((v) => {
    const i = ref(v, 'instruction ref', ['level']);
    return {
      id: i.id!,
      digest: i.digest!,
      level: instructionLevel(i.level, 'instruction level'),
    };
  });
  for (const r of requestedInstructions) {
    const registration = registrations.instructions.get(r.id);
    if (!registration || registration.digest !== r.digest || registration.level !== r.level)
      throw new Error(`unregistered instruction: ${r.id}`);
  }
  const instructions = [...requestedInstructions];
  for (const r of requiredInstructions) {
    if (!instructions.some((existing) => existing.id === r.id)) instructions.push({ id: r.id, digest: r.digest, level: r.level });
  }
  for (const r of memory) if (registrations.memory.get(r.id) !== r.digest) throw new Error(`unregistered memory ref: ${r.id}`);
  assertUnique(skills, 'skill');
  assertUnique(tools, 'tool');
  assertUnique(memory, 'memory');
  assertUnique(instructions, 'instruction');
  assertUniqueAcrossCategories({ tool: tools, skill: skills, instruction: instructions, memory });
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
function assertUniqueAcrossCategories(categories: Readonly<Record<Kind, readonly Ref[]>>): void {
  const seen = new Set<string>();
  for (const [kind, refs] of Object.entries(categories) as [Kind, readonly Ref[]][]) {
    for (const item of refs) {
      if (seen.has(item.id)) throw new Error(`duplicate ID across categories: ${item.id} (${kind})`);
      seen.add(item.id);
    }
  }
}

/** Verify the epoch and exact category before returning the granted reference. */
export function authorize(p: IsolatedPolicy, kind: Kind, id: string, currentEpoch: string): Ref {
  if (p.epoch !== currentEpoch) throw new Error('revoked: policy epoch changed');
  const refs = kind === 'tool' ? p.tools : kind === 'skill' ? p.skills : kind === 'memory' ? p.memory : p.instructions;
  const found = refs.find((r) => r.id === id);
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
  const idsFor = (kind: 'skill' | 'instruction' | 'memory', ids?: readonly string[]) =>
    ids ?? (kind === 'skill' ? [] : kind === 'memory' ? [] : p.instructions.map((r) => r.id));
  const selections = {
    skill: idsFor('skill', selection.skills),
    instruction: idsFor('instruction', selection.instructions),
    memory: idsFor('memory', selection.memory),
  };
  for (const kind of ['skill', 'instruction', 'memory'] as const) {
    const ids = selections[kind];
    if (new Set(ids).size !== ids.length) throw new Error(`duplicate selected ${kind}`);
    for (const id of ids) authorize(p, kind, id, currentEpoch);
  }
  if (selections.memory.length)
    throw new Error('P4M_NOT_CONNECTED: memory selection is blocked until current grant provenance is available');
  const materialize = (kind: 'skill' | 'instruction', refs: readonly Ref[]) =>
    refs.map((source) => {
      const authorized = authorize(p, kind, source.id, currentEpoch);
      const result = resolve(kind, { ...source });
      if (
        !result ||
        result.id !== authorized.id ||
        result.digest !== authorized.digest ||
        typeof result.text !== 'string' ||
        createHash('sha256').update(result.text, 'utf8').digest('hex') !== authorized.digest
      )
        throw new Error(`source unavailable or changed: ${source.id}`);
      return Object.freeze({ ...result });
    });
  const skillRefs = selections.skill.map((id) => p.skills.find((r) => r.id === id)!);
  const priority = { stage: 0, project: 1, global: 2 } as const;
  // Policy instructions are the complete admitted set; a child selection can order/request them,
  // but cannot remove a required rule. Always preserve the snapshot and its stable level order.
  const instructionRefs = p.instructions
    .map((ref, index) => ({ ref, index }))
    .sort((a, b) => priority[a.ref.level] - priority[b.ref.level] || a.index - b.index)
    .map(({ ref }) => ref);
  return Object.freeze({
    skills: Object.freeze(materialize('skill', skillRefs)),
    instructions: Object.freeze(materialize('instruction', instructionRefs)),
    memory: Object.freeze([]),
  });
}

/** Fail closed when policy IDs were not issued by the current registries. */
export function validateRegistrations(p: IsolatedPolicy, registrations: Registrations): void {
  const requiredInstructions = validateMandatoryInstructionCatalog(registrations);
  if (!registrations.models.get(p.model)?.has(p.effort)) throw new Error('unregistered model or unsupported effort');
  for (const r of p.skills) if (registrations.skills.get(r.id) !== r.digest) throw new Error(`unregistered skill: ${r.id}`);
  for (const r of p.tools) {
    const registration = registrations.tools.get(r.id);
    if (!registration || registration.digest !== r.digest) throw new Error(`unregistered tool: ${r.id}`);
    if (p.access === 'read-only' && (registration.sourceMutation || registration.programAccess)) {
      throw new Error(`incompatible access: read-only policy grants mutating tool or program: ${r.id}`);
    }
  }
  for (const r of p.instructions) {
    const registration = registrations.instructions.get(r.id);
    if (!registration || registration.digest !== r.digest || registration.level !== r.level)
      throw new Error(`unregistered instruction: ${r.id}`);
  }
  for (const r of requiredInstructions) {
    if (!p.instructions.some((item) => item.id === r.id && item.digest === r.digest && item.level === r.level)) {
      throw new Error(`missing mandatory instruction: ${r.id}`);
    }
  }
  for (const r of p.memory) if (registrations.memory.get(r.id) !== r.digest) throw new Error(`unregistered memory ref: ${r.id}`);
}

export type { IsolatedRef };
