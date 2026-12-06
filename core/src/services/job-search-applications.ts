import { randomUUID } from 'node:crypto';
import type { AdapterOperationRow } from '../model/adapters.js';
import type { JobCommandResult, JobWorkspaceData } from '../model/job-search.js';
import type { JobAnalysisVacancy, JobVacancyRef } from '../model/job-search-vacancy.js';
import type {
  JobApplicationPort,
  JobApplicationView,
  JobApplicationWorkspace,
  JobPreparedApplication,
} from '../model/job-search-applications.js';
import {
  applicationBinding,
  applicationFingerprint,
  applicationOption,
  sameApplicationOption,
} from './job-search-applications-validation.js';
import { applicationMaterial, hashJobValue, resolveJobVersion } from './job-search-documents.js';
import { jobVacancyRef } from './job-search-analysis-service.js';
import { JobRevisionConflict, type JobSearchStore } from './job-search-store.js';
import { flag, integer, oneOf, ref, text } from './job-search-values.js';

export class JobApplicationUnavailable extends Error {
  constructor(
    message: string,
    readonly refreshRequired = false,
  ) {
    super(message);
  }
}
const modes = [
  'queued',
  'ask',
  'blocked',
  'denied',
  'dispatching',
  'pending',
  'unknown',
  'absent',
  'succeeded',
  'rejected',
  'failed',
] as const;
function unavailable(message: string): never {
  throw new JobApplicationUnavailable(message);
}
function safeActionError(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  if (code === 'POLICY_FORBIDDEN') return 'Отправка запрещена действующими правами подключения.';
  if (['CONFLICT', 'OUTCOME_UNKNOWN', 'RETRY_UNSAFE'].includes(code))
    return 'Новая отправка заблокирована. Сначала сверьте прежний отклик в истории подключения.';
  if (['STALE', 'STALE_DECISION', 'ACCESS'].includes(code))
    return 'Подключение или права изменились. Проверьте прежнюю операцию и подготовьте отклик заново.';
  return 'Результат действия не получен. Обновите историю и сверьте исходную операцию; новый ключ отправки не создаётся.';
}
function operationView(projectId: string, prepared: JobPreparedApplication, rows: AdapterOperationRow[]): JobApplicationView['operation'] {
  const matching = rows.filter((row) => row.call.intent === prepared.intent);
  if (matching.length > 1) return unavailable('В журнале несколько записей исходного намерения. Отправка заблокирована до сверки.');
  const row = matching[0];
  if (!row) return null;
  if (row.context.project !== projectId || hashJobValue(row.call) !== hashJobValue({ ...prepared.binding, intent: prepared.intent }))
    return unavailable('Запись журнала не соответствует подготовленному отклику.');
  let url: string | null = null;
  if (row.url) {
    const parsed = new URL(row.url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash)
      return unavailable('Недопустимая ссылка результата отклика');
    url = parsed.href;
  }
  return {
    key: text(row.key, 'Ключ операции'),
    seq: integer(row.seq),
    state: oneOf(row.state, modes),
    code: row.code ?? null,
    externalId: row.externalId ?? null,
    url,
    output: row.output ?? null,
  };
}
function clonedVacancy(value: JobAnalysisVacancy, requested: JobVacancyRef): JobAnalysisVacancy {
  if (hashJobValue(jobVacancyRef(value.reference)) !== hashJobValue(requested)) throw new Error('Источник вернул другую версию вакансии');
  return {
    reference: requested,
    title: text(value.title, 'Вакансия', true),
    text: text(value.text, 'Текст вакансии', true),
    company: text(value.company, 'Компания', true),
    location: text(value.location, 'Место работы', true),
    employment: text(value.employment, 'Занятость', true),
  };
}
function sameSelection(
  left: JobPreparedApplication,
  right: Omit<JobPreparedApplication, 'id' | 'intent' | 'createdAt' | 'fingerprint'>,
): boolean {
  const materials = (item: typeof right) => ({
    vacancy: item.vacancy,
    resume: item.resume,
    letter: item.letter,
    resumeTemplate: item.resumeTemplate,
    targetKey: item.targetKey,
  });
  return sameApplicationOption(left.option, right.option) && hashJobValue(materials(left)) === hashJobValue(materials(right));
}
export interface JobApplicationDependencies {
  port?: JobApplicationPort;
  getVacancy?: (projectId: string, reference: JobVacancyRef) => Promise<JobAnalysisVacancy>;
  authorize(projectId: string): void | Promise<void>;
  now?: () => string;
}

