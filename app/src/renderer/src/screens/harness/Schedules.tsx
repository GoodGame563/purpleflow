import { useEffect, useState, useSyncExternalStore } from 'react';
import type { BackgroundApi, BackgroundSchedulePreview, BackgroundScheduleView, CoreApi, HarnessRun } from '@purpleflow/core';
import { Button, Field, Input, TextArea } from '../../components/ui';
import { scheduleHistory, SchedulesOperations } from './schedules-operations';
import { STATUS } from './RunDetails';
import { cleanErr } from '../../lib/api';

type Props = {
  project: string;
  api: BackgroundApi;
  historyApi: Pick<CoreApi, 'listHarnessRuns'>;
  prepareOpenRun: () => (id: string) => void;
  workflowDirty: boolean;
};

// Changing projects remounts the owner decision, including its preview and checkbox.
export function Schedules(props: Props) {
  return <ProjectSchedules key={props.project} {...props} />;
}

function date(value: number, timeZone: string) {
  try {
    return new Intl.DateTimeFormat('ru-RU', {
      dateStyle: 'medium',
      timeStyle: 'long',
      timeZone,
    }).format(value);
  } catch {
    return new Date(value).toISOString();
  }
}

function Programs({ preview }: { preview: BackgroundSchedulePreview }) {
  return (
    <div className="harness-schedule-programs">
      <p className="harness-note">Программа получит доступ к файлам и сети с правами вашей учётной записи Windows.</p>
      {preview.programs.map((program) => {
        const stage = preview.snapshot.workflow.stages.find((stage) => stage.id === program.stageId);
        return (
          <div key={program.stageId}>
            <strong>{stage?.title ?? program.stageId}</strong>
            <div className="harness-wrap">
              {program.interpreter.path} → {program.script.path}
            </div>
            {stage?.kind === 'program' && (
              <pre className="harness-output">
                {stage.command}
                {'\n'}
                {JSON.stringify(stage.args)}
              </pre>
            )}
            <details>
              <summary>Версии файлов и область разрешения</summary>
              <dl className="harness-schedule-facts">
                <dt>Интерпретатор SHA-256</dt>
                <dd className="mono">{program.interpreter.sha256}</dd>
                <dt>Сценарий SHA-256</dt>
                <dd className="mono">{program.script.sha256}</dd>
              </dl>
            </details>
          </div>
        );
      })}
      <details>
        <summary>Версия проекта и разрешения</summary>
        <dl className="harness-schedule-facts">
          <dt>Проект</dt>
          <dd>{preview.snapshot.project}</dd>
          <dt>Git-коммит</dt>
          <dd className="mono">{preview.snapshot.baseSha}</dd>
          <dt>Снимок сценария</dt>
          <dd className="mono">{preview.snapshot.digest}</dd>
          <dt>Версия разрешения</dt>
          <dd className="mono">{preview.grantDigest}</dd>
        </dl>
      </details>
    </div>
  );
}

