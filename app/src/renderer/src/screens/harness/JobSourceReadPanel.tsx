import { useEffect, useRef, useState } from 'react';
import type { HarnessGraph, Json, ValueSchema } from '@purpleflow/core';
import { Button } from '../../components/ui';
import { cleanErr } from '../../lib/api';
import { SchemaForm } from './SchemaForm';
import { HarnessScreen } from './HarnessScreen';

type PreparedRead = { state: 'input'; schema: ValueSchema } | { state: 'draft'; projectPath: string; workflow: HarnessGraph };
/** The containing owner project keeps this panel mounted when returning to profile/document editors. */
export function JobSourceReadPanel({
  prepare,
  save,
  onBack,
}: {
  prepare(input?: Json): Promise<PreparedRead>;
  save(projectPath: string, workflow: HarnessGraph): Promise<unknown>;
  onBack(): void;
}) {
  const [schema, setSchema] = useState<ValueSchema | null>(null);
  const [input, setInput] = useState<Json>({});
  const [draft, setDraft] = useState<Extract<PreparedRead, { state: 'draft' }> | null>(null);
  const [saved, setSaved] = useState<{ root: string; generation: number } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    void prepare()
      .then((result) => {
        if (!active) return;
        if (result.state !== 'input') throw new Error('Схема фильтров недоступна');
        setSchema(result.schema);
      })
      .catch((error) => {
        if (active) setError(cleanErr(error));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [prepare, retry]);
  const build = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await prepare(input);
      if (!mounted.current) return;
      if (result.state !== 'draft') throw new Error('Сценарий чтения не подготовлен');
      setDraft(result);
    } catch (error) {
      if (mounted.current) setError(cleanErr(error));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const saveDraft = async () => {
    if (!draft) return;
    if (!window.confirm('Сохранить проверочное чтение вместо текущего сценария Harness и его несохранённого черновика?')) return;
    setBusy(true);
    setError('');
    try {
      const current = await prepare(input);
      if (!mounted.current) return;
      if (current.state !== 'draft' || JSON.stringify(current) !== JSON.stringify(draft))
        throw new Error('Источник или подключение изменились. Подготовьте сценарий заново.');
      await save(current.projectPath, current.workflow);
      if (mounted.current) setSaved((previous) => ({ root: current.projectPath, generation: (previous?.generation ?? 0) + 1 }));
    } catch (error) {
      if (mounted.current) setError(cleanErr(error));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <section aria-label="Проверочное чтение источника" className="harness">
      <div className="harness-section-head">
        <h2>Проверочное чтение</h2>
        <Button onClick={onBack}>К поиску работы</Button>
      </div>
      <p className="harness-note">
        Задайте фильтры и сохраните сценарий. Затем отдельно разрешите и запустите чтение в расписаниях. Успешный запуск сохраняет карточки
        источника; подключение подтверждается отдельно по его результату.
      </p>
      {error && (
        <p role="alert" className="harness-error">
          {error}
        </p>
      )}
      {!schema && (
        <Button disabled={busy} onClick={() => setRetry((value) => value + 1)}>
          Повторить получение формы
        </Button>
      )}
      {schema && (
        <fieldset disabled={busy}>
          <SchemaForm
            schema={schema}
            value={input}
            label="Фильтры чтения"
            onChange={(value) => {
              setInput(value);
              setDraft(null);
            }}
          />
        </fieldset>
      )}
      <div className="harness-actions">
        <Button disabled={busy || !schema} onClick={() => void build()}>
          Подготовить сценарий
        </Button>
        <Button disabled={busy || !draft} onClick={() => void saveDraft()}>
          Сохранить привязку и открыть расписания
        </Button>
      </div>
      {draft && (
        <p className="harness-meta">
          Проект: {draft.projectPath} · {draft.workflow.stages[0]?.title}
        </p>
      )}
      {saved && <HarnessScreen key={`${saved.root}:${saved.generation}`} initialProject={saved.root} />}
    </section>
  );
}
