import { useEffect, useRef, useState } from 'react';
import type { HarnessEdge, HarnessEvidence, HarnessRun, ProjectListItem } from '@purpleflow/core';
import { ArrowDown, ArrowUp, FolderOpen, Plus, Play, Save, Trash2, Workflow } from 'lucide-react';
import { Button, Empty, Field, Input, TextArea, Topbar } from '../../components/ui';
import { Select } from '../../components/Dropdown';
import { bridge, cleanErr } from '../../lib/api';
import {
  buildWorkflow,
  canConvertLinearChecks,
  graphRunBounds,
  linearChecksToGraph,
  newGraphDraft,
  removeStageAndEdges,
  ROLE_OPTIONS,
  type StageDraft,
  type WorkflowDraft,
  workflowDraft,
} from './draft';
import { KIND_OPTIONS, StageEditor } from './StageEditor';
import { GraphEditor } from './GraphEditor';
import { RunDetails, STATUS } from './RunDetails';
import { HarnessOperations, type HarnessOperation } from './operations';

export function HarnessScreen({ initialProject }: { initialProject?: string }) {
  const [project, setProject] = useState(initialProject ?? '');
  const [projects, setProjects] = useState<ProjectListItem[]>([]);
  const [draft, setDraft] = useState<WorkflowDraft | null>(null);
  const [saved, setSaved] = useState('');
  const [stageId, setStageId] = useState('');
  const [request, setRequest] = useState('');
  const [runs, setRuns] = useState<HarnessRun[] | null>(null);
  const [runId, setRunId] = useState('');
  const [run, setRun] = useState<HarnessRun | null>(null);
  const [selectionEpoch, setSelectionEpoch] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const [pollError, setPollError] = useState('');
  const [historyLoading, setHistoryLoading] = useState(false);
  const [reload, setReload] = useState(0);
  const [historyReload, setHistoryReload] = useState(0);
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<{ key: string; order: string[]; error: string } | null>(null);
  const mounted = useRef(true);
  const operations = useRef(new HarnessOperations(initialProject ?? ''));
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    void bridge.core
      .listProjects()
      .then((items) => {
        if (active) setProjects(items);
      })
      .catch((e) => {
        if (active) setError(cleanErr(e));
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    setDraft(null);
    setSaved('');
    setError('');
    setNotice('');
    if (!project) return;
    setLoading(true);
    void bridge.core
      .getHarnessWorkflow(project)
      .then((workflow) => {
        if (!active) return;
        const next = workflowDraft(workflow);
        setDraft(next);
        setSaved(JSON.stringify(next));
        setStageId(next.stages[0]?.id ?? '');
      })
      .catch((e) => {
        if (active) setError(cleanErr(e));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [project, reload]);

  // History is refreshed after actions. Only the selected run is polled, without overlapping requests.
  useEffect(() => {
    let active = true;
    const read = operations.current.issueRead();
    setHistoryLoading(!!project);
    if (project)
      void bridge.core
        .listHarnessRuns(project)
        .then((items) => {
          const merged = operations.current.mergeHistory(items, read);
          if (active && merged) {
            setRuns(merged);
            const selected = merged.find((item) => item.id === runId);
            if (selected?.quarantineReason) setRun((current) => (current?.id === selected.id ? selected : current));
            setHistoryError('');
          }
        })
        .catch((e) => {
          if (active) {
            setHistoryError(cleanErr(e));
          }
        })
        .finally(() => {
          if (active) setHistoryLoading(false);
        });
    return () => {
      active = false;
    };
  }, [project, historyReload, runId]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!runId) {
      setRun(null);
      setPollError('');
      return;
    }
    const poll = async () => {
      try {
        const read = operations.current.issueRead(runId);
        const next = await bridge.core.getHarnessRun(runId);
        if (!active) return;
        const quarantineWasKnown = operations.current.knownQuarantine(read.project, runId) !== null;
        const reconciled = operations.current.reconcileSelectedRun(next, read);
        if (!operations.current.isCurrentRead(read, true)) return;
        const clearedKnownQuarantine = quarantineWasKnown && !!reconciled && !reconciled.quarantineReason;
        setRun((current) => {
          if (!reconciled) return reconciled;
          if (reconciled.quarantineReason) return reconciled;
          if (clearedKnownQuarantine) return reconciled;
          return !current || current.id !== reconciled.id || reconciled.updatedAt >= current.updatedAt ? reconciled : current;
        });
        setPollError(next ? '' : 'Прогон не найден. Обновите историю');
        if (reconciled)
          setRuns(
            (items) =>
              items?.map((item) =>
                item.id === reconciled.id &&
                (reconciled.quarantineReason || clearedKnownQuarantine || reconciled.updatedAt >= item.updatedAt)
                  ? operations.current.acceptActionRun(reconciled)
                  : item,
              ) ?? items,
          );
      } catch (e) {
        if (active) setPollError(cleanErr(e));
      }
      if (active) timer = setTimeout(() => void poll(), 2000);
    };
    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [runId, selectionEpoch]);

  const dirty = !!draft && JSON.stringify(draft) !== saved;
  const quarantinedRunSelected = Boolean(run && run.id === runId && run.quarantineReason);
  const draftKey = draft ? `${project}\u0000${JSON.stringify(draft)}` : '';
  const programs = draft?.stages.filter((stage) => stage.kind === 'program') ?? [];
  let validation = '';
  if (draft) {
    try {
      buildWorkflow(draft);
    } catch (e) {
      validation = cleanErr(e);
    }
  }
  const previewReady = !draft?.edges || (!!preview && preview.key === draftKey && !preview.error);
  const previewError = preview?.key === draftKey ? preview.error : '';
  const invalidStageIds =
    previewError && draft ? draft.stages.filter((stage) => previewError.includes(stage.id)).map((stage) => stage.id) : [];
  const unsupportedGraphStages = draft?.edges
    ? draft.stages.filter(
        (stage) => stage.role !== 'checks' || stage.kind === 'agent' || (stage.kind === 'program' && stage.isolation !== 'trusted-host'),
      )
    : [];
  const runBounds = draft ? graphRunBounds(draft) : new Map<string, string>();
  const returnEdges =
    draft?.edges?.filter(
      (edge): edge is Extract<HarnessEdge, { maxReturns: number }> => 'maxReturns' in edge && typeof edge.maxReturns === 'number',
    ) ?? [];

  useEffect(() => {
    setPreview(null);
    if (!project || !draft || draft.edges === undefined) return;
    let active = true;
    const key = `${project}\u0000${JSON.stringify(draft)}`;
    try {
      const workflow = buildWorkflow(draft);
      void bridge.core
        .previewHarnessWorkflow(workflow)
        .then((order) => {
          if (active) setPreview({ key, order, error: '' });
        })
        .catch((e) => {
          if (active) setPreview({ key, order: [], error: cleanErr(e) });
        });
    } catch (e) {
      setPreview({ key, order: [], error: cleanErr(e) });
    }
    return () => {
      active = false;
    };
  }, [project, draft]);
  const selected = draft?.stages.find((stage) => stage.id === stageId);
  const updateStage = (stage: StageDraft) => {
    if (draft) setDraft({ ...draft, stages: draft.stages.map((item) => (item.id === stage.id ? stage : item)) });
  };
  const chooseProject = (path: string) => {
    if (operations.current.busy) return;
    if (path === project) return;
    if (dirty && !window.confirm('В сценарии есть несохранённые изменения. Открыть другой проект и отбросить их?')) return;
    operations.current.selectProject(path);
    setSelectionEpoch((n) => n + 1);
    setRunId('');
    setRun(null);
    setRuns(null);
    setHistoryError('');
    setPollError('');
    setRequest('');
    setProject(path);
  };
  const pickProject = async () => {
    try {
      const path = await bridge.pickFolder('Проект для сценария Harness');
      if (path && mounted.current) chooseProject(path);
    } catch (e) {
      setError(cleanErr(e));
    }
  };
  const addStage = () => {
    if (!draft) return;
    const stage: StageDraft = {
      id: crypto.randomUUID(),
      title: 'Новый этап',
      role: draft.edges === undefined ? 'executor' : 'checks',
      kind: 'external',
      seconds: '600',
      command: '',
      args: '[]',
      isolation: 'project-only',
      model: 'gpt-6.1-sol',
      effort: 'high',
      instructions: '',
      skills: '',
      tools: '',
    };
    setDraft({ ...draft, stages: [...draft.stages, stage] });
    setStageId(stage.id);
  };
  const moveStage = (offset: number) => {
    if (!draft) return;
    const stages = [...draft.stages];
    const index = stages.findIndex((stage) => stage.id === stageId);
    if (index < 0 || index + offset < 0 || index + offset >= stages.length) return;
    [stages[index], stages[index + offset]] = [stages[index + offset], stages[index]];
    setDraft({ ...draft, stages });
  };
  const deleteStage = () => {
    if (!draft) return;
    const next = removeStageAndEdges(draft, stageId);
    setDraft(next);
    setStageId(next.stages[0]?.id ?? '');
  };
  const acceptRun = (next: HarnessRun, operation: HarnessOperation, requireRun = false) => {
    if (!mounted.current || !operations.current.isCurrent(operation, requireRun) || (requireRun && next.id !== operation.runId)) return;
    operations.current.selectRun(next.id);
    setSelectionEpoch((n) => n + 1);
    const accepted = operations.current.acceptActionRun(next);
    setRun(accepted);
    setRunId(next.id);
    setRuns((items) => [accepted, ...(items ?? []).filter((item) => item.id !== next.id)]);
  };
  const finishOperation = (operation: HarnessOperation) => {
    if (operations.current.finish(operation) && mounted.current) setBusy(false);
  };
  const action = async (fn: (operation: HarnessOperation) => Promise<void>) => {
    if (operations.current.busy) return;
    const operation = operations.current.begin();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn(operation);
    } catch (e) {
      if (mounted.current && operations.current.isCurrent(operation)) setError(cleanErr(e));
    } finally {
      finishOperation(operation);
    }
  };
  const save = () =>
    action(async (operation) => {
      if (!draft) return;
      const next = workflowDraft(await bridge.core.saveHarnessWorkflow(operation.project, buildWorkflow(draft)));
      if (mounted.current && operations.current.isCurrent(operation)) {
        setDraft(next);
        setSaved(JSON.stringify(next));
        setNotice('Сценарий сохранён для следующих запусков');
      }
    });
  const start = () =>
    action(async (operation) => {
      if (!draft) return;
      const next = await bridge.core.startHarnessRun(operation.project, request.trim(), buildWorkflow(draft));
      if (mounted.current && operations.current.isCurrent(operation)) {
        acceptRun(next, operation);
        setNotice('Прогон создан с текущими параметрами');
      }
    });
  const submit = async (id: string, evidence: HarnessEvidence) => {
    const operation = operations.current.begin();
    setBusy(true);
    try {
      const next = await bridge.core.recordHarnessEvidence(operation.runId, id, evidence);
      acceptRun(next, operation, true);
    } finally {
      finishOperation(operation);
    }
  };

  return (
    <div className="screen harness-screen">
      <Topbar title="Сценарии" sub="Этапы проекта, запуск и подтверждённый ход работы">
        <Button icon={<FolderOpen size={15} />} disabled={busy || loading} onClick={() => void pickProject()}>
          Открыть проект
        </Button>
      </Topbar>
      <div className="scroll">
        <div className="harness-page">
          <section className="harness-project">
            <Field label="Проект">
              <Select
                ariaLabel="Проект сценария"
                disabled={busy || loading}
                value={project || undefined}
                placeholder="Выберите Git-проект"
                options={[
                  ...(project && !projects.some((item) => item.path === project) ? [{ value: project, label: project }] : []),
                  ...projects.map((item) => ({
                    value: item.path,
                    label: item.path.split(/[\\/]/).filter(Boolean).pop() ?? item.path,
                    hint: item.path,
                    disabled: !item.exists,
                  })),
                ]}
                onChange={chooseProject}
              />
            </Field>
            {project && <div className="harness-meta mono harness-wrap">{project}</div>}
          </section>
          {error && (
            <div className="harness-error" role="alert">
              {error}
              {project && !draft && <Button onClick={() => setReload((n) => n + 1)}>Повторить загрузку</Button>}
            </div>
          )}
          {notice && (
            <p className="harness-notice" role="status">
              {notice}
            </p>
          )}
          {!project ? (
            <Empty icon={<Workflow size={24} />} title="Выберите папку проекта">
              Сценарий и история сохраняются отдельно для каждого Git-проекта
            </Empty>
          ) : loading ? (
            <div className="center" role="status">
              <span className="spinner big" />
              <span>Загрузка сценария</span>
            </div>
          ) : (
            draft && (
              <>
                <section className="harness-workflow" aria-label="Редактор сценария">
                  <div className="harness-section-head">
                    <div>
                      <h2>Настройка этапов</h2>
                      <span className="harness-meta">{dirty ? 'Есть несохранённые изменения' : 'Сохранённый шаблон проекта'}</span>
                    </div>
                    <Button
                      icon={<Save size={15} />}
                      disabled={!!validation || !previewReady || !!previewError || (!dirty && !programs.length)}
                      busy={busy}
                      onClick={() => void save()}
                    >
                      {programs.length ? 'Сохранить и разрешить команды' : 'Сохранить сценарий'}
                    </Button>
                  </div>
                  <fieldset disabled={busy} className="harness-fieldset">
                    <div className="harness-workflow-modes">
                      <Button
                        disabled={busy}
                        icon={<Workflow size={15} />}
                        onClick={() => {
                          if (
                            dirty &&
                            !window.confirm(
                              'Заменить текущий черновик новым пустым графом проверок? Несохранённые изменения будут потеряны.',
                            )
                          )
                            return;
                          const next = newGraphDraft();
                          setDraft(next);
                          setStageId(next.stages[0]?.id ?? '');
                        }}
                      >
                        Новый граф проверок
                      </Button>
                      {draft.edges === undefined && canConvertLinearChecks(draft) && (
                        <Button
                          disabled={busy}
                          onClick={() => {
                            try {
                              const next = linearChecksToGraph(draft);
                              setDraft(next);
                              setStageId(next.stages[0]?.id ?? '');
                            } catch (e) {
                              setError(cleanErr(e));
                            }
                          }}
                        >
                          Преобразовать в граф
                        </Button>
                      )}
                    </div>
                    {draft.edges !== undefined && (
                      <aside className="harness-graph-warning" role="note" aria-label="Предупреждения об эффектах графа">
                        <p>
                          Параллельные ветви могут менять проект одновременно: эффекты команд могут пересекаться. Проверьте возможные
                          конфликты до разрешения команд
                        </p>
                        {returnEdges.length ? (
                          <div>
                            {returnEdges.map((edge) => (
                              <p key={`${edge.from}:${edge.to}`}>
                                После известного отказа на «{draft.stages.find((stage) => stage.id === edge.from)?.title ?? edge.from}»
                                участок будет повторён автоматически: до {edge.maxReturns} возвратов за весь прогон, не более{' '}
                                {runBounds.get(edge.from) ?? '6'} запусков для каждого его узла. Повтор может повторить побочные эффекты
                              </p>
                            ))}
                          </div>
                        ) : (
                          <p>В этом графе автоматических повторов после отказа нет</p>
                        )}
                      </aside>
                    )}
                    <Field label="Название сценария">
                      <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                    </Field>
                    {draft.edges !== undefined && (
                      <GraphEditor
                        draft={draft}
                        order={preview?.key === draftKey && !preview.error ? preview.order : draft.stages.map((stage) => stage.id)}
                        selectedId={stageId}
                        invalidIds={invalidStageIds}
                        invalidLayout={Boolean(previewError)}
                        onSelect={setStageId}
                        onChange={(edges) => setDraft({ ...draft, edges })}
                      />
                    )}
                    <div className="harness-editor-layout">
                      <div className="harness-stage-list">
                        <ol aria-label="Последовательность этапов">
                          {draft.stages.map((stage, i) => (
                            <li key={stage.id}>
                              <button
                                className={`harness-stage-choice ${stageId === stage.id ? 'is-on' : ''}`}
                                aria-pressed={stageId === stage.id}
                                onClick={() => setStageId(stage.id)}
                              >
                                <span className="harness-stage-index mono">{i + 1}</span>
                                <span>
                                  <strong>{stage.title || 'Без названия'}</strong>
                                  <small>
                                    {ROLE_OPTIONS.find((role) => role.value === stage.role)?.label} ·{' '}
                                    {KIND_OPTIONS.find((kind) => kind.value === stage.kind)?.label}
                                  </small>
                                </span>
                              </button>
                            </li>
                          ))}
                        </ol>
                        <Button icon={<Plus size={15} />} onClick={addStage}>
                          Добавить этап
                        </Button>
                      </div>
                      <div>
                        {selected ? (
                          <>
                            <div className="harness-stage-actions">
                              <span className="harness-meta">
                                Этап {draft.stages.indexOf(selected) + 1} из {draft.stages.length}
                              </span>
                              <Button
                                title="Переместить этап выше"
                                aria-label="Переместить этап выше"
                                icon={<ArrowUp size={15} />}
                                disabled={draft.stages.indexOf(selected) === 0}
                                onClick={() => moveStage(-1)}
                              />
                              <Button
                                title="Переместить этап ниже"
                                aria-label="Переместить этап ниже"
                                icon={<ArrowDown size={15} />}
                                disabled={draft.stages.indexOf(selected) === draft.stages.length - 1}
                                onClick={() => moveStage(1)}
                              />
                              <Button title="Удалить этап" aria-label="Удалить этап" icon={<Trash2 size={15} />} onClick={deleteStage} />
                            </div>
                            <StageEditor stage={selected} graph={draft.edges !== undefined} onChange={updateStage} />
                          </>
                        ) : (
                          <p className="harness-note">Добавьте этап, чтобы настроить его исполнение</p>
                        )}
                      </div>
                    </div>
                  </fieldset>
                  {!!programs.length && (
                    <section className="harness-commands" aria-label="Команды для разрешения">
                      <h3>Команды сценария</h3>
                      <p className="harness-note">
                        Сохранение явно разрешает перечисленные команды и аргументы для этого проекта. Доверенный хост выполняет их с
                        правами вашей учётной записи. Ограничения доступа проверяются отдельно; сохранение не снимает блокировку
                        неподдерживаемой изоляции.
                      </p>
                      {programs.map((stage) => (
                        <div key={stage.id}>
                          <div className="harness-meta">
                            {stage.title} · {stage.isolation === 'trusted-host' ? 'Доверенный хост' : 'Только проект'}
                            {draft.edges !== undefined && ` · не более ${runBounds.get(stage.id) ?? 6} запусков за прогон`}
                          </div>
                          <pre className="harness-output">
                            {stage.command}
                            {'\n'}
                            {stage.args}
                          </pre>
                        </div>
                      ))}
                    </section>
                  )}
                  {validation && (
                    <p className="harness-error" role="status">
                      {validation}
                    </p>
                  )}
                  {draft.edges !== undefined && !validation && !previewReady && !previewError && (
                    <p className="harness-note" role="status">
                      Проверка графа…
                    </p>
                  )}
                  {previewError && (
                    <p className="harness-error" role="alert">
                      Граф не прошёл проверку: {previewError}
                    </p>
                  )}
                  {!!unsupportedGraphStages.length && (
                    <p className="harness-error" role="status">
                      Запуск графа пока ограничен этапами роли «Проверки» с доверенной программой или внешним отчётом. Исправьте:{' '}
                      {unsupportedGraphStages.map((stage) => `${stage.title} (${stage.id})`).join(', ')}
                    </p>
                  )}
                </section>
                <section className="harness-launch">
                  <h2>Новый прогон</h2>
                  <Field label="Задача для этого запуска">
                    <TextArea
                      rows={4}
                      disabled={busy}
                      value={request}
                      onChange={(e) => setRequest(e.target.value)}
                      placeholder="Опишите результат и критерии проверки"
                    />
                  </Field>
                  <div className="harness-section-head">
                    <p className="harness-note">
                      Запускаются текущие параметры редактора. Новые и изменённые команды программы нужно сначала сохранить и разрешить.
                      Шаблон проекта изменится только после сохранения сценария
                    </p>
                    <Button
                      tone="primary"
                      icon={<Play size={15} />}
                      busy={busy}
                      disabled={
                        !!validation ||
                        !previewReady ||
                        !!previewError ||
                        !!unsupportedGraphStages.length ||
                        !request.trim() ||
                        quarantinedRunSelected
                      }
                      onClick={() => void start()}
                    >
                      Запустить
                    </Button>
                  </div>
                </section>
              </>
            )
          )}
          {project && (
            <section className="harness-history" aria-label="История прогонов">
              <div className="harness-section-head">
                <h2>История прогонов</h2>
                <Button disabled={busy || loading || historyLoading} onClick={() => setHistoryReload((n) => n + 1)}>
                  Обновить
                </Button>
              </div>
              {historyError && (
                <p className="harness-error" role="alert">
                  {historyError}
                </p>
              )}
              {pollError && (
                <p className="harness-error" role="alert">
                  {pollError}
                </p>
              )}
              {historyLoading && (
                <p className="harness-note" role="status">
                  Загрузка истории…
                </p>
              )}
              <div className="harness-history-layout">
                <div>
                  {!runs ? (
                    !historyLoading && <p className="harness-note">Список прогонов не загружен. Повторите обновление истории</p>
                  ) : !runs.length ? (
                    <p className="harness-note">Прогонов пока нет. Настройте этапы и запустите задачу</p>
                  ) : (
                    <div className="harness-run-list" aria-label="Прогоны">
                      {runs.map((item) => (
                        <button
                          key={item.id}
                          className={`harness-run-choice ${runId === item.id ? 'is-on' : ''}`}
                          disabled={busy}
                          onClick={() => {
                            operations.current.selectRun(item.id, true);
                            setSelectionEpoch((n) => n + 1);
                            setRun(operations.current.acceptActionRun(item));
                            setRunId(item.id);
                          }}
                        >
                          <strong>{item.request}</strong>
                          <span className={`harness-status ${item.quarantineReason ? 'is-quarantined' : `is-${item.status}`}`}>
                            {item.quarantineReason ? 'Карантин' : STATUS[item.status]}
                          </span>
                          <small>
                            {new Date(item.createdAt).toLocaleString('ru-RU')} ·{' '}
                            {item.quarantineReason
                              ? `последний сохранённый статус: ${STATUS[item.status]} (не подтверждён)`
                              : `цикл ${item.cycle}/6`}
                          </small>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {run && run.id === runId ? (
                  <RunDetails
                    run={run}
                    busy={busy}
                    submit={submit}
                    retry={() =>
                      void action(async (operation) => {
                        const next = await bridge.core.retryHarnessRun(operation.runId);
                        acceptRun(next, operation, true);
                      })
                    }
                  />
                ) : (
                  <p className="harness-note">Выберите прогон, чтобы увидеть этапы, вывод и отчёты</p>
                )}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
