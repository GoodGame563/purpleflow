import type { HarnessRun, HarnessStageResult } from '../model/harness.js';

export type ObservedStatus = HarnessStageResult['status'];
export type ObservedOperation = 'shell' | 'file-change' | 'web-search' | 'mcp' | 'program' | 'adapter';
export type HarnessToolObservation = {
  id: string;
  operation: ObservedOperation;
  phase: 'started' | 'completed';
  ok?: boolean;
};
export type HarnessToolCall = {
  id: string;
  operation: ObservedOperation;
  source: 'codex-lifecycle' | 'host-process';
  startedAt?: string;
  finishedAt?: string;
  status: 'running' | 'passed' | 'failed' | 'unknown';
};
export type HarnessObservation = {
  version: 1;
  epoch: string;
  complete: boolean;
  trackedAt: string;
  queuedAt?: string;
  /** Observed terminal write of this attempt, immutable across later retries. */
  attemptEndedAt?: string;
  lastObservedAt: string;
  lastActivityAt: string;
  current: { status: ObservedStatus; at: string };
  intervals: { status: ObservedStatus; from: string; to: string }[];
  tools: HarnessToolCall[];
};
type ObservedRow = HarnessStageResult & { observation?: HarnessObservation };
/** Host-created object identities and timestamps; never reconstruct this map from renderer/import data. */
export type HarnessQueueCreationWitness = ReadonlyMap<HarnessStageResult, string>;
type Interval = [number, number];
const timestamp = (at?: string) => (at === undefined ? NaN : Date.parse(at));
const terminal = (status: ObservedStatus) => !['pending', 'running', 'waiting'].includes(status);
const usageNumber = (value: number) => Number.isSafeInteger(value) && value >= 0;

function union(intervals: Interval[]): Interval[] {
  const sorted = intervals
    .filter(([from, to]) => Number.isFinite(from) && Number.isFinite(to) && to > from)
    .map(([from, to]): Interval => [from, to])
    .sort((a, b) => a[0] - b[0]);
  const result: Interval[] = [];
  for (const [from, to] of sorted) {
    const last = result.at(-1);
    if (last && last[1] >= from) last[1] = Math.max(last[1], to);
    else result.push([from, to]);
  }
  return result;
}
const length = (intervals: Interval[]) => intervals.reduce((sum, [from, to]) => sum + to - from, 0);

/** Wall time occupied by at least one active stage. Waiting concurrent with work is not added again. */
export function observedTimes(active: Interval[], waiting: Interval[]): { activeMs: number; waitOnlyMs: number } {
  const activeUnion = union(active);
  const waitingUnion = union(waiting);
  return {
    activeMs: length(activeUnion),
    waitOnlyMs: length(union([...activeUnion, ...waitingUnion])) - length(activeUnion),
  };
}

/** Called by the existing run writer, never by a getter. This adds facts, not execution authority. */
export function updateHarnessObservation(
  run: HarnessRun,
  at: string,
  processEpoch: string,
  createdRows?: HarnessQueueCreationWitness,
): void {
  const time = timestamp(at);
  if (!Number.isFinite(time) || !processEpoch) throw new Error('Invalid observation clock/epoch');
  for (const attempt of run.attempts) {
    if (attempt.cycle !== run.cycle) continue;
    const closing =
      !['running', 'waiting'].includes(run.status) &&
      attempt.stages.some((row) => (row as ObservedRow).observation !== undefined || createdRows?.has(row));
    for (const result of attempt.stages) {
      const row = result as ObservedRow;
      let observation = row.observation;
      if (observation?.attemptEndedAt !== undefined) continue;
      if (!observation) {
        const queuedAt = createdRows?.get(result);
        const created = queuedAt !== undefined && Number.isFinite(timestamp(queuedAt)) && timestamp(queuedAt) <= time;
        const freshPending = created && row.status === 'pending' && row.startedAt === undefined;
        // A pending status alone does not prove that this process created the row or observed its queue time.
        observation = row.observation = {
          version: 1,
          epoch: processEpoch,
          complete: freshPending,
          trackedAt: at,
          ...(created ? { queuedAt } : {}),
          lastObservedAt: at,
          lastActivityAt: at,
          current: { status: row.status, at: freshPending ? queuedAt : at },
          intervals: [],
          tools: [],
        };
      } else if (terminal(observation.current.status)) {
        // A terminal attempt is immutable even when another attempt is written after a restart.
        for (const tool of observation.tools) if (tool.status === 'running') tool.status = 'unknown';
        if (closing) observation.attemptEndedAt = at;
        continue;
      } else {
        const previousAt = timestamp(observation.lastObservedAt);
        const from = timestamp(observation.current.at);
        if (time < previousAt || !Number.isFinite(previousAt) || !Number.isFinite(from)) {
          observation.complete = false;
          observation.current = { status: row.status, at };
          observation.epoch = processEpoch;
        } else if (observation.epoch !== processEpoch) {
          // A dead process is not credited with work during downtime. The unobserved gap stays unknown.
          if (previousAt > from)
            observation.intervals.push({
              status: observation.current.status,
              from: observation.current.at,
              to: observation.lastObservedAt,
            });
          observation.complete = false;
          observation.epoch = processEpoch;
          observation.current = { status: row.status, at };
          for (const tool of observation.tools) if (tool.status === 'running') tool.status = 'unknown';
        } else if (observation.current.status !== row.status) {
          if (time > from) observation.intervals.push({ status: observation.current.status, from: observation.current.at, to: at });
          observation.current = { status: row.status, at };
          observation.lastActivityAt = at;
        }
        observation.lastObservedAt = at;
      }
      if (terminal(row.status)) for (const tool of observation.tools) if (tool.status === 'running') tool.status = 'unknown';
      const latestEvent = row.events?.at(-1)?.at;
      if (latestEvent && timestamp(latestEvent) > timestamp(observation.lastActivityAt) && timestamp(latestEvent) <= time)
        observation.lastActivityAt = latestEvent;
      if (closing) observation.attemptEndedAt = at;
    }
  }
}

