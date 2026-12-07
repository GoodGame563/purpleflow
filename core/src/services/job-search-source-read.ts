import type { Json, ValueSchema } from '../model/adapters.js';
import type { JobCommandResult } from '../model/job-search.js';
import type {
  JobSourceReadAuthority,
  JobSourceReadAuthorityFactory,
  JobSourceReadPort,
  JobSourceReadResult,
} from '../model/job-search-source-read.js';
import type { JobSourceSelectionLink } from '../model/job-search-source-workspace.js';
import type { HarnessGraph } from '../model/harness.js';
import { inspectSchema, validate } from '../adapters/schema.js';
import { validateHarnessWorkflow } from '../harness.js';
import { JobRevisionConflict, type JobSearchStore } from './job-search-store.js';
import { JobSourceWorkspaceError } from './job-search-source-workspace.js';
import { jobSourceAuthority } from './job-search-source-authority.js';
import { ref, text } from './job-search-values.js';
import { hashJobValue } from './job-search-documents.js';

const readOperations = ['search', 'read-recruiter-messages', 'read-mail'];
const privateKeys = new Set(['cursor', 'firstPageOfPass', 'proof', 'claim', '__proto__', 'prototype', 'constructor']);
function unavailable(): never {
  throw new JobSourceWorkspaceError('unavailable', 'Подготовка проверочного чтения временно недоступна. Запуск не выполнялся.');
}
export class JobSourceReadAccessChanged extends Error {
  constructor() {
    super('Доступ или состав проекта изменился. Обновите состояние проекта.');
  }
}
function thenable(value: unknown): boolean {
  if (value && (typeof value === 'object' || typeof value === 'function') && 'then' in value && typeof value.then === 'function') {
    // A mistakenly asynchronous host assertion cannot authorize a dispatch. Observe rejection only.
    void Promise.resolve(value).catch(() => {});
    return true;
  }
  return false;
}
export function assertJobSourceReadAccess(authority: JobSourceReadAuthority): void {
  try {
    const result = authority.assertCurrent() as unknown;
    if (result !== undefined) {
      thenable(result);
      throw new JobSourceReadAccessChanged();
    }
  } catch {
    throw new JobSourceReadAccessChanged();
  }
}
export function captureJobSourceReadAuthority(
  factory: JobSourceReadAuthorityFactory | undefined,
  projectId: string,
): JobSourceReadAuthority {
  if (!factory) return unavailable();
  let authority: JobSourceReadAuthority;
  try {
    authority = factory(projectId);
    if (thenable(authority) || !authority || typeof authority.assertCurrent !== 'function') return unavailable();
  } catch {
    throw new JobSourceReadAccessChanged();
  }
  assertJobSourceReadAccess(authority);
  return authority;
}
/** Bound JSON before cloning/IPC; schema validation separately enforces declared public fields. */
function json(value: unknown, limit: number, hostDraft = false): Json {
  let size = 0;
  const visit = (item: unknown, depth: number): void => {
    if (depth > 16 || ++size > limit) throw new Error('Слишком большой ввод проверочного чтения');
    if (item === null || typeof item === 'boolean') return;
    if (typeof item === 'string') {
      size += item.length;
      if (size > limit) throw new Error('Слишком большой ввод проверочного чтения');
      return;
    }
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (Array.isArray(item)) {
      const keys = Object.keys(item);
      if (keys.length !== item.length || keys.some((key, index) => key !== String(index)))
        throw new Error('Некорректный список проверочного чтения');
      return item.forEach((child) => visit(child, depth + 1));
    }
    if (typeof item !== 'object' || !item || ![Object.prototype, null].includes(Object.getPrototypeOf(item)))
      throw new Error('Некорректный ввод проверочного чтения');
    for (const [key, child] of Object.entries(item)) {
      size += key.length;
      if (['__proto__', 'prototype', 'constructor'].includes(key) || (!hostDraft && privateKeys.has(key)))
        throw new Error('Служебные поля проверочного чтения задаёт приложение');
      visit(child, depth + 1);
    }
  };
  visit(value, 0);
  return structuredClone(value) as Json;
}
function schemaResult(result: JobSourceReadResult): ValueSchema {
  try {
    if (result.state !== 'input') return unavailable();
    const schema = json(result.schema, 100_000);
    if (inspectSchema(schema)) return unavailable();
    // Schema properties are subject to the same reserved-key rule as public input.
    return schema as unknown as ValueSchema;
  } catch {
    return unavailable();
  }
}