/** Domain preparation and journal projection only. The existing 05 journal owns every effect and consent. */
export class JobApplications {
  constructor(
    private store: JobSearchStore,
    private deps: JobApplicationDependencies,
  ) {}
  private now(): string {
    return this.deps.now?.() ?? new Date().toISOString();
  }
  async view(projectId: string, data: JobWorkspaceData): Promise<JobApplicationWorkspace> {
    await this.deps.authorize(projectId);
    const port = this.deps.port;
    if (!port)
      return {
        state: 'unavailable',
        reason: 'Подключите квалифицированную операцию отклика в разделе подключений. Отправка пока недоступна.',
        options: [],
        items: data.preparedApplications.map((prepared) => ({
          prepared,
          receiptState: 'unavailable',
          operation: null,
          staleOption: true,
          issue: 'Журнал подключения недоступен. Исход не подтверждён.',
        })),
      };
    const [optionResult, operationResult] = await Promise.allSettled([
      port.listOptions(projectId),
      port.listOperations(
        projectId,
        data.preparedApplications.map((item) => item.intent),
      ),
    ]);
    await this.deps.authorize(projectId);
    let options: JobApplicationWorkspace['options'] = [];
    let catalogAvailable = false;
    try {
      if (optionResult.status === 'fulfilled') {
        options = optionResult.value.map(applicationOption);
        catalogAvailable = true;
      }
    } catch {
      /* Invalid metadata cannot authorize sending. */
    }
    const rows = operationResult.status === 'fulfilled' ? operationResult.value : null;
    const items = data.preparedApplications.map((prepared): JobApplicationView => {
      const current = options.find((option) => option.id === prepared.option.id);
      const base = { prepared, staleOption: !current || !sameApplicationOption(current, prepared.option) };
      if (!rows)
        return {
          ...base,
          receiptState: 'unavailable',
          operation: null,
          issue: 'Не удалось прочитать журнал. До сверки новая отправка заблокирована.',
        };
      try {
        const operation = operationView(projectId, prepared, rows);
        return {
          ...base,
          receiptState: operation ? 'known' : 'not-started',
          operation,
          issue: base.staleOption ? 'Подключение или права изменились. Для новой отправки подготовьте отклик заново.' : null,
        };
      } catch {
        return {
          ...base,
          receiptState: 'unavailable',
          operation: null,
          issue: 'Связь с исходной операцией не подтверждена. Нужна сверка журнала.',
        };
      }
    });
    return {
      state: rows && catalogAvailable ? 'available' : 'unavailable',
      reason: !rows
        ? 'Журнал недоступен. Отправка заблокирована.'
        : !catalogAvailable
          ? 'Каталог операций временно недоступен. Сохранённая история читается; повторите загрузку подключений.'
          : options.length
            ? 'Права и исход проверяет существующий исполнитель подключений.'
            : 'Квалифицированных операций отклика нет. История сохранена; настройте и проверьте подключение.',
      options,
      items,
    };
  }

