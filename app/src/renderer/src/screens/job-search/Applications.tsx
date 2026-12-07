import { useState } from 'react';
import type { JobDocument, JobDocumentPreview, JobExportTemplate, JobVersionRef } from '../../../../../../core/src/model/job-search.js';
import type {
  JobApplicationCommand,
  JobApplicationOperationView,
  JobApplicationView,
  JobApplicationWorkspace,
} from '../../../../../../core/src/model/job-search-applications.js';
import type { JobAnalysisVacancy } from '../../../../../../core/src/model/job-search-vacancy.js';
import { Button, Field } from '../../components/ui';

const refKey = (ref: JobVersionRef) => `${ref.id}@${ref.version}`;
const vacancyKey = (vacancy: JobAnalysisVacancy) => JSON.stringify(vacancy.reference);
const modeLabels = { forbidden: 'Запрещено', ask: 'Спрашивать', automatic: 'Автоматически' } as const;
const stateLabels: Record<JobApplicationOperationView['state'], string> = {
  queued: 'В очереди',
  ask: 'Ожидает решения',
  blocked: 'Заблокировано',
  denied: 'Отклонено',
  dispatching: 'Передаётся',
  pending: 'Ожидает ответа площадки',
  unknown: 'Исход неизвестен',
  absent: 'Площадка не подтвердила отклик',
  succeeded: 'Отклик подтверждён',
  rejected: 'Площадка отклонила',
  failed: 'Ошибка операции',
};
const docLabel = (document: JobDocument) =>
  `${document.title} · v${document.version} · ${document.kind === 'base-resume' ? 'основа' : document.kind === 'resume-variant' ? 'вариант' : 'письмо'}`;

function safeText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}
function safeReceiptUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash ? parsed.href : null;
  } catch {
    return null;
  }
}

