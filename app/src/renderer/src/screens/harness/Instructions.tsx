import { useEffect, useRef, useState } from 'react';
import type {
  HarnessDocumentInput,
  HarnessRun,
  HarnessWorkflow,
  InstructionDocument,
  InstructionRuleInput,
  InstructionSnapshot,
  InstructionStageProjection,
} from '@purpleflow/core';
import { Button, Field, Input, TextArea } from '../../components/ui';
import { Select } from '../../components/Dropdown';
import { bridge, cleanErr } from '../../lib/api';
import type { StageDraft } from './draft';

const LEVEL = { global: 'Общие правила · приоритет 3', project: 'Проект · приоритет 2', stage: 'Этап · приоритет 1' };

export function InstructionSelection({
  stage,
  projection,
  onChange,
}: {
  stage: StageDraft;
  projection?: InstructionStageProjection;
  onChange(stage: StageDraft): void;
}) {
  const choice = stage.instructionChoice ?? { enabled: [], disabled: [], extra: '' };
  return (
    <section aria-label="Выбор инструкций этапа">
      <h3>Документы этапа</h3>
      <p className="harness-note">
        Этап → проект → общие правила. Совместимые правила сохраняются. Выбор документов не меняет права доступа.
      </p>
      {!projection && <p className="harness-meta">Документы появятся после проверки параметров сценария.</p>}
      {projection?.availableDocs.map((doc) => (
        <label className="field" key={doc.id}>
          <span>
            <input
              type="checkbox"
              aria-label={`Использовать документ ${doc.id}`}
              checked={(doc.defaultEnabled || choice.enabled.includes(doc.id)) && !choice.disabled.includes(doc.id)}
              onChange={(event) =>
                onChange({
                  ...stage,
                  instructionChoice: {
                    ...choice,
                    enabled: event.target.checked
                      ? [...choice.enabled.filter((id) => id !== doc.id), doc.id]
                      : choice.enabled.filter((id) => id !== doc.id),
                    disabled: event.target.checked
                      ? choice.disabled.filter((id) => id !== doc.id)
                      : [...choice.disabled.filter((id) => id !== doc.id), doc.id],
                  },
                })
              }
            />{' '}
            {doc.id} · версия {doc.version}
          </span>
          <span className="harness-meta">{LEVEL[doc.level]}</span>
        </label>
      ))}
      {Array.from(new Set([...choice.enabled, ...choice.disabled]))
        .filter((id) => !projection || !projection.availableDocs.some((doc) => doc.id === id))
        .map((id) => (
          <div className="field" key={`stale:${id}`}>
            <span>
              {id} · {projection ? 'недоступен для этого проекта/этапа' : 'выбран; доступность пока не проверена'}
            </span>
            <Button
              aria-label={`Удалить недоступный документ ${id} из выбора`}
              onClick={() =>
                onChange({
                  ...stage,
                  instructionChoice: {
                    ...choice,
                    enabled: choice.enabled.filter((entry) => entry !== id),
                    disabled: choice.disabled.filter((entry) => entry !== id),
                  },
                })
              }
            >
              Удалить из выбора
            </Button>
          </div>
        ))}
      <Field
        label="Дополнительная инструкция этого этапа"
        hint="Сохраняется в шаблоне и снимке запуска вместе с основной инструкцией исполнителя"
      >
        <TextArea
          rows={4}
          value={choice.extra}
          onChange={(event) => onChange({ ...stage, instructionChoice: { ...choice, extra: event.target.value } })}
        />
      </Field>
    </section>
  );
}

