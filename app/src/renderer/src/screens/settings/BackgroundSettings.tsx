import { useEffect, useState, useSyncExternalStore } from 'react';
import { Button } from '../../components/ui';
import { BackgroundSettingsOperations, type BackgroundSettingsApi } from './background-settings-operations';

export function BackgroundSettings({ api }: { api: BackgroundSettingsApi }) {
  const [operations] = useState(() => new BackgroundSettingsOperations(api));
  const { status, error, busy, loading } = useSyncExternalStore(operations.subscribe, operations.snapshot);
  useEffect(() => {
    void operations.refresh();
    return () => operations.dispose();
  }, [operations]);
  return (
    <section className="panel" aria-label="Фоновая работа">
      <header className="panel-head">
        <div>
          <h2>Фоновая работа</h2>
          <p>
            При доступном трее закрытие окна оставляет расписания работать. «Выход» в меню трея прекращает работу до следующего запуска
            приложения.
          </p>
        </div>
        <Button disabled={busy || loading} onClick={() => void operations.refresh()}>
          Проверить состояние
        </Button>
      </header>
      {status ? (
        <div className="background-settings">
          <p role="status">
            {status.enabled ? 'Фоновая работа включена' : 'Фоновая работа недоступна'} ·{' '}
            {status.trayAvailable ? 'значок трея доступен' : 'значок трея недоступен'}
          </p>
          {status.login.error ? (
            <p role="status">Состояние автозапуска ОС не подтверждено. Повторите проверку.</p>
          ) : (
            <>
              <button
                type="button"
                role="switch"
                aria-checked={status.login.enabled}
                className={`switch ${status.login.enabled ? 'is-on' : ''}`}
                disabled={busy || loading || !status.login.supported}
                onClick={() => void operations.setAutostart(!status.login.enabled)}
              >
                <i />
                <span>Запускать Harness при входе в Windows</span>
              </button>
              <p className="field-hint">
                {busy ? 'Изменение регистрации…' : `Состояние ОС: автозапуск ${status.login.enabled ? 'включён' : 'выключен'}`}
              </p>
            </>
          )}
          {!status.login.supported && <p className="field-hint">Автозапуск доступен в установленной Windows-сборке.</p>}
          <p className="field-hint">
            Расписания работают после входа в Windows, пока компьютер включён. После сна пропущенные интервалы объединяются в один запуск.
          </p>
          <details>
            <summary>Приложение в автозапуске</summary>
            <div className="background-settings-path">{status.login.executable}</div>
            <div className="background-settings-path">{status.login.args.join(' ')}</div>
          </details>
          {status.error && (
            <p className="inline-error" role="alert">
              {status.error}
            </p>
          )}
          {status.login.error && (
            <p className="inline-error" role="alert">
              {status.login.error}
            </p>
          )}
        </div>
      ) : (
        <p role="status">{loading ? 'Проверка фоновой работы и автозапуска…' : 'Состояние ОС не подтверждено. Повторите проверку.'}</p>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
