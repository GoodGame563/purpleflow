import { useRef, useState } from 'react';
import {
  indexHarnessExecutions,
  projectHarnessRun,
  type HarnessEvidence,
  type HarnessRun,
  type HarnessStageResult,
} from '@purpleflow/core';
import { RotateCcw } from 'lucide-react';
import { Button, Field, TextArea } from '../../components/ui';
import { cleanErr } from '../../lib/api';
import { parseEvidence, ROLE_OPTIONS } from './draft';
import { hasUnlimitedCycles, hasUnknownAdapterOutcome, isOrdinaryRun } from './operations';
import { RunInstructions } from './Instructions';
import { InstructionQuestions, type AnswerInstruction } from './InstructionQuestions';
import { RunObservability, StageObservability } from './RunObservability';

export const STATUS: Record<HarnessRun['status'] | HarnessStageResult['status'], string> = {
  pending: 'В очереди',
  running: 'Выполняется',
  waiting: 'Ждёт внешний отчёт',
  passed: 'Пройдено',
  failed: 'Ошибка',
  blocked: 'Заблокировано',
  interrupted: 'Прервано',
  skipped: 'Пропущено',
};
const date = (value?: string) => (value ? new Date(value).toLocaleString('ru-RU') : '—');
export function runStatus(run: HarnessRun): string {
  if (run.status === 'waiting') {
    const rows = run.attempts.at(-1)?.stages ?? [];
    if (rows.some((row) => row.status === 'waiting' && row.instructionGate?.state === 'waiting')) return 'Ждёт ответа владельца';
    if (rows.some((row) => row.status === 'waiting' && row.instructionGate?.state === 'unavailable')) return 'Ожидает уточнения инструкций';
  }
  return STATUS[run.status];
}