/** The caller supplies only the trusted CLI lifecycle callback, never parsed stdout or display text. */
export function recordHarnessToolObservation(result: HarnessStageResult, event: HarnessToolObservation, at: string): void {
  const observation = (result as ObservedRow).observation;
  if (!observation || !Number.isFinite(timestamp(at))) return;
  if (!event.id || event.id.length > 200 || !['shell', 'file-change', 'web-search', 'mcp'].includes(event.operation)) return;
  let tool = observation.tools.find((candidate) => candidate.id === event.id);
  if (!tool) {
    tool = { id: event.id, operation: event.operation, source: 'codex-lifecycle', status: 'unknown' };
    observation.tools.push(tool);
  }
  if (tool.operation !== event.operation) return;
  if (event.phase === 'started') {
    if (terminal(result.status)) return;
    // A replay cannot reopen a finished call or replace its earliest observed start.
    tool.startedAt ??= at;
    if (!tool.finishedAt) tool.status = 'running';
  } else {
    tool.finishedAt ??= at;
    tool.status = event.ok === true ? 'passed' : event.ok === false ? 'failed' : 'unknown';
  }
  observation.lastActivityAt = at;
}

function intervals(row: ObservedRow, status: ObservedStatus, end: number | null): Interval[] {
  const observation = row.observation;
  if (!observation) return [];
  const result = observation.intervals
    .filter((entry) => entry.status === status)
    .map((entry): Interval => [timestamp(entry.from), end === null ? timestamp(entry.to) : Math.min(timestamp(entry.to), end)]);
  if (end !== null && observation.current.status === status && !terminal(status)) result.push([timestamp(observation.current.at), end]);
  return result;
}

