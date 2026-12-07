import { useState } from 'react';
import { exportHarnessObservation, type HarnessRun, type HarnessRunObservationView } from '@purpleflow/core';
import { Button, Field } from '../../components/ui';
import './observability.css';

const milliseconds = (value: number | null) => (value === null ? 'неизвестно' : `${(value / 1000).toLocaleString('ru-RU')} с`);
const date = (value?: string) => (value ? new Date(value).toLocaleString('ru-RU') : 'неизвестно');
const OPERATION = {
  shell: 'Команда',
  'file-change': 'Изменение файлов',
  'web-search': 'Поиск в сети',
  mcp: 'Инструмент MCP',
  program: 'Программа',
  adapter: 'Адаптер',
};
const TOOL_STATUS = { running: 'Выполняется', passed: 'Успех', failed: 'Ошибка', unknown: 'Исход неизвестен' };

export function StageObservability({ row, executor }: { row: HarnessRunObservationView['rows'][number]; executor: string }) {
  return (
    <section aria-label="Наблюдаемые факты этапа">
      <dl className="harness-facts">
        <div>
          <dt>Начало наблюдения</dt>
          <dd>{date(row.trackedAt)}</dd>
        </div>
        <div>
          <dt>Постановка в очередь</dt>
          <dd>{date(row.queuedAt)}</dd>
        </div>
        <div>
          <dt>Последняя наблюдаемая активность</dt>
          <dd>{date(row.lastActivityAt)}</dd>
        </div>
        <div>
          <dt>Прошло с начала этапа</dt>
          <dd>{milliseconds(row.elapsedMs)}</dd>
        </div>
        <div>
          <dt>Активное время</dt>
          <dd>{milliseconds(row.activeMs)}</dd>
        </div>
        <div>
          <dt>Ожидание без активной работы</dt>
          <dd>{milliseconds(row.waitOnlyMs)}</dd>
        </div>
        <div>
          <dt>До старта / выбора ветви</dt>
          <dd>{milliseconds(row.queuedMs)}</dd>
        </div>
        <div>
          <dt>Время исполнителя</dt>
          <dd>{milliseconds(row.processMs)}</dd>
        </div>
      </dl>
      {row.adapterServiceMs !== null && (
        <p className="harness-meta">
          Время обращения к сервису адаптера: {milliseconds(row.adapterServiceMs)}. Оно включает проверки и ожидание и не удостоверяет
          execute или длительность внешней операции.
        </p>
      )}
      {!row.complete && (
        <p className="harness-note">
          История измерения неполная. Ненаблюдаемый интервал неизвестен; он не записан как ноль или работа процесса.
        </p>
      )}
      <p className="harness-meta">
        Стоимость: {row.cost === null ? 'неизвестно' : `${row.cost.toLocaleString('ru-RU')} · ${row.costSource}`} · Внутренние обращения к
        модели: неизвестно
      </p>
      <p className="harness-meta">
        Токены:{' '}
        {row.usage
          ? `вход ${row.usage.input} · выход ${row.usage.output} · кэш чтения ${row.usage.cacheRead} · источник: ${row.usageSource}`
          : 'неизвестно'}
      </p>
      <p className="harness-meta">
        Текущая операция:{' '}
        {row.tools.filter((tool) => tool.status === 'running').at(-1)
          ? OPERATION[row.tools.filter((tool) => tool.status === 'running').at(-1)!.operation]
          : row.status === 'running'
            ? 'Исполнение; внутренняя операция неизвестна'
            : 'Нет наблюдаемой активной операции'}
      </p>
      {row.tools.length ? (
        <div className="harness-observation-table">
          <table>
            <caption>Зарегистрированные вызовы · {executor}</caption>
            <thead>
              <tr>
                <th>Операция / ID</th>
                <th>Статус</th>
                <th>Начало</th>
                <th>Завершение</th>
                <th>Длительность</th>
                <th>Источник и данные</th>
              </tr>
            </thead>
            <tbody>
              {row.tools.map((tool) => (
                <tr key={tool.id}>
                  <td>
                    {OPERATION[tool.operation]}
                    <div className="mono">{tool.id}</div>
                  </td>
                  <td>{TOOL_STATUS[tool.status]}</td>
                  <td>{date(tool.startedAt)}</td>
                  <td>{date(tool.finishedAt)}</td>
                  <td>{milliseconds(tool.durationMs)}</td>
                  <td>
                    {tool.source === 'codex-lifecycle' ? 'События CLI; наблюдаемый интервал' : 'Квитанция исполнителя'}
                    <div>Вход скрыт; результат: {TOOL_STATUS[tool.status].toLowerCase()}. Аргументы, пути и содержимое не включены.</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="harness-note">
          Внутренние инструменты неизвестны: подтверждённых структурированных событий нет. Список разрешений не считается журналом вызовов.
        </p>
      )}
    </section>
  );
}

export function RunObservability({ run, view }: { run: HarnessRun; view: HarnessRunObservationView }) {
  const titles = new Map(run.workflow.stages.map((stage) => [stage.id, stage.title]));
  const [cycle, setCycle] = useState('');
  const [stageId, setStageId] = useState('');
  const [status, setStatus] = useState('');
  const visible = view.rows.filter(
    (row) => (!cycle || row.cycle === Number(cycle)) && (!stageId || row.stageId === stageId) && (!status || row.status === status),
  );
  const download = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(exportHarnessObservation(run), null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'harness-observation.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  return (
    <section aria-label="Сводка и маршрут прогона">
      <h3>Фактическое время и маршрут</h3>
      <dl className="harness-facts">
        <div>
          <dt>Длительность всего прогона</dt>
          <dd>{milliseconds(view.elapsedMs)}</dd>
        </div>
        <div>
          <dt>Активное время, объединение ветвей</dt>
          <dd>{milliseconds(view.activeMs)}</dd>
        </div>
        <div>
          <dt>Ожидание без активных ветвей, включая очередь</dt>
          <dd>{milliseconds(view.waitOnlyMs)}</dd>
        </div>
        <div>
          <dt>Доля активного времени программных этапов</dt>
          <dd>
            {view.scriptShare === null
              ? 'неизвестно'
              : `${(view.scriptShare * 100).toLocaleString('ru-RU', { maximumFractionDigits: 1 })}%`}
          </dd>
        </div>
        <div>
          <dt>Зарегистрированные вызовы инструментов</dt>
          <dd>{view.knownToolCalls} · неполный список, если CLI непрозрачен</dd>
        </div>
        <div>
          <dt>Обращения к модели / стоимость</dt>
          <dd>неизвестно / неизвестно</dd>
        </div>
      </dl>
      <p className="harness-meta">
        Параллельное время не складывается. Длительность исполнителя отделена от времени этапа; один процесс CLI не удостоверяет число
        запросов к модели.
      </p>
      <div className="harness-observation-filters">
        <Field label="Попытка">
          <select value={cycle} onChange={(event) => setCycle(event.target.value)}>
            <option value="">Все попытки</option>
            {run.attempts.map((attempt) => (
              <option key={attempt.cycle} value={attempt.cycle}>
                Цикл {attempt.cycle}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Этап">
          <select value={stageId} onChange={(event) => setStageId(event.target.value)}>
            <option value="">Все этапы</option>
            {run.workflow.stages.map((stage) => (
              <option key={stage.id} value={stage.id}>
                {stage.title}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Состояние / причина остановки">
          <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">Все состояния</option>
            <option value="failed">Ошибка</option>
            <option value="blocked">Заблокирован</option>
            <option value="waiting">Ждёт участия</option>
            <option value="running">Выполняется</option>
            <option value="passed">Завершён</option>
            <option value="pending">В очереди</option>
            <option value="skipped">Пропущен</option>
          </select>
        </Field>
      </div>
      <ol>
        {visible.map((row) => (
          <li key={`${row.cycle}:${row.index}`}>
            <a href={`#harness-stage-${run.id}-${row.cycle}-${row.index}`}>
              Цикл {row.cycle} · {titles.get(row.stageId) ?? row.stageId} · {row.status}
            </a>
          </li>
        ))}
      </ol>
      {!visible.length && <p className="harness-meta">Подходящих попыток нет.</p>}
      <Button onClick={download}>Экспортировать обезличенную сводку</Button>
      <p className="harness-meta">
        Экспорт содержит только состояния, измерения и классы операций; без текста задания, личных путей, содержимого логов и артефактов.
      </p>
    </section>
  );
}