export function ApplicationPanel({
  workspace,
  vacancies,
  documents,
  templates,
  previews,
  onCommand,
}: {
  workspace: JobApplicationWorkspace;
  vacancies: JobAnalysisVacancy[];
  documents: JobDocument[];
  templates: JobExportTemplate[];
  previews: JobDocumentPreview[];
  onCommand(command: JobApplicationCommand): Promise<unknown>;
}) {
  const [optionId, setOptionId] = useState('');
  const [vacancyRef, setVacancyRef] = useState('');
  const [resumeRef, setResumeRef] = useState('');
  const [letterRef, setLetterRef] = useState('');
  const [templateRef, setTemplateRef] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const option = workspace.options.find((item) => item.id === optionId);
  const vacancy = vacancies.find((item) => vacancyKey(item) === vacancyRef);
  const resume = documents.find((item) => refKey(item) === resumeRef && item.kind !== 'cover-letter');
  const letter = letterRef ? documents.find((item) => refKey(item) === letterRef && item.kind === 'cover-letter') : undefined;
  const template = templateRef ? templates.find((item) => refKey(item) === templateRef) : undefined;
  const previewFor = (document?: JobDocument) => document && previews.find((item) => refKey(item.document) === refKey(document));
  const resumePreview = previewFor(resume);
  const letterPreview = previewFor(letter);
  const canPrepare = Boolean(
    option && vacancy && resume && resumePreview?.ready && (!letterRef || (letter && letterPreview?.ready)) && (!templateRef || template),
  );
  const staleSelection =
    (optionId && !option) || (vacancyRef && !vacancy) || (resumeRef && !resume) || (letterRef && !letter) || (templateRef && !template);
  const send = async (command: JobApplicationCommand) => {
    setBusy(true);
    setNotice('');
    try {
      const result = await onCommand(command);
      if (result) setNotice('Команда обработана Harness. Проверьте состояние операции ниже.');
    } catch (error) {
      setNotice(`Не удалось выполнить команду: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="job-panel">
      <h2>Подготовка отклика</h2>
      <p className="job-muted">
        Подготовленный отклик сохраняет точные версии документов. Отправка выполняется только через подключение и его текущие права.
      </p>
      {workspace.state === 'unavailable' && <p className="job-alert">Подготовка отклика недоступна: {workspace.reason}</p>}
      {workspace.state === 'available' && !workspace.options.length && (
        <p className="job-alert">Нет проверенного подключения с операцией отклика. Настройте площадку в разделе «Подключения».</p>
      )}
      {staleSelection && (
        <p role="status" className="job-alert">
          Выбранная версия больше недоступна. Выберите актуальную версию явно.
        </p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || workspace.state !== 'available' || !canPrepare || !option || !vacancy || !resume) return;
          void send({
            kind: 'prepareApplication',
            source: option.source,
            optionId: option.id,
            vacancy: vacancy.reference,
            resume: { id: resume.id, version: resume.version },
            letter: letter ? { id: letter.id, version: letter.version } : null,
            resumeTemplate: template ? { id: template.id, version: template.version } : null,
          });
        }}
      >
        <Field label="Проверенное подключение">
          <select value={optionId} onChange={(event) => setOptionId(event.target.value)}>
            <option value="">Выберите площадку</option>
            {workspace.options.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title} · {item.destination} · {modeLabels[item.mode]}
              </option>
            ))}
          </select>
        </Field>
        {option && <p className="job-muted">Режим: {modeLabels[option.mode]}. Изменить его можно в существующих настройках подключений.</p>}
        <Field label="Сохранённая вакансия">
          <select value={vacancyRef} onChange={(event) => setVacancyRef(event.target.value)}>
            <option value="">Выберите вакансию</option>
            {vacancies.map((item) => (
              <option key={vacancyKey(item)} value={vacancyKey(item)}>
                {item.title} · {item.company}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Резюме · сохранённая версия">
          <select value={resumeRef} onChange={(event) => setResumeRef(event.target.value)}>
            <option value="">Выберите готовый документ</option>
            {documents
              .filter((item) => item.kind !== 'cover-letter')
              .map((item) => (
                <option key={refKey(item)} value={refKey(item)}>
                  {docLabel(item)}
                </option>
              ))}
          </select>
        </Field>
        {resume && (
          <p className={resumePreview?.ready ? 'job-ready' : 'job-alert'}>
            {resumePreview?.ready
              ? 'Версия готова'
              : `Версия не готова${resumePreview?.issues.length ? `: ${resumePreview.issues.join('; ')}` : ''}`}
          </p>
        )}
        <Field label="Сопроводительное письмо · необязательно">
          <select value={letterRef} onChange={(event) => setLetterRef(event.target.value)}>
            <option value="">Без письма</option>
            {documents
              .filter((item) => item.kind === 'cover-letter')
              .map((item) => (
                <option key={refKey(item)} value={refKey(item)}>
                  {docLabel(item)}
                </option>
              ))}
          </select>
        </Field>
        {letter && (
          <p className={letterPreview?.ready ? 'job-ready' : 'job-alert'}>
            {letterPreview?.ready
              ? 'Письмо готово'
              : `Письмо не готово${letterPreview?.issues.length ? `: ${letterPreview.issues.join('; ')}` : ''}`}
          </p>
        )}
        <Field label="Шаблон площадки · необязательно">
          <select value={templateRef} onChange={(event) => setTemplateRef(event.target.value)}>
            <option value="">Без шаблона</option>
            {templates.map((item) => (
              <option key={refKey(item)} value={refKey(item)}>
                {item.name} · v{item.version}
              </option>
            ))}
          </select>
        </Field>
        <Button tone="primary" type="submit" disabled={busy || workspace.state !== 'available' || !canPrepare}>
          Сохранить подготовленный отклик
        </Button>
      </form>
      {notice && (
        <p role="status" className="job-alert">
          {notice}
        </p>
      )}
      <h3>История подготовленных откликов</h3>
      {!workspace.items.length && <p className="job-muted">Здесь появятся сохранённые версии и подтверждённые состояния операций.</p>}
      {workspace.items.map((item) => (
        <PreparedCard key={item.prepared.id} item={item} currentOptions={workspace.options} busy={busy} send={send} />
      ))}
    </section>
  );
}

function PreparedCard({
  item,
  currentOptions,
  busy,
  send,
}: {
  item: JobApplicationView;
  currentOptions: JobApplicationWorkspace['options'];
  busy: boolean;
  send(command: JobApplicationCommand): Promise<void>;
}) {
  const { prepared, operation } = item;
  const receiptUrl = safeReceiptUrl(operation?.url);
  const stale =
    item.staleOption ||
    !currentOptions.some(
      (option) =>
        option.id === prepared.option.id &&
        option.connectionId === prepared.option.connectionId &&
        option.connectionRevision === prepared.option.connectionRevision &&
        option.connectionEpoch === prepared.option.connectionEpoch &&
        option.configHash === prepared.option.configHash &&
        option.packageDigest === prepared.option.packageDigest &&
        option.operation === prepared.option.operation &&
        option.accountId === prepared.option.accountId &&
        option.destination === prepared.option.destination &&
        option.policyEpoch === prepared.option.policyEpoch &&
        option.trustEpoch === prepared.option.trustEpoch &&
        option.mode === prepared.option.mode,
    );
  const portAvailable = item.receiptState !== 'unavailable';
  const canSubmit = item.receiptState === 'not-started' && !operation && !stale && portAvailable && prepared.option.mode !== 'forbidden';
  const canReconcile = Boolean(
    operation && operation.state !== 'succeeded' && operation.state !== 'rejected' && operation.state !== 'denied',
  );
  return (
    <article className="job-resume-section">
      <h3>
        {prepared.vacancy.title} · {prepared.vacancy.company}
      </h3>
      <p className="job-muted">
        Вакансия: источник {prepared.vacancy.reference.sourceId} · аккаунт {prepared.vacancy.reference.accountId} · ID{' '}
        {prepared.vacancy.reference.id} · версия {prepared.vacancy.reference.version}
      </p>
      <p className="job-muted">
        {prepared.option.title} · {prepared.option.accountId} · {prepared.option.destination} · {modeLabels[prepared.option.mode]} ·
        подготовлен {prepared.createdAt}
      </p>
      <p>
        Резюме: {refKey(prepared.resume.reference)} · {prepared.resume.documentHash}
      </p>
      {prepared.letter && (
        <p>
          Письмо: {refKey(prepared.letter.reference)} · {prepared.letter.documentHash}
        </p>
      )}
      {prepared.resumeTemplate && (
        <p>
          Шаблон: {refKey(prepared.resumeTemplate.reference)} · {prepared.resumeTemplate.hash}
        </p>
      )}
      <h4>Содержание для площадки</h4>
      {prepared.binding.input && typeof prepared.binding.input === 'object' && !Array.isArray(prepared.binding.input) ? (
        Object.entries(prepared.binding.input).map(([key, value]) => (
          <p key={key} style={{ overflowWrap: 'anywhere' }}>
            <strong>{key}: </strong>
            {safeText(value)}
          </p>
        ))
      ) : (
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{safeText(prepared.binding.input)}</pre>
      )}
      <p className="job-muted">
        Состояние:{' '}
        {item.receiptState === 'unavailable'
          ? 'Исход неизвестен: журнал недоступен, нужна сверка'
          : operation
            ? stateLabels[operation.state]
            : 'Не отправлялся'}
        {operation ? ` · операция ${operation.seq}` : ''}
      </p>
      {item.issue && <p className="job-alert">{item.issue}</p>}
      {operation?.externalId && <p style={{ overflowWrap: 'anywhere' }}>Идентификатор площадки: {operation.externalId}</p>}
      {receiptUrl && (
        <p>
          <a href={receiptUrl} target="_blank" rel="noopener noreferrer">
            Открыть квитанцию площадки
          </a>
        </p>
      )}
      {operation?.output != null && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{safeText(operation.output)}</pre>}
      {stale && (
        <p className="job-alert">
          Подключение изменилось или отозвано. Подтверждение и новая отправка заблокированы; сначала проверьте состояние существующей
          операции.
        </p>
      )}
      {item.receiptState === 'unavailable' && (
        <p className="job-alert">Нельзя считать отсутствие записи доказанным. Повторный отклик недоступен.</p>
      )}
      <div className="job-actions">
        {canSubmit && (
          <Button type="button" disabled={busy} onClick={() => void send({ kind: 'submitApplication', applicationId: prepared.id })}>
            Передать отклик
          </Button>
        )}
        {operation?.state === 'ask' && (
          <>
            <Button
              type="button"
              disabled={busy || stale}
              onClick={() =>
                void send({ kind: 'decideApplication', applicationId: prepared.id, operationSeq: operation.seq, approve: true })
              }
            >
              Разрешить эту операцию
            </Button>
            <Button
              type="button"
              disabled={busy}
              onClick={() =>
                void send({ kind: 'decideApplication', applicationId: prepared.id, operationSeq: operation.seq, approve: false })
              }
            >
              Отклонить
            </Button>
          </>
        )}
        {(canReconcile || item.receiptState === 'unavailable') && (
          <Button type="button" disabled={busy} onClick={() => void send({ kind: 'reconcileApplication', applicationId: prepared.id })}>
            Сверить состояние
          </Button>
        )}
      </div>
    </article>
  );
}
