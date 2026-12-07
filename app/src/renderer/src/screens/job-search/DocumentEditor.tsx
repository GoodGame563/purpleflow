import { useState } from 'react';
import type { JobDocumentInput, JobDocumentSection, JobWorkspaceView } from '../../../../../../core/src/model/job-search.js';
import { Button, Field, Input, TextArea } from '../../components/ui';
import { blankDocument, documentFromAnalysis, importDocument, latest, ownerTextProvenance, refKey, sameRef } from './draft';
import type { JobApply } from './JobSearchScreen';
import type { JobAnalysisHistory } from '../../../../../../core/src/model/job-search-analysis.js';
import { editableJobRecord, JobDraftConflicts, useJobDraft, useJobProposal } from './useJobDraft';
import { analysisInputLabel } from './analysis-labels';

const labels = { 'base-resume': 'Базовое резюме', 'resume-variant': 'Вариант резюме', 'cover-letter': 'Сопроводительное письмо' };
export function DocumentEditor({
  view,
  apply,
  pendingProposalId,
  pendingProposalRequest,
  onProposalLoaded,
}: {
  view: JobWorkspaceView;
  apply: JobApply;
  pendingProposalId?: string;
  pendingProposalRequest?: number;
  onProposalLoaded?(): void;
}) {
  const state = useJobDraft<JobDocumentInput>(blankDocument);
  const { draft, setDraft, chooseDraft } = state;
  const [selected, setSelected] = useState('');
  const [template, setTemplate] = useState('');
  const [importError, setImportError] = useState('');
  const patch = (change: Partial<JobDocumentInput>) =>
    setDraft((old) => {
      const ref = (value: JobDocumentInput['profile']) => (value ? refKey(value) : '');
      const anchorChanged =
        (change.profile !== undefined && ref(change.profile) !== ref(old.profile)) ||
        (change.vacancy !== undefined && JSON.stringify(change.vacancy) !== JSON.stringify(old.vacancy)) ||
        (change.kind !== undefined && change.kind !== 'resume-variant');
      return {
        ...old,
        ...change,
        ...(old.source === 'model' && anchorChanged ? { source: 'owner' as const } : {}),
      };
    });
  const section = (index: number, patch: Partial<JobDocumentSection>) =>
    setDraft((old) => ({ ...old, sections: old.sections.map((s, i) => (i === index ? { ...s, ...patch } : s)) }));
  const saved = view.documents.find((doc) => refKey(doc) === selected);
  const checked = view.previews.find((p) => refKey(p.document) === selected);
  const pending = view.analyses?.find((entry) => entry.id === pendingProposalId && entry.command.kind === 'adaptResume');
  const openProposal = (entry: JobAnalysisHistory) => {
    const command = entry.command;
    if (command.kind !== 'adaptResume') return;
    const base = view.documents.find((document) => sameRef(document, command.resume));
    if (chooseDraft(documentFromAnalysis(entry, base?.title ?? 'Резюме'), true)) {
      setSelected('');
      onProposalLoaded?.();
    }
  };
  useJobProposal(pendingProposalId, pendingProposalRequest, (id) => {
    const entry = view.analyses?.find((entry) => entry.id === id);
    if (entry?.command.kind === 'adaptResume') openProposal(entry);
  });
  const newDocument = () => {
    if (!chooseDraft(blankDocument())) return;
    setSelected('');
    setImportError('');
  };
  return (
    <div className="job-document-layout">
      <aside className="job-panel job-list">
        <h2>Документы</h2>
        <Button type="button" onClick={newDocument}>
          Новое резюме или письмо
        </Button>
        {view.analyses?.some((entry) => entry.command.kind === 'adaptResume' && entry.result.output.sections.length > 0) && (
          <details>
            <summary>Предложения модели</summary>
            {view.analyses
              .filter((entry) => entry.command.kind === 'adaptResume' && entry.result.output.sections.length > 0)
              .map((entry) => (
                <Button type="button" key={entry.id} onClick={() => openProposal(entry)}>
                  {entry.result.output.summary}
                </Button>
              ))}
          </details>
        )}
        {view.documents.length === 0 && (
          <p className="job-muted">Создайте первое резюме или импортируйте текст. Один опыт можно использовать в нескольких вариантах.</p>
        )}
        {[...view.documents].reverse().map((doc) => (
          <button
            type="button"
            key={refKey(doc)}
            aria-pressed={selected === refKey(doc)}
            onClick={() => {
              if (chooseDraft(structuredClone(editableJobRecord(doc)))) setSelected(refKey(doc));
            }}
          >
            <strong>{doc.title}</strong>
            <small>
              {labels[doc.kind]} · v{doc.version}
              {doc.platform ? ` · ${doc.platform}` : ''}
            </small>
          </button>
        ))}
      </aside>
      <div className="job-document-main">
        <form
          className="job-panel"
          onSubmit={(e) => {
            e.preventDefault();
            const current = latest(view.documents).find((document) => document.id === draft.id);
            const prepared = state.prepare(current ? editableJobRecord(current) : state.basis);
            if (!prepared) return;
            void apply({ kind: 'saveDocument', input: prepared }).then((reference) => {
              if (reference) {
                state.markSaved({ ...prepared, id: reference.id });
                setSelected(refKey(reference));
              }
            });
          }}
        >
          <div className="job-heading">
            <h2>{draft.id ? 'Сохранить новую версию' : 'Подготовить документ'}</h2>
            <label className="job-import">
              Импорт .txt / .md
              <input
                type="file"
                accept=".txt,.md,text/plain,text/markdown"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  if (file.size > 400_000 || !/\.(txt|md)$/i.test(file.name)) {
                    setImportError('Выберите текстовый файл .txt или .md до 400 КБ');
                    return;
                  }
                  void file
                    .text()
                    .then((text) => {
                      if (!chooseDraft(importDocument(text, file.name.replace(/\.(txt|md)$/i, '')), true)) return;
                      setSelected('');
                      setImportError('');
                    })
                    .catch((error: unknown) => setImportError(error instanceof Error ? error.message : 'Не удалось прочитать файл'));
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          <JobDraftConflicts state={state} />
          {pending && (
            <section className="job-alert">
              <h3>Выбрано предложение: {pending.result.output.summary}</h3>
              <p>{analysisInputLabel(pending, view)}</p>
              <p>Загрузите его в черновик, затем проверьте текст и факты перед сохранением.</p>
              <Button type="button" onClick={() => openProposal(pending)}>
                Загрузить выбранное предложение
              </Button>
            </section>
          )}
          {importError && (
            <p role="alert" className="job-alert">
              {importError}
            </p>
          )}
          <Field label="Название">
            <Input required value={draft.title} onChange={(e) => patch({ title: e.target.value })} />
          </Field>
          <div className="job-two-fields">
            <Field label="Тип документа">
              <select value={draft.kind} onChange={(e) => patch({ kind: e.target.value as JobDocumentInput['kind'] })}>
                {Object.entries(labels).map(([key, value]) => (
                  <option value={key} key={key}>
                    {value}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Профиль поиска">
              <select
                value={draft.profile ? refKey(draft.profile) : ''}
                onChange={(e) => patch({ profile: view.profiles.find((p) => refKey(p) === e.target.value) ?? null })}
              >
                <option value="">Не выбран</option>
                {view.profiles.map((profile) => (
                  <option value={refKey(profile)} key={refKey(profile)}>
                    {profile.name} · v{profile.version}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="Площадка или направление варианта" hint="Название не подключает аккаунт и не разрешает отправку">
            <Input value={draft.platform} onChange={(e) => patch({ platform: e.target.value })} />
          </Field>
          {draft.base && (
            <p className="job-muted">
              Основа: {view.documents.find((doc) => sameRef(doc, draft.base!))?.title ?? draft.base.id} · v{draft.base.version}
            </p>
          )}
          <details>
            <summary>Привязать к конкретной вакансии</summary>
            <p className="job-muted">Используйте идентификаторы источника. До подключения площадки это только сохранённая привязка.</p>
            <label className="job-check">
              <input
                type="checkbox"
                checked={!!draft.vacancy}
                onChange={(e) => patch({ vacancy: e.target.checked ? { sourceId: '', accountId: '', id: '', version: '' } : null })}
              />
              Документ под вакансию
            </label>
            {draft.vacancy && (
              <div className="job-two-fields">
                {(['sourceId', 'accountId', 'id', 'version'] as const).map((field) => (
                  <Field
                    key={field}
                    label={{ sourceId: 'Источник', accountId: 'Аккаунт', id: 'ID вакансии', version: 'Версия вакансии' }[field]}
                  >
                    <Input
                      required
                      value={draft.vacancy![field]}
                      onChange={(e) => patch({ vacancy: { ...draft.vacancy!, [field]: e.target.value } })}
                    />
                  </Field>
                ))}
              </div>
            )}
          </details>
          {draft.sections.map((item, index) => (
            <section key={index} className="job-resume-section">
              <div className="job-heading">
                <h3>Раздел {index + 1}</h3>
                {draft.sections.length > 1 && (
                  <Button type="button" onClick={() => patch({ sections: draft.sections.filter((_, i) => i !== index) })}>
                    Удалить раздел
                  </Button>
                )}
              </div>
              <Field label={`Заголовок раздела ${index + 1}`}>
                <Input
                  required
                  value={item.heading}
                  onChange={(e) => section(index, { heading: e.target.value, confirmedByOwner: false })}
                />
              </Field>
              <Field label={`Текст раздела ${index + 1}`}>
                <TextArea
                  required
                  rows={6}
                  value={item.text}
                  onChange={(e) => section(index, { text: e.target.value, confirmedByOwner: false })}
                />
              </Field>
              <details>
                <summary>Основания текста · {item.facts.length}</summary>
                {latest(view.facts).length === 0 && (
                  <p className="job-muted">Добавьте факты в «Мой опыт» или подтвердите собственный текст ниже.</p>
                )}
                {view.facts
                  .filter((fact) => latest(view.facts).some((f) => sameRef(f, fact)) || item.facts.some((f) => sameRef(f, fact)))
                  .map((fact) => (
                    <label className="job-check" key={refKey(fact)}>
                      <input
                        type="checkbox"
                        checked={item.facts.some((f) => sameRef(f, fact))}
                        onChange={(e) =>
                          section(index, {
                            facts: e.target.checked
                              ? [...item.facts, { id: fact.id, version: fact.version }]
                              : item.facts.filter((f) => !sameRef(f, fact)),
                            confirmedByOwner: false,
                          })
                        }
                      />
                      {fact.title} · v{fact.version} · {fact.confirmed ? 'подтверждено' : 'не подтверждено'}
                      <span className="job-fact-text">{fact.text}</span>
                    </label>
                  ))}
              </details>
              <label className="job-check">
                <input
                  type="checkbox"
                  checked={item.confirmedByOwner}
                  onChange={(e) => section(index, { confirmedByOwner: e.target.checked })}
                />
                Я проверил формулировку и подтверждаю её достоверность
              </label>
            </section>
          ))}
          <div className="job-actions">
            <Button
              type="button"
              onClick={() => patch({ sections: [...draft.sections, { heading: '', text: '', facts: [], confirmedByOwner: false }] })}
            >
              Добавить раздел
            </Button>
            <Button tone="primary" type="submit">
              Сохранить {draft.id ? 'новую версию' : 'документ'}
            </Button>
          </div>
        </form>
        {saved && checked && (
          <section className="job-panel job-preview" aria-label="Предпросмотр сохранённой версии">
            <div className="job-heading">
              <h2>Сохранённая версия {saved.version}</h2>
              <Button
                type="button"
                onClick={() => {
                  if (
                    !chooseDraft(
                      {
                        ...structuredClone(editableJobRecord(saved)),
                        source: 'owner',
                        id: undefined,
                        kind: saved.kind === 'cover-letter' ? 'cover-letter' : 'resume-variant',
                        base: { id: saved.id, version: saved.version },
                        title: `${saved.title} — вариант`,
                      },
                      true,
                    )
                  )
                    return;
                  setSelected('');
                }}
              >
                Создать вариант на основе
              </Button>
            </div>
            <p className={checked.ready ? 'job-ready' : 'job-muted'}>
              {checked.ready ? 'Текст подтверждён и готов к экспорту' : 'Сначала подтвердите сведения и текст'}
            </p>
            {checked.issues.map((issue, i) => (
              <p key={i} className="job-alert">
                {issue}
              </p>
            ))}
            {checked.outdatedFacts.length > 0 && (
              <p className="job-alert">
                Есть более новая версия опыта. Этот документ сохраняет прежние факты; при необходимости создайте новую версию.
              </p>
            )}
            <h3>{saved.title}</h3>
            {saved.source === 'model' && (
              <p className="job-muted">Текст подготовлен из сохранённого предложения модели. Формулировки и факты проверяются отдельно.</p>
            )}
            {saved.analysisKey && saved.source !== 'model' && (
              <p className="job-muted">
                Документ изменён владельцем на основе сохранённого предложения модели; исходное задание остаётся в истории анализа.
              </p>
            )}
            {saved.analysisKey &&
              view.analyses
                ?.filter((entry) => entry.result.key === saved.analysisKey)
                .map((entry) => (
                  <p className="job-muted" key={entry.id}>
                    Исходное задание: {analysisInputLabel(entry, view)}
                  </p>
                ))}
            {saved.sections.map((item, index) => (
              <article key={index} className={checked.changedSections.includes(index) && saved.base ? 'job-changed' : ''}>
                <h4>
                  {item.heading}
                  {checked.changedSections.includes(index) && saved.base ? ' · изменено относительно основы' : ''}
                </h4>
                <p>{item.text}</p>
                <small>
                  {item.facts.length
                    ? item.facts
                        .map((r) => {
                          const fact = view.facts.find((f) => sameRef(f, r));
                          return `${fact?.title ?? r.id} · v${r.version}`;
                        })
                        .join('; ')
                    : ownerTextProvenance(item)}
                </small>
              </article>
            ))}
            {checked.removedSections.map(({ index, section }) => (
              <article key={`removed-${index}`} className="job-removed">
                <h4>{section.heading} · удалено относительно основы</h4>
                <p>{section.text}</p>
              </article>
            ))}
            <Field label="Поля площадки для экспорта">
              <select value={template} onChange={(e) => setTemplate(e.target.value)}>
                <option value="">Общий документ</option>
                {latest(view.templates).map((value) => (
                  <option key={refKey(value)} value={refKey(value)}>
                    {value.name} · v{value.version}
                  </option>
                ))}
              </select>
            </Field>
            <div className="job-actions">
              {(['markdown', 'json'] as const).map((format) => (
                <Button
                  type="button"
                  key={format}
                  disabled={!checked.ready}
                  onClick={() => {
                    const mapped = view.templates.find((value) => refKey(value) === template);
                    void apply({
                      kind: 'exportDocument',
                      reference: { id: saved.id, version: saved.version },
                      format,
                      template: mapped ? { id: mapped.id, version: mapped.version } : null,
                    });
                  }}
                >
                  Экспорт {format === 'json' ? 'JSON' : 'Markdown'}
                </Button>
              ))}
            </div>
            <p className="job-muted">Экспорт сохраняет файл. Отправка на площадку требует отдельного подключения и разрешения.</p>
          </section>
        )}
      </div>
    </div>
  );
}