function ProjectSchedules({ project, api, historyApi, prepareOpenRun, workflowDirty }: Props) {
  const [operations] = useState(() => new SchedulesOperations(project, api));
  const [runs, setRuns] = useState<HarnessRun[]>([]);
  const [historyError, setHistoryError] = useState('');
  const state = useSyncExternalStore(operations.subscribe, operations.snapshot);
  const { draft, preview, busy } = state;
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await operations.refresh();
      if (active) timer = setTimeout(() => void poll(), 5000);
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
      operations.dispose();
    };
  }, [operations]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const items = await historyApi.listHarnessRuns(project);
        if (active) {
          setRuns(items);
          setHistoryError('');
        }
      } catch (error) {
        if (active) setHistoryError(cleanErr(error));
      }
      if (active) timer = setTimeout(() => void poll(), 5000);
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [project, historyApi]);

  const card = (view: BackgroundScheduleView) => {
    const { schedule, activeRunId, paused, reason, nextDue, pending } = view.state;
    const history = scheduleHistory(runs, project, schedule.id);
    return (
      <article className="harness-schedule" key={schedule.id}>
        <div className="harness-section-head">
          <div>
            <h3>{view.snapshot.request}</h3>
            <p className="harness-meta">
              {schedule.enabled ? (paused ? 'Приостановлено' : 'Включено') : 'Выключено'} · каждые {schedule.periodMs / 60_000} мин
            </p>
          </div>
          <Button disabled={busy} onClick={() => operations.edit(view)}>
            Изменить
          </Button>
        </div>
        <p className="harness-note">
          {schedule.enabled ? 'Следующий срок' : 'Сохранённый срок'}: {date(nextDue, schedule.timeZone)} · {schedule.timeZone}
          {pending && ' · накопившаяся работа объединена в один следующий прогон'}
        </p>
        <p className="harness-note">
          {view.permission?.choice === 'allowExact' ? 'Показанная версия разрешена на хосте' : 'Запуск на хосте не разрешён'} · ревизия{' '}
          {schedule.revision}
        </p>
        {view.permission?.choice === 'allowExact' && (
          <Programs preview={{ snapshot: view.snapshot, programs: view.permission.programs, grantDigest: view.permission.grantDigest }} />
        )}
        {reason && (
          <p className="harness-error" role="status">
            {reason}
          </p>
        )}
        {view.participation
          .filter((item) => item.state !== 'resolved' && item.state !== 'superseded')
          .map((item) => (
            <p className="harness-error" key={item.ref.id}>
              Нужно участие: {item.blocker.reason} · {item.state}
            </p>
          ))}
        {activeRunId && (
          <p className="harness-note">
            Активный прогон:{' '}
            <button className="harness-run-link mono" onClick={() => prepareOpenRun()(activeRunId)}>
              {activeRunId}
            </button>
          </p>
        )}
        <div className="harness-schedule-actions">
          <Button
            disabled={busy || (!activeRunId && (!schedule.enabled || paused || view.permission?.choice !== 'allowExact'))}
            onClick={() => {
              const open = prepareOpenRun();
              if (activeRunId) open(activeRunId);
              else void operations.run(view, (result) => open(result.runId));
            }}
          >
            {activeRunId ? 'Открыть текущий прогон' : 'Запустить сейчас'}
          </Button>
          {paused && (
            <Button disabled={busy || !schedule.enabled || !!activeRunId} onClick={() => void operations.resume(view)}>
              Проверить и возобновить
            </Button>
          )}
          {view.permission?.choice === 'allowExact' && (
            <Button disabled={busy} onClick={() => void operations.revoke(view)}>
              Отозвать разрешение
            </Button>
          )}
          {activeRunId && (
            <Button tone="danger" disabled={busy} onClick={() => void operations.stop(view)}>
              Остановить прогон
            </Button>
          )}
        </div>
        {!!history.length && (
          <details>
            <summary>История расписания · {history.length}</summary>
            <ol className="harness-schedule-history">
              {history.map((run) => (
                <li key={run.id}>
                  <button className="harness-run-link" onClick={() => prepareOpenRun()(run.id)}>
                    {date(Date.parse(run.createdAt), schedule.timeZone)} · {STATUS[run.status]} · <span className="mono">{run.id}</span>
                  </button>
                  {run.quarantineReason && <p className="harness-error">История не подтверждена: {run.quarantineReason}</p>}
                </li>
              ))}
            </ol>
          </details>
        )}
      </article>
    );
  };

  return (
    <section className="harness-workflow" aria-label="Расписания">
      <div className="harness-section-head">
        <div>
          <h2>Расписания</h2>
          <p className="harness-note">Сохранённый сценарий выполняется без обращения к модели.</p>
        </div>
        <div className="harness-schedule-actions">
          <Button disabled={busy || state.loading} onClick={() => void operations.refresh()}>
            Обновить расписания
          </Button>
          <Button disabled={busy} onClick={() => operations.edit()}>
            Новое расписание
          </Button>
        </div>
      </div>
      <p className="harness-note">
        Пропущенные интервалы объединяются в один свежий прогон. Выключение запрещает новые запуски; активный прогон останавливается
        отдельно.
      </p>
      {workflowDirty && (
        <p className="harness-error" role="status">
          В редакторе есть несохранённые изменения. Расписание использует сохранённый сценарий из чистого Git-коммита, а не черновик.
        </p>
      )}
      {state.error && (
        <p className="harness-error" role="alert">
          {state.error}
        </p>
      )}
      {state.listError && (
        <p className="harness-error" role="alert">
          Не удалось обновить расписания: {state.listError}
        </p>
      )}
      {historyError && (
        <p className="harness-error" role="alert">
          История расписаний не обновлена: {historyError}
        </p>
      )}
      {state.notice && (
        <p className="harness-notice harness-wrap" role="status">
          {state.notice}
        </p>
      )}
      {draft && (
        <fieldset disabled={busy} className="harness-fieldset harness-schedule-editor">
          <legend>{draft.expectedRevision === null ? 'Новое расписание' : `Правка расписания · ревизия ${draft.expectedRevision}`}</legend>
          <Field label="Задача расписания">
            <TextArea rows={2} value={draft.request} onChange={(e) => operations.change({ request: e.target.value })} />
          </Field>
          <div className="harness-schedule-fields">
            <Field label="Интервал, минут">
              <Input
                type="number"
                min="1"
                step="1"
                value={draft.minutes}
                onChange={(e) => operations.change({ minutes: e.target.value })}
              />
            </Field>
            <Field
              label="Первый срок (ISO со смещением)"
              hint="Например 2026-12-05T18:00:00+03:00. Это точное время; часовой пояс ниже меняет только отображение."
            >
              <Input value={draft.firstDue} onChange={(e) => operations.change({ firstDue: e.target.value })} />
            </Field>
            <Field label="Часовой пояс отображения">
              <Input value={draft.timeZone} onChange={(e) => operations.change({ timeZone: e.target.value })} />
            </Field>
          </div>
          <label className="harness-schedule-choice">
            <input type="checkbox" checked={draft.enabled} onChange={(e) => operations.change({ enabled: e.target.checked })} />
            Расписание включено
          </label>
          <p className="harness-note">
            Правка сроков отменяет прежнее накопившееся ожидание. История, курсор, пауза и активный прогон сохраняются; фактический
            следующий срок покажет ядро после сохранения.
          </p>
          <Button onClick={() => void operations.preview()}>Проверить сохранённый сценарий и программы</Button>
          {preview && (
            <>
              <Programs preview={preview} />
              <label className="harness-schedule-choice">
                <input
                  type="checkbox"
                  checked={state.choice === 'allowExact'}
                  onChange={(e) => operations.choose(e.target.checked ? 'allowExact' : 'deny')}
                />
                Разрешаю запуск именно этих версий программ для этого проекта на хосте, с доступом к данным и сети
              </label>
              <p className="harness-note">
                Без согласия расписание сохраняется с запретом запуска. Изменение любого поля или повторная проверка снимают согласие.
              </p>
            </>
          )}
          <div className="harness-schedule-actions">
            <Button tone="primary" disabled={!preview} busy={busy} onClick={() => void operations.save()}>
              Сохранить расписание
            </Button>
            <Button onClick={() => operations.cancel()}>Отмена</Button>
          </div>
        </fieldset>
      )}
      {!state.items.length && (
        <p className="harness-note">
          {state.loading ? 'Загрузка расписаний…' : state.listError ? 'Состояние расписаний не подтверждено.' : 'Расписаний пока нет.'}
        </p>
      )}
      {state.items.map(card)}
      {!!runs.length && <p className="harness-note">Результаты и вывод программ доступны ниже в истории прогонов проекта.</p>}
    </section>
  );
}
