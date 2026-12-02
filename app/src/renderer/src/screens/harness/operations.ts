import type { HarnessRun } from '@purpleflow/core';

export interface HarnessOperation {
  readonly project: string;
  readonly runId: string;
  readonly epoch: number;
  readonly selectionEpoch: number;
}

export interface HarnessRead {
  readonly project: string;
  readonly runId: string;
  readonly projectEpoch: number;
  readonly selectionEpoch: number;
  readonly sequence: number;
}

/** A pending IPC reply may only update the project and run that requested it. */
export class HarnessOperations {
  private epoch = 0;
  private selectionEpoch = 0;
  private readSequence = 0;
  private runId = '';
  private active: HarnessOperation | null = null;
  private readonly quarantines = new Map<string, { run: HarnessRun; cutoff: number }>();

  constructor(private project: string) {}

  get busy(): boolean {
    return this.active !== null;
  }

  selectProject(project: string): void {
    this.project = project;
    this.runId = '';
    this.epoch += 1;
    this.selectionEpoch += 1;
  }

  selectRun(runId: string, forceEpoch = false): void {
    if (forceEpoch || runId !== this.runId) this.selectionEpoch += 1;
    this.runId = runId;
  }

  issueRead(runId = ''): HarnessRead {
    this.readSequence += 1;
    return Object.freeze({
      project: this.project,
      runId,
      projectEpoch: this.epoch,
      selectionEpoch: this.selectionEpoch,
      sequence: this.readSequence,
    });
  }

  isCurrentRead(read: HarnessRead, requireSelectedRun = false): boolean {
    return (
      read.project === this.project &&
      read.projectEpoch === this.epoch &&
      (!requireSelectedRun || (read.runId === this.runId && read.selectionEpoch === this.selectionEpoch))
    );
  }

  /** Lists can add quarantine knowledge, but only a later selected get can reconcile it. */
  mergeHistory(items: HarnessRun[], read: HarnessRead) {
    if (!this.isCurrentRead(read)) return null;
    return items.map((item) => this.rememberOrOverlay(item));
  }

  /** A selected get issued after the latest quarantine observation is the sole clearing authority. */
  reconcileSelectedRun(run: HarnessRun | null, read: HarnessRead) {
    if (!this.isCurrentRead(read, true)) return null;
    const key = this.quarantineKey(read.project, run?.id ?? read.runId);
    if (!run) return this.quarantines.get(key)?.run ?? null;
    if (run.quarantineReason) {
      this.rememberOrOverlay(run);
      return this.quarantines.get(key)?.run ?? run;
    }
    const known = this.quarantines.get(key);
    if (!known) return run;
    if (read.sequence <= known.cutoff) return { ...run, quarantineReason: known.run.quarantineReason };
    this.quarantines.delete(key);
    return run;
  }

  /** Action replies are useful snapshots, but never clear a known quarantine. */
  acceptActionRun(run: HarnessRun) {
    return this.rememberOrOverlay(run);
  }

  knownQuarantine(project: string, runId: string) {
    return this.quarantines.get(this.quarantineKey(project, runId))?.run ?? null;
  }

  private rememberOrOverlay(run: HarnessRun) {
    const key = this.quarantineKey(this.project, run.id);
    if (run.quarantineReason) {
      this.quarantines.set(key, { run, cutoff: this.readSequence });
      return run;
    }
    const known = this.quarantines.get(key);
    return known ? { ...run, quarantineReason: known.run.quarantineReason } : run;
  }

  private quarantineKey(project: string, runId: string) {
    return `${project}\u0000${runId}`;
  }

  isSelectedRun(runId: string): boolean {
    return this.runId === runId;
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

  finish(operation: HarnessOperation): boolean {
    if (this.active !== operation) return false;
    this.active = null;
    return true;
  }
}
