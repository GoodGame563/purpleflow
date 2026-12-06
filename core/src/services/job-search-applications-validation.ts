import type { AdapterBinding, Json } from '../model/adapters.js';
import type { JobApplicationOption, JobPreparedApplication } from '../model/job-search-applications.js';
import type { JobWorkspaceData } from '../model/job-search.js';
import { applicationMaterial, hashJobValue, legacyJobDocumentHash, resolveJobVersion } from './job-search-documents.js';
import { integer, object, oneOf, ref, storedList, text } from './job-search-values.js';

const MAX_BYTES = 1024 * 1024;
export function jobHash(value: unknown): string {
  const hash = text(value, 'Хеш');
  if (!/^[0-9a-f]{64}$/i.test(hash)) throw new Error('Некорректный хеш материала');
  return hash.toLowerCase();
}
function exactKeys(row: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(row).some((key) => !keys.includes(key))) throw new Error('Неподдерживаемые поля подготовленного отклика');
}
function jsonValue(value: unknown, depth = 0): Json {
  if (depth > 16) throw new Error('Вложенность запроса превышает 16 уровней');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item) => jsonValue(item, depth + 1));
  if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    const output = Object.create(null) as Record<string, Json>;
    for (const [key, item] of Object.entries(value)) output[key] = jsonValue(item, depth + 1);
    return output;
  }
  throw new Error('Запрос отклика должен содержать только JSON');
}
/** Closed host projection: config, secrets, context and unknown properties never enter the workspace. */
export function applicationOption(value: unknown): JobApplicationOption {
  const row = object(value);
  return {
    id: text(row.id, 'Операция'),
    source: ref(row.source),
    title: text(row.title, 'Название подключения'),
    connectionId: text(row.connectionId, 'Подключение'),
    connectionRevision: text(row.connectionRevision, 'Версия подключения'),
    connectionEpoch: integer(row.connectionEpoch),
    configHash: jobHash(row.configHash),
    packageDigest: jobHash(row.packageDigest),
    operation: text(row.operation, 'Операция адаптера'),
    accountId: text(row.accountId, 'Аккаунт'),
    destination: text(row.destination, 'Назначение'),
    policyEpoch: integer(row.policyEpoch),
    trustEpoch: integer(row.trustEpoch),
    mode: oneOf(row.mode, ['forbidden', 'ask', 'automatic']),
  };
}
export function applicationBinding(value: unknown): AdapterBinding {
  const row = object(value);
  const binding: AdapterBinding = {
    connectionId: text(row.connectionId, 'Подключение'),
    revision: text(row.revision, 'Версия подключения'),
    operation: text(row.operation, 'Операция'),
    input: jsonValue(row.input),
  };
  const encoded = JSON.stringify(binding);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_BYTES) throw new Error('Подготовленный запрос превышает 1 МиБ');
  hashJobValue(binding); // Reject undefined/non-JSON values before persistence or adapter handoff.
  return binding;
}
export type JobApplicationPayload = Omit<JobPreparedApplication, 'id' | 'intent' | 'createdAt' | 'fingerprint'>;
function optionIdentity(value: JobApplicationOption) {
  const { title: _title, ...identity } = applicationOption(value);
  return identity;
}
export function applicationFingerprint(value: JobApplicationPayload, schema5 = false): string {
  return hashJobValue({
    option: schema5 ? value.option : optionIdentity(value.option),
    vacancy: value.vacancy,
    resume: value.resume,
    letter: value.letter,
    resumeTemplate: value.resumeTemplate,
    binding: value.binding,
    bindingHash: value.bindingHash,
    targetKey: value.targetKey,
  });
}
export function sameApplicationOption(left: JobApplicationOption, right: JobApplicationOption): boolean {
  return hashJobValue(optionIdentity(left)) === hashJobValue(optionIdentity(right));
}
export function assertPreparedApplications(data: JobWorkspaceData, schema5 = false): void {
  const ids = new Set<string>();
  for (const raw of storedList(data.preparedApplications)) {
    const row = object(raw);
    exactKeys(row, [
      'id',
      'intent',
      'createdAt',
      'fingerprint',
      'option',
      'vacancy',
      'resume',
      'letter',
      'resumeTemplate',
      'binding',
      'bindingHash',
      'targetKey',
    ]);
    const id = text(row.id, 'ID отклика');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) || ids.has(id) || row.intent !== id)
      throw new Error('Некорректная идентичность подготовленного отклика');
    ids.add(id);
    text(row.createdAt, 'Дата подготовки');
    const option = applicationOption(row.option);
    if (hashJobValue(row.option) !== hashJobValue(option)) throw new Error('Изменён снимок подключения отклика');
    const vacancy = object(row.vacancy);
    exactKeys(vacancy, ['reference', 'title', 'text', 'company', 'location', 'employment']);
    const vacancyRef = object(vacancy.reference);
    exactKeys(vacancyRef, ['sourceId', 'accountId', 'id', 'version']);
    for (const field of ['sourceId', 'accountId', 'id', 'version']) text(vacancyRef[field], field);
    for (const field of ['title', 'text', 'company', 'location', 'employment']) text(vacancy[field], field, true);
    const binding = applicationBinding(row.binding);
    if (
      hashJobValue(row.binding) !== hashJobValue(binding) ||
      binding.connectionId !== option.connectionId ||
      binding.revision !== option.connectionRevision ||
      binding.operation !== option.operation ||
      hashJobValue(binding) !== jobHash(row.bindingHash)
    )
      throw new Error('Изменён подготовленный запрос отклика');
    const resume = object(row.resume);
    const resumeRef = ref(resume.reference);
    const resumeDocument = resolveJobVersion(data.documents, resumeRef);
    if (resumeDocument.kind === 'cover-letter') throw new Error('Основа отклика не является резюме');
    let templateRef = null;
    if (row.resumeTemplate !== null) {
      const template = object(row.resumeTemplate);
      exactKeys(template, ['reference', 'hash']);
      templateRef = ref(template.reference);
      if (hashJobValue(resolveJobVersion(data.templates, templateRef)) !== jobHash(template.hash))
        throw new Error('Изменена схема подготовленного резюме');
    }
    const resumeMaterial = applicationMaterial(data, resumeRef, templateRef);
    if (schema5) resumeMaterial.documentHash = legacyJobDocumentHash(resumeDocument);
    if (hashJobValue(row.resume) !== hashJobValue(resumeMaterial)) throw new Error('Изменено резюме подготовленного отклика');
    if (row.letter !== null) {
      const letter = object(row.letter);
      const letterRef = ref(letter.reference);
      const letterDocument = resolveJobVersion(data.documents, letterRef);
      const letterMaterial = applicationMaterial(data, letterRef, null);
      if (schema5) letterMaterial.documentHash = legacyJobDocumentHash(letterDocument);
      if (resolveJobVersion(data.documents, letterRef).kind !== 'cover-letter' || hashJobValue(row.letter) !== hashJobValue(letterMaterial))
        throw new Error('Изменено письмо подготовленного отклика');
    }
    text(row.targetKey, 'Цель отклика');
    const prepared = row as unknown as JobPreparedApplication;
    if (applicationFingerprint(prepared, schema5) !== jobHash(row.fingerprint)) throw new Error('Повреждён снимок подготовленного отклика');
  }
}