  async command(projectId: string, expectedRevision: number, raw: Record<string, unknown>): Promise<JobCommandResult> {
    await this.deps.authorize(projectId);
    const snapshot = this.store.read(projectId);
    if (snapshot.revision !== expectedRevision) throw new JobRevisionConflict('Рабочее пространство изменилось. Обновите снимок.');
    const port = this.deps.port;
    if (!port) return unavailable('Операция отклика ещё не подключена.');
    const kind = oneOf(raw.kind, ['prepareApplication', 'submitApplication', 'decideApplication', 'reconcileApplication']);
    if (kind === 'prepareApplication') return this.prepare(projectId, expectedRevision, snapshot.data, raw, port);
    const id = text(raw.applicationId, 'Отклик');
    const prepared = snapshot.data.preparedApplications.find((item) => item.id === id);
    if (!prepared) throw new Error('Подготовленный отклик не найден в этом проекте');
    let rows: AdapterOperationRow[];
    const related = snapshot.data.preparedApplications.filter((item) => sameSelection(item, prepared));
    try {
      rows = await port.listOperations(
        projectId,
        related.map((item) => item.intent),
      );
    } catch {
      return unavailable('Не удалось прочитать исходную операцию. Отправка заблокирована до сверки журнала.');
    }
    await this.deps.authorize(projectId);
    const operation = operationView(projectId, prepared, rows);
    const reference = { id, version: 1 };
    if (kind === 'submitApplication' && operation)
      return {
        ok: true,
        revision: this.store.read(projectId).revision,
        reference,
        application: { prepared, operation, receiptState: 'known', staleOption: false, issue: null },
      };
    if (kind !== 'submitApplication' && !operation)
      return unavailable('В журнале нет исходной операции. Новая отправка при сверке не выполняется.');
    const approve = kind === 'decideApplication' ? flag(raw.approve) : false;
    if (
      (kind === 'submitApplication' || approve) &&
      related.some((item) => item.id !== prepared.id && operationView(projectId, item, rows))
    )
      return unavailable(
        'В истории уже есть операция для этих точных материалов и цели. Сверьте её исход; вторая передача не выполняется.',
      );
    if (kind === 'decideApplication' && (integer(raw.operationSeq) !== operation!.seq || operation!.state !== 'ask'))
      throw new JobRevisionConflict('Запрос разрешения уже изменился. Обновите историю.');
    if (kind === 'submitApplication' || approve) await this.currentBinding(projectId, prepared, port);
    await this.deps.authorize(projectId);
    this.store.update(projectId, expectedRevision, (data) => {
      data.history.push({ id: randomUUID(), at: this.now(), kind: `${kind}.requested`, reference });
    });
    try {
      const row =
        kind === 'submitApplication'
          ? await port.submit(projectId, structuredClone(prepared))
          : await port.act(
              projectId,
              operation!.key,
              operation!.seq,
              kind === 'reconcileApplication' ? 'reconcile' : approve ? 'approve' : 'deny',
            );
      await this.deps.authorize(projectId);
      const output = operationView(projectId, prepared, [row]);
      return {
        ok: true,
        revision: this.store.read(projectId).revision,
        reference,
        application: {
          prepared,
          operation: output,
          receiptState: output ? 'known' : 'unavailable',
          staleOption: false,
          issue: output ? null : 'Исходная операция пока не найдена. Нужна сверка.',
        },
      };
    } catch (error) {
      throw new JobApplicationUnavailable(safeActionError(error), true);
    }
  }

