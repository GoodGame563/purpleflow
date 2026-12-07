import { useMemo } from 'react';
import type { JobChatReadCatalog, JobChatReadChoice, JobChatReadSelection } from '../../../../../core/src/model/job-agent-chat.js';
import { validate } from '../../../../../core/src/adapters/schema.js';
import { Button } from '../components/ui';
import { SchemaForm } from './harness/SchemaForm';
import { newSchemaValue } from './harness/schema-form';
import '../styles/harness.css';

export type ChatJobSourcesProps = {
  catalog: JobChatReadCatalog | null;
  loading: boolean;
  value: JobChatReadSelection | undefined;
  disabled?: boolean;
  onChange(value: JobChatReadSelection | undefined): void;
  onRefresh(): void;
};
type Pin = JobChatReadSelection['sources'][number];
type Collection = JobChatReadSelection['collections'][number];
const maxSources = 8;
const pinKey = (pin: Omit<Pin, 'input'>) => JSON.stringify([pin.source.id, pin.source.version, pin.optionId, pin.receiptId]);
const operationLabels = { search: 'Поиск вакансий', 'read-recruiter-messages': 'Сообщения рекрутера', 'read-mail': 'Чтение почты' };
const collectionLabels: Record<Collection, string> = {
  vacancy: 'Вакансии',
  'recruiter-message': 'Сообщения рекрутера',
  mail: 'Почта',
  queue: 'Очередь поиска работы',
  rules: 'Правила отбора',
};
const collections = Object.keys(collectionLabels) as Collection[];
function indexCatalog(catalog: JobChatReadCatalog | null) {
  const byPin = new Map<string, JobChatReadChoice | null>();
  const rows = (catalog?.state === 'ready' ? catalog.choices : []).map((choice) => {
    const key = pinKey(choice);
    byPin.set(key, byPin.has(key) ? null : choice);
    return { key, choice };
  });
  return { byPin, rows };
}
function permits(collection: Collection, choices: readonly JobChatReadChoice[]): boolean {
  if (collection === 'queue' || collection === 'rules') return choices.length > 0;
  const operation = collection === 'vacancy' ? 'search' : collection === 'mail' ? 'read-mail' : 'read-recruiter-messages';
  return choices.some((choice) => choice.operation === operation);
}
/** Local UI validity only; caller also blocks Send while loading/disabled.
 * The host independently resolves pins, authority and schema before a grant. */
export function jobChatReadSelectionCurrent(catalog: JobChatReadCatalog | null, value: JobChatReadSelection | undefined): boolean {
  return selectionCurrent(catalog?.state === 'ready', indexCatalog(catalog).byPin, value);
}
function selectionCurrent(
  ready: boolean,
  byPin: ReadonlyMap<string, JobChatReadChoice | null>,
  value: JobChatReadSelection | undefined,
): boolean {
  if (!value) return true;
  if (!ready || !value.sources.length || value.sources.length > maxSources || !value.collections.length) return false;
  if (new Set(value.sources.map(pinKey)).size !== value.sources.length || new Set(value.collections).size !== value.collections.length)
    return false;
  const choices = value.sources.map((source) => byPin.get(pinKey(source)));
  if (choices.some((choice, index) => !choice || validate(choice.schema, value.sources[index].input))) return false;
  return value.collections.every((collection) => collections.includes(collection) && permits(collection, choices as JobChatReadChoice[]));
}

/** Mount next to, outside the composer form: SchemaForm contains its own utility buttons.
 * This component has no API, effect, import/collection or model-execution port. */
