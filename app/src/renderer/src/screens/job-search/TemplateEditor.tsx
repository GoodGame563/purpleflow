import type { JobExportTemplateInput, JobWorkspaceView } from '../../../../../../core/src/model/job-search.js';
import { Button, Field, Input } from '../../components/ui';
import { latest } from './draft';
import type { JobApply } from './JobSearchScreen';
import { editableJobRecord, JobDraftConflicts, useJobDraft } from './useJobDraft';

const blank = (): JobExportTemplateInput => ({ name: '', fields: [{ key: 'experience', label: 'Опыт', heading: 'Опыт', required: true }] });
export function TemplateEditor({ view, apply }: { view: JobWorkspaceView; apply: JobApply }) {
  const state = useJobDraft<JobExportTemplateInput>(blank);
  const { draft, setDraft, chooseDraft } = state;
  return (
    <div className="job-columns">
      <aside className="job-panel job-list">
        <h2>Форматы документов</h2>
        <Button type="button" onClick={() => chooseDraft(blank())}>
          Новый формат площадки
        </Button>
        {latest(view.templates).map((template) => (
          <button
            key={template.id}
            type="button"
            aria-pressed={draft.id === template.id}
            onClick={() => chooseDraft(editableJobRecord(template))}
          >
            <strong>{template.name}</strong>
            <small>Версия {template.version}</small>
          </button>
        ))}
      </aside>
      <form
        className="job-panel"
        onSubmit={(e) => {
          e.preventDefault();
          const current = latest(view.templates).find((template) => template.id === draft.id);
          const prepared = state.prepare(current ? editableJobRecord(current) : state.basis);
          if (!prepared) return;
          void apply({ kind: 'saveExportTemplate', input: prepared }).then((reference) => {
            if (reference) state.markSaved({ ...prepared, id: reference.id });
          });
        }}
      >
        <h2>Отображение полей</h2>
        <JobDraftConflicts state={state} />
        <p className="job-muted">
          Свяжите разделы резюме с полями площадки. Это формат экспорта, а не проверка её API. Отсутствие обязательного раздела остановит
          экспорт.
        </p>
        <Field label="Название площадки или формата">
          <Input required value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </Field>
        {draft.fields.map((field, index) => (
          <section className="job-resume-section" key={index}>
            <h3>Поле {index + 1}</h3>
            {(['key', 'label', 'heading'] as const).map((key) => (
              <Field
                key={key}
                label={{ key: 'Имя поля в экспорте · латиницей', label: 'Подпись поля', heading: 'Заголовок раздела резюме' }[key]}
              >
                <Input
                  required
                  value={field[key]}
                  onChange={(e) =>
                    setDraft({ ...draft, fields: draft.fields.map((row, i) => (i === index ? { ...row, [key]: e.target.value } : row)) })
                  }
                />
              </Field>
            ))}
            <label className="job-check">
              <input
                type="checkbox"
                checked={field.required}
                onChange={(e) =>
                  setDraft({ ...draft, fields: draft.fields.map((row, i) => (i === index ? { ...row, required: e.target.checked } : row)) })
                }
              />
              Обязательное поле
            </label>
            <Button
              type="button"
              disabled={draft.fields.length === 1}
              onClick={() => setDraft({ ...draft, fields: draft.fields.filter((_, i) => i !== index) })}
            >
              Удалить поле
            </Button>
          </section>
        ))}
        <div className="job-actions">
          <Button
            type="button"
            onClick={() => setDraft({ ...draft, fields: [...draft.fields, { key: '', label: '', heading: '', required: false }] })}
          >
            Добавить поле
          </Button>
          <Button type="submit" tone="primary">
            Сохранить формат
          </Button>
        </div>
      </form>
    </div>
  );
}
