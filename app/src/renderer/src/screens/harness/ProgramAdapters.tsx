import { useEffect, useRef, useState } from 'react';
import type {
  AdapterMode,
  AdapterOperationRow,
  AdapterPreview,
  AdapterReply,
  Json,
  ProgramAdapterConnection,
  ProgramAdaptersApi,
  HarnessStage,
} from '@purpleflow/core';
import { Button, Field, Input } from '../../components/ui';
import { Select } from '../../components/Dropdown';
import { bridge, cleanErr } from '../../lib/api';
import { SchemaForm } from './SchemaForm';
import { adapterDiagnostic } from './program-adapter-diagnostics';
import { AdapterSecretForm } from './AdapterSecretForm';
import { OperationRecovery, operationReconciliationAvailability } from './OperationRecovery';
import { runOperationAction } from './operation-recovery-action';

const diagnostics: Record<string, string> = {
  ADAPTER_PROJECT_NOT_REGISTERED: 'Сначала подключите выбранную папку в разделе «Проекты». Затем обновите подключения.',
  ADAPTER_HOST_UNAVAILABLE: 'Перезапустите desktop-приложение: доверенный локальный исполнитель недоступен.',
  ADAPTER_CONFIG_SCHEMA: 'Настройки не соответствуют схеме. Исправьте указанное поле; адаптер не запущен.',
  ADAPTER_INPUT_SCHEMA: 'Вход операции не соответствует схеме. Исправьте поля перед повторным запуском.',
  ADAPTER_BAD_REQUEST: 'Неверный формат запроса. Обновите приложение и повторите ввод; журнал не изменён.',
  ADAPTER_STAGE_ACTION_UNAVAILABLE:
    'Эта операция принадлежит этапу. Возобновление должно пройти через права и инструкции прогона; отдельное продолжение из истории пока недоступно.',
  ADAPTER_SECRET_BINDING_UNAVAILABLE: 'Для операции нужен секрет. Настройте защищённую привязку и нужные методы; выполнение заблокировано.',
  ADAPTER_SECRET_ENCRYPTION_UNAVAILABLE: 'Защищённое хранилище ОС недоступно. Значение не сохранено; проверьте шифрование в профиле.',
  ADAPTER_SECRET_STALE: 'Поколение подключения изменилось. Обновите подключение и повторите настройку секрета.',
  ADAPTER_SECRET_CORRUPT: 'Зашифрованное значение недоступно или повреждено. Сохраните новое значение; прежнее не используется.',
  ADAPTER_SECRET_STORAGE: 'Хранилище зашифрованных значений недоступно. Проверьте профиль и повторите сохранение.',
  ADAPTER_SECRET_SCOPE: 'Секрет не соответствует проекту, аккаунту или методу. Обновите подключение и настройте его заново.',
  ADAPTER_SECRET_HOST_UNAVAILABLE: 'Защищённый канал ядра недоступен. Перезапустите приложение и повторите настройку.',
  ADAPTER_SECRET_RESOLVE: 'Не удалось получить разрешённое значение. Проверьте привязку секрета и методы.',
  ADAPTER_ACCESS: 'Подключение отозвано или версия изменилась. Выберите действующее подключение.',
  PACKAGE_CHANGED: 'Файлы пакета изменились. Повторите предпросмотр и заново подтвердите доверие.',
  RUNTIME: 'Исполнитель недоступен или изменился. Укажите проверенный абсолютный путь к node.exe или python.exe.',
  OWNER_UNAVAILABLE: 'Локальный исполнитель Windows недоступен. Перезапустите приложение.',
  SCHEMA: 'Ответ не соответствует объявленной схеме. Исправьте пакет и зарегистрируйте новую версию; результат не принят.',
  EXIT: 'Программа завершилась с ошибкой. Проверьте пакет и его зависимости.',
  TIMEOUT: 'Программа превысила лимит времени. Проверьте подключение; при неизвестном исходе сначала выполните сверку.',
  UNAVAILABLE: 'Подключение не готово. Выполните preflight и проверьте доступ, зависимости и поддерживаемую операцию.',
  POLICY_FORBIDDEN: 'Операция запрещена настройкой прав. Чтение не разрешает запись; зарегистрируйте подключение с нужными правами.',
  POLICY_MISSING: 'Для этой операции нет разрешения. Проверьте область подключения и права.',
  OUTCOME_UNKNOWN: 'Исход неизвестен. Сначала сверьте статус; повтор записи без подтверждения запрещён.',
  JOB_TARGET_CONFLICT:
    'Отклик на эту вакансию уже отправлен либо его исход ещё не установлен. При неизвестном исходе выполните сверку. Подтверждённая отправка и смена резюме не разрешают новый отклик.',
  JOB_TARGET_UNAVAILABLE:
    'Идентичность или прежний исход отклика нельзя достоверно проверить. Нужна проверка подключения и ручная сверка; новая отправка заблокирована.',
  LOCAL_STOP_UNVERIFIED: 'Остановка процесса не подтверждена. Сверьте внешний исход; не повторяйте запись вслепую.',
  STATUS_UNAVAILABLE: 'Пакет не поддерживает сверку. Проверьте результат у адресата вручную.',
  RETRY_UNSAFE: 'Безопасный повтор записи не подтверждён контрактом пакета. Сначала проверьте внешний результат.',
  SEQUENCE: 'Состояние уже изменилось. Обновите историю перед ответом.',
};
function diagnostic(code: string) {
  return adapterDiagnostic(code, diagnostics);
}
const stateTitles: Record<AdapterOperationRow['state'], string> = {
  queued: 'В очереди',
  ask: 'Нужно подтверждение записи',
  blocked: 'Заблокировано',
  denied: 'Отклонено владельцем',
  dispatching: 'Начата отправка',
  pending: 'Ожидается результат',
  unknown: 'Исход неизвестен',
  absent: 'Результат отсутствует',
  succeeded: 'Получен проверенный результат',
  rejected: 'Отклонено адресатом',
  failed: 'Ошибка',
};