/** Execution validation deliberately preserves extensions. Public drafts cannot publish them. */
function publicGraph(value: unknown, schema: ValueSchema, input: Json): HarnessGraph {
  // Host-created binding inputs include firstPageOfPass. It remains forbidden in public filters/schema.
  const workflow = validateHarnessWorkflow(json(value, 1_000_000, true));
  if (workflow.version !== 2) return unavailable();
  const closed = (item: object, allowed: readonly string[]) => {
    if (Object.keys(item).some((key) => !allowed.includes(key))) return unavailable();
  };
  closed(workflow, ['version', 'name', 'stages', 'edges']);
  for (const stage of workflow.stages) {
    const shared = ['id', 'title', 'role', 'timeoutMs', 'kind', 'instructionChoice'];
    if (stage.kind === 'program') {
      closed(stage, [...shared, 'command', 'args', 'isolation', 'pageImport', 'adapterCall']);
      if (stage.adapterCall) {
        const actual = stage.adapterCall.input;
        if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return unavailable();
        const filters = structuredClone(actual);
        if (Object.hasOwn(filters, 'firstPageOfPass')) {
          if (filters.firstPageOfPass !== true) return unavailable();
          delete filters.firstPageOfPass;
        }
        // Only this one top-level host flag is excluded. Nested cursor/proof/claim and undeclared fields remain forbidden.
        const supplied = json(filters, 100_000);
        if (validate(schema, supplied) || hashJobValue(supplied) !== hashJobValue(input)) return unavailable();
      }
      // The execution validator checks the exact adapter binding and qualification fields.
      if (stage.pageImport) {
        closed(stage.pageImport, ['version', 'sourceId', 'accountId', 'streamId', 'job']);
        if (stage.pageImport.job) {
          closed(stage.pageImport.job, ['ruleVersion', 'rules', 'qualification']);
          for (const rule of stage.pageImport.job.rules) closed(rule, ['id', 'kind', 'category', 'status', 'nextStep']);
        }
      }
    } else {
      // validateHarnessWorkflow already limits v2 to program or external checks.
      closed(stage, [...shared, 'profile']);
      closed(stage.profile, ['model', 'effort', 'instructions', 'skills', 'tools']);
    }
    if (stage.instructionChoice) closed(stage.instructionChoice, ['enabled', 'disabled', 'extra']);
  }
  for (const edge of workflow.edges) closed(edge, ['from', 'to', 'on', 'maxReturns']);
  return workflow;
}

export async function prepareJobSourceRead(
  store: JobSearchStore,
  port: JobSourceReadPort | undefined,
  authority: JobSourceReadAuthority,
  authorize: (projectId: string) => void | Promise<void>,
  projectId: string,
  expectedRevision: number,
  command: Record<string, unknown>,
): Promise<JobCommandResult> {
  if (Object.keys(command).some((key) => !['kind', 'expectedRevision', 'source', 'optionId', 'input'].includes(key)))
    throw new Error('Проверочное чтение принимает только источник, операцию и открытые фильтры');
  const source = ref(command.source);
  const optionId = text(command.optionId, 'Операция');
  const input = command.input === undefined ? undefined : json(command.input, 100_000);
  const assertCurrent = () => {
    assertJobSourceReadAccess(authority);
    const snapshot = store.read(projectId);
    if (snapshot.revision !== expectedRevision) throw new JobRevisionConflict('Состояние проекта изменилось. Обновите форму чтения.');
    const selections = new Map<string, JobSourceSelectionLink>();
    for (const link of snapshot.data.sourceWorkspace.links) {
      if (link.kind === 'selection' && link.source.id === source.id && link.source.version === source.version)
        selections.set(link.operation, link);
    }
    const selected = [...selections.values()].filter(
      (link) => link.optionId === optionId && readOperations.includes(link.operation) && link.identity.access === 'read',
    );
    if (selected.length !== 1) return unavailable();
    jobSourceAuthority(projectId, snapshot, { kind: 'selection', source, optionId, operation: selected[0].operation });
  };
  const check = async () => {
    await authorize(projectId);
    assertCurrent();
  };
  await check();
  if (!port) return unavailable();
  const call = async (supplied?: Json): Promise<JobSourceReadResult> => {
    assertCurrent();
    let result: JobSourceReadResult;
    try {
      result = await port.prepareSourceRead(projectId, { source, optionId, ...(supplied !== undefined ? { input: supplied } : {}) });
    } catch {
      return unavailable();
    }
    await check();
    return result;
  };
  const schemaResponse = await call();
  assertCurrent();
  const schema = schemaResult(schemaResponse);
  if (input === undefined) return { ok: true, revision: expectedRevision, reference: null, sourceRead: { state: 'input', schema } };
  if (validate(schema, input)) throw new Error('Проверьте открытые фильтры чтения: допускаются только поля показанной формы');
  const result = await call(input);
  assertCurrent();
  let draft: JobSourceReadResult;
  try {
    if (result.state !== 'draft') return unavailable();
    const projectPath = text(result.projectPath, 'Папка проекта');
    const workflow = publicGraph(result.workflow, schema, input);
    draft = { state: 'draft', projectPath, workflow };
  } catch {
    return unavailable();
  }
  return { ok: true, revision: expectedRevision, reference: null, sourceRead: draft };
}
