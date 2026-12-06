import { useState } from 'react';
import type {
  JobSourceInput,
  JobSourceOperation,
  JobSourceOperationView,
  JobSourceRef,
  JobSourceTaskRef,
  JobSourceWorkspaceCommand,
  JobSourceWorkspaceData,
  JobSourceWorkspaceView,
} from '../../../../../../core/src/model/job-search-source-workspace.js';
import type { JobVersionRef } from '../../../../../../core/src/model/job-search.js';
import { JOB_SOURCE_OPERATIONS } from '../../../../../../core/src/model/job-search-source-workspace.js';
import { Button, Field, Input, TextArea } from '../../components/ui';
import { JobDraftConflicts, useJobDraft } from './useJobDraft';

export type JobSourceTaskTarget = Pick<JobSourceTaskRef, 'kind' | 'id'>;

const operationLabels: Record<JobSourceOperation, string> = {
  search: 'Поиск вакансий',
  'read-recruiter-messages': 'Сообщения рекрутера',
  'read-mail': 'Почта',
  apply: 'Отклик',
  'update-resume': 'Обновление резюме',
};
const stateLabels: Record<JobSourceOperationView['state'], string> = {
  desired: 'Запрошено',
  missingadapter: 'Нет подходящего адаптера',
  prepared: 'Пакет подготовлен · требуется проверка',
  needs_owner: 'Нужно действие владельца',
  qualified: 'Проверено для этой операции',
  unavailable: 'Проверка недоступна',
};
const blankSource = (): JobSourceInput => ({ address: '', desiredOperations: ['search'], existingConnectionId: null });
const sourceRef = (source: { id: string; version: number }): JobSourceRef => ({ id: source.id, version: source.version });
const sourceInput = (source: JobSourceWorkspaceView['sources'][number]['source']): JobSourceInput => ({
  id: source.id,
  address: source.address,
  desiredOperations: [...source.desiredOperations],
  existingConnectionId: source.existingConnectionId,
});
const latestVersion = (sources: JobSourceWorkspaceView['sources']) => {
  const byId = new Map<string, JobSourceWorkspaceView['sources'][number]>();
  for (const item of sources)
    if (!byId.has(item.source.id) || byId.get(item.source.id)!.source.version < item.source.version) byId.set(item.source.id, item);
  return [...byId.values()];
};
const canonical = (operations: readonly JobSourceOperation[]) =>
  JOB_SOURCE_OPERATIONS.filter((operation) => operations.includes(operation));
const sameOperations = (left: readonly JobSourceOperation[], right: readonly JobSourceOperation[]) =>
  JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
function identityJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(identityJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${identityJson(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
const sameIdentity = (left: unknown, right: unknown) => identityJson(left) === identityJson(right);

export function SourceOnboarding({
  workspace,
  proposals,
  canPropose,
  onCommand,
  onPropose,
  onOpenConnections,
  onOpenRead,
  onOpenTask,
}: {
  workspace: JobSourceWorkspaceView;
  proposals: readonly { key: string; label: string; address: string; operations: readonly JobSourceOperation[] }[];
  canPropose: boolean;
  onCommand(command: JobSourceWorkspaceCommand): Promise<JobVersionRef | null>;
  onPropose(source: JobSourceRef): Promise<void>;
  onOpenConnections?: (connectionId: string | null) => void;
  onOpenRead?: (source: JobSourceRef, optionId: string) => void;
  onOpenTask?: (task: JobSourceTaskTarget) => void;
}) {
  const state = useJobDraft<JobSourceInput>(blankSource);
  const { draft, setDraft, chooseDraft } = state;
  const [selectedRef, setSelectedRef] = useState<JobSourceRef | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const sources = latestVersion(workspace.sources);
  const selected = selectedRef
    ? workspace.sources.find((item) => item.source.id === selectedRef.id && item.source.version === selectedRef.version)
    : undefined;
  const selectedLatest = selectedRef ? sources.find((item) => item.source.id === selectedRef.id) : undefined;
  const staleSource = Boolean(selectedRef && (!selected || selectedLatest?.source.version !== selectedRef.version));
  const connections = new Map(
    selected?.operations
      .flatMap((item) => item.options)
      .flatMap((option) =>
        option.identity
          ? [[option.identity.connectionId, `${option.identity.destination} · ${option.identity.account.accountId}`] as const]
          : [],
      ) ?? [],
  );
  const matchingProposals = selected
    ? proposals.filter(
        (proposal) =>
          proposal.address === selected.source.address && sameOperations(proposal.operations, selected.source.desiredOperations),
      )
    : [];
  const patch = (change: Partial<JobSourceInput>) => setDraft((current) => ({ ...current, ...change }));

  const command = async (value: JobSourceWorkspaceCommand): Promise<JobVersionRef | null> => {
    setBusy(true);
    setNotice('');
    try {
      const result = await onCommand(value);
      if (!result) {
        setNotice('Команда не подтвердила изменение. Черновик сохранён; проверьте обновлённое состояние перед повтором.');
        return null;
      }
      return result;
    } catch (error) {
      setNotice(`Команда не выполнена: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    const currentView = selectedRef ? sources.find((item) => item.source.id === selectedRef.id) : undefined;
    if (selectedRef && (!currentView || staleSource)) {
      setNotice('Версия источника устарела. Выберите актуальную запись перед сохранением.');
      return;
    }
    const basis = selected ? sourceInput(selected.source) : state.basis;
    const prepared = state.prepare(basis);
    if (!prepared) return;
    const input: JobSourceInput = {
      ...prepared,
      desiredOperations: canonical(prepared.desiredOperations),
      existingConnectionId: prepared.existingConnectionId,
    };
    const result = await command({ kind: 'saveSource', input });
    if (!result) return;
    state.markSaved({ ...input, id: result.id });
    setSelectedRef({ id: result.id, version: result.version });
    setNotice('Настройки площадки сохранены. Доступность площадки проверяется отдельно.');
  };

  const runSourceCommand = async (value: JobSourceWorkspaceCommand) => {
    if (!selected || staleSource || busy) return;
    await command(value);
  };

  return (
    <div className="job-columns">
      <aside className="job-panel job-list">
        <h2>Площадки поиска</h2>
        <Button
          type="button"
          onClick={() => {
            if (chooseDraft(blankSource())) {
              setSelectedRef(null);
              setNotice('');
            }
          }}
        >
          Новая площадка
        </Button>
        {sources.map((item) => (
          <button
            type="button"
            key={`${item.source.id}@${item.source.version}`}
            aria-pressed={selectedRef?.id === item.source.id && selectedRef.version === item.source.version}
            onClick={() => {
              if (!chooseDraft(sourceInput(item.source))) return;
              setSelectedRef(sourceRef(item.source));
              setNotice('');
            }}
          >
            <strong>{item.source.address}</strong>
            <small>
              Версия {item.source.version} · {item.source.desiredOperations.map((operation) => operationLabels[operation]).join(', ')}
            </small>
          </button>
        ))}
        {!sources.length && (
          <p className="job-muted">
            Добавьте адрес и выберите нужные действия. Адрес сам по себе не подключает аккаунт и не подтверждает площадку.
          </p>
        )}
      </aside>
      <div>
        <form
          className="job-panel"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) void save();
          }}
        >
          <h2>{draft.id ? 'Настройки площадки' : 'Добавить площадку поиска'}</h2>
          <JobDraftConflicts state={state} />
          {staleSource && (
            <p role="alert" className="job-alert">
              Эта версия изменилась в другом месте. Черновик сохранён; выберите актуальную версию или создайте новую запись.
            </p>
          )}
          <Field label="Адрес площадки" hint="Укажите HTTPS-адрес. Ввод адреса не выполняет запрос и не проверяет доступность.">
            <Input
              type="url"
              required
              value={draft.address}
              onChange={(event) => patch({ address: event.target.value })}
              placeholder="https://…"
            />
          </Field>
          <fieldset className="job-fieldset">
            <legend>Для чего использовать площадку</legend>
            {JOB_SOURCE_OPERATIONS.map((operation) => (
              <label className="job-check" key={operation}>
                <input
                  type="checkbox"
                  checked={draft.desiredOperations.includes(operation)}
                  onChange={(event) =>
                    patch({
                      desiredOperations: event.target.checked
                        ? canonical([...draft.desiredOperations, operation])
                        : draft.desiredOperations.filter((item) => item !== operation),
                    })
                  }
                />
                {operationLabels[operation]}
              </label>
            ))}
          </fieldset>
          <Field
            label="Предпочтительное подключение"
            hint="Необязательно. После сохранения адреса доступны подходящие зарегистрированные варианты."
          >
            <select
              value={draft.existingConnectionId ?? ''}
              onChange={(event) => patch({ existingConnectionId: event.target.value || null })}
            >
              <option value="">Выбирать отдельно для каждой операции</option>
              {draft.existingConnectionId && !connections.has(draft.existingConnectionId) && (
                <option value={draft.existingConnectionId} disabled>
                  Сохранённое подключение временно недоступно
                </option>
              )}
              {[...connections].map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
          <Button type="submit" tone="primary" disabled={busy || staleSource || !draft.address.trim() || !draft.desiredOperations.length}>
            Сохранить настройки площадки
          </Button>
          <p className="job-muted">Изменение подключения создаёт новую версию настроек. Свидетельства прежней версии остаются в истории.</p>
        </form>

        {notice && (
          <p role="status" className="job-alert">
            {notice}
          </p>
        )}
        {selected && (
          <section className="job-panel">
            <h2>Проверка возможностей · версия {selected.source.version}</h2>
            {selected.operations
              .filter((item) => selected.source.desiredOperations.includes(item.operation))
              .map((item) => (
                <OperationCard
                  key={item.operation}
                  item={item}
                  source={selected.source}
                  busy={busy || staleSource}
                  command={runSourceCommand}
                  onOpenConnections={onOpenConnections}
                  onOpenRead={onOpenRead}
                />
              ))}
            {matchingProposals.length > 0 && (
              <div>
                <h3>Сохранённые предложения</h3>
                {matchingProposals.map((proposal) => (
                  <article className="job-resume-section" key={proposal.key}>
                    <h4>{proposal.label}</h4>
                    <p>Адрес и выбранные действия совпадают с этой версией площадки.</p>
                    <Button
                      type="button"
                      disabled={busy || staleSource}
                      onClick={() =>
                        void runSourceCommand({ kind: 'linkSourceProposal', source: sourceRef(selected.source), analysisKey: proposal.key })
                      }
                    >
                      Связать предложение
                    </Button>
                  </article>
                ))}
              </div>
            )}
            <div className="job-actions">
              {canPropose && (
                <Button
                  type="button"
                  disabled={busy || staleSource}
                  onClick={() => {
                    setBusy(true);
                    setNotice('');
                    void onPropose(sourceRef(selected.source))
                      .then(() =>
                        setNotice(
                          'Проверьте результат запроса и сохранённые предложения. Текст не является готовым или проверенным пакетом.',
                        ),
                      )
                      .catch((error) =>
                        setNotice(`Не удалось запросить предложение: ${error instanceof Error ? error.message : String(error)}`),
                      )
                      .finally(() => setBusy(false));
                  }}
                >
                  Запросить текстовое предложение
                </Button>
              )}
              <PackageAction
                key={`${selected.source.id}@${selected.source.version}`}
                item={selected}
                busy={busy || staleSource}
                command={runSourceCommand}
                onOpenTask={onOpenTask}
              />
              <Button
                type="button"
                disabled={!onOpenConnections || busy}
                onClick={() => onOpenConnections?.(selected.source.existingConnectionId)}
              >
                Открыть права и секреты подключения
              </Button>
            </div>
            {!onOpenConnections && <p className="job-alert">Управление правами и секретами недоступно: экран подключений не передан.</p>}
            <p className="job-muted">
              Предложение, URL или предварительная проверка не подтверждают операцию. Квалификация относится к конкретной операции, версии
              подключения и контуру.
            </p>
          </section>
        )}
        {!selected && draft.id && (
          <p className="job-alert">
            Сохранённая версия не загружена. Повторно выберите площадку; её старые параметры не будут отправлены как новая версия.
          </p>
        )}
      </div>
    </div>
  );
}

function OperationCard({
  item,
  source,
  busy,
  command,
  onOpenConnections,
  onOpenRead,
}: {
  item: JobSourceOperationView;
  source: { id: string; version: number };
  busy: boolean;
  command(value: JobSourceWorkspaceCommand): Promise<void>;
  onOpenConnections?: (connectionId: string | null) => void;
  onOpenRead?: (source: JobSourceRef, optionId: string) => void;
}) {
  const selectedOption = item.options.find((option) => option.optionId === item.selectedOptionId && option.operation === item.operation);
  const ownerStep = item.state === 'needs_owner' || Boolean(item.manualStep || selectedOption?.manualStep);
  const availableRead = selectedOption?.state === 'available' && selectedOption.identity?.access === 'read' && !ownerStep;
  const qualifiedRead =
    item.state === 'qualified' &&
    item.receipt?.identity.access === 'read' &&
    selectedOption &&
    sameIdentity(item.receipt.identity, selectedOption.identity);
  return (
    <article className="job-resume-section">
      <h3>{operationLabels[item.operation]}</h3>
      <p>
        <strong>{stateLabels[item.state]}</strong>
      </p>
      <p>{item.reason}</p>
      {item.manualStep && <p className="job-alert">{item.manualStep.message}</p>}
      {item.evidenceRefs.length > 0 && <p className="job-muted">Свидетельства: {item.evidenceRefs.join(', ')}</p>}
      <Field label="Подключение для этой операции">
        <select
          value={selectedOption?.optionId ?? ''}
          onChange={(event) => {
            const option = item.options.find(
              (candidate) => candidate.optionId === event.target.value && candidate.operation === item.operation,
            );
            if (option)
              void command({
                kind: 'selectSourceConnection',
                source: { id: source.id, version: source.version },
                optionId: option.optionId,
              });
          }}
          disabled={busy}
        >
          <option value="">Выберите проверенное подключение</option>
          {item.options
            .filter((option) => option.operation === item.operation && option.identity?.operation === item.operation)
            .map((option) => (
              <option key={option.optionId} value={option.optionId} disabled={option.state === 'unavailable'}>
                {option.identity?.destination ?? option.optionId} ·{' '}
                {option.state === 'available'
                  ? 'доступно'
                  : option.state === 'needs_owner'
                    ? 'нужно действие владельца'
                    : option.state === 'prepared'
                      ? 'подготовлено'
                      : 'недоступно'}
              </option>
            ))}
        </select>
      </Field>
      {selectedOption && (
        <p className="job-muted">
          {selectedOption.reason}
          {selectedOption.manualStep ? ` · ${selectedOption.manualStep.message}` : ''}
        </p>
      )}
      <div className="job-actions">
        <Button
          type="button"
          disabled={busy || !selectedOption || selectedOption.state !== 'available'}
          onClick={() =>
            selectedOption &&
            void command({
              kind: 'qualifySource',
              source: { id: source.id, version: source.version },
              optionId: selectedOption.optionId,
              operation: item.operation,
            })
          }
        >
          Проверить эту операцию
        </Button>
        <Button
          type="button"
          disabled={!onOpenConnections || busy}
          onClick={() => onOpenConnections?.(selectedOption?.identity?.connectionId ?? null)}
        >
          Настроить права или вход
        </Button>
        {(['search', 'read-recruiter-messages', 'read-mail'] as JobSourceOperation[]).includes(item.operation) && (
          <Button
            type="button"
            disabled={!onOpenRead || busy || !availableRead}
            onClick={() =>
              !busy && availableRead && selectedOption && onOpenRead?.({ id: source.id, version: source.version }, selectedOption.optionId)
            }
          >
            {qualifiedRead ? 'Открыть разрешённое чтение' : 'Открыть проверочное чтение'}
          </Button>
        )}
      </div>
      {availableRead && !qualifiedRead && (
        <p className="job-muted">
          Откроется подготовка импорта. Запуск вы подтвердите отдельно. Подтверждение операции появится после успешной проверки результата.
        </p>
      )}
      {(['search', 'read-recruiter-messages', 'read-mail'] as JobSourceOperation[]).includes(item.operation) && !onOpenRead && (
        <p className="job-alert">Открытие чтения недоступно: экран импорта вакансий или сообщений не подключён.</p>
      )}
      {item.receipt && (
        <p className="job-muted">
          Подтверждённый контур: {item.receipt.contour === 'control' ? 'контрольный' : 'живой'} · {item.receipt.checkedAt}
        </p>
      )}
    </article>
  );
}

function PackageAction({
  item,
  busy,
  command,
  onOpenTask,
}: {
  item: JobSourceWorkspaceView['sources'][number];
  busy: boolean;
  command(value: JobSourceWorkspaceCommand): Promise<void>;
  onOpenTask?: (task: JobSourceTaskTarget) => void;
}) {
  const task = item.taskRef;
  const preparation = item.taskPreparation;
  const [reason, setReason] = useState('Новая площадка');
  const taskLabel = task
    ? `${task.kind === 'chat' ? 'Чат' : 'Задача подготовки'} ${task.id} · ${task.state === 'running' ? 'выполняется' : task.state === 'ready' ? 'результат готов, нужна проверка' : task.state === 'unknown' ? 'исход неизвестен' : 'завершилась с ошибкой'}${task.resultSha ? ` · ${task.resultSha}` : ''}`
    : null;
  return (
    <div>
      <Field label="Причина подготовки пакета" hint="До 500 символов. В запрос попадут только адрес, выбранные операции и эта причина.">
        <TextArea rows={2} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
      </Field>
      {taskLabel && (
        <p className={task?.state === 'unknown' ? 'job-alert' : 'job-muted'}>
          {taskLabel}. Используется та же подготовка; готовый текст или пакет сами по себе не дают квалификацию.
        </p>
      )}
      {task && (
        <>
          <Button type="button" disabled={busy || !onOpenTask} onClick={() => !busy && onOpenTask?.({ kind: task.kind, id: task.id })}>
            Открыть задачу подготовки
          </Button>
          <p className="job-muted">
            Откроется сохранённая ссылка. Наличие задачи и доступ проверяются при открытии; новая подготовка не запускается.
          </p>
          {!onOpenTask && <p className="job-alert">Открытие задачи подготовки пока не подключено.</p>}
        </>
      )}
      {preparation && (
        <p className={preparation.state === 'unknown' ? 'job-alert' : 'job-muted'}>
          Запрос {preparation.requestKey} ·{' '}
          {preparation.state === 'unknown'
            ? 'исход неизвестен'
            : preparation.state === 'requested'
              ? 'подготовка запрошена'
              : 'задача связана'}{' '}
          · {preparation.reason}
        </p>
      )}
      <Button
        type="button"
        disabled={busy || !item.source.desiredOperations.length || (!preparation && !reason.trim())}
        onClick={() =>
          void command({
            kind: 'prepareSourcePackage',
            source: sourceRef(item.source),
            reason: reason.trim() || 'Сверка существующей подготовки',
          })
        }
      >
        {preparation ? 'Сверить существующую подготовку' : 'Подготовить пакет через Harness'}
      </Button>
    </div>
  );
}

/** Historical snapshots remain inspectable without becoming current permissions. */
export function SourceHistory({ data }: { data: JobSourceWorkspaceData }) {
  return (
    <details className="job-panel">
      <summary>История версий и подтверждений площадок</summary>
      <p className="job-muted">Это прежние настройки и свидетельства. Действующие возможности показаны в карточке текущей версии.</p>
      <h3>Версии настроек</h3>
      {!data.sources.length && <p>Площадок пока нет.</p>}
      <ol className="job-history">
        {data.sources.slice(-100).map((source) => (
          <li key={`${source.id}@${source.version}`}>
            <span>
              {source.address} · версия {source.version}
            </span>
            <small>{source.desiredOperations.map((operation) => operationLabels[operation]).join(', ')}</small>
          </li>
        ))}
      </ol>
      <h3>Выбор, свидетельства и подготовка</h3>
      {!data.links.length && <p>Действий с подключениями пока нет.</p>}
      <ol className="job-history">
        {data.links.slice(-100).map((link, index) => (
          <li key={`${link.kind}-${link.source.id}-${link.source.version}-${index}`}>
            <span>
              Источник {link.source.id} · версия {link.source.version}
            </span>
            {link.kind === 'selection' && (
              <small>
                Выбор: {operationLabels[link.operation]} · {link.identity.destination} · {link.identity.account.accountId}
              </small>
            )}
            {link.kind === 'qualification' && (
              <small>
                Историческое подтверждение: {operationLabels[link.operation]} ·{' '}
                {link.receipt.contour === 'control' ? 'контрольный контур' : 'живой контур'} · {link.receipt.checkedAt} ·{' '}
                {link.receipt.evidenceRefs.join(', ')}
              </small>
            )}
            {link.kind === 'proposal' && <small>Сохранённое предложение: {link.proposalKey}. Оно не является установленным пакетом.</small>}
            {link.kind === 'task' && (
              <small>
                Подготовка {link.requestKey} ·{' '}
                {link.state === 'requested' ? 'запрошена' : link.state === 'unknown' ? 'исход неизвестен' : 'задача связана'} ·{' '}
                {link.task ? `${link.task.kind === 'chat' ? 'чат' : 'задача'} ${link.task.id}` : 'ссылка на задачу ещё не получена'}
                {link.task?.resultSha ? ` · ${link.task.resultSha}` : ''}
              </small>
            )}
          </li>
        ))}
      </ol>
      {(data.sources.length > 100 || data.links.length > 100) && (
        <p className="job-muted">Здесь показаны последние 100 записей каждого списка. Полная история сохранена в данных проекта.</p>
      )}
    </details>
  );
}
