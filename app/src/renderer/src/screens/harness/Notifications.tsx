import { useEffect, useRef, useState } from 'react';
import type {
  HarnessNotificationConfig,
  HarnessNotificationsApi,
  HarnessNotificationView,
  ParticipationRequestRef,
} from '@purpleflow/core';
import { Button, Field } from '../../components/ui';
import { cleanErr } from '../../lib/api';

const CHANNEL = { center: 'Центр Harness', windows: 'Уведомления Windows', telegram: 'Telegram' };
const DELIVERY = {
  queued: 'Ожидает обработки',
  disabled: 'Канал выключен',
  unconfigured: 'Канал недоступен или не настроен',
  sending: 'Доставка выполняется',
  delivered: 'Канал подтвердил приём',
  failed: 'Доставка отклонена',
  unknown: 'Исход доставки неизвестен; автоматический повтор запрещён',
};

export function Notifications({
  project,
  api,
  connections,
  openRequest,
  focusRequest,
}: {
  project: string;
  api: HarnessNotificationsApi;
  connections: { id: string; name: string }[];
  openRequest(ref: ParticipationRequestRef): Promise<void>;
  focusRequest?: ParticipationRequestRef;
}) {
  const [view, setView] = useState<HarnessNotificationView | null>(null);
  const [draft, setDraft] = useState<HarnessNotificationConfig | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const reads = useRef(0);
  const pending = useRef<number | null>(null);
  const edited = useRef(false);
  const mutationError = useRef(false);
  const completedFocus = useRef<ParticipationRequestRef | null>(null);
  const currentProject = useRef(project);
  currentProject.current = project;
  useEffect(() => {
    const ticket = ++generation.current;
    let active = true;
    edited.current = false;
    mutationError.current = false;
    pending.current = null;
    setView(null);
    setDraft(null);
    setError('');
    setBusy(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refreshing = false;
    const refresh = async () => {
      if (!active || refreshing || ticket !== generation.current || currentProject.current !== project) return;
      refreshing = true;
      const read = ++reads.current;
      try {
        const next = await api.getHarnessNotifications(project);
        if (!active || ticket !== generation.current || currentProject.current !== project || read !== reads.current) return;
        setView(next);
        if (!mutationError.current) setError('');
        if (!edited.current) setDraft(next.config);
      } catch (cause) {
        if (active && ticket === generation.current && currentProject.current === project && read === reads.current) {
          setView(null);
          if (!mutationError.current) setError(cleanErr(cause));
        }
      } finally {
        refreshing = false;
        if (active && ticket === generation.current && currentProject.current === project) timer = setTimeout(() => void refresh(), 2500);
      }
    };
    void refresh();
    return () => {
      active = false;
      generation.current = ticket + 1;
      clearTimeout(timer);
    };
  }, [project, api]);
  const change = (patch: Partial<HarnessNotificationConfig>) => {
    edited.current = true;
    setDraft((value) => (value ? { ...value, ...patch } : value));
  };
  const act = async (action: () => Promise<unknown>, apply?: () => void) => {
    if (pending.current === generation.current) return;
    const ticket = generation.current,
      selected = project;
    setBusy(true);
    pending.current = ticket;
    ++reads.current;
    mutationError.current = false;
    setError('');
    try {
      await action();
      if (ticket !== generation.current || currentProject.current !== selected) return;
      apply?.();
      const read = ++reads.current;
      try {
        const next = await api.getHarnessNotifications(selected);
        if (ticket !== generation.current || currentProject.current !== selected || read !== reads.current) return;
        setView(next);
        if (!mutationError.current) setError('');
        if (!edited.current) setDraft(next.config);
      } catch (cause) {
        if (ticket === generation.current && currentProject.current === selected && read === reads.current) {
          setView(null);
          if (!mutationError.current) setError(cleanErr(cause));
        }
      }
    } catch (cause) {
      if (ticket === generation.current && currentProject.current === selected) {
        ++reads.current;
        mutationError.current = true;
        setView(null);
        setError(cleanErr(cause));
      }
    } finally {
      if (ticket === generation.current && currentProject.current === selected) {
        pending.current = null;
        setBusy(false);
      }
    }
  };
  const save = () => {
    if (!draft || !view) return;
    if (view && draft.revision !== view.config.revision) {
      setError('Настройки изменились. Сначала выберите, как согласовать черновик с текущей версией.');
      return;
    }
    const { revision, ...config } = draft;
    void act(
      () => api.configureHarnessNotifications(project, revision, config),
      () => {
        edited.current = false;
      },
    );
  };
  return (
    <section className="adapter-panel" aria-label="Уведомления и центр запросов">
      <h3>Уведомления и участие владельца</h3>
      <p className="harness-note">
        Запрос сохраняется независимо от каналов. Доставка и открытие запроса не означают ответ или разрешение действия.
      </p>
      {view?.projectionError && (
        <p className="harness-error" role="alert">
          Некоторые сохранённые прогоны не удалось проверить. Уведомления для них приостановлены; данные не изменены. Проверка повторится
          автоматически.
        </p>
      )}
      {error && (
        <p className="harness-error" role="alert">
          {error}
        </p>
      )}
      {draft && (
        <section aria-label="Настройка каналов">
          {view && draft.revision !== view.config.revision && (
            <div role="alert" className="harness-notice">
              <p>
                Настройки изменились: на сервере версия {view.config.revision}, черновик основан на {draft.revision}. Ваши значения
                сохранены в форме; отправка устаревшей версии заблокирована.
              </p>
              <Button
                disabled={busy}
                onClick={() => {
                  edited.current = true;
                  setDraft({ ...draft, revision: view.config.revision });
                  mutationError.current = false;
                  setError('');
                }}
              >
                Использовать мои значения с версией {view.config.revision}
              </Button>
              <Button
                disabled={busy}
                onClick={() => {
                  edited.current = false;
                  setDraft(view.config);
                  mutationError.current = false;
                  setError('');
                }}
              >
                Загрузить настройки сервера и заменить черновик
              </Button>
            </div>
          )}
          <label className="field">
            <span>
              <input
                type="checkbox"
                checked={draft.center}
                disabled={busy}
                onChange={(event) => change({ center: event.target.checked })}
              />{' '}
              Центр Harness
            </span>
          </label>
          <label className="field">
            <span>
              <input
                type="checkbox"
                checked={draft.windows}
                disabled={busy}
                onChange={(event) => change({ windows: event.target.checked })}
              />{' '}
              Уведомления Windows
            </span>
          </label>
          <label className="field">
            <span>
              <input
                type="checkbox"
                checked={draft.telegramEnabled}
                disabled={busy}
                onChange={(event) => change({ telegramEnabled: event.target.checked })}
              />{' '}
              Telegram
            </span>
          </label>
          <Field
            label="Защищённое подключение Telegram"
            hint="Реквизиты и права задаются в подключении адаптера. Здесь сохраняется только ссылка; выбранный адаптер должен поддерживать доставку уведомлений."
          >
            <select
              value={draft.telegramConnectionId ?? ''}
              disabled={busy}
              onChange={(event) => change({ telegramConnectionId: event.target.value || null })}
            >
              <option value="">Не настроено</option>
              {connections.map((connection) => (
                <option key={connection.id} value={connection.id}>
                  {connection.name}
                </option>
              ))}
              {draft.telegramConnectionId && !connections.some((connection) => connection.id === draft.telegramConnectionId) && (
                <option value={draft.telegramConnectionId}>Сохранённое подключение недоступно</option>
              )}
            </select>
          </Field>
          <p className="harness-meta">
            Включение внешнего канала разрешает только фиксированное уведомление «Harness: требуется ваше участие. Откройте центр
            запросов.». Задание, содержимое писем, пути и секреты в него не включаются. Не настроенный канал не считается подключённым.
          </p>
          <Button busy={busy} disabled={!view || draft.revision !== view.config.revision} onClick={save}>
            Сохранить каналы
          </Button>
        </section>
      )}
      {!view && (
        <p className="harness-meta">
          {error ? 'Сохранённые запросы сейчас недоступны. Проверка повторится автоматически.' : 'Загрузка сохранённых запросов…'}
        </p>
      )}
      {view && (
        <section aria-label="Сохранённые запросы участия">
          <h4>Центр запросов и история</h4>
          {!view.requests.length && <p className="harness-meta">Запросов участия пока нет.</p>}
          <ol className="harness-timeline">
            {view.requests.map((request) => (
              <li
                key={request.ref.id}
                id={`harness-request-${request.ref.id}`}
                ref={(element) => {
                  if (
                    element &&
                    focusRequest &&
                    completedFocus.current !== focusRequest &&
                    request.ref.id === focusRequest.id &&
                    request.ref.project === focusRequest.project &&
                    request.ref.version === focusRequest.version &&
                    request.ref.sourceSeq === focusRequest.sourceSeq &&
                    request.ref.bindingDigest === focusRequest.bindingDigest
                  ) {
                    element.scrollIntoView?.({ block: 'center' });
                    completedFocus.current = focusRequest;
                  }
                }}
              >
                <div>
                  Запрос {request.ref.id} · версия {request.ref.version} · {request.state}
                </div>
                <p>
                  Причина: {request.blocker.reason} ·{' '}
                  {request.blocker.link
                    ? `Цикл ${request.blocker.link.cycle}, этап ${request.blocker.link.stageId}, попытка ${request.blocker.link.attempt}`
                    : request.source.kind === 'schedule'
                      ? `Расписание ${request.source.id}`
                      : 'Связанный этап пока не назначен'}
                </p>
                <Button busy={busy} onClick={() => void act(() => openRequest(request.ref))}>
                  Открыть точный запрос
                </Button>
                <ul>
                  {view.deliveries
                    .filter((delivery) => delivery.requestId === request.ref.id)
                    .map((delivery) => (
                      <li key={delivery.channel}>
                        {CHANNEL[delivery.channel]}: {DELIVERY[delivery.state]} · попыток {delivery.attempt}
                        {delivery.code ? ` · ${delivery.code}` : ''}
                        {delivery.state === 'failed' && request.state === 'open' && (
                          <Button
                            disabled={busy}
                            onClick={() => void act(() => api.retryHarnessNotification(project, request.ref, delivery.channel))}
                          >
                            Повторить только уведомление
                          </Button>
                        )}
                      </li>
                    ))}
                </ul>
              </li>
            ))}
          </ol>
        </section>
      )}
    </section>
  );
}