export function InstructionDocuments({ project, stageId, onSaved }: { project: string; stageId: string; onSaved(): void }) {
  const [documents, setDocuments] = useState<InstructionDocument[]>([]);
  const [revision, setRevision] = useState<number>();
  const fresh = (): HarnessDocumentInput => ({
    id: `doc-${crypto.randomUUID()}`,
    level: 'project',
    text: '',
    rules: [],
    defaultEnabled: true,
  });
  const [draft, setDraft] = useState<HarnessDocumentInput>(fresh);
  const [baseDraft, setBaseDraft] = useState<HarnessDocumentInput>(draft);
  const [editing, setEditing] = useState('');
  const [draftRevision, setDraftRevision] = useState<number>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [conflict, setConflict] = useState(false);
  const editorState = useRef({ draft, baseDraft, editing, draftRevision });
  editorState.current = { draft, baseDraft, editing, draftRevision };
  const refreshPending = useRef(false);
  const refreshToken = useRef(0);
  const draftDirty = JSON.stringify(draft) !== JSON.stringify(baseDraft);
  const updateDraft = (next: HarnessDocumentInput) => {
    editorState.current = { ...editorState.current, draft: next };
    setDraft(next);
  };
  const updateBaseDraft = (next: HarnessDocumentInput) => {
    editorState.current = { ...editorState.current, baseDraft: next };
    setBaseDraft(next);
  };
  const updateEditing = (next: string) => {
    editorState.current = { ...editorState.current, editing: next };
    setEditing(next);
  };
  const updateDraftRevision = (next: number | undefined) => {
    editorState.current = { ...editorState.current, draftRevision: next };
    setDraftRevision(next);
  };
  const asInput = (doc: InstructionDocument): HarnessDocumentInput => ({
    id: doc.id,
    level: doc.level,
    ...(doc.stage ? { stage: doc.stage } : {}),
    text: doc.text,
    defaultEnabled: doc.defaultEnabled,
    rules: doc.rules.map(({ key, scope, value, quote }) => ({ key, scope, value, quote })),
  });
  const text = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    let active = true;
    void bridge.core
      .getHarnessInstructionDocuments(project)
      .then((result) => {
        if (active) {
          setDocuments(result.documents);
          setRevision(result.revision);
          updateDraftRevision(result.revision);
          setError('');
        }
      })
      .catch((error) => {
        if (active) {
          setError(cleanErr(error));
          setRevision(undefined);
        }
      });
    return () => {
      active = false;
    };
  }, [project]);
  const select = (id: string) => {
    if (refreshPending.current) {
      setError('Дождитесь обновления списка; выбор документа пока заблокирован.');
      return;
    }
    if (draftDirty) {
      setError('Сначала сохраните черновик или явно загрузите актуальный документ; переключение не отбросило изменения.');
      return;
    }
    setConflict(false);
    setError('');
    updateEditing(id);
    const doc = documents.find((doc) => doc.id === id);
    const nextDraft = doc ? asInput(doc) : fresh();
    updateDraft(nextDraft);
    updateBaseDraft(nextDraft);
    updateDraftRevision(revision);
  };
  const rule = (index: number, patch: Partial<InstructionRuleInput>) =>
    updateDraft({ ...draft, rules: draft.rules.map((rule, position) => (position === index ? { ...rule, ...patch } : rule)) });
  const addRule = () => {
    const quote = draft.text.slice(text.current?.selectionStart ?? 0, text.current?.selectionEnd ?? 0);
    if (!quote.trim()) {
      setError('Выделите точную цитату правила в тексте документа.');
      return;
    }
    updateDraft({ ...draft, rules: [...draft.rules, { key: '', scope: stageId, value: '', quote }] });
    setError('');
  };
  const save = async () => {
    if (draftRevision === undefined || conflict || busy || refreshPending.current) return;
    setBusy(true);
    setError('');
    try {
      const saved = await bridge.core.saveHarnessInstructionDocument(project, draftRevision, draft);
      const savedDraft = asInput(saved.document);
      setRevision(saved.rev);
      updateDraftRevision(saved.rev);
      updateDraft(savedDraft);
      updateBaseDraft(savedDraft);
      updateEditing(saved.document.id);
      setDocuments((docs) => [...docs.filter((doc) => doc.id !== saved.document.id), saved.document]);
      onSaved();
    } catch (error) {
      const message = cleanErr(error);
      setError(message);
      if (/instruction revision conflict/i.test(message)) {
        setConflict(true);
        try {
          const latest = await bridge.core.getHarnessInstructionDocuments(project);
          setDocuments(latest.documents);
          setRevision(latest.revision);
        } catch (refreshError) {
          setError(`${message} Не удалось загрузить актуальную версию: ${cleanErr(refreshError)}`);
          setRevision(undefined);
        }
      }
    } finally {
      setBusy(false);
    }
  };
  const refresh = async () => {
    if (busy || refreshPending.current) return;
    refreshPending.current = true;
    const request = ++refreshToken.current;
    setRefreshing(true);
    setError('');
    try {
      const latest = await bridge.core.getHarnessInstructionDocuments(project);
      if (request !== refreshToken.current) return;
      setDocuments(latest.documents);
      setRevision(latest.revision);
      const current = editorState.current;
      const currentDraftDirty = JSON.stringify(current.draft) !== JSON.stringify(current.baseDraft);
      if (latest.revision !== current.draftRevision) {
        if (currentDraftDirty) {
          setConflict(true);
          setError('Список обновлён, но черновик основан на более старой ревизии. Сравните актуальный документ перед продолжением.');
        } else {
          const currentDoc = latest.documents.find((doc) => doc.id === current.editing);
          const nextDraft = currentDoc ? asInput(currentDoc) : fresh();
          updateDraft(nextDraft);
          updateBaseDraft(nextDraft);
          updateDraftRevision(latest.revision);
          setConflict(false);
        }
      }
    } catch (error) {
      if (request === refreshToken.current) setError(cleanErr(error));
    } finally {
      if (request === refreshToken.current) {
        refreshPending.current = false;
        setRefreshing(false);
      }
    }
  };
  useEffect(
    () => () => {
      refreshToken.current += 1;
      refreshPending.current = false;
    },
    [project],
  );
  return (
    <details className="harness-snapshot">
      <summary>Редактор документов инструкций</summary>
      <fieldset disabled={busy || refreshing}>
        {refreshing && <p className="harness-meta">Обновление списка документов… Редактор временно заблокирован.</p>}
        <Field label="Документ">
          <Select
            ariaLabel="Редактируемый документ"
            value={editing}
            options={[
              { value: '', label: 'Новый документ' },
              ...documents.map((doc) => ({ value: doc.id, label: `${doc.id} · v${doc.version} · ${LEVEL[doc.level]}` })),
            ]}
            onChange={select}
          />
        </Field>
        <Field label="Название / ID документа">
          <Input disabled={!!editing} value={draft.id} onChange={(event) => updateDraft({ ...draft, id: event.target.value })} />
        </Field>
        <Field label="Уровень инструкции">
          <Select
            ariaLabel="Уровень инструкции"
            disabled={!!editing}
            value={draft.level}
            options={Object.entries(LEVEL).map(([value, label]) => ({ value: value as HarnessDocumentInput['level'], label }))}
            onChange={(level) => updateDraft({ ...draft, level, ...(level === 'stage' ? { stage: stageId } : { stage: undefined }) })}
          />
        </Field>
        {draft.level === 'stage' && <p className="harness-meta">Область документа: этап {draft.stage ?? stageId}</p>}
        {conflict && (
          <div className="harness-error" role="alert">
            <p>{error || 'Документ изменился после загрузки. Черновик сохранён и не будет записан поверх новой версии без выбора.'}</p>
            <p>Сравните свой черновик с актуальным документом перед продолжением.</p>
            {documents.find((doc) => doc.id === editing) && (
              <details>
                <summary>Актуальная версия {editing}</summary>
                <pre className="harness-output">
                  {JSON.stringify(
                    documents.find((doc) => doc.id === editing),
                    null,
                    2,
                  )}
                </pre>
              </details>
            )}
            <Button
              onClick={() => {
                if (refreshPending.current) return;
                updateDraftRevision(revision);
                setConflict(false);
                setError('');
              }}
              disabled={revision === undefined}
            >
              Я сравнил версии; разрешить сохранить мой черновик поверх актуальной
            </Button>
          </div>
        )}
        {(draftDirty || conflict) && (
          <Button
            disabled={revision === undefined || busy || refreshing}
            onClick={() => {
              if (refreshPending.current || busy || revision === undefined) return;
              const current = documents.find((doc) => doc.id === editing);
              const nextDraft = current ? asInput(current) : fresh();
              updateDraft(nextDraft);
              updateBaseDraft(nextDraft);
              updateDraftRevision(revision);
              setConflict(false);
              setError('');
            }}
          >
            Загрузить актуальный документ и отбросить мой черновик
          </Button>
        )}
        <label className="field">
          <span>
            <input
              type="checkbox"
              checked={draft.defaultEnabled ?? true}
              onChange={(event) => updateDraft({ ...draft, defaultEnabled: event.target.checked })}
            />{' '}
            Включён по умолчанию в своей области
          </span>
        </label>
        <Field
          label="Текст документа"
          hint="Для формального правила выделите точную цитату, затем добавьте ключ, область и ожидаемое значение. Остальной текст требует содержательной проверки."
        >
          <TextArea ref={text} rows={7} value={draft.text} onChange={(event) => updateDraft({ ...draft, text: event.target.value })} />
        </Field>
        <Button onClick={addRule}>Добавить выделенное правило</Button>
        {draft.rules.map((item, index) => (
          <section key={index} aria-label={`Правило ${index + 1}`}>
            <blockquote>{item.quote}</blockquote>
            <div className="harness-fields">
              <Field label="Ключ правила">
                <Input value={item.key} onChange={(event) => rule(index, { key: event.target.value })} />
              </Field>
              <Field label="Область правила">
                <Input value={item.scope} onChange={(event) => rule(index, { scope: event.target.value })} />
              </Field>
              <Field label="Ожидаемое значение">
                <Input value={item.value} onChange={(event) => rule(index, { value: event.target.value })} />
              </Field>
            </div>
            <Button onClick={() => updateDraft({ ...draft, rules: draft.rules.filter((_, position) => position !== index) })}>
              Удалить правило {index + 1}
            </Button>
          </section>
        ))}
        {error && !conflict && (
          <p className="harness-error" role="alert">
            {error}
          </p>
        )}
        <Button
          busy={busy}
          disabled={draftRevision === undefined || conflict || !draft.text.trim() || !draft.id.trim()}
          onClick={() => void save()}
        >
          Сохранить новую версию документа
        </Button>
        <Button onClick={() => void refresh()}>Обновить список и ревизию</Button>
      </fieldset>
    </details>
  );
}

