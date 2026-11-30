export interface HarnessOperation {
  readonly project: string;
  readonly runId: string;
  readonly epoch: number;
}

/** A pending IPC reply may only update the project and run that requested it. */
export class HarnessOperations {
  private epoch = 0;
  private runId = '';
  private active: HarnessOperation | null = null;

  constructor(private project: string) {}

  get busy(): boolean {
    return this.active !== null;
  }

  selectProject(project: string): void {
    this.project = project;
    this.runId = '';
    this.epoch += 1;
  }

  selectRun(runId: string): void {
    this.runId = runId;
  }

  isSelectedRun(runId: string): boolean {
    return this.runId === runId;
  }

  begin(): HarnessOperation {
    if (this.active) throw new Error('Дождитесь завершения текущего действия');
    const operation = Object.freeze({ project: this.project, runId: this.runId, epoch: this.epoch });
    this.active = operation;
    return operation;
  }

  isCurrent(operation: HarnessOperation, requireRun = false): boolean {
    return operation.project === this.project && operation.epoch === this.epoch && (!requireRun || operation.runId === this.runId);
  }

  finish(operation: HarnessOperation): boolean {
    if (this.active !== operation) return false;
    this.active = null;
    return true;
  }
}
