import type { JobConstraint, JobFactInput, JobProfileInput, JobWorkspaceView } from '../../../../../../core/src/model/job-search.js';
import { Button, Field, Input, TextArea } from '../../components/ui';
import { latest } from './draft';
import type { JobApply } from './JobSearchScreen';
import type { JobAnalysisHistory } from '../../../../../../core/src/model/job-search-analysis.js';
import { editableJobRecord, JobDraftConflicts, useJobDraft, useJobProposal } from './useJobDraft';
import { analysisInputLabel } from './analysis-labels';

const blankProfile = (): JobProfileInput => ({ name: '', directions: [], constraints: [], preferences: [], notes: '' });
const lines = (value: string): string[] => value.split('\n');
const fieldLabels = { title: 'Вакансия', company: 'Компания', location: 'Место работы', employment: 'Занятость' };
const operators = { contains: 'содержит', equals: 'совпадает', excludes: 'не содержит' };
export function ProfileEditor({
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
  const state = useJobDraft<JobProfileInput>(blankProfile);
  const { draft, setDraft, chooseDraft } = state;
  const patch = (change: Partial<JobProfileInput>) => setDraft((old) => ({ ...old, ...change }));
  const updateRule = (index: number, patch: Partial<JobConstraint>) =>
    setDraft((old) => ({ ...old, constraints: old.constraints.map((row, i) => (i === index ? { ...row, ...patch } : row)) }));
  const pending = view.analyses?.find((entry) => entry.id === pendingProposalId && entry.command.kind === 'interpretProfile');
  const openProposal = (entry: JobAnalysisHistory) => {
    const command = entry.command;
    if (command.kind !== 'interpretProfile') return;
    const profile = latest(view.profiles).find((profile) => profile.id === command.profile.id);
    if (!profile) return;
    const basis = editableJobRecord(profile);
    const constraints = [...basis.constraints];
    for (const proposed of entry.result.output.proposedConstraints)
      if (!constraints.some((rule) => JSON.stringify(rule) === JSON.stringify(proposed))) constraints.push(proposed);
    if (chooseDraft({ ...basis, constraints }, true, basis)) onProposalLoaded?.();
  };
  useJobProposal(pendingProposalId, pendingProposalRequest, (id) => {
    const entry = view.analyses?.find((entry) => entry.id === id);
    if (entry?.command.kind === 'interpretProfile') openProposal(entry);
  });
  return (
    <div className="job-columns">
      <aside className="job-panel job-list">
        <h2>Профили поиска</h2>
        <Button type="button" onClick={() => chooseDraft(blankProfile())}>
          Новый профиль
        </Button>
        {view.analyses?.some(
          (entry) => entry.command.kind === 'interpretProfile' && entry.result.output.proposedConstraints.length > 0,
        ) && (
          <details>
            <summary>Предложенные условия</summary>
            {view.analyses
              .filter((entry) => entry.command.kind === 'interpretProfile' && entry.result.output.proposedConstraints.length > 0)
              .map((entry) => (
                <Button type="button" key={entry.id} onClick={() => openProposal(entry)}>
                  {entry.result.output.summary}
                </Button>
              ))}
          </details>
        )}
        {latest(view.profiles).map((profile) => (
          <button
            type="button"
            key={profile.id}
            aria-pressed={draft.id === profile.id}
            onClick={() => chooseDraft(editableJobRecord(profile))}
          >
            <strong>{profile.name}</strong>
            <small>Версия {profile.version}</small>
          </button>
        ))}
        {!view.profiles.length && (
          <p className="job-muted">Задайте направление и важные условия. Личные значения остаются в вашем профиле Harness.</p>
        )}
      </aside>
      <form
        className="job-panel"
        onSubmit={(event) => {
          event.preventDefault();
          const current = latest(view.profiles).find((profile) => profile.id === draft.id);
          const prepared = state.prepare(current ? editableJobRecord(current) : state.basis);
          if (!prepared) return;
          void apply({
            kind: 'saveProfile',
            input: {
              ...prepared,
              directions: prepared.directions.filter((s) => s.trim()),
              preferences: prepared.preferences.filter((s) => s.trim()),
            },
          }).then((reference) => {
            if (reference) state.markSaved({ ...prepared, id: reference.id });
          });
        }}
      >
        <h2>{draft.id ? 'Изменить профиль' : 'Первый шаг — ваше направление'}</h2>
        {pending && (
          <section className="job-alert">
            <h3>Выбрано предложение: {pending.result.output.summary}</h3>
            <p>{analysisInputLabel(pending, view)}</p>
            <p>Загрузите его в форму, проверьте условия и сохраните профиль.</p>
            <Button type="button" onClick={() => openProposal(pending)}>
              Загрузить выбранное предложение
            </Button>
          </section>
        )}
        <JobDraftConflicts state={state} />
        <Field label="Название профиля">
          <Input required value={draft.name} onChange={(e) => patch({ name: e.target.value })} />
        </Field>
        <Field label="Направления, каждое с новой строки">
          <TextArea rows={3} value={draft.directions.join('\n')} onChange={(e) => patch({ directions: lines(e.target.value) })} />
        </Field>
        <h3>Обязательные ограничения</h3>
        <p className="job-muted">Только эти структурированные условия используются как обязательные фильтры.</p>
        {draft.constraints.map((rule, index) => (
          <div className="job-rule" key={index}>
            <select
              aria-label={`Поле ограничения ${index + 1}`}
              value={rule.field}
              onChange={(e) => updateRule(index, { field: e.target.value as JobConstraint['field'] })}
            >
              {Object.entries(fieldLabels).map(([key, value]) => (
                <option value={key} key={key}>
                  {value}
                </option>
              ))}
            </select>
            <select
              aria-label={`Условие ${index + 1}`}
              value={rule.operator}
              onChange={(e) => updateRule(index, { operator: e.target.value as JobConstraint['operator'] })}
            >
              {Object.entries(operators).map(([key, value]) => (
                <option value={key} key={key}>
                  {value}
                </option>
              ))}
            </select>
            <Input
              required
              aria-label={`Значение ограничения ${index + 1}`}
              value={rule.value}
              onChange={(e) => updateRule(index, { value: e.target.value })}
            />
            <Button
              type="button"
              aria-label={`Удалить ограничение ${index + 1}`}
              onClick={() => patch({ constraints: draft.constraints.filter((_, i) => i !== index) })}
            >
              Удалить
            </Button>
          </div>
        ))}
        <Button
          type="button"
          onClick={() => patch({ constraints: [...draft.constraints, { field: 'title', operator: 'contains', value: '' }] })}
        >
          Добавить ограничение
        </Button>
        <Field label="Предпочтения, каждое с новой строки" hint="Помогают оценить вакансию, но не исключают её автоматически">
          <TextArea rows={3} value={draft.preferences.join('\n')} onChange={(e) => patch({ preferences: lines(e.target.value) })} />
        </Field>
        <Field label="Мысли и заметки" hint="Свободная заметка не создаёт обязательный фильтр или разрешение на отправку">
          <TextArea rows={5} value={draft.notes} onChange={(e) => patch({ notes: e.target.value })} />
        </Field>
        <Button type="submit" tone="primary">
          Сохранить профиль
        </Button>
      </form>
    </div>
  );
}

const blankFact = (): JobFactInput => ({ kind: 'experience', title: '', text: '', source: '', confirmed: false });
const kinds = { experience: 'Опыт работы', project: 'Проект', achievement: 'Достижение', skill: 'Навык', link: 'Ссылка' };
export function ExperienceEditor({ view, apply }: { view: JobWorkspaceView; apply: JobApply }) {
  const state = useJobDraft<JobFactInput>(blankFact);
  const { draft, setDraft, chooseDraft } = state;
  const patch = (change: Partial<JobFactInput>) => setDraft((old) => ({ ...old, ...change }));
  return (
    <div className="job-columns">
      <aside className="job-panel job-list">
        <h2>База опыта</h2>
        <Button type="button" onClick={() => chooseDraft(blankFact())}>
          Добавить запись
        </Button>
        {latest(view.facts).map((fact) => (
          <button type="button" key={fact.id} aria-pressed={draft.id === fact.id} onClick={() => chooseDraft(editableJobRecord(fact))}>
            <strong>{fact.title}</strong>
            <small>
              {kinds[fact.kind]} · v{fact.version} · {fact.confirmed ? 'подтверждено' : 'нужно подтверждение'}
            </small>
          </button>
        ))}
        {!view.facts.length && (
          <p className="job-muted">
            Сохраните реальные проекты, навыки и результаты. Резюме будет ссылаться на выбранные версии этих сведений.
          </p>
        )}
      </aside>
      <form
        className="job-panel"
        onSubmit={(e) => {
          e.preventDefault();
          const current = latest(view.facts).find((fact) => fact.id === draft.id);
          const prepared = state.prepare(current ? editableJobRecord(current) : state.basis);
          if (!prepared) return;
          void apply({ kind: 'saveFact', input: prepared }).then((reference) => {
            if (reference) state.markSaved({ ...prepared, id: reference.id });
          });
        }}
      >
        <h2>{draft.id ? 'Новая версия опыта' : 'Добавить свой опыт'}</h2>
        <JobDraftConflicts state={state} />
        <Field label="Тип записи">
          <select value={draft.kind} onChange={(e) => patch({ kind: e.target.value as JobFactInput['kind'], confirmed: false })}>
            {Object.entries(kinds).map(([key, value]) => (
              <option key={key} value={key}>
                {value}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Заголовок">
          <Input required value={draft.title} onChange={(e) => patch({ title: e.target.value, confirmed: false })} />
        </Field>
        <Field label="Содержание" hint="Организация, сроки, задача и результат — только известные вам сведения">
          <TextArea required rows={7} value={draft.text} onChange={(e) => patch({ text: e.target.value, confirmed: false })} />
        </Field>
        <Field label="Основание или ссылка">
          <Input value={draft.source} onChange={(e) => patch({ source: e.target.value, confirmed: false })} />
        </Field>
        <label className="job-check">
          <input type="checkbox" checked={draft.confirmed} onChange={(e) => patch({ confirmed: e.target.checked })} />Я проверил и
          подтверждаю эти сведения
        </label>
        <p className="job-muted">Изменение создаёт новую версию. Документы с предыдущей версией сохраняются.</p>
        <Button type="submit" tone="primary">
          Сохранить запись
        </Button>
      </form>
    </div>
  );
}