export function ChatJobSources({ catalog, loading, value, disabled = false, onChange, onRefresh }: ChatJobSourcesProps) {
  const busy = disabled || loading;
  const { byPin, rows } = useMemo(() => indexCatalog(catalog), [catalog]);
  const sources = value?.sources ?? [];
  const selectedRows = sources.map((source) => {
    const key = pinKey(source);
    return { key, source, choice: byPin.get(key) };
  });
  const selectedByPin = new Map(selectedRows.map((row) => [row.key, row.source]));
  const selectedChoices = selectedRows.map((row) => row.choice);
  const stale = selectedChoices.some((choice) => !choice);
  const atLimit = sources.length >= maxSources;
  const editable = !busy && catalog?.state === 'ready' && !stale;
  const current = selectedChoices.filter((choice): choice is JobChatReadChoice => Boolean(choice));
  const clear = () => {
    if (!busy) onChange(undefined);
  };
  const remove = (pin: Pin) => {
    if (busy || !value) return;
    const remaining = sources.filter((source) => pinKey(source) !== pinKey(pin));
    if (!remaining.length) {
      onChange(undefined);
      return;
    }
    const remainingChoices = remaining.map((source) => byPin.get(pinKey(source)));
    const keptCollections = remainingChoices.every(Boolean)
      ? value.collections.filter((collection) => permits(collection, remainingChoices as JobChatReadChoice[]))
      : value.collections;
    onChange({ ...value, sources: remaining, collections: keptCollections });
  };
  const choose = (choice: JobChatReadChoice, checked: boolean) => {
    const key = pinKey(choice);
    const selected = selectedByPin.get(key);
    if (!checked && selected) {
      remove(selected);
      return;
    }
    if (!editable || atLimit || selected || byPin.get(key) !== choice) return;
    onChange({
      sources: [
        ...sources,
        { source: { ...choice.source }, optionId: choice.optionId, receiptId: choice.receiptId, input: newSchemaValue(choice.schema) },
      ],
      collections: value?.collections ?? [],
      includeText: value?.includeText ?? false,
    });
  };
  return (
    <section className="adapter-panel" aria-label="Источники поиска работы для запроса" aria-busy={loading}>
      <header className="harness-section-head">
        <h3>Данные поиска работы</h3>
        <Button
          type="button"
          disabled={busy}
          onClick={() => {
            if (!busy) onRefresh();
          }}
        >
          Обновить источники
        </Button>
      </header>
      <p className="harness-note">
        Выбор действует только для этого запроса. Полученные данные останутся в переписке после отзыва доступа.
      </p>
      {loading && <p role="status">Проверяем доступные источники…</p>}
      {!loading && !catalog && <p role="status">Каталог ещё не загружен. Нажмите «Обновить источники».</p>}
      {catalog?.state === 'unavailable' && (
        <p role="alert" className="harness-error">
          Источники временно недоступны. {catalog.reason}
        </p>
      )}
      {catalog?.state === 'ready' && rows.length === 0 && (
        <p role="status">Подтверждённых источников пока нет. Настройте источник в «Поиске работы», затем обновите список.</p>
      )}
      {!value && <p role="status">Данные поиска работы для этого запроса не выбраны.</p>}
      {atLimit && <p role="status">Для одного запроса можно выбрать не больше 8 источников. Снимите один, чтобы выбрать другой.</p>}
      {stale && (
        <p role="alert" className="harness-error">
          Выбранные версии больше не подтверждены каталогом. Фильтры сохранены. Обновите список или снимите устаревший выбор; новый вариант
          нужно выбрать заново.
        </p>
      )}
      <fieldset className="harness-fieldset" disabled={busy}>
        <legend>Источники</legend>
        {rows.map(({ choice, key }, index) => {
          const selected = selectedByPin.get(key);
          const unique = Boolean(byPin.get(key));
          return (
            <section className="adapter-connection" key={unique ? key : `${key}:ambiguous:${index}`}>
              <label className="adapter-presence">
                <input
                  type="checkbox"
                  checked={Boolean(selected)}
                  disabled={busy || (!selected && (!editable || !unique || atLimit))}
                  aria-label={`Источник ${choice.address} · ${choice.accountLabel} · ${operationLabels[choice.operation]} · версия ${choice.source.version}`}
                  onChange={(event) => choose(choice, event.target.checked)}
                />
                <span>
                  <strong>{choice.address}</strong>
                  <br />
                  Аккаунт: {choice.accountLabel} · {operationLabels[choice.operation]}
                </span>
              </label>
              <details className="harness-wrap">
                <summary>Закреплённая версия источника</summary>
                <p className="harness-meta">
                  Источник {choice.source.id} · версия {choice.source.version}
                  <br />
                  Вариант {choice.optionId}
                  <br />
                  Подтверждение {choice.receiptId}
                </p>
              </details>
              {selected && (
                <fieldset className="harness-fieldset" disabled={!editable}>
                  <legend>
                    Фильтры: {choice.accountLabel} · {operationLabels[choice.operation]}
                  </legend>
                  <SchemaForm
                    schema={choice.schema}
                    value={selected.input}
                    label={`Фильтры ${choice.source.id} · ${choice.accountLabel} · ${choice.operation}`}
                    onChange={(input) => {
                      if (editable && value)
                        onChange({
                          ...value,
                          sources: value.sources.map((source) => (pinKey(source) === pinKey(selected) ? { ...source, input } : source)),
                        });
                    }}
                  />
                  {validate(choice.schema, selected.input) && (
                    <p role="status" className="harness-note">
                      Заполните обязательные поля по схеме выбранного источника.
                    </p>
                  )}
                </fieldset>
              )}
            </section>
          );
        })}
        {selectedRows
          .filter((row) => !row.choice)
          .map(({ source, key }, index) => (
            <section key={`${key}:${index}`} className="adapter-connection" aria-label="Устаревший выбор источника">
              <p>
                Источник {source.source.id} · версия {source.source.version}
                <br />
                Вариант {source.optionId}
                <br />
                Подтверждение {source.receiptId}
              </p>
              <p className="harness-note">
                Аккаунт и операция сейчас не подтверждены каталогом. Введённые фильтры сохранены в этом выборе.
              </p>
              <Button type="button" disabled={busy} onClick={() => remove(source)}>
                Снять устаревший источник
              </Button>
            </section>
          ))}
      </fieldset>
      <fieldset className="harness-fieldset" disabled={busy}>
        <legend>Какие сохранённые данные разрешить</legend>
        {collections.map((collection) => {
          const checked = value?.collections.includes(collection) ?? false;
          const available = editable && permits(collection, current);
          return (
            <label className="adapter-presence" key={collection}>
              <input
                type="checkbox"
                checked={checked}
                disabled={busy || !editable || (!available && !checked)}
                onChange={(event) => {
                  if (!editable || !value || (event.target.checked && !available)) return;
                  onChange({
                    ...value,
                    collections: event.target.checked
                      ? [...new Set([...value.collections, collection])]
                      : value.collections.filter((item) => item !== collection),
                  });
                }}
              />
              {collectionLabels[collection]}
            </label>
          );
        })}
        <label className="adapter-presence">
          <input
            type="checkbox"
            checked={value?.includeText ?? false}
            disabled={!editable || !sources.length}
            onChange={(event) => {
              if (editable && value) onChange({ ...value, includeText: event.target.checked });
            }}
          />
          Разрешить тексты записей
        </label>
      </fieldset>
      {value && !stale && !selectionCurrent(catalog?.state === 'ready', byPin, value) && (
        <p role="status">Выберите хотя бы одну коллекцию и проверьте фильтры источников перед отправкой запроса.</p>
      )}
      {value && (
        <Button type="button" disabled={busy} onClick={clear}>
          Не использовать данные поиска в этом запросе
        </Button>
      )}
    </section>
  );
}
