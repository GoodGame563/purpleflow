import { useEffect, useState } from 'react';
import type { HarnessRun, InstructionQuestion } from '@purpleflow/core';
import { Button } from '../../components/ui';
import { bridge, cleanErr } from '../../lib/api';

export type AnswerInstruction = (
  cycle: number,
  executionId: string,
  questionId: string,
  revision: number,
  allowOnce: boolean,
) => Promise<void>;

export function InstructionQuestions({
  run,
  cycle,
  busy,
  selectionReady,
  answer,
}: {
  run: HarnessRun;
  cycle: number;
  busy: boolean;
  selectionReady: boolean;
  answer: AnswerInstruction;
}) {
  const [data, setData] = useState<{ revision: number; order: string; questions: InstructionQuestion[] }>();
  const [error, setError] = useState('');
  const [answerError, setAnswerError] = useState('');
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [reload, setReload] = useState(0);
  const attempt = run.attempts.find((attempt) => attempt.cycle === cycle);
  const captured = attempt?.instructionSnapshot;
  useEffect(() => {
    if (!captured) return;
    let active = true;
    setError('');
    setLoading(true);
    void bridge.core
      .getHarnessInstructionQuestions(run.projectPath, run.id, cycle)
      .then((next) => {
        if (active) {
          setData(next);
          setError('');
        }
      })
      .catch((error) => {
        if (active) setError(cleanErr(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [captured, run.projectPath, run.id, run.updatedAt, cycle, reload]);
  const send = async (executionId: string, question: InstructionQuestion, allow: boolean) => {
    if (!data || busy || sending || loading || error || !selectionReady) return;
    setSending(true);
    setAnswerError('');
    try {
      await answer(cycle, executionId, question.id, data.revision, allow);
    } catch (error) {
      setAnswerError(cleanErr(error));
    } finally {
      setSending(false);
      setReload((count) => count + 1);
    }
  };
  if (!captured) return null;
  return (
    <section aria-label={`Вопросы инструкций цикла ${cycle}`}>
      {answerError && (
        <p className="harness-error" role="alert">
          {answerError}
        </p>
      )}
      {error && (
        <p className="harness-error" role="alert">
          {error}
        </p>
      )}
      {error && (
        <Button disabled={busy || sending} onClick={() => setReload((count) => count + 1)}>
          Обновить вопросы
        </Button>
      )}
      {data?.questions.map((question) => {
        const row = attempt?.stages.find((row) => row.instructionGate?.question === question.id);
        const current =
          cycle === run.cycle &&
          !run.stop &&
          !run.quarantineReason &&
          row?.status === 'waiting' &&
          !row.unknown &&
          row.launchState !== 'issued';
        const disabled = busy || sending || loading || !!error || !selectionReady || !current;
        return (
          <section className="harness-evidence" key={question.id} aria-label={`Вопрос инструкции ${question.id}`}>
            <h4>{question.mode === 'disclosure' ? 'Передача материалов проверяющему' : 'Поручение расходится с инструкцией'}</h4>
            <p>
              <strong>Поручение владельца:</strong> {data.order}
            </p>
            <p className="harness-meta">
              Этап {question.stage} · область {question.scope} · действие {question.actionId}
            </p>
            {question.conflicts.map((conflict, index) => (
              <div key={index}>
                <blockquote>{conflict.quote}</blockquote>
                <p>{conflict.reason}</p>
                <p className="harness-meta">
                  Источник {conflict.document.id} · версия {conflict.document.version}
                </p>
              </div>
            ))}
            <p className="harness-note">
              Ответ действует только для указанного действия и его сохранённых параметров. Постоянные документы и права доступа не меняются.
            </p>
            {question.mode === 'disclosure' && (
              <p className="harness-note">
                Перед отправкой проверяются явно размеченные условия target/transport. Это не универсальная проверка запретов в свободном
                тексте. До ответа материалы этому проверяющему не отправляются.
              </p>
            )}
            <p role="status">
              {question.status === 'pending'
                ? 'Зависимое действие ждёт ответа; молчание не является разрешением.'
                : question.status === 'allowed-once'
                  ? 'Ответ сохранён: разрешить разово.'
                  : 'Ответ сохранён: соблюсти правило.'}
            </p>
            {(question.status === 'pending' || current) && row?.executionId && (
              <div className="harness-section-head">
                {(question.status === 'pending' || question.status === 'allowed-once') && (
                  <Button tone="primary" busy={sending} disabled={disabled} onClick={() => void send(row.executionId!, question, true)}>
                    {question.status === 'pending' ? 'Разрешить разово' : 'Продолжить сохранённое решение'}
                  </Button>
                )}
                {(question.status === 'pending' || question.status === 'follow-rule') && (
                  <Button disabled={disabled} onClick={() => void send(row.executionId!, question, false)}>
                    {question.status === 'pending' ? 'Соблюсти правило' : 'Применить сохранённый отказ'}
                  </Button>
                )}
              </div>
            )}
          </section>
        );
      })}
    </section>
  );
}