export function InstructionView({ stages, workflow }: { stages: InstructionSnapshot['stages']; workflow: HarnessWorkflow }) {
  return (
    <div>
      {stages.map((stage) => {
        const config = workflow.stages.find((entry) => entry.id === stage.id);
        const runtime = config?.kind === 'agent' ? config.runtime : undefined;
        const profile = config && config.kind !== 'program' ? config.profile : undefined;
        return (
          <section key={stage.id} aria-label={`Итог инструкций ${stage.id}`}>
            <h4>{config?.title ?? stage.id}</h4>
            <p className="harness-meta">
              {runtime
                ? `Штатный PurpleFlow · ${runtime.model} · ${runtime.effort} · ${runtime.access}`
                : profile
                  ? `${config?.kind === 'agent' ? 'Строгий профиль' : 'Внешняя сессия'} · ${profile.model} · ${profile.effort}`
                  : 'Программа · без модели'}
            </p>
            <p className="harness-meta">
              Запрошенные инструменты: {stage.tools.join(', ') || 'не заданы'} · навыки: {stage.skills.join(', ') || 'не заданы'}. Списки не
              ограничивают встроенный CLI (D-19).
            </p>
            {stage.activeDocs.map((doc) => (
              <details key={doc.id}>
                <summary>
                  {doc.id} · версия {doc.version} · {LEVEL[doc.level]}
                </summary>
                <p className="harness-meta mono">
                  Источник {doc.owner}
                  {doc.stage ? ` / ${doc.stage}` : ''} · SHA256 {doc.hash}
                </p>
                <pre className="harness-output">{doc.text}</pre>
              </details>
            ))}
            {!!stage.rules.length && (
              <ul>
                {stage.rules.map((rule, index) => (
                  <li key={index}>
                    {rule.scope} / {rule.key} = {rule.value} · {rule.doc} v{rule.version}
                    <blockquote>{rule.quote}</blockquote>
                  </li>
                ))}
              </ul>
            )}
            {!!stage.overriddenRules?.length && (
              <details>
                <summary>Перекрытые правила ({stage.overriddenRules.length})</summary>
                <ul>
                  {stage.overriddenRules.map((rule, index) => (
                    <li key={index}>
                      {rule.scope} / {rule.key} = {rule.value} · {rule.doc} v{rule.version}
                      <blockquote>{rule.quote}</blockquote>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <details>
              <summary>Собранный текст исполнителя</summary>
              <pre className="harness-output">{stage.effectiveText ?? 'Текст проекции не сохранялся в этой старой версии истории.'}</pre>
            </details>
          </section>
        );
      })}
    </div>
  );
}

export function RunInstructions({ run, cycle }: { run: HarnessRun; cycle: number }) {
  const [snapshot, setSnapshot] = useState<InstructionSnapshot | null>();
  const [error, setError] = useState('');
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (!opened) return;
    let active = true;
    setSnapshot(undefined);
    setError('');
    void bridge.core
      .getHarnessRunInstructions(run.projectPath, run.id, cycle)
      .then((snapshot) => {
        if (active) {
          setSnapshot(snapshot);
          setError('');
        }
      })
      .catch((error) => {
        if (active) {
          setSnapshot(undefined);
          setError(cleanErr(error));
        }
      });
    return () => {
      active = false;
    };
  }, [opened, run.projectPath, run.id, cycle]);
  return (
    <details className="harness-snapshot" onToggle={(event) => setOpened(event.currentTarget.open)}>
      <summary>Инструкции и версии этого цикла</summary>
      {error ? (
        <p className="harness-error" role="alert">
          {error}
        </p>
      ) : snapshot === undefined ? (
        <p>Загрузка снимка…</p>
      ) : snapshot === null ? (
        <p>Старый прогон: отдельный снимок инструкций не сохранялся.</p>
      ) : (
        <InstructionView stages={snapshot.stages} workflow={run.workflow} />
      )}
    </details>
  );
}
