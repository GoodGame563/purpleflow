import { useEffect, useRef, useState } from 'react';
import type { AdapterMethod, AdapterSecretOwnerApi, AdapterSecretView } from '@purpleflow/core';
import { Button, Input } from '../../components/ui';
import { cleanErr } from '../../lib/api';
import { AdapterSecretLoadState, selectedSecretMethods } from './AdapterSecretFormView';

/** Values remain in the temporary password DOM field and are cleared before awaiting the save response. */
export function AdapterSecretForm({
  projectPath,
  connectionId,
  epoch,
  disabled,
  api,
  onChanged,
  describeError,
}: {
  projectPath: string;
  connectionId: string;
  epoch: number;
  disabled: boolean;
  api: AdapterSecretOwnerApi;
  onChanged(): void;
  describeError?(code: string): string;
}) {
  const [view, setView] = useState<AdapterSecretView>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [name, setName] = useState('');
  const [methods, setMethods] = useState<AdapterMethod[]>([]);
  const [reload, setReload] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const generation = useRef(0);
  useEffect(() => {
    alive.current = true;
    ++generation.current;
    setPending(false);
    setView(undefined);
    setName('');
    setMethods([]);
    setError('');
    if (field.current) field.current.value = '';
    let active = true;
    void api
      .list(projectPath, connectionId)
      .then((value) => {
        if (active) setView(value);
      })
      .catch(() => {
        if (active) setError('Не удалось проверить привязки секретов. Обновите подключение.');
      });
    return () => {
      active = false;
      alive.current = false;
    };
  }, [api, projectPath, connectionId, epoch, reload]);
  useEffect(() => {
    const input = field.current;
    return () => {
      if (input) input.value = '';
    };
  }, [name, connectionId]);
  const binding = view?.bindings.find((binding) => binding.name === name);
  const clear = () => {
    if (field.current) field.current.value = '';
  };
  async function change(action: 'save' | 'revoke') {
    if (!view || !name || pending) return;
    const token = generation.current;
    setPending(true);
    setError('');
    try {
      const input = { projectPath, connectionId, expectedEpoch: view.epoch, name, methods };
      let result: Promise<AdapterSecretView>;
      if (action === 'save') {
        const value = field.current?.value ?? '';
        if (!value) throw new Error('Введите значение в отдельное поле секрета.');
        result = api.save(input, value);
        clear();
      } else {
        clear();
        result = api.revoke(input);
      }
      const next = await result;
      if (alive.current && token === generation.current) {
        setView(next);
        const saved = next.bindings.find((binding) => binding.name === name);
        setMethods(saved ? selectedSecretMethods(saved) : []);
        onChanged();
      }
    } catch (error) {
      if (alive.current && token === generation.current) setError(describeError?.(cleanErr(error)) ?? cleanErr(error));
    } finally {
      if (token === generation.current) {
        clear();
        if (alive.current) setPending(false);
      }
    }
  }
  if (!view) return <AdapterSecretLoadState error={error} pending={pending} retry={() => setReload((value) => value + 1)} />;
  if (!view.bindings.length) return null;
  return (
    <section aria-label="Защищённые привязки секретов" className="adapter-connection">
      <h3>Секреты подключения</h3>
      <p className="harness-meta">
        Хранятся зашифрованными в профиле. Окно видит только наличие и методы; сохранённое значение не подставляется обратно. Замена и отзыв
        меняют поколение подключения и отменяют старую готовность.
      </p>
      {error && (
        <p role="alert" className="harness-error">
          {error}
        </p>
      )}
      <fieldset disabled={disabled || pending} className="harness-fieldset">
        {view.bindings.map((item) => (
          <label key={item.name} className="adapter-presence">
            <input
              type="radio"
              name={`secret-${connectionId}`}
              checked={name === item.name}
              onChange={() => {
                clear();
                setName(item.name);
                setMethods(selectedSecretMethods(item));
              }}
            />
            {item.name} · {item.hasValue ? 'Значение настроено' : 'Не настроено'} · методы: {item.methods.join(', ') || 'Нет'}
          </label>
        ))}
        {binding && (
          <>
            <div className="harness-schedule-actions">
              {binding.allowedMethods.map((method) => (
                <label key={method} className="adapter-presence">
                  <input
                    type="checkbox"
                    checked={methods.includes(method)}
                    onChange={(event) =>
                      setMethods(event.target.checked ? [...methods, method] : methods.filter((item) => item !== method))
                    }
                  />
                  {method}
                </label>
              ))}
            </div>
            <Input
              ref={field}
              type="password"
              autoComplete="off"
              aria-label={`Новое значение секрета ${name}`}
              placeholder="Новое значение · не сохраняется в редакторе"
            />
            <div className="harness-schedule-actions">
              <Button disabled={!methods.length} onClick={() => void change('save')}>
                {binding.hasValue ? 'Заменить секрет' : 'Сохранить секрет'}
              </Button>
              <Button tone="danger" disabled={!binding.hasValue} onClick={() => void change('revoke')}>
                Отозвать секрет
              </Button>
              <Button onClick={clear}>Очистить ввод</Button>
            </div>
          </>
        )}
      </fieldset>
    </section>
  );
}