function EvidenceForm({
  run,
  stageId,
  stageTitle,
  executionId,
  submit,
  disabled,
  quarantined,
}: {
  run: HarnessRun;
  stageId: string;
  stageTitle: string;
  executionId?: string;
  submit: (stageId: string, evidence: HarnessEvidence) => Promise<void>;
  disabled: boolean;
  quarantined: boolean;
}) {
  const [text, setText] = useState(() =>
    JSON.stringify(
      {
        cycle: run.cycle,
        ...(executionId ? { executionId } : {}),
        actor: '',
        model: '',
        effort: '',
        sha: '',
        verdict: 'pass',
        summary: '',
        artifacts: [],
        ...(run.joint ? { joint: { checkExecutionId: '', pins: [] } } : {}),
      },
      null,
      2,
    ),
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setError('');
    setBusy(true);
    try {
      await submit(stageId, parseEvidence(text));
    } catch (e) {
      setError(cleanErr(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="harness-evidence" aria-label={`Форма отчёта · ${stageTitle} · ${executionId ?? stageId}`}>
      <h3>Передать внешний отчёт</h3>
      <p className="harness-meta">
        {stageTitle} · выполнение {executionId ?? stageId}
      </p>
      <p className="harness-note">
        Вставьте JSON из реальной сессии исполнителя. actor — её уникальный ID, sha — полный коммит. Ядро сверяет цикл, ревизию и
        независимость участников; содержание и условия внешней работы требуют проверки аудитором.
      </p>
      {run.joint && run.joint.phase !== 'preparing' && (
        <div className="harness-note">
          <p>Ожидаемый совместный набор (перенесите фактическую привязку из отчёта):</p>
          <pre>{JSON.stringify({ checkExecutionId: run.joint.checkExecutionId, pins: run.joint.pins }, null, 2)}</pre>
        </div>
      )}
      {quarantined && (
        <p className="harness-error" role="status">
          Передача отчёта отключена: состояние этого прогона находится в карантине
        </p>
      )}
      <Field label="Отчёт · JSON">
        <TextArea className="mono" rows={12} value={text} disabled={busy || disabled} onChange={(e) => setText(e.target.value)} />
      </Field>
      {error && (
        <p className="harness-error" role="alert">
          {error}
        </p>
      )}
      <Button tone="primary" busy={busy} disabled={disabled} onClick={() => void send()}>
        Передать отчёт
      </Button>
    </section>
  );
}

export function RunDetails({
  run,
  busy,
  selectionReady,
  retry,
  stop,
  submit,
  answerInstruction,
  openArtifact,
}: {
  run: HarnessRun;
  busy: boolean;
  selectionReady: boolean;
  retry: () => void;
  stop?: () => void;
  submit: (stageId: string, evidence: HarnessEvidence) => Promise<void>;
  answerInstruction: AnswerInstruction;
  openArtifact?: (cycle: number, executionId: string, artifactIndex: number) => Promise<void>;
}) {
  const ordinaryRun = isOrdinaryRun(run);
  const observations = projectHarnessRun(run);
  const references = indexHarnessExecutions(run);
  const stagesById = new Map(run.workflow.stages.map((stage) => [stage.id, stage]));
  const observationsByPosition = new Map(observations.rows.map((row) => [`${row.cycle}:${row.index}`, row]));
  const [artifactError, setArtifactError] = useState('');
  const currentRun = useRef(run.id);
  currentRun.current = run.id;
  const quarantineRows = run.quarantineReason
    ? run.attempts.flatMap((attempt) =>
        attempt.stages.map((result) => ({
          attempt,
          result,
          stage: stagesById.get(result.stageId),
        })),
      )
    : [];
  return (
    <section className="harness-run-detail" aria-label="Детали прогона">
      <div className="harness-section-head">
        <div>
          <h2>{run.workflow.name}</h2>
          <span className="harness-meta mono">
            {run.id} · цикл {run.cycle}
            {hasUnlimitedCycles(run) ? '' : '/6'}
          </span>
        </div>
        {run.quarantineReason ? (
          <span className="harness-status is-quarantined">Карантин</span>
        ) : (
          <span className={`harness-status is-${run.status}`}>
            {ordinaryRun && run.status === 'passed' ? 'Исполнение завершено' : runStatus(run)}
          </span>
        )}
      </div>
      <p className="harness-request">{run.request}</p>
      <RunObservability key={run.id} run={run} view={observations} />
      {artifactError && (
        <p className="harness-error" role="alert">
          {artifactError}
        </p>
      )}
      <p className="harness-meta">
        {run.joint ? `Совместный набор · проверка ${run.joint.checkExecutionId}` : 'Одиночная ревизия (single)'}
      </p>
      {run.joint && run.status !== 'running' && (run.joint.phase === 'issued' || run.status === 'interrupted') && (
        <p className="harness-error" role="status">
          Исход совместной программы неизвестен. Автоматический повтор недоступен; требуется сверка выполненных действий.
        </p>
      )}
      <div className="harness-meta">
        Создан {date(run.createdAt)} · обновлён {date(run.updatedAt)}
      </div>
      {run.quarantineReason && (
        <aside className="harness-quarantine" role="status" aria-label="Прогон в карантине">
          <h3>Результат не подтверждён</h3>
          <p>
            <strong>Причина:</strong> {run.quarantineReason}
          </p>
          <p>
            Последний сохранённый статус: <strong>{STATUS[run.status]}</strong> · он не подтверждает, какие эффекты уже произошли. Не
            повторяйте команды и не принимайте внешние отчёты до ручной сверки.
          </p>
          <details className="harness-quarantine-records" open>
            <summary>Команды и ID выполнений из сохранённого снимка</summary>
            <ol>
              {quarantineRows.map(({ attempt, result, stage }) => (
                <li key={`${attempt.cycle}:${result.stageId}:${result.executionId ?? 'no-id'}`}>
                  <strong>{stage?.title ?? result.stageId}</strong> · цикл {attempt.cycle} · {STATUS[result.status]}
                  <div className="harness-meta mono harness-wrap">
                    ID выполнения: {result.executionId ?? 'не сохранён'} · этап {result.stageId}
                  </div>
                  {stage?.kind === 'program' && (
                    <div className="harness-command">
                      <span className="harness-meta">Команда из снимка · без запуска</span>
                      <pre className="harness-output">
                        {stage.command}
                        {'\n'}
                        {JSON.stringify(stage.args, null, 2)}
                      </pre>
                    </div>
                  )}
                </li>
              ))}
            </ol>
          </details>
        </aside>
      )}
      {run.status === 'running' &&
        run.workflow.version === 1 &&
        run.workflow.stages.some((s) => (s.kind === 'agent' && s.runtime) || (s.kind === 'program' && s.adapterCall)) &&
        stop && (
          <Button busy={busy} disabled={!selectionReady || Boolean(run.quarantineReason)} onClick={stop}>
            {run.workflow.stages.some((stage) => stage.kind === 'program' && stage.adapterCall)
              ? 'Остановить операцию адаптера'
              : 'Остановить штатный Codex'}
          </Button>
        )}
      {['failed', 'blocked', 'interrupted'].includes(run.status) &&
        !(run.status === 'interrupted' && run.workflow.version === 2) &&
        !(run.joint && (run.joint.phase === 'issued' || run.status === 'interrupted')) && (
          <div className="harness-retry">
            <Button
              icon={<RotateCcw size={15} />}
              disabled={
                !selectionReady ||
                hasUnknownAdapterOutcome(run) ||
                (!hasUnlimitedCycles(run) && run.cycle >= 6) ||
                Boolean(run.quarantineReason)
              }
              busy={busy}
              onClick={retry}
            >
              Новый цикл
            </Button>
            <span className="harness-meta">
              {hasUnknownAdapterOutcome(run)
                ? 'Исход операции адаптера неизвестен. Сначала требуется сверка; новый цикл недоступен.'
                : !hasUnlimitedCycles(run) && run.cycle >= 6
                  ? 'Достигнут предел шести циклов. Нужен разбор результатов'
                  : 'Повторит исходный снимок сценария с причинами предыдущего отказа'}
            </span>
          </div>
        )}
      {run.status === 'interrupted' && run.workflow.version === 2 && (
        <p className="harness-error" role="status">
          Неизвестный исход остановил граф. Сверьте эффекты вручную перед отдельным запуском; автоматический повтор недоступен
        </p>
      )}
      {run.workflow.version === 2 && (
        <details className="harness-snapshot">
          <summary>Схема графа этого запуска</summary>
          <p className="harness-note">Неизменяемый снимок, сохранённый вместе с результатами</p>
          <ol className="harness-run-graph-nodes">
            {run.workflow.stages.map((stage, index) => (
              <li key={stage.id}>
                <span className="mono">{index + 1}</span>
                <strong>{stage.title}</strong>
                <code>{stage.id}</code>
              </li>
            ))}
          </ol>
          <ul className="harness-run-graph-edges">
            {run.workflow.edges.map((edge, index) => (
              <li key={`${index}:${edge.from}:${edge.to}`}>
                {stagesById.get(edge.from)?.title ?? edge.from} → {stagesById.get(edge.to)?.title ?? edge.to} ·{' '}
                {'maxReturns' in edge
                  ? `возврат после отказа, до ${edge.maxReturns} раз`
                  : edge.on === 'pass'
                    ? 'после успеха'
                    : 'после отказа'}
              </li>
            ))}
          </ul>
        </details>
      )}
      {run.attempts.map((attempt) => (
        <section className="harness-attempt" key={attempt.cycle}>
          <h3>Цикл {attempt.cycle}</h3>
          <RunInstructions key={`${run.id}:${attempt.cycle}`} run={run} cycle={attempt.cycle} />
          <InstructionQuestions
            key={`questions:${run.id}:${attempt.cycle}`}
            run={run}
            cycle={attempt.cycle}
            busy={busy}
            selectionReady={selectionReady}
            answer={answerInstruction}
          />
          <ol className="harness-timeline">
            {attempt.stages.map((result, resultIndex) => {
              const stage = stagesById.get(result.stageId);
              const rowId = result.executionId ?? result.stageId;
              const artifactExecution = references.get(attempt.cycle, resultIndex);
              const pass = references.ordinal(attempt.cycle, resultIndex) ?? 0;
              const awaitingExternal =
                attempt.cycle === run.cycle &&
                !run.stop &&
                result.status === 'waiting' &&
                stage?.kind === 'external' &&
                (run.status === 'waiting' || (run.workflow.version === 2 && run.status === 'running'));
              const canSubmit = awaitingExternal && !run.quarantineReason;
              return (
                <li
                  className={`harness-result is-${result.status}`}
                  key={`${result.stageId}:${rowId}`}
                  id={`harness-stage-${run.id}-${attempt.cycle}-${resultIndex}`}
                >
                  <div className="harness-section-head">
                    <div>
                      <h4>{stage?.title ?? result.stageId}</h4>
                      <span className="harness-meta">
                        {ROLE_OPTIONS.find((r) => r.value === stage?.role)?.label} ·{' '}
                        {stage?.kind === 'program' ? 'Программа' : stage?.kind === 'agent' ? 'Codex CLI' : 'Внешний отчёт'}
                      </span>
                    </div>
                    <span className={`harness-status is-${result.status}`}>
                      {result.status === 'waiting' && result.instructionGate
                        ? 'Ждёт решения по инструкции'
                        : ordinaryRun && stage?.kind === 'agent' && result.status === 'passed'
                          ? 'Ответ получен'
                          : STATUS[result.status]}
                    </span>
                  </div>
                  {stage?.kind === 'program' && (
                    <div className="harness-command">
                      <span className="harness-meta">
                        Команда · {stage.isolation === 'trusted-host' ? 'Доверенный хост' : 'Только проект'}
                      </span>
                      <pre className="harness-output">
                        {stage.command}
                        {'\n'}
                        {JSON.stringify(stage.args, null, 2)}
                      </pre>
                    </div>
                  )}
                  <dl className="harness-facts">
                    {run.workflow.version === 2 && (
                      <div>
                        <dt>Проход</dt>
                        <dd>{pass}</dd>
                      </div>
                    )}
                    <div>
                      <dt>Начало</dt>
                      <dd>{date(result.startedAt)}</dd>
                    </div>
                    <div>
                      <dt>Завершение</dt>
                      <dd>{date(result.finishedAt)}</dd>
                    </div>
                    {stage && stage.kind !== 'program' && (
                      <div>
                        <dt>Профиль</dt>
                        <dd className="mono">
                          {stage.kind === 'agent' && stage.runtime ? stage.runtime.model : stage.profile.model} ·{' '}
                          {stage.kind === 'agent' && stage.runtime ? stage.runtime.effort : stage.profile.effort}
                        </dd>
                      </div>
                    )}
                  </dl>
                  <StageObservability
                    row={observationsByPosition.get(`${attempt.cycle}:${resultIndex}`)!}
                    executor={stage?.kind === 'program' ? 'Программа' : stage?.kind === 'agent' ? 'Codex CLI' : 'Внешний отчёт'}
                  />
                  {result.exitCode != null && (
                    <div className="harness-meta">
                      Код выхода: <span className="mono">{result.exitCode}</span>
                    </div>
                  )}
                  {result.message && <pre className="harness-output">{result.message}</pre>}
                  {result.adapterOperation && (
                    <details className="harness-receipt">
                      <summary>Операция адаптера · {result.adapterOperation.state}</summary>
                      <pre className="harness-output">{JSON.stringify(result.adapterOperation, null, 2)}</pre>
                    </details>
                  )}
                  {result.executionId && <div className="harness-meta mono harness-wrap">ID выполнения: {result.executionId}</div>}
                  {result.returned && <div className="harness-notice">Отказ обработан возвратом по графу</div>}
                  {result.stdout && (
                    <div className="harness-output-group">
                      <span className="harness-meta">
                        {result.adapterOperation ? 'Проверенный результат адаптера' : 'Стандартный вывод'}
                      </span>
                      <pre className="harness-output">{result.stdout}</pre>
                    </div>
                  )}
                  {result.stderr && (
                    <div className="harness-output-group">
                      <span className="harness-meta">Диагностика · stderr</span>
                      <pre className="harness-output">{result.stderr}</pre>
                    </div>
                  )}
                  {ordinaryRun && !!result.events?.length && (
                    <details className="harness-receipt">
                      <summary>Журнал выполнения Codex</summary>
                      <ol className="harness-timeline">
                        {result.events.map((event, eventIndex) => (
                          <li key={`${event.at}:${eventIndex}`}>
                            <span className="harness-meta">
                              {date(event.at)} · {event.stream}
                            </span>
                            <pre className="harness-output">{event.text}</pre>
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}
                  {result.sha && <div className="harness-meta mono harness-wrap">SHA: {result.sha}</div>}
                  {result.agentExecution?.backend === 'purpleflow-codex-v1' && (
                    <div className="harness-note">
                      <div className="mono harness-wrap">Рабочая копия: {result.agentExecution.leasePath}</div>
                      <div className="mono harness-wrap">
                        Ветка: {result.agentExecution.branch ?? 'detached'} · OID: {result.agentExecution.oid}
                      </div>
                      <div>
                        Коммит:{' '}
                        {result.agentExecution.commitActor === 'coordinator'
                          ? 'координатор после изменений агента'
                          : result.agentExecution.commitActor === 'agent'
                            ? 'агент'
                            : ordinaryRun
                              ? 'Изменений в рабочей копии нет'
                              : 'без изменений'}
                      </div>
                      <div className="mono harness-wrap">Сессия Codex: {result.agentExecution.sessionId}</div>
                      {ordinaryRun && <div>Проверка результата выполняется отдельно</div>}
                      <div>Строгая граница чтения не подтверждена · V2</div>
                    </div>
                  )}
                  {!!result.artifacts.length && (
                    <div className="harness-artifacts">
                      <span className="harness-meta">Артефакты</span>
                      <ul>
                        {result.artifacts.map((artifact, i) => (
                          <li className="mono" key={i}>
                            {artifact}
                            <Button
                              disabled={!openArtifact || !artifactExecution || !selectionReady || busy}
                              onClick={() => {
                                setArtifactError('');
                                if (openArtifact && artifactExecution)
                                  void openArtifact(attempt.cycle, artifactExecution, i).catch((error) => {
                                    if (currentRun.current === run.id) setArtifactError(cleanErr(error));
                                  });
                              }}
                            >
                              Показать артефакт
                            </Button>
                            {!openArtifact && (
                              <span className="harness-meta"> Открытие недоступно: проверка области артефакта не подключена.</span>
                            )}
                            {!artifactExecution && <span className="harness-meta"> Точная попытка отсутствует или неоднозначна.</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {result.evidence && (
                    <details className="harness-receipt">
                      <summary>
                        Внешний отчёт · {result.evidence.actor} · {result.evidence.verdict}
                      </summary>
                      <dl className="harness-facts">
                        <div>
                          <dt>Модель</dt>
                          <dd className="mono">
                            {result.evidence.model} · {result.evidence.effort}
                          </dd>
                        </div>
                        <div>
                          <dt>Цикл</dt>
                          <dd>{result.evidence.cycle}</dd>
                        </div>
                        <div>
                          <dt>SHA</dt>
                          <dd className="mono harness-wrap">{result.evidence.sha}</dd>
                        </div>
                      </dl>
                      <p className="harness-request">{result.evidence.summary}</p>
                      <ul className="harness-artifacts">
                        {result.evidence.artifacts.map((artifact, i) => (
                          <li className="mono" key={i}>
                            {artifact}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                  {(canSubmit || (awaitingExternal && Boolean(run.quarantineReason))) && stage?.kind === 'external' && (
                    <EvidenceForm
                      key={`${run.id}:${attempt.cycle}:${stage.id}:${rowId}`}
                      run={run}
                      stageId={stage.id}
                      stageTitle={stage.title}
                      executionId={result.executionId}
                      submit={submit}
                      disabled={busy || !selectionReady || Boolean(run.quarantineReason)}
                      quarantined={Boolean(run.quarantineReason)}
                    />
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      ))}
      <details className="harness-snapshot">
        <summary>Параметры этого запуска</summary>
        <p className="harness-note">Зафиксированы при старте. Изменения в редакторе не меняют этот прогон</p>
        <pre className="harness-output">{JSON.stringify(run.workflow, null, 2)}</pre>
      </details>
    </section>
  );
}
