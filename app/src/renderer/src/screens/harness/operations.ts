import type { HarnessEvidence, HarnessRun } from '@purpleflow/core';

export const hasUnknownAdapterOutcome = (run: HarnessRun): boolean =>
  run.attempts.some((attempt) => attempt.stages.some((row) => Boolean(row.adapterOperationKey && row.unknown)));

export const isOrdinaryRun = (run: HarnessRun): boolean =>
  run.workflow.version === 1 &&
  run.workflow.stages.length === 1 &&
  run.workflow.stages[0].kind === 'agent' &&
  run.workflow.stages[0].runtime?.kind === 'purpleflow';

/** Cycle policy only: joint success is not ordinary executor completion. */
export const hasUnlimitedCycles = (run: HarnessRun): boolean =>
  isOrdinaryRun(run) ||
  (run.workflow.version === 1 &&
    Boolean(run.joint && run.selection) &&
    run.workflow.stages.length === 2 &&
    run.workflow.stages[0].kind === 'program' &&
    run.workflow.stages[0].role === 'checks' &&
    run.workflow.stages[0].isolation === 'trusted-host' &&
    run.workflow.stages[1].kind === 'external');

export interface HarnessOperation {
  readonly project: string;
  readonly runId: string;
  readonly epoch: number;
  readonly selectionEpoch: number;
}

export interface HarnessRequest {
  readonly project: string;
  readonly runId: string;
  readonly projectEpoch: number;
  readonly selectionEpoch: number;
  readonly sequence: number;
  readonly kind: 'list' | 'get' | 'action';
}

export interface HarnessSelectionRef {
  readonly project: string;
  readonly projectEpoch: number;
  readonly selectionEpoch: number;
}

export interface HarnessNavigationRef extends HarnessSelectionRef {
  readonly sequence: number;
}

interface SnapshotRecord {
  run: HarnessRun;
  sequence: number;
}

interface QuarantineRecord {
  reason: string;
  run: HarnessRun;
  cutoff: number;
}

export interface SnapshotMerge {
  run: HarnessRun;
  accepted: boolean;
  conflict: boolean;
  selectionConfirmed: boolean;
}

/** Tracks IPC causality and selected-run authority for one renderer session. */
export class HarnessOperations {
  private epoch = 0;
  private selectionEpoch = 0;
  private requestSequence = 0;
  private navigationSequence = 0;
  private runId = '';
  private confirmedSelectionEpoch = -1;
  private selectionError = '';
  private active: HarnessOperation | null = null;
  private readonly snapshots = new Map<string, SnapshotRecord>();
  private readonly quarantines = new Map<string, QuarantineRecord>();

  constructor(private project: string) {}

  get busy(): boolean {
    return this.active !== null;
  }

  get selectedRunId(): string {
    return this.runId;
  }

  get selectedProject(): string {
    return this.project;
  }

  get selectedGeneration(): number {
    return this.selectionEpoch;
  }

  selectionRef(): HarnessSelectionRef {
    return Object.freeze({ project: this.project, projectEpoch: this.epoch, selectionEpoch: this.selectionEpoch });
  }

  isCurrentSelectionRef(ref: HarnessSelectionRef): boolean {
    return ref.project === this.project && ref.projectEpoch === this.epoch && ref.selectionEpoch === this.selectionEpoch;
  }

  issueNavigation(selection: HarnessSelectionRef): HarnessNavigationRef | null {
    if (!this.isCurrentSelectionRef(selection)) return null;
    return Object.freeze({ ...selection, sequence: ++this.navigationSequence });
  }

  isCurrentNavigation(ref: HarnessNavigationRef): boolean {
    return this.isCurrentSelectionRef(ref) && ref.sequence === this.navigationSequence;
  }

  get selectionStatus(): 'none' | 'pending' | 'error' | 'quarantined' | 'confirmed' {
    if (!this.runId) return 'none';
    if (this.quarantines.has(this.key(this.project, this.runId))) return 'quarantined';
    if (this.confirmedSelectionEpoch === this.selectionEpoch) return 'confirmed';
    return this.selectionError ? 'error' : 'pending';
  }

  selectProject(project: string): void {
    this.project = project;
    this.runId = '';
    this.epoch += 1;
    this.selectionEpoch += 1;
    this.confirmedSelectionEpoch = -1;
    this.selectionError = '';
  }

