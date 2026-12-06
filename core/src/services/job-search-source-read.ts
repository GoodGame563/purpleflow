import type { Json, ValueSchema } from '../model/adapters.js';
import type { JobCommandResult } from '../model/job-search.js';
import type { JobSourceReadPort, JobSourceReadResult } from '../model/job-search-source-read.js';
import type { JobSourceSelectionLink } from '../model/job-search-source-workspace.js';
import { inspectSchema, validate } from '../adapters/schema.js';
import { validateHarnessWorkflow } from '../harness.js';
import { JobRevisionConflict, type JobSearchStore } from './job-search-store.js';
import { JobSourceWorkspaceError } from './job-search-source-workspace.js';
import { jobSourceAuthority } from './job-search-source-authority.js';
import { ref, text } from './job-search-values.js';

const readOperations = ['search', 'read-recruiter-messages', 'read-mail'];
const privateKeys = new Set(['cursor', 'firstPageOfPass', 'proof', 'claim', '__proto__', 'prototype', 'constructor']);
function unavailable(): never {
  throw new JobSourceWorkspaceError('unavailable', 'Подготовка проверочного чтения временно недоступна. Запуск не выполнялся.');
}
/** Bound JSON before cloning/IPC; schema validation separately enforces declared public fields. */
function json(value: unknown, limit: number): Json {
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
    if (Array.isArray(item)) return item.forEach((child) => visit(child, depth + 1));
    if (typeof item !== 'object' || !item || ![Object.prototype, null].includes(Object.getPrototypeOf(item)))
      throw new Error('Некорректный ввод проверочного чтения');
    for (const [key, child] of Object.entries(item)) {
      size += key.length;
      if (privateKeys.has(key)) throw new Error('Служебные поля проверочного чтения задаёт приложение');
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

export async function prepareJobSourceRead(
  store: JobSearchStore,
  port: JobSourceReadPort | undefined,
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
    const workflow = validateHarnessWorkflow(json(result.workflow, 1_000_000));
    if (workflow.version !== 2) return unavailable();
    draft = { state: 'draft', projectPath, workflow };
  } catch {
    return unavailable();
  }
  return { ok: true, revision: expectedRevision, reference: null, sourceRead: draft };
}
