import type { AdapterEventKind, AdapterOperationRow, ProgramAdapterConnection } from '@purpleflow/core';

const eventTitles: Record<AdapterEventKind, string> = {
  sent: 'Отправлено',
  accepted: 'Принято адресатом',
  started: 'Работа началась',
};

export type OperationReconciliationAvailability = 'available' | 'connection-unavailable' | 'revoked' | 'status-unavailable';

export function operationReconciliationAvailability(
  row: AdapterOperationRow,
  connection?: ProgramAdapterConnection,
): OperationReconciliationAvailability {
  if (!connection || connection.record.connectionId !== row.call.connectionId || connection.record.revision !== row.call.revision)
    return 'connection-unavailable';
  if (connection.record.revoked || !connection.record.trusted) return 'revoked';
  if (row.code === 'STATUS_UNAVAILABLE' || !connection.manifest.operations.find((op) => op.id === row.call.operation)?.status)
    return 'status-unavailable';
  return 'available';
}

/** Guidance describes saved facts. Only the existing owner API can authorize an action. */
export function operationRecovery(row: AdapterOperationRow, connection?: ProgramAdapterConnection) {
  const matchingConnection =
    connection?.record.connectionId === row.call.connectionId && connection.record.revision === row.call.revision ? connection : undefined;
  const destination = matchingConnection?.record.destination ?? row.facts?.destination ?? 'сохранённого адресата';
  const external = row.externalId ? `, внешний ID ${row.externalId}` : '';
  const reference = `операции ${row.call.operation}, ключ ${row.key}${external}, у ${destination}`;
  const reconciliation = operationReconciliationAvailability(row, matchingConnection);
  const unavailable = reconciliation !== 'available';
  const revoked = reconciliation === 'revoked';
  const stage = row.context.source === 'stage';
  if (row.state === 'ask') {
    return {
      reason: revoked
        ? 'Подключение отозвано. Сохранённый запрос не даёт разрешения на отправку.'
        : 'Операция ожидает решения владельца. Молчание не разрешает отправку.',
      next: stage
        ? 'Вернитесь к исходному этапу и его запросу решения. Отдельная история не разрешает запуск.'
        : revoked
          ? `Отклоните сохранённый запрос ${row.key} либо настройте действующее подключение. Старое подтверждение не переносится на новое подключение.`
          : `Проверьте адресата и точный вход ${reference}. Выберите «Разрешить эту отправку» или «Отклонить» для этого запроса.`,
    };
  }
  if (!['unknown', 'pending', 'dispatching', 'absent'].includes(row.state)) return undefined;
  const reason =
    row.state === 'unknown' || row.state === 'absent'
      ? `Исход неизвестен. ${
          reconciliation === 'revoked'
            ? 'Подключение отозвано или не доверено; сверка недоступна.'
            : reconciliation === 'connection-unavailable'
              ? 'Подключение к сохранённой ревизии недоступно; сверка недоступна.'
              : reconciliation === 'status-unavailable'
                ? 'Пакет не предоставляет доступную сверку.'
                : 'Успех и отказ пока не подтверждены.'
        }`
      : row.state === 'dispatching'
        ? 'Начата отправка; внешний исход ещё не подтверждён.'
        : 'Ожидается результат. События отправки, принятия и начала работы не подтверждают завершение.';
  const next = stage
    ? `Вернитесь к исходному прогону и проверьте историю ${reference}. Не создавайте новый запуск для обхода неизвестного исхода; самостоятельное продолжение из истории недоступно.`
    : row.state === 'dispatching'
      ? `Дождитесь ответа для ${reference}, затем нажмите «Обновить подключения и историю». Внешний исход текущей отправки ещё не установлен.`
      : unavailable || revoked
        ? `Проверьте вручную результат ${reference}. До подтверждённой сверки не отправляйте ту же запись повторно. ${
            reconciliation === 'status-unavailable'
              ? 'Пакет не предоставляет сверку статуса этой операции.'
              : 'Для программной сверки требуется действующее подключение с доступом к статусу этой операции.'
          }`
        : `Нажмите «Сверить статус» для ${reference}. Если сверка недоступна, проверьте результат у адресата вручную. Не повторяйте запись без подтверждённого безопасного контракта.`;
  return { reason, next };
}

/** Safe journal projection only: no raw notices, credentials, or hidden approval capability. */
export function OperationRecovery({ row, connection }: { row: AdapterOperationRow; connection?: ProgramAdapterConnection }) {
  const matchingConnection =
    connection?.record.connectionId === row.call.connectionId && connection.record.revision === row.call.revision ? connection : undefined;
  const guidance = operationRecovery(row, matchingConnection);
  const events = row.events ?? [];
  return (
    <section className="harness-wrap" aria-label={`Восстановление операции ${row.key}`}>
      {events.length ? (
        <>
          <ol aria-label={`События операции ${row.key}`}>
            {events.map((event) => (
              <li key={event.id}>
                <strong>{eventTitles[event.kind]}</strong>
                {' · '}
                <time dateTime={event.at}>{event.at}</time>
                {event.externalId && <span> · внешний ID {event.externalId}</span>}
              </li>
            ))}
          </ol>
          <p className="harness-meta">Это наблюдаемые события адаптера; они не подтверждают завершение операции.</p>
        </>
      ) : (
        <p className="harness-meta">
          События отправки, принятия и начала работы не получены. Отсутствие событий не доказывает отсутствие внешнего действия.
        </p>
      )}
      {guidance && (
        <>
          <p role="status" className="harness-note">
            {guidance.reason}
          </p>
          <p>
            <strong>Следующее действие: </strong>
            {guidance.next}
          </p>
        </>
      )}
      {row.state === 'ask' && (
        <>
          <p className="harness-meta">
            {row.call.operation} · {matchingConnection?.record.destination ?? row.facts?.destination ?? 'Адресат не установлен'}
            {matchingConnection && ` · аккаунт ${matchingConnection.record.accountId}`} · ревизия {row.call.revision}
          </p>
          <pre aria-label={`Точный вход запроса ${row.key}`}>{JSON.stringify(row.call.input, null, 2)}</pre>
        </>
      )}
      {row.context.runId && (
        <p className="harness-meta">
          Исходный прогон {row.context.runId} · этап {row.context.stageId ?? 'не указан'} · исполнение{' '}
          {row.context.executionId ?? 'не указано'}
        </p>
      )}
    </section>
  );
}
