import { useEffect, useRef, useState } from 'react';
import {
  indexHarnessExecutions,
  type HarnessEdge,
  type HarnessEvidence,
  type HarnessRun,
  type HarnessNotificationTarget,
  type ParticipationRequestRef,
  type InstructionProjection,
  type ProjectListItem,
} from '@purpleflow/core';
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
import { RunDetails, STATUS, runStatus } from './RunDetails';
import { InstructionDocuments, InstructionSelection, InstructionView } from './Instructions';
import { Schedules } from './Schedules';
import { ProgramAdapters } from './ProgramAdapters';
import { Notifications } from './Notifications';
import { ObservationHistoryFilters } from './ObservationHistoryFilters';
import { emptyObservationFilter, filterObservedRuns } from './observation-history';
import { openNotificationReference } from './notification-navigation';
import { prepareScheduleNavigation } from './schedule-navigation';
import { HarnessOperations, hasUnlimitedCycles, isOrdinaryRun, type HarnessOperation, type HarnessRequest } from './operations';

export function HarnessScreen({
  initialProject,
  target,
  navigation,
}: {
  initialProject?: string;
  target?: HarnessNotificationTarget;
  navigation?: number;
}) {
  const [project, setProject] = useState(initialProject ?? '');
  const [projects, setProjects] = useState<ProjectListItem[]>([]);
  const [draft, setDraft] = useState<WorkflowDraft | null>(null);
  const [saved, setSaved] = useState('');
  const [stageId, setStageId] = useState('');
  const [request, setRequest] = useState('');
  const [runs, setRuns] = useState<HarnessRun[] | null>(null);
  const [historyFilter, setHistoryFilter] = useState(emptyObservationFilter);
  const [notificationConnections, setNotificationConnections] = useState<{ id: string; name: string }[]>([]);
  const [notificationTarget, setNotificationTarget] = useState<HarnessNotificationTarget | null>(null);
  const completedNotificationFocus = useRef<HarnessNotificationTarget | null>(null);
  const incomingNavigation = useRef<unknown>(null);
  const [producerIds, setProducerIds] = useState<string[]>([]);
  useEffect(() => setProducerIds([]), [project]);
  const [producerRuns, setProducerRuns] = useState<{ project: string; items: HarnessRun[] }>({ project: '', items: [] });
  const [producerError, setProducerError] = useState('');
  const producerChoices = (producerRuns.project === project ? producerRuns.items : []).flatMap((item) => {
    if (item.quarantineReason || item.selection) return [];
    const attempt = item.attempts.at(-1);
    if (attempt?.cycle !== item.cycle) return [];
    return attempt.stages.flatMap((row) => {
      const stage = item.workflow.stages.find((s) => s.id === row.stageId);
      const record = row.agentExecution;
      return stage?.kind === 'agent' &&
        stage.role === 'executor' &&
        row.status === 'passed' &&
        !row.unknown &&
        row.assignment &&
        row.executionId &&
        record &&
        record.exitCode === 0 &&
        ((record.backend === 'core-issued-codex-v1' && record.stop === 'verified') ||
          (record.backend === 'purpleflow-codex-v1' && row.producerEligible === true)) &&
        record.runId === item.id &&
        record.executionId === row.executionId &&
        record.cycle === item.cycle
        ? [{ runId: item.id, executionId: row.executionId, title: item.request }]
        : [];
    });
  });
  const [runId, setRunId] = useState('');
  const [run, setRun] = useState<HarnessRun | null>(null);
  const [selectionEpoch, setSelectionEpoch] = useState(0);
  const [authorityRevision, setAuthorityRevision] = useState(0);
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
  const [instructionRevision, setInstructionRevision] = useState(0);
  const [instructionPreview, setInstructionPreview] = useState<{ key: string; value?: InstructionProjection; error?: string }>();
  const mounted = useRef(true);
  const operations = useRef(new HarnessOperations(initialProject ?? ''));
  const redrawAuthority = () => setAuthorityRevision((revision) => revision + 1);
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

  useEffect(() => {
    let active = true;
    setProducerRuns({ project, items: [] });
    setProducerError('');
    if (project)
      void bridge.core
        .listHarnessRuns(project, { scope: 'project-members' })
        .then((items) => {
          if (active) setProducerRuns({ project, items });
        })
        .catch((error) => {
          if (active) setProducerError(cleanErr(error));
        });
    return () => {
      active = false;
    };
  }, [project, historyReload]);

  // History is refreshed after actions. Only the selected run is polled, without overlapping requests.
  useEffect(() => {
    let active = true;
    const request = operations.current.issueRequest('list');
    setHistoryLoading(!!project);
    if (project)
      void bridge.core
        .listHarnessRuns(project)
        .then((items) => {
          const merged = operations.current.mergeHistory(items, request);
          if (active && merged) {
            setRuns(merged.runs);
            const selectedRunId = operations.current.selectedRunId;
            if (selectedRunId) setRun(operations.current.getRun(project, selectedRunId));
            if (merged.refreshRunIds.includes(selectedRunId)) setSelectionEpoch(operations.current.retrySelection());
            redrawAuthority();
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
  }, [project, historyReload]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!runId) {
      setRun(null);
      setPollError('');
      return;
    }
    const poll = async () => {
      const request = operations.current.issueRequest('get', runId);
      try {
        const next = await bridge.core.getHarnessRun(runId);
        if (!active) return;
        if (!next) {
          operations.current.failSelectionRead(request, 'Прогон не найден. Повторите проверку');
          setPollError('Прогон не найден. Повторите проверку');
          setRun(operations.current.getRun(project, runId));
          redrawAuthority();
        } else {
          const merged = operations.current.mergeSnapshot(next, request);
          if (!merged) {
            if (operations.current.selectionStatus === 'error') setPollError('Проверка вернула другой прогон. Повторите проверку');
            setRun(operations.current.getRun(project, runId));
            redrawAuthority();
          } else {
            setRun(merged.run);
            setRuns(operations.current.runsForProject(project));
            setPollError(merged.conflict ? 'Состояние изменилось между ответами. Выполняется новая проверка' : '');
            if (merged.conflict || (!merged.accepted && operations.current.selectionStatus === 'pending')) {
              setSelectionEpoch(operations.current.retrySelection());
            }
            redrawAuthority();
          }
        }
      } catch (e) {
        if (active) {
          operations.current.failSelectionRead(request, cleanErr(e));
          setPollError(cleanErr(e));
          setRun(operations.current.getRun(project, runId));
          redrawAuthority();
        }
      }
      if (active) timer = setTimeout(() => void poll(), 2000);
    };
    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [project, runId, selectionEpoch]);

  const dirty = !!draft && JSON.stringify(draft) !== saved;
  void authorityRevision;
  const selectionStatus = operations.current.selectionStatus;
  const selectionConfirmed = operations.current.isSelectionConfirmed(runId);
  const quarantinedRunSelected = !!runId && (operations.current.isQuarantined(project, runId) || !!run?.quarantineReason);
  const draftKey = draft ? `${project}\u0000${JSON.stringify(draft)}` : '';
  const instructionKey = `${draftKey}\u0000${request.trim()}\u0000${instructionRevision}`;
  const currentInstructions = instructionPreview?.key === instructionKey ? instructionPreview : undefined;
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
  useEffect(() => {
    if (!project || !draft) return;
    let active = true;
    try {
      const workflow = buildWorkflow(draft);
      void bridge.core
        .previewHarnessInstructions(project, request.trim(), workflow)
        .then((value) => {
          if (active) setInstructionPreview({ key: instructionKey, value });
        })
        .catch((error) => {
          if (active) setInstructionPreview({ key: instructionKey, error: cleanErr(error) });
        });
    } catch (error) {
      setInstructionPreview({ key: instructionKey, error: cleanErr(error) });
    }
    return () => {
      active = false;
    };
  }, [project, draft, request, instructionKey]);
  const selected = draft?.stages.find((stage) => stage.id === stageId);
  const updateStage = (stage: StageDraft) => {
    if (draft) setDraft({ ...draft, stages: draft.stages.map((item) => (item.id === stage.id ? stage : item)) });
  };
  const refreshSelection = () => {
    setPollError('');
    setSelectionEpoch(operations.current.retrySelection());
    redrawAuthority();
  };
  const scheduleSelection = operations.current.selectionRef();
  const prepareScheduleRun = () => {
    const navigation = prepareScheduleNavigation({
      operations: operations.current,
      selection: scheduleSelection,
      api: bridge.core,
      mounted: () => mounted.current,
      commit: (generation, id) => {
        setSelectionEpoch(generation);
        setError('');
        setRun(null);
        setRunId(id);
        setPollError('');
        setHistoryReload((revision) => revision + 1);
        redrawAuthority();
      },
      fail: (error) => setError(cleanErr(error)),
    });
    return (id: string) => {
      void navigation?.open(id);
    };
  };
  const chooseProject = (path: string) => {
    if (operations.current.busy) return false;
    if (path === project) return true;
    if (dirty && !window.confirm('В сценарии есть несохранённые изменения. Открыть другой проект и отбросить их?')) return false;
    operations.current.selectProject(path);
    setSelectionEpoch(operations.current.selectedGeneration);
    setRunId('');
    setRun(null);
    setRuns(null);
    setHistoryError('');
    setPollError('');
    setRequest('');
    setProject(path);
    setHistoryFilter(emptyObservationFilter());
    setNotificationTarget(null);
    redrawAuthority();
    return true;
  };
  useEffect(() => {
    let active = true;
    setNotificationConnections([]);
    if (project)
      void bridge.core
        .listProgramAdapters(project)
        .then((view) => {
          if (active)
            setNotificationConnections(
              view
                .filter(
                  (item) =>
                    !item.record.revoked &&
                    item.record.trusted &&
                    item.manifest.operations.some(
                      (operation) => operation.id === 'notify' && operation.access === 'write' && operation.capability === 'generic.notify',
                    ),
                )
                .map((item) => ({
                  id: item.record.connectionId,
                  name: `${item.manifest.title} (${item.record.connectionId.slice(0, 8)})`,
                })),
            );
        })
        .catch(() => {
          /* An unavailable connection stays unconfigured; no secret or implicit grant is created. */
        });
    return () => {
      active = false;
    };
  }, [project, historyReload]);
  useEffect(() => {
    if (!target || incomingNavigation.current === target || busy) return;
    incomingNavigation.current = target;
    if (!chooseProject(target.projectPath)) {
      setNotice('Переход к запросу отменён; текущий черновик сохранён.');
      return;
    }
    if (project !== target.projectPath) {
      incomingNavigation.current = null;
      return;
    }
    setNotificationTarget(target);
    if (!('runId' in target)) return;
    operations.current.selectRun(target.runId, true);
    setSelectionEpoch(operations.current.selectedGeneration);
    setRunId(target.runId);
    setRun(null);
    setPollError('');
    redrawAuthority();
    // The target is a main/Core-authorized reference. Project changes still use the existing dirty-draft guard.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, navigation, project, busy]);
  useEffect(() => {
    if (!notificationTarget || completedNotificationFocus.current === notificationTarget) return;
    if (!('runId' in notificationTarget)) {
      const element = document.getElementById(`harness-request-${notificationTarget.request.id}`);
      if (element) {
        element.scrollIntoView?.({ block: 'center' });
        completedNotificationFocus.current = notificationTarget;
      }
      return;
    }
    if (!run || run.id !== notificationTarget.runId || !selectionConfirmed) return;
    const attempt = run.attempts.find((item) => item.cycle === notificationTarget.cycle);
    const refs = indexHarnessExecutions(run);
    const index = attempt?.stages.findIndex((_row, index) => refs.get(attempt.cycle, index) === notificationTarget.executionId) ?? -1;
    if (index >= 0) {
      const element = document.getElementById(`harness-stage-${run.id}-${notificationTarget.cycle}-${index}`);
      if (element) {
        element.scrollIntoView?.({ block: 'center' });
        completedNotificationFocus.current = notificationTarget;
      }
    }
  }, [notificationTarget, run, selectionConfirmed]);
  const openNotification = async (ref: ParticipationRequestRef) => {
    await openNotificationReference({
      operations: operations.current,
      selection: operations.current.selectionRef(),
      ref,
      api: bridge.core,
      mounted: () => mounted.current,
      commit: (generation, next) => {
        setNotificationTarget(next);
        if (!('runId' in next)) return;
        setSelectionEpoch(generation);
        setRunId(next.runId);
        setRun(null);
        setPollError('');
        redrawAuthority();
      },
    });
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
  const acceptRun = (next: HarnessRun, operation: HarnessOperation, request: HarnessRequest, selectNewRun = false, requireRun = false) => {
    if (!mounted.current || !operations.current.isCurrent(operation, requireRun) || (requireRun && next.id !== operation.runId)) return;
    const merged = operations.current.mergeSnapshot(next, request);
    if (!merged) return;
    if (selectNewRun) {
      setSelectionEpoch(operations.current.selectRun(next.id, true));
      setRunId(next.id);
    }
    setRun(operations.current.getRun(operation.project, next.id) ?? merged.run);
    setRuns(operations.current.runsForProject(operation.project));
    if (merged.conflict) {
      setPollError('Ответы расходятся. Выполняется новая проверка');
      if (next.id === operations.current.selectedRunId) setSelectionEpoch(operations.current.retrySelection());
    }
    redrawAuthority();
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
      if (!currentInstructions?.value) throw new Error('Дождитесь итогового предпросмотра инструкций');
      if (!operations.current.isCurrentSelection(operation) || !operations.current.canStart()) {
        throw new Error('Сначала завершите проверку выбранного прогона');
      }
      const requestToken = operations.current.issueRequest('action');
      if (!operations.current.isCurrentSelection(operation) || !operations.current.canStart()) {
        throw new Error('Проверка выбранного прогона завершилась. Запустите действие ещё раз');
      }
      const next = await bridge.core
        .startHarnessRun(
          operation.project,
          request.trim(),
          buildWorkflow(draft),
          producerIds.length
            ? {
                producers: producerIds.map((id) => {
                  const choice = producerChoices.find((p) => p.executionId === id);
                  if (!choice) throw new Error('Выбранный производитель больше не подтверждён');
                  return { runId: choice.runId, executionId: choice.executionId };
                }),
              }
            : undefined,
          currentInstructions.value.digest,
        )
        .catch((error) => {
          setInstructionRevision((revision) => revision + 1);
          throw error;
        });
      if (mounted.current && operations.current.isCurrentSelection(operation)) {
        acceptRun(next, operation, requestToken, true);
        setNotice('Прогон создан с текущими параметрами');
      }
    });
  const submit = async (id: string, evidence: HarnessEvidence) => {
    if (!operations.current.canSubmitEvidence(id, evidence)) throw new Error('Сначала проверьте выбранный прогон и внешний executionId');
    const operation = operations.current.begin();
    setBusy(true);
    try {
      if (!operations.current.isCurrent(operation, true) || !operations.current.canSubmitEvidence(id, evidence)) {
        throw new Error('Выбор прогона изменился. Повторите проверку перед отправкой отчёта');
      }
      const request = operations.current.issueRequest('action', operation.runId);
      const next = await bridge.core.recordHarnessEvidence(operation.runId, id, evidence);
      acceptRun(next, operation, request, false, true);
    } finally {
      finishOperation(operation);
    }
  };
  const answerInstruction = async (cycle: number, executionId: string, questionId: string, revision: number, allowOnce: boolean) => {
    if (operations.current.busy || !operations.current.canOperateSelectedRun()) throw new Error('Сначала проверьте выбранный прогон');
    const operation = operations.current.begin();
    setBusy(true);
    try {
      if (!operations.current.isCurrent(operation, true) || !operations.current.canOperateSelectedRun(operation.runId))
        throw new Error('Выбор прогона изменился. Обновите вопрос перед ответом');
      const request = operations.current.issueRequest('action', operation.runId);
      const next = await bridge.core.answerHarnessInstructionQuestion(
        operation.project,
        operation.runId,
        cycle,
        executionId,
        questionId,
        revision,
        allowOnce,
      );
      acceptRun(next, operation, request, false, true);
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
                      {programs.some((stage) => !stage.adapterCall)
                        ? 'Сохранить и разрешить команды'
                        : programs.length
                          ? 'Сохранить привязку адаптера'
                          : 'Сохранить сценарий'}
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
                            <InstructionSelection
                              stage={selected}
                              projection={currentInstructions?.value?.stages.find((stage) => stage.id === selected.id)}
                              onChange={updateStage}
                            />
                            <InstructionDocuments
                              key={project}
                              project={project}
                              stageId={selected.id}
                              onSaved={() => setInstructionRevision((revision) => revision + 1)}
                            />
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
                            {stage.adapterCall ? JSON.stringify(stage.adapterCall, null, 2) : `${stage.command}\n${stage.args}`}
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
                  <details className="harness-snapshot" open>
                    <summary>Итог перед запуском: инструкции и источники</summary>
                    {currentInstructions?.error ? (
                      <p className="harness-error" role="alert">
                        {currentInstructions.error}
                      </p>
                    ) : currentInstructions?.value ? (
                      <InstructionView stages={currentInstructions.value.stages} workflow={buildWorkflow(draft)} />
                    ) : (
                      <p className="harness-meta" role="status">
                        Проверка итоговых инструкций…
                      </p>
                    )}
                    <Button disabled={busy} onClick={() => setInstructionRevision((revision) => revision + 1)}>
                      Обновить итог инструкций
                    </Button>
                  </details>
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
                        !currentInstructions?.value ||
                        !previewReady ||
                        !!previewError ||
                        !!unsupportedGraphStages.length ||
                        !request.trim() ||
                        !operations.current.canStart() ||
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
            <ProgramAdapters
              key={project}
              projectPath={project}
              api={bridge.core}
              onCreateStage={(stage) => {
                if (busy) return;
                if (dirty && !window.confirm('Заменить несохранённый черновик одноэтапным сценарием адаптера?')) return;
                setDraft(workflowDraft({ version: 1, name: `Операция: ${stage.title}`, stages: [stage] }));
                setStageId(stage.id);
                setNotice(
                  'Привязка операции добавлена в сценарий. Проверьте инструкции и вход, сохраните привязку, затем запустите прогон.',
                );
              }}
            />
          )}
          {project && (
            <Notifications project={project} api={bridge.core} connections={notificationConnections} openRequest={openNotification} />
          )}
          {project && (
            <Schedules
              project={project}
              api={bridge.core}
              historyApi={bridge.core}
              workflowDirty={dirty}
              prepareOpenRun={prepareScheduleRun}
            />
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
              {runId && (selectionStatus === 'pending' || selectionStatus === 'error') && (
                <div className="harness-note" role="status" aria-live="polite">
                  <span>
                    {selectionStatus === 'pending'
                      ? 'Проверяется выбранный прогон. До ответа запуск, повтор и внешние отчёты приостановлены.'
                      : `Проверка не подтверждена: ${pollError || 'повторите адресное чтение прогона'}`}
                  </span>
                  {selectionStatus === 'error' && <Button onClick={refreshSelection}>Повторить проверку</Button>}
                </div>
              )}
              {historyLoading && (
                <p className="harness-note" role="status">
                  Загрузка истории…
                </p>
              )}
              {producerError && (
                <p className="harness-error" role="alert">
                  Производители проекта: {producerError}
                </p>
              )}
              {producerChoices.length > 0 && (
                <fieldset disabled={busy}>
                  <legend>Производители совместной проверки</legend>
                  <p className="harness-note">
                    Выберите завершённые исполнения, затем запустите линейную проверку программой и внешний отчёт. Ядро повторно проверит
                    происхождение и права.
                  </p>
                  {producerChoices.map((choice) => (
                    <label key={choice.executionId}>
                      <input
                        type="checkbox"
                        checked={producerIds.includes(choice.executionId)}
                        onChange={(event) =>
                          setProducerIds((ids) =>
                            event.target.checked ? [...ids, choice.executionId] : ids.filter((id) => id !== choice.executionId),
                          )
                        }
                      />
                      {choice.title} · {choice.executionId}
                    </label>
                  ))}
                </fieldset>
              )}
              {runs && <ObservationHistoryFilters runs={runs} value={historyFilter} onChange={setHistoryFilter} />}
              <div className="harness-history-layout">
                <div>
                  {!runs ? (
                    !historyLoading && <p className="harness-note">Список прогонов не загружен. Повторите обновление истории</p>
                  ) : !runs.length ? (
                    <p className="harness-note">Прогонов пока нет. Настройте этапы и запустите задачу</p>
                  ) : (
                    <div className="harness-run-list" aria-label="Прогоны">
                      {filterObservedRuns(runs, historyFilter).map((item) => (
                        <button
                          key={item.id}
                          className={`harness-run-choice ${runId === item.id ? 'is-on' : ''}`}
                          disabled={busy}
                          onClick={() => {
                            operations.current.selectRun(item.id, true);
                            setSelectionEpoch(operations.current.selectedGeneration);
                            setRun(operations.current.getRun(project, item.id) ?? item);
                            setRunId(item.id);
                            setPollError('');
                            redrawAuthority();
                          }}
                        >
                          <strong>{item.request}</strong>
                          <span className={`harness-status ${item.quarantineReason ? 'is-quarantined' : `is-${item.status}`}`}>
                            {item.quarantineReason
                              ? 'Карантин'
                              : isOrdinaryRun(item) && item.status === 'passed'
                                ? 'Исполнение завершено'
                                : runStatus(item)}
                          </span>
                          <small>
                            {new Date(item.createdAt).toLocaleString('ru-RU')} ·{' '}
                            {item.quarantineReason
                              ? `последний сохранённый статус: ${STATUS[item.status]} (не подтверждён)`
                              : `цикл ${item.cycle}${hasUnlimitedCycles(item) ? '' : '/6'}`}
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
                    selectionReady={selectionConfirmed}
                    submit={submit}
                    answerInstruction={answerInstruction}
                    openArtifact={async (cycle, executionId, artifactIndex) => {
                      if (!operations.current.isSelectionConfirmed(run.id)) throw new Error('Сначала проверьте выбранный прогон');
                      await bridge.revealHarnessArtifact(run.id, cycle, executionId, artifactIndex);
                    }}
                    stop={() =>
                      void action(async (operation) => {
                        if (!operations.current.isCurrent(operation, true)) throw new Error('Выбор прогона изменился');
                        const requestToken = operations.current.issueRequest('action', operation.runId);
                        const next = await bridge.core.stopHarnessRun(operation.runId);
                        acceptRun(next, operation, requestToken, false, true);
                      })
                    }
                    retry={() =>
                      void action(async (operation) => {
                        if (!operations.current.isCurrent(operation, true) || !operations.current.canRetrySelectedRun(operation.runId)) {
                          throw new Error('Сначала проверьте выбранный прогон перед повтором');
                        }
                        const requestToken = operations.current.issueRequest('action', operation.runId);
                        if (!operations.current.isCurrent(operation, true) || !operations.current.canRetrySelectedRun(operation.runId)) {
                          throw new Error('Выбор прогона изменился. Повторите проверку');
                        }
                        const next = await bridge.core.retryHarnessRun(operation.runId);
                        acceptRun(next, operation, requestToken, false, true);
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