export function projectHarnessRun(run: HarnessRun, now = Date.now()) {
  const end = ['running', 'waiting'].includes(run.status) ? now : timestamp(run.updatedAt);
  const active: Interval[] = [];
  const waiting: Interval[] = [];
  const scripted: Interval[] = [];
  const stages = new Map(run.workflow.stages.map((stage) => [stage.id, stage]));
  const rows = run.attempts.flatMap((attempt) =>
    attempt.stages.map((result, index) => {
      const row = result as ObservedRow;
      const stage = stages.get(row.stageId);
      const sealed = timestamp(row.observation?.attemptEndedAt);
      const rowEnd = Number.isFinite(sealed) ? Math.min(end, sealed) : attempt.cycle === run.cycle ? end : null;
      const work = intervals(row, 'running', rowEnd);
      const wait = intervals(row, 'waiting', rowEnd);
      const queued = intervals(row, 'pending', rowEnd);
      active.push(...work);
      waiting.push(...wait, ...queued);
      if (stage?.kind === 'program') scripted.push(...work);
      const observed = observedTimes(work, wait);
      const queuedAt = row.observation?.queuedAt;
      const queueKnown = Number.isFinite(timestamp(queuedAt));
      // A measured terminal row has no open interval to extend, even when its attempt boundary was never captured.
      const closedRow =
        terminal(row.status) && row.observation?.current.status === row.status && Number.isFinite(timestamp(row.observation.current.at));
      const complete = row.observation?.complete === true && queueKnown && (rowEnd !== null || closedRow);
      const finished = timestamp(row.finishedAt);
      const elapsedEnd = Number.isFinite(finished) ? Math.min(finished, rowEnd ?? finished) : rowEnd;
      const receipt = row.agentExecution?.backend === 'purpleflow-codex-v1' ? row.agentExecution : undefined;
      const usage = receipt?.usage;
      const knownUsage =
        usage && [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(usageNumber) && usage.input + usage.output > 0
          ? { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite }
          : null;
      const processMs = row.durationMs ?? receipt?.terminal.durationMs ?? null;
      const tools = (row.observation?.tools ?? []).map((tool): HarnessToolCall & { durationMs: number | null } => ({
        ...tool,
        status: terminal(row.status) && tool.status === 'running' ? 'unknown' : tool.status,
        durationMs:
          tool.startedAt && tool.finishedAt && timestamp(tool.finishedAt) >= timestamp(tool.startedAt)
            ? timestamp(tool.finishedAt) - timestamp(tool.startedAt)
            : null,
      }));
      // Program duration is a real host receipt. It is not inferred from a permission list or raw log.
      if (stage?.kind === 'program' && !stage.adapterCall && row.tools.length > 0 && row.durationMs !== undefined) {
        tools.push({
          id: row.executionId ?? 'host-process',
          operation: 'program',
          source: 'host-process',
          // Stage timestamps may include instruction/preflight waits; they are not tool timestamps.
          status: row.unknown ? 'unknown' : row.status === 'passed' ? 'passed' : row.status === 'failed' ? 'failed' : 'unknown',
          durationMs: row.durationMs,
        });
      }
      return {
        cycle: attempt.cycle,
        index,
        stageId: row.stageId,
        executionId: row.executionId,
        kind: stage?.kind ?? 'external',
        status: row.status,
        queuedAt: queueKnown ? queuedAt : undefined,
        trackedAt: row.observation?.trackedAt,
        startedAt: row.startedAt,
        lastActivityAt: row.observation?.lastActivityAt,
        finishedAt: row.finishedAt,
        complete,
        elapsedMs:
          row.startedAt && Number.isFinite(timestamp(row.startedAt)) && elapsedEnd !== null && elapsedEnd >= timestamp(row.startedAt)
            ? elapsedEnd - timestamp(row.startedAt)
            : null,
        activeMs: complete ? observed.activeMs : null,
        waitOnlyMs: complete ? observed.waitOnlyMs : null,
        queuedMs: complete ? length(union(queued)) : null,
        observedActiveMs: observed.activeMs,
        processMs: stage?.kind === 'program' && stage.adapterCall ? null : processMs,
        adapterServiceMs: stage?.kind === 'program' && stage.adapterCall ? (row.durationMs ?? null) : null,
        tools,
        internalToolsKnown: tools.length > 0,
        usage: knownUsage,
        usageSource: receipt ? 'Codex CLI' : null,
        modelCalls: null,
        cost: typeof usage?.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0 ? usage.costUsd : null,
        costSource: typeof usage?.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0 ? 'Codex CLI · USD' : null,
      };
    }),
  );
  const observed = observedTimes(active, waiting);
  const complete = rows.every((row) => row.complete);
  return {
    rows,
    elapsedMs: Number.isFinite(end) && Number.isFinite(timestamp(run.createdAt)) ? Math.max(0, end - timestamp(run.createdAt)) : null,
    activeMs: complete ? observed.activeMs : null,
    waitOnlyMs: complete ? observed.waitOnlyMs : null,
    observedActiveMs: observed.activeMs,
    scriptShare: complete && observed.activeMs > 0 ? length(union(scripted)) / observed.activeMs : null,
    modelCalls: null,
    cost: null,
    knownToolCalls: rows.reduce((count, row) => count + row.tools.length, 0),
  };
}
export type HarnessRunObservationView = ReturnType<typeof projectHarnessRun>;

/** Closed, anonymized export: no request, free text, model config, paths, IDs, logs or artifact contents. */
export function exportHarnessObservation(run: HarnessRun, now = Date.now()) {
  const view = projectHarnessRun(run, now);
  return {
    version: 1,
    status: run.status,
    elapsedMs: view.elapsedMs,
    activeMs: view.activeMs,
    waitOnlyMs: view.waitOnlyMs,
    scriptShare: view.scriptShare,
    modelCalls: null,
    cost: null,
    rows: view.rows.map((row, index) => ({
      stage: index + 1,
      cycle: row.cycle,
      kind: row.kind,
      status: row.status,
      complete: row.complete,
      elapsedMs: row.elapsedMs,
      activeMs: row.activeMs,
      waitOnlyMs: row.waitOnlyMs,
      queuedMs: row.queuedMs,
      processMs: row.processMs,
      usage: row.usage,
      usageSource: row.usageSource,
      modelCalls: null,
      cost: row.cost,
      costSource: row.costSource,
      tools: row.tools.map((tool, toolIndex) => ({
        call: toolIndex + 1,
        operation: tool.operation,
        status: tool.status,
        durationMs: tool.durationMs,
      })),
    })),
  };
}