  private async prepare(
    projectId: string,
    revision: number,
    data: JobWorkspaceData,
    raw: Record<string, unknown>,
    port: JobApplicationPort,
  ): Promise<JobCommandResult> {
    if (!this.deps.getVacancy) return unavailable('Сохранённые вакансии этого источника ещё не подключены.');
    const source = ref(raw.source);
    const optionId = text(raw.optionId, 'Операция отклика');
    const requested = jobVacancyRef(raw.vacancy);
    let sourceVacancy: JobAnalysisVacancy;
    try {
      sourceVacancy = await this.deps.getVacancy(projectId, requested);
    } catch {
      return unavailable('Сохранённая вакансия временно недоступна. Обновите источник перед подготовкой отклика.');
    }
    const vacancy = clonedVacancy(sourceVacancy, requested);
    await this.deps.authorize(projectId);
    const resumeRef = ref(raw.resume);
    const resumeDocument = resolveJobVersion(data.documents, resumeRef);
    if (resumeDocument.kind === 'cover-letter') throw new Error('Выберите резюме, а не сопроводительное письмо');
    const templateRef = raw.resumeTemplate === null ? null : ref(raw.resumeTemplate);
    const letterRef = raw.letter === null ? null : ref(raw.letter);
    if (letterRef && resolveJobVersion(data.documents, letterRef).kind !== 'cover-letter')
      throw new Error('Выберите сопроводительное письмо');
    const resume = applicationMaterial(data, resumeRef, templateRef);
    const letter = letterRef ? applicationMaterial(data, letterRef, null) : null;
    let bound: Awaited<ReturnType<JobApplicationPort['bind']>>;
    try {
      bound = await port.bind(projectId, structuredClone({ source, optionId, vacancy, resume, letter }));
    } catch {
      return unavailable('Подключение не подтвердило подготовку отклика. Проверьте его состояние и права.');
    }
    await this.deps.authorize(projectId);
    const option = applicationOption(bound.option);
    const binding = applicationBinding(bound.binding);
    const targetKey = text(bound.targetKey, 'Цель отклика');
    if (
      option.id !== optionId ||
      hashJobValue(option.source) !== hashJobValue(source) ||
      binding.connectionId !== option.connectionId ||
      binding.revision !== option.connectionRevision ||
      binding.operation !== option.operation
    )
      throw new Error('Подключение не соответствует выбранной операции отклика');
    const payload = {
      option,
      vacancy,
      resume,
      letter,
      resumeTemplate: templateRef ? { reference: templateRef, hash: hashJobValue(resolveJobVersion(data.templates, templateRef)) } : null,
      binding,
      bindingHash: hashJobValue(binding),
      targetKey,
    };
    const fingerprint = applicationFingerprint(payload);
    // Schema migration may strengthen material hashes while the historic journal input must stay byte-exact.
    // An already handed-off application for the same immutable materials and lease is still the same intent.
    const historicCandidates = data.preparedApplications.filter((item) => sameSelection(item, payload));
    if (historicCandidates.length) {
      let rows: AdapterOperationRow[];
      try {
        rows = await port.listOperations(
          projectId,
          historicCandidates.map((item) => item.intent),
        );
      } catch {
        return unavailable('История прежнего отклика недоступна. Новое намерение не создаётся до сверки.');
      }
      await this.deps.authorize(projectId);
      for (const historic of historicCandidates) {
        const operation = operationView(projectId, historic, rows);
        if (!operation) continue;
        if (this.store.read(projectId).revision !== revision)
          throw new JobRevisionConflict('Рабочее пространство изменилось. Обновите снимок.');
        return {
          ok: true,
          revision,
          reference: { id: historic.id, version: 1 },
          application: {
            prepared: historic,
            receiptState: 'known',
            operation,
            staleOption: historic.bindingHash !== payload.bindingHash,
            issue:
              historic.bindingHash !== payload.bindingHash
                ? 'Исторический отклик сохранён с прежней привязкой. Сверьте его исход; новая отправка не создана.'
                : null,
          },
        };
      }
    }
    const saved = this.store.update(projectId, revision, (current) => {
      let prepared = current.preparedApplications.find((item) => item.fingerprint === fingerprint);
      if (!prepared) {
        const id = randomUUID();
        prepared = { ...payload, id, intent: id, createdAt: this.now(), fingerprint };
        current.preparedApplications.push(prepared);
      }
      current.history.push({ id: randomUUID(), at: this.now(), kind: 'prepareApplication', reference: { id: prepared.id, version: 1 } });
      return prepared;
    });
    const view = await this.view(projectId, this.store.read(projectId).data);
    return {
      ok: true,
      revision: saved.revision,
      reference: { id: saved.result.id, version: 1 },
      application: view.items.find((item) => item.prepared.id === saved.result.id)!,
    };
  }
  private async currentBinding(projectId: string, prepared: JobPreparedApplication, port: JobApplicationPort): Promise<void> {
    let fresh: Awaited<ReturnType<JobApplicationPort['bind']>>;
    try {
      fresh = await port.bind(
        projectId,
        structuredClone({
          source: prepared.option.source,
          optionId: prepared.option.id,
          vacancy: prepared.vacancy,
          resume: prepared.resume,
          letter: prepared.letter,
        }),
      );
    } catch {
      return unavailable('Подключение не подтвердило актуальные права и назначение. Отправка заблокирована.');
    }
    await this.deps.authorize(projectId);
    if (
      !sameApplicationOption(applicationOption(fresh.option), prepared.option) ||
      hashJobValue(applicationBinding(fresh.binding)) !== prepared.bindingHash ||
      fresh.targetKey !== prepared.targetKey
    )
      return unavailable('Параметры, аккаунт или права изменились. Подготовьте новый вариант после сверки прежней операции.');
  }
}