  selectRun(runId: string, forceEpoch = false): number {
    if (forceEpoch || runId !== this.runId) {
      this.selectionEpoch += 1;
      this.confirmedSelectionEpoch = -1;
      this.selectionError = '';
    }
    this.runId = runId;
    return this.selectionEpoch;
  }

  retrySelection(): number {
    if (!this.runId) return this.selectionEpoch;
    this.selectionEpoch += 1;
    this.confirmedSelectionEpoch = -1;
    this.selectionError = '';
    return this.selectionEpoch;
  }

  issueRequest(kind: HarnessRequest['kind'], runId = ''): HarnessRequest {
    this.requestSequence += 1;
    return Object.freeze({
      project: this.project,
      runId,
      projectEpoch: this.epoch,
      selectionEpoch: this.selectionEpoch,
      sequence: this.requestSequence,
      kind,
    });
  }

  isCurrentRequest(request: HarnessRequest, requireSelectedRun = false): boolean {
    return (
      request.project === this.project &&
      request.projectEpoch === this.epoch &&
      (!requireSelectedRun || (request.runId === this.runId && request.selectionEpoch === this.selectionEpoch && request.runId !== ''))
    );
  }

  isSelectionConfirmed(runId = this.runId): boolean {
    return (
      !!runId &&
      runId === this.runId &&
      this.confirmedSelectionEpoch === this.selectionEpoch &&
      !this.quarantines.has(this.key(this.project, runId))
    );
  }

  canStart(): boolean {
    return !this.runId || this.isSelectionConfirmed();
  }

  canOperateSelectedRun(runId = this.runId): boolean {
    return this.isSelectionConfirmed(runId);
  }

  canSubmitEvidence(stageId: string, evidence: HarnessEvidence): boolean {
    if (!this.canOperateSelectedRun()) return false;
    const run = this.getRun(this.project, this.runId);
    if (!run || run.stop || evidence.cycle !== run.cycle) return false;
    if (run.status !== 'waiting' && !(run.workflow.version === 2 && run.status === 'running')) return false;
    const stage = run.workflow.stages.find((item) => item.id === stageId);
    if (!stage || stage.kind !== 'external') return false;
    const attempt = run.attempts.find((item) => item.cycle === run.cycle);
    const result = attempt?.stages.find((item) => item.stageId === stageId && item.status === 'waiting');
    if (!result) return false;
    return result.executionId ? evidence.executionId === result.executionId : !evidence.executionId;
  }

  canRetrySelectedRun(runId = this.runId): boolean {
    if (!this.canOperateSelectedRun(runId)) return false;
    const run = this.getRun(this.project, runId);
    return Boolean(
      run &&
      (run.status === 'failed' || run.status === 'blocked' || (run.status === 'interrupted' && run.workflow.version !== 2)) &&
      !(run.joint && (run.joint.phase === 'issued' || run.status === 'interrupted')) &&
      !hasUnknownAdapterOutcome(run) &&
      (hasUnlimitedCycles(run) || run.cycle < 6),
    );
  }

  mergeSnapshot(run: HarnessRun, request: HarnessRequest): SnapshotMerge | null {
    if (!this.isCurrentRequest(request)) return null;
    if (request.runId && run.id !== request.runId) {
      if (run.quarantineReason) this.observeQuarantine(this.key(request.project, run.id), run);
      if (request.kind === 'get' && this.isCurrentRequest(request, true)) this.failSelectionRead(request, 'Проверка вернула другой прогон');
      return null;
    }

    const key = this.key(request.project, run.id);
    if (run.quarantineReason) this.observeQuarantine(key, run);
    if (
      (request.kind === 'get' && !this.isCurrentRequest(request, true)) ||
      (request.kind === 'action' && request.runId && !this.isCurrentRequest(request, true))
    ) {
      return { run: this.getRun(request.project, run.id) ?? run, accepted: false, conflict: false, selectionConfirmed: false };
    }

    const incomingTime = this.timestamp(run.updatedAt);
    const previous = this.snapshots.get(key);
    let accepted = !previous;
    let conflict = false;
    if (previous) {
      const timeOrder = this.compareTime(incomingTime, this.timestamp(previous.run.updatedAt));
      const sequenceOrder = Math.sign(request.sequence - previous.sequence);
      conflict = (timeOrder < 0 && sequenceOrder > 0) || (timeOrder > 0 && sequenceOrder < 0);
      if (!conflict) accepted = timeOrder > 0 || (timeOrder === 0 && sequenceOrder > 0);
    }

    if (conflict) {
      if (this.isCurrentRequest(request, true)) this.revokeSelection('Нужно повторно сверить состояние прогона');
    } else if (accepted) {
      const { quarantineReason: _reason, ...ordinaryRun } = run;
      this.snapshots.set(key, { run: ordinaryRun as HarnessRun, sequence: request.sequence });
    }

    const known = this.quarantines.get(key);
    let selectionConfirmed = false;
    const currentAddressedGet = request.kind === 'get' && this.isCurrentRequest(request, true) && request.runId === run.id;
    if (!conflict && accepted && currentAddressedGet && !run.quarantineReason) {
      if (known && request.sequence > known.cutoff) this.quarantines.delete(key);
      if (!this.quarantines.has(key)) {
        this.confirmedSelectionEpoch = this.selectionEpoch;
        this.selectionError = '';
        selectionConfirmed = true;
      }
    }

    return {
      run: this.getRun(request.project, run.id) ?? run,
      accepted,
      conflict,
      selectionConfirmed,
    };
  }