/** Remounted for each project, so late replies cannot update another project's form or history. */
export function ProgramAdapters({
  projectPath,
  api,
  onCreateStage,
  initialConnectionId,
}: {
  projectPath: string;
  api: ProgramAdaptersApi;
  onCreateStage?: (stage: HarnessStage) => void;
  initialConnectionId?: string | null;
}) {
  const [connections, setConnections] = useState<ProgramAdapterConnection[]>([]);
  const [history, setHistory] = useState<AdapterOperationRow[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [operationId, setOperationId] = useState('');
  const [input, setInput] = useState<Json>({});
  const [directory, setDirectory] = useState('');
  const [runtimePath, setRuntimePath] = useState('');
  const [preview, setPreview] = useState<AdapterPreview>();
  const [trust, setTrust] = useState(false);
  const [config, setConfig] = useState<Json>({});
  const [destination, setDestination] = useState('');
  const [accountId, setAccountId] = useState('');
  const [modes, setModes] = useState<Record<string, AdapterMode>>({});
  const [preflight, setPreflight] = useState<{ binding: string; reply: AdapterReply }>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const alive = useRef(true);
  const pendingRef = useRef(new Set<string>());
  const [pending, setPending] = useState(new Set<string>());
  const readEpoch = useRef(0);
  const submission = useRef<{ binding: string; intent: string } | undefined>(undefined);
  const initialSelection = useRef<{ value: string | null; pending: boolean } | undefined>(undefined);
  useEffect(() => {
    alive.current = true;
    const epoch = ++readEpoch.current;
    void Promise.all([api.listProgramAdapters(projectPath), api.listProgramAdapterOperations(projectPath)])
      .then(([items, rows]) => {
        if (alive.current && epoch === readEpoch.current) {
          setConnections(items);
          setHistory(rows);
        }
      })
      .catch((error) => {
        if (alive.current) setError(diagnostic(cleanErr(error)));
      })
      .finally(() => {
        if (alive.current) setBusy(false);
      });
    return () => {
      alive.current = false;
    };
  }, [api, projectPath]);
  useEffect(() => {
    if (initialConnectionId === undefined) {
      initialSelection.current = undefined;
      return;
    }
    if (initialSelection.current?.value !== initialConnectionId) {
      initialSelection.current = { value: initialConnectionId, pending: true };
    }
    if (!initialSelection.current.pending || busy) return;
    const matched =
      initialConnectionId !== null && connections.some((connection) => connection.record.connectionId === initialConnectionId);
    setSelectedId(matched ? initialConnectionId : '');
    setOperationId('');
    setInput({});
    setPreflight(undefined);
    initialSelection.current.pending = false;
  }, [initialConnectionId, connections, busy]);
  const selected = connections.find((connection) => connection.record.connectionId === selectedId);
  const operation = selected?.manifest.operations.find((operation) => operation.id === operationId);
  async function perform<T>(work: () => Promise<T>, apply: (result: T) => void) {
    setBusy(true);
    setError('');
    try {
      const result = await work();
      if (alive.current) apply(result);
    } catch (error) {
      if (alive.current) setError(diagnostic(cleanErr(error)));
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function performLong<T>(key: string, work: () => Promise<T>, apply: (result: T) => void) {
    if (pendingRef.current.has(key)) return;
    pendingRef.current.add(key);
    setPending(new Set(pendingRef.current));
    setError('');
    try {
      const result = await work();
      if (alive.current) apply(result);
    } catch (error) {
      if (alive.current) setError(diagnostic(cleanErr(error)));
    } finally {
      pendingRef.current.delete(key);
      if (alive.current) setPending(new Set(pendingRef.current));
    }
  }
  const readAll = async () => {
    const epoch = ++readEpoch.current;
    const data = await Promise.all([api.listProgramAdapters(projectPath), api.listProgramAdapterOperations(projectPath)]);
    return { epoch, data };
  };
  const applyAll = ({ epoch, data: [items, rows] }: Awaited<ReturnType<typeof readAll>>) => {
    if (epoch !== readEpoch.current) return;
    setConnections(items);
    setHistory(rows);
  };
  function choose(id: string) {
    setSelectedId(id);
    setOperationId('');
    setInput({});
    setPreflight(undefined);
  }
  function invalidatePreview() {
    setPreview(undefined);
    setTrust(false);
  }
  const binding =
    selected && operation
      ? {
          connectionId: selected.record.connectionId,
          revision: selected.record.revision,
          operation: operation.id,
          input,
        }
      : null;
  const readinessKey = JSON.stringify({
    binding,
    epoch: selected?.record.epoch,
    trusted: selected?.record.trusted,
    revoked: selected?.record.revoked,
  });
  const checked = selected?.record.trusted && !selected.record.revoked && preflight?.binding === readinessKey ? preflight.reply : undefined;
  const act = (row: AdapterOperationRow, action: Parameters<ProgramAdaptersApi['actProgramAdapter']>[3]) =>
    void performLong(
      `${action}:${row.key}`,
      () =>
        runOperationAction(api, projectPath, row, action, async () => {
          const all = await readAll();
          if (alive.current) applyAll(all);
        }),
      () => {},
    );
  return (
    <section className="harness-workflow adapter-panel" aria-label="Программные адаптеры">
      <div className="harness-section-head">
        <div>
          <h2>Программные адаптеры</h2>
          <p className="harness-meta">Локальный пакет → настройки → проверка подключения → операция → история</p>
        </div>
        <Button busy={busy} onClick={() => void perform(readAll, applyAll)}>
          Обновить подключения и историю
        </Button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {pending.size > 0 && (
        <p className="harness-note" role="status">
          Операция выполняется. Можно обновлять историю и останавливать локальную работу по её ключу; остановка не подтверждает внешний
          исход.
        </p>
      )}
      <fieldset className="harness-fieldset" disabled={busy}>
        <details>
          <summary>Зарегистрировать сторонний пакет</summary>
          <p className="harness-note">
            Выберите локальный каталог с adapter.json вне Git. Предпросмотр читает файлы без запуска программы. Пакет выполняется с правами
            владельца Windows; его декларация не ограничивает системные вызовы и чтение других папок.
          </p>
          <div className="harness-fields">
            <Field label="Каталог пакета">
              <Input
                aria-label="Каталог пакета адаптера"
                value={directory}
                onChange={(event) => {
                  setDirectory(event.target.value);
                  invalidatePreview();
                }}
              />
              <Button
                onClick={() =>
                  void perform(
                    () => bridge.pickFolder('Каталог с adapter.json'),
                    (folder) => {
                      if (folder) {
                        setDirectory(folder);
                        invalidatePreview();
                      }
                    },
                  )
                }
              >
                Выбрать каталог
              </Button>
            </Field>
            <Field label="Исполнитель" hint="Абсолютный путь к node.exe или python.exe. Для native EXE оставьте пустым.">
              <Input
                aria-label="Исполнитель адаптера"
                value={runtimePath}
                onChange={(event) => {
                  setRuntimePath(event.target.value);
                  invalidatePreview();
                }}
              />
            </Field>
          </div>
          <Button
            disabled={!directory}
            onClick={() =>
              void perform(
                () => api.inspectProgramAdapter(projectPath, directory, runtimePath || null),
                (result) => {
                  setPreview(result);
                  setTrust(false);
                  setConfig({});
                  setModes(Object.fromEntries(result.manifest.operations.map((operation) => [operation.id, 'forbidden'])));
                },
              )
            }
          >
            Предпросмотр пакета без запуска
          </Button>
          {preview && (
            <div className="adapter-package-preview">
              <h3>
                {preview.manifest.title} · {preview.manifest.version}
              </h3>
              <dl className="harness-schedule-facts">
                <dt>Пакет и протокол</dt>
                <dd>
                  {preview.manifest.id} · JSON {preview.manifest.protocol}
                </dd>
                <dt>Исполнитель и точка входа</dt>
                <dd>
                  {preview.runtimePath || 'EXE пакета'} · {preview.manifest.entry}
                </dd>
                <dt>Фиксированные аргументы</dt>
                <dd>{JSON.stringify(preview.manifest.args)}</dd>
                <dt>Зависимости</dt>
                <dd>{preview.manifest.dependencies.join(', ') || 'Не заявлены'}</dd>
                <dt>Файлы</dt>
                <dd>{preview.fileHashes.map((file) => file.path).join(', ')}</dd>
                <dt>Digest</dt>
                <dd className="mono">{preview.digest}</dd>
              </dl>
              {!!preview.manifest.secretNames.length && (
                <p className="harness-note">
                  Заявлены секреты: {preview.manifest.secretNames.join(', ')}. Операции, которым они нужны, заблокированы до защищённой
                  привязки; не вводите секреты в публичные настройки.
                </p>
              )}
              <h3>Публичные настройки по схеме</h3>
              <p className="harness-meta">«Не задано» отличается от пустой строки, нуля и false. Секреты в эти поля не вводятся.</p>
              <SchemaForm schema={preview.manifest.config} value={config} onChange={setConfig} label="Настройки" />
              <div className="harness-fields">
                <Field label="Контур / адресат">
                  <Input aria-label="Адресат адаптера" value={destination} onChange={(event) => setDestination(event.target.value)} />
                </Field>
                <Field label="Аккаунт">
                  <Input aria-label="Аккаунт адаптера" value={accountId} onChange={(event) => setAccountId(event.target.value)} />
                </Field>
              </div>
              <h3>Права отдельных операций</h3>
              {preview.manifest.operations.map((operation) => (
                <Field
                  key={operation.id}
                  label={`${operation.title} · ${operation.access === 'read' ? 'чтение' : 'запись'} · ${operation.capability}`}
                >
                  <Select
                    ariaLabel={`Право ${operation.id}`}
                    value={modes[operation.id] ?? 'forbidden'}
                    onChange={(mode) => setModes({ ...modes, [operation.id]: mode })}
                    options={
                      operation.access === 'read'
                        ? [
                            { value: 'forbidden', label: 'Запрещено' },
                            { value: 'automatic', label: 'Разрешить чтение' },
                          ]
                        : [
                            { value: 'forbidden', label: 'Запрещено' },
                            { value: 'ask', label: 'Спрашивать перед отправкой' },
                            { value: 'automatic', label: 'Автоматически в указанной области' },
                          ]
                    }
                  />
                </Field>
              ))}
              <label className="adapter-presence">
                <input type="checkbox" checked={trust} onChange={(event) => setTrust(event.target.checked)} /> Я проверил файлы,
                исполнитель, аргументы, зависимости, адресата и операции. Доверяю этому digest локального кода с правами моего
                Windows-профиля.
              </label>
              <Button
                tone="primary"
                disabled={!trust || !destination.trim() || !accountId.trim()}
                onClick={() =>
                  void perform(
                    async () => {
                      const connection = await api.registerProgramAdapter(projectPath, {
                        directory,
                        runtimePath: runtimePath || null,
                        digest: preview.digest,
                        trust,
                        config,
                        destination,
                        accountId,
                        modes,
                      });
                      return { connection, all: await readAll() };
                    },
                    ({ connection, all }) => {
                      applyAll(all);
                      choose(connection.record.connectionId);
                      invalidatePreview();
                    },
                  )
                }
              >
                Зарегистрировать с выбранными правами
              </Button>
            </div>
          )}
        </details>
        <Field label="Подключение">
          <Select
            ariaLabel="Подключение адаптера"
            value={selectedId}
            placeholder="Выберите подключение"
            options={connections.map((connection) => ({
              value: connection.record.connectionId,
              label: `${connection.manifest.title} · ${connection.record.destination} · ${connection.record.accountId}${connection.record.revoked ? ' · отозвано' : ''}`,
            }))}
            onChange={choose}
          />
        </Field>
        {selected && (
          <div className="adapter-connection">
            <h3>
              {selected.manifest.title} · {selected.manifest.version}
            </h3>
            <AdapterSecretForm
              key={selected.record.connectionId}
              projectPath={projectPath}
              connectionId={selected.record.connectionId}
              epoch={selected.record.epoch}
              disabled={selected.record.revoked}
              api={bridge.adapterSecrets}
              describeError={diagnostic}
              onChanged={() => {
                setPreflight(undefined);
                void perform(readAll, applyAll);
              }}
            />
            <p className="harness-meta">
              Аккаунт: {selected.record.accountId} · адресат: {selected.record.destination} · ревизия: {selected.record.revision}
            </p>
            <details>
              <summary>Сохранённые настройки и права</summary>
              <pre>
                {JSON.stringify(
                  { config: selected.record.config, rights: selected.record.rights, digest: selected.record.digest },
                  null,
                  2,
                )}
              </pre>
            </details>
            <p className="harness-meta">
              Для смены настроек зарегистрируйте новую ревизию с отдельным доверием и правами. История прежнего подключения сохраняется.
            </p>
            <Button
              tone="danger"
              disabled={selected.record.revoked}
              onClick={() =>
                void perform(async () => {
                  await api.revokeProgramAdapter(projectPath, selected.record.connectionId, selected.record.epoch);
                  return readAll();
                }, applyAll)
              }
            >
              Отозвать подключение
            </Button>
            <Field label="Операция">
              <Select
                ariaLabel="Операция адаптера"
                value={operationId}
                placeholder="Выберите операцию"
                options={selected.manifest.operations.map((operation) => ({
                  value: operation.id,
                  label: `${operation.title} · ${operation.access === 'read' ? 'чтение' : 'запись'}`,
                }))}
                onChange={(id) => {
                  setOperationId(id);
                  setInput({});
                  setPreflight(undefined);
                }}
              />
            </Field>
            {operation && (
              <>
                <SchemaForm
                  schema={operation.input}
                  value={input}
                  label="Вход операции"
                  onChange={(value) => {
                    setInput(value);
                    setPreflight(undefined);
                  }}
                />
                <div className="harness-schedule-actions">
                  <Button
                    busy={pending.has('preflight')}
                    disabled={!binding || selected.record.revoked}
                    onClick={() =>
                      binding &&
                      void performLong(
                        'preflight',
                        () => api.preflightProgramAdapter(projectPath, binding),
                        (reply) => setPreflight({ binding: readinessKey, reply }),
                      )
                    }
                  >
                    Проверить подключение (preflight)
                  </Button>
                  <Button
                    tone="primary"
                    busy={pending.has('submit')}
                    disabled={!binding || selected.record.revoked}
                    onClick={() =>
                      binding &&
                      void performLong(
                        'submit',
                        async () => {
                          const identity = JSON.stringify(binding);
                          if (submission.current?.binding !== identity)
                            submission.current = { binding: identity, intent: crypto.randomUUID() };
                          await api.submitProgramAdapter(projectPath, { ...binding, intent: submission.current.intent });
                          return readAll();
                        },
                        (all) => {
                          applyAll(all);
                          submission.current = undefined;
                        },
                      )
                    }
                  >
                    Выполнить операцию
                  </Button>
                  {onCreateStage && (
                    <Button
                      disabled={!binding || selected.record.revoked || operation.access !== 'read'}
                      onClick={() => {
                        if (!binding) return;
                        onCreateStage({
                          id: crypto.randomUUID(),
                          title: operation.title,
                          role: 'checks',
                          kind: 'program',
                          command: '@harness/adapter-operation',
                          args: [],
                          isolation: 'trusted-host',
                          timeoutMs: operation.timeoutMs,
                          adapterCall: {
                            ...binding,
                            digest: selected.record.digest,
                            configHash: selected.record.configHash,
                            accountId: selected.record.accountId,
                            destination: selected.record.destination,
                            epoch: selected.record.epoch,
                          },
                        });
                      }}
                    >
                      Создать сценарий из операции
                    </Button>
                  )}
                </div>
                {operation.access === 'write' && onCreateStage && (
                  <p className="harness-note">
                    Вызов записи из этапа ещё недоступен. Его согласие и восстановление должны быть связаны с инструкциями прогона; право
                    чтения этого не разрешает.
                  </p>
                )}
                {checked && (
                  <p role="status" className="harness-note">
                    {checked.state === 'ready'
                      ? `Готово: ${checked.checked.join(', ')}. Проверка не даёт разрешения записи.`
                      : checked.state === 'unavailable'
                        ? `Не готово: ${checked.reason}. Проверьте доступ и зависимости.`
                        : `Статус проверки: ${checked.state}`}
                  </p>
                )}
              </>
            )}
          </div>
        )}
        <h3>История операций</h3>
        {!history.length && <p className="harness-meta">Операций пока нет. Preflight не выполняет действие.</p>}
        <div className="adapter-history">
          {history.map((row) => {
            const rowConnection = connections.find(
              (connection) => connection.record.connectionId === row.call.connectionId && connection.record.revision === row.call.revision,
            );
            const reconciliationUnavailable = operationReconciliationAvailability(row, rowConnection) !== 'available';
            return (
              <article key={row.key} className="adapter-history-row">
                <strong>
                  {row.call.operation} · {stateTitles[row.state]}
                </strong>
                <p className="harness-meta">
                  Ключ {row.key} · ревизия {row.call.revision} · источник {row.context.source}
                </p>
                {row.code && <p role="status">{diagnostic(row.code)}</p>}
                <OperationRecovery row={row} connection={rowConnection} />
                {row.output !== undefined && <pre aria-label={`Результат ${row.key}`}>{JSON.stringify(row.output, null, 2)}</pre>}
                <details>
                  <summary>Точный вход и область операции</summary>
                  <pre>
                    {JSON.stringify(
                      {
                        call: row.call,
                        connection: rowConnection?.record,
                        facts: row.facts,
                        context: row.context,
                        externalId: row.externalId,
                        url: row.url,
                        artifactIds: row.artifactIds,
                      },
                      null,
                      2,
                    )}
                  </pre>
                </details>
                <div className="harness-schedule-actions">
                  {row.context.source !== 'stage' && row.state === 'ask' && (
                    <>
                      <Button
                        tone="approve"
                        disabled={
                          !connections.some(
                            (connection) =>
                              connection.record.connectionId === row.call.connectionId &&
                              connection.record.revision === row.call.revision &&
                              connection.record.trusted &&
                              !connection.record.revoked,
                          )
                        }
                        onClick={() => act(row, 'approve')}
                      >
                        Разрешить эту отправку
                      </Button>
                      <Button tone="danger" onClick={() => act(row, 'deny')}>
                        Отклонить
                      </Button>
                    </>
                  )}
                  {row.context.source !== 'stage' && ['unknown', 'pending', 'absent'].includes(row.state) && (
                    <Button
                      disabled={reconciliationUnavailable}
                      onClick={() => {
                        if (operationReconciliationAvailability(row, rowConnection) === 'available') void act(row, 'reconcile');
                      }}
                    >
                      Сверить статус
                    </Button>
                  )}
                  {row.context.source !== 'stage' && ['failed', 'absent'].includes(row.state) && (
                    <Button onClick={() => act(row, 'retry')}>Проверить безопасный повтор</Button>
                  )}
                  {row.context.source === 'stage' && ['ask', 'unknown', 'pending', 'absent', 'failed'].includes(row.state) && (
                    <p className="harness-meta">
                      Операция принадлежит этапу. Отдельные повтор и сверка из этой истории пока недоступны; при неизвестном исходе новый
                      цикл заблокирован.
                    </p>
                  )}
                  {['queued', 'dispatching', 'pending', 'unknown'].includes(row.state) && (
                    <Button onClick={() => act(row, 'stop')}>Остановить локальную работу</Button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </fieldset>
    </section>
  );
}
