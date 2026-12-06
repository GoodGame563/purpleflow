import { useState } from 'react';
import type {
  JobSourceInput,
  JobSourceOperation,
  JobSourceOperationView,
  JobSourceRef,
  JobSourceWorkspaceCommand,
  JobSourceWorkspaceView,
} from '../../../../../../core/src/model/job-search-source-workspace.js';
import type { JobVersionRef } from '../../../../../../core/src/model/job-search.js';
import { JOB_SOURCE_OPERATIONS } from '../../../../../../core/src/model/job-search-source-workspace.js';
import { Button, Field, Input, TextArea } from '../../components/ui';
import { JobDraftConflicts, useJobDraft } from './useJobDraft';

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
const sameIdentity = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

export function SourceOnboarding({
  workspace,
  proposals,
  canPropose,
  onCommand,
  onPropose,
  onOpenConnections,
  onOpenRead,
}: {
  workspace: JobSourceWorkspaceView;
  proposals: readonly { key: string; label: string; address: string; operations: readonly JobSourceOperation[] }[];
  canPropose: boolean;
  onCommand(command: JobSourceWorkspaceCommand): Promise<JobVersionRef | null>;
  onPropose(source: JobSourceRef): Promise<void>;
  onOpenConnections?: (connectionId: string | null) => void;
  onOpenRead?: (source: JobSourceRef, optionId: string) => void;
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
      existingConnectionId: selected?.source.existingConnectionId ?? null,
    };
    const result = await command({ kind: 'saveSource', input });
    if (!result) return;
    state.markSaved({ ...input, id: result.id });
    setSelectedRef({ id: result.id, version: result.version });
    setNotice('Настройки площадки сохранены. Сохранение не проверяет адрес и не обращается к сети.');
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
          {draft.existingConnectionId && (
            <p className="job-muted">
              Для площадки сохранена привязка подключения Harness. Выберите конкретное подключение в параметрах нужной операции.
            </p>
          )}
          <Button type="submit" tone="primary" disabled={busy || staleSource || !draft.address.trim() || !draft.desiredOperations.length}>
            Сохранить настройки площадки
          </Button>
          <p className="job-muted">
            При редактировании сохраняется привязка подключения. Для новой площадки она остаётся пустой до выбора подключения.
          </p>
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
                      .then(() => setNotice('Предложение запрошено. Оно не является готовым или проверенным пакетом.'))
                      .catch((error) =>
                        setNotice(`Не удалось запросить предложение: ${error instanceof Error ? error.message : String(error)}`),
                      )
                      .finally(() => setBusy(false));
                  }}
                >
                  Запросить текстовое предложение
                </Button>
              )}
              <PackageAction item={selected} busy={busy || staleSource} command={runSourceCommand} />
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
            disabled={
              !onOpenRead ||
              busy ||
              item.state !== 'qualified' ||
              item.receipt?.identity.access !== 'read' ||
              !selectedOption ||
              !sameIdentity(item.receipt.identity, selectedOption.identity)
            }
            onClick={() => selectedOption && onOpenRead?.({ id: source.id, version: source.version }, selectedOption.optionId)}
          >
            Открыть разрешённое чтение
          </Button>
        )}
      </div>
      {(['search', 'read-recruiter-messages', 'read-mail'] as JobSourceOperation[]).includes(item.operation) && !onOpenRead && (
        <p className="job-alert">Открытие разрешённого чтения недоступно: экран импорта вакансий или сообщений не подключён.</p>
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
}: {
  item: JobSourceWorkspaceView['sources'][number];
  busy: boolean;
  command(value: JobSourceWorkspaceCommand): Promise<void>;
}) {
  const task = item.taskRef;
  const [reason, setReason] = useState('Новая площадка');
  const taskLabel = task
    ? `${task.kind === 'chat' ? 'Чат' : 'Задача Harness'} ${task.id} · ${task.state === 'running' ? 'выполняется' : task.state === 'ready' ? 'результат готов, нужна проверка' : task.state === 'unknown' ? 'исход неизвестен' : 'завершилась с ошибкой'}${task.resultSha ? ` · ${task.resultSha}` : ''}`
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
      <Button
        type="button"
        disabled={
          busy ||
          !item.source.desiredOperations.length ||
          !reason.trim() ||
          Boolean(task && ['running', 'unknown', 'ready'].includes(task.state))
        }
        onClick={() => void command({ kind: 'prepareSourcePackage', source: sourceRef(item.source), reason: reason.trim() })}
      >
        {task && ['running', 'unknown', 'ready'].includes(task.state)
          ? 'Ожидать обновления существующей подготовки'
          : 'Подготовить пакет через Harness'}
      </Button>
    </div>
  );
}