  mergeHistory(items: HarnessRun[], request: HarnessRequest): { runs: HarnessRun[]; refreshRunIds: string[] } | null {
    if (request.kind !== 'list' || !this.isCurrentRequest(request)) return null;
    const refreshRunIds = new Set<string>();
    const listedIds = new Set<string>();
    for (const item of items) {
      listedIds.add(item.id);
      const merged = this.mergeSnapshot(item, request);
      if (merged?.conflict && item.id === this.runId) refreshRunIds.add(item.id);
    }
    const projectPrefix = `${request.project}\u0000`;
    for (const key of this.snapshots.keys()) if (key.startsWith(projectPrefix)) listedIds.add(key.slice(projectPrefix.length));
    const runs = [...listedIds]
      .map((id) => this.getRun(request.project, id))
      .filter((run): run is HarnessRun => run !== null)
      .sort((a, b) => this.timestamp(b.createdAt) - this.timestamp(a.createdAt));
    return { runs, refreshRunIds: [...refreshRunIds] };
  }

  failSelectionRead(request: HarnessRequest, message: string): boolean {
    if (!this.isCurrentRequest(request, true)) return false;
    this.confirmedSelectionEpoch = -1;
    this.selectionError = message;
    return true;
  }

  runsForProject(project: string): HarnessRun[] {
    const prefix = `${project}\u0000`;
    return [...this.snapshots.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => this.getRun(project, key.slice(prefix.length)))
      .filter((run): run is HarnessRun => run !== null)
      .sort((a, b) => this.timestamp(b.createdAt) - this.timestamp(a.createdAt));
  }

  getRun(project: string, runId: string): HarnessRun | null {
    const record = this.snapshots.get(this.key(project, runId));
    if (!record) return this.quarantines.get(this.key(project, runId))?.run ?? null;
    const quarantine = this.quarantines.get(this.key(project, runId));
    return quarantine ? { ...record.run, quarantineReason: quarantine.reason } : record.run;
  }

  isQuarantined(project: string, runId: string): boolean {
    return this.quarantines.has(this.key(project, runId));
  }

  begin(): HarnessOperation {
    if (this.active) throw new Error('Дождитесь завершения текущего действия');
    const operation = Object.freeze({
      project: this.project,
      runId: this.runId,
      epoch: this.epoch,
      selectionEpoch: this.selectionEpoch,
    });
    this.active = operation;
    return operation;
  }

  isCurrent(operation: HarnessOperation, requireRun = false): boolean {
    return (
      operation.project === this.project &&
      operation.epoch === this.epoch &&
      (!requireRun || (operation.runId === this.runId && operation.selectionEpoch === this.selectionEpoch))
    );
  }

  isCurrentSelection(operation: HarnessOperation): boolean {
    return this.isCurrent(operation) && operation.selectionEpoch === this.selectionEpoch;
  }

  finish(operation: HarnessOperation): boolean {
    if (this.active !== operation) return false;
    this.active = null;
    return true;
  }

  private observeQuarantine(key: string, run: HarnessRun) {
    this.quarantines.set(key, { reason: run.quarantineReason!, run, cutoff: this.requestSequence });
    if (key === this.key(this.project, this.runId)) this.revokeSelection('Прогон в карантине');
  }

  private revokeSelection(message: string) {
    this.confirmedSelectionEpoch = -1;
    this.selectionError = message;
  }

  private key(project: string, runId: string) {
    return `${project}\u0000${runId}`;
  }

  private timestamp(value: string) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private compareTime(left: number, right: number) {
    return Math.sign(left - right);
  }
}
