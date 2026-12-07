import type { HarnessInstructionAnalysis, HarnessInstructionAnalysisContext } from './harness-instruction-analysis.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonical } from '../adapters/schema.js';
import type { HarnessRun, HarnessStage, HarnessStageResult, HarnessWorkflow } from '../model/harness.js';
import type { ProjectMembersService } from './project-members.js';
import type {
  InstructionAction,
  InstructionDocumentInput,
  InstructionGate,
  InstructionProjection,
  InstructionService,
  InstructionSnapshot,
} from './instructions.js';

export type HarnessDocumentInput = Omit<InstructionDocumentInput, 'owner'>;
export interface HarnessInstructionPort {
  capture(
    projectPath: string,
    runId: string,
    cycle: number,
    request: string,
    workflow: HarnessWorkflow,
    expectedDigest?: string,
  ): Promise<string>;
  snapshot(projectPath: string, run: HarnessRun, cycle: number): Promise<InstructionSnapshot | null>;
  check(
    run: HarnessRun,
    stage: HarnessStage,
    row: HarnessStageResult,
    context?: HarnessInstructionAnalysisContext,
  ): Promise<InstructionGate>;
  guard(run: HarnessRun, stage: HarnessStage, row: HarnessStageResult, finalize: () => boolean): InstructionGate;
  executionText(run: HarnessRun, stage: HarnessStage, row: HarnessStageResult): string;
  /** Existing, exact pending formal question only; no capture, analysis or consume. */
  pendingWait?(run: HarnessRun, stage: HarnessStage, row: HarnessStageResult): Promise<boolean>;
  answer(
    projectPath: string,
    run: HarnessRun,
    cycle: number,
    executionId: string,
    questionId: string,
    revision: number,
    allowOnce: boolean,
  ): Promise<number>;
}
const samePath = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Owner API and private launch binding share the verified physical project identity. */
export class HarnessInstructions implements HarnessInstructionPort {
  constructor(
    private readonly members: () => ProjectMembersService,
    private readonly store: () => InstructionService,
    private readonly prepareLaunchProject?: (projectPath: string) => Promise<void>,
    private readonly analyze?: HarnessInstructionAnalysis,
    private readonly existingDataAvailable: (snapshotId?: string) => boolean = () => true,
  ) {}

  private async inProject<T>(projectPath: string, fn: (projectId: string) => T): Promise<T> {
    if (!path.isAbsolute(projectPath)) throw new Error('Registered physical project required');
    const root = fs.realpathSync.native(projectPath);
    if (!samePath(path.resolve(projectPath), root)) throw new Error('Physical project path required');
    const members = this.members();
    const matches = members.listProjectMembers().filter((project) => project.members.some((member) => samePath(member.root, root)));
    if (matches.length !== 1) throw new Error('Registered project is missing or ambiguous');
    return members.withProjectAuthority(matches[0].projectId, ({ project }) => {
      const selected = project.members.filter((member) => samePath(member.root, root));
      if (selected.length !== 1) throw new Error('Project member changed');
      members.verifyMember(selected[0]);
      return fn(project.projectId);
    });
  }

  /** Polling never takes the authority writer lock. Verify physical identity,
   * then reread the registry fingerprint before publishing the frozen result. */
  private readProject<T>(projectPath: string, fn: (projectId: string) => T, snapshotId?: string): T {
    if (!path.isAbsolute(projectPath)) throw new Error('Registered physical project required');
    const root = fs.realpathSync.native(projectPath);
    if (!samePath(path.resolve(projectPath), root)) throw new Error('Physical project path required');
    const members = this.members();
    const before = members.listProjectMembers();
    const matches = before.filter((project) => project.members.some((member) => samePath(member.root, root)));
    if (matches.length !== 1) throw new Error('Registered project is missing or ambiguous');
    const selected = matches[0].members.filter((member) => samePath(member.root, root));
    if (selected.length !== 1) throw new Error('Project member changed');
    members.verifyMember(selected[0]);
    if (!this.existingDataAvailable(snapshotId)) throw new Error('Existing instruction registry is unavailable');
    const result = fn(matches[0].projectId);
    if (JSON.stringify(members.listProjectMembers()) !== JSON.stringify(before) || !samePath(fs.realpathSync.native(projectPath), root))
      throw new Error('Project membership changed during instruction read');
    members.verifyMember(selected[0]);
    if (JSON.stringify(members.listProjectMembers()) !== JSON.stringify(before))
      throw new Error('Project identity changed during instruction read');
    return result;
  }

  private input(project: string, order: string, workflow: HarnessWorkflow) {
    return {
      project,
      order,
      plan: JSON.stringify(workflow),
      stages: workflow.stages.map((stage) => ({
        id: stage.id,
        enabled: stage.instructionChoice?.enabled ?? [],
        disabled: stage.instructionChoice?.disabled ?? [],
        extra: stage.instructionChoice?.extra ?? '',
        base:
          stage.kind === 'program' ? '' : stage.kind === 'agent' && stage.runtime ? stage.runtime.instructions : stage.profile.instructions,
        tools: stage.kind === 'program' ? [] : stage.profile.tools,
        skills: stage.kind === 'program' ? [] : stage.profile.skills,
      })),
    };
  }

  documents(projectPath: string) {
    return this.inProject(projectPath, (project) => ({ revision: this.store().revision, documents: this.store().listDocuments(project) }));
  }

  saveDocument(projectPath: string, revision: number, input: HarnessDocumentInput) {
    if (input.level === 'stage' && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(input.stage ?? ''))
      throw new Error('Invalid Harness instruction stage ID');
    return this.inProject(projectPath, (project) =>
      this.store().saveDocument(revision, {
        ...input,
        owner: input.level === 'global' ? 'global' : project,
      }),
    );
  }

  preview(projectPath: string, request: string, workflow: HarnessWorkflow): Promise<InstructionProjection> {
    return this.inProject(projectPath, (project) => this.store().preview(this.input(project, request, workflow)));
  }

  async capture(projectPath: string, runId: string, cycle: number, request: string, workflow: HarnessWorkflow, expectedDigest?: string) {
    // Both owner starts and the already-authorized scheduled claim use prepare().
    // Register the exact legacy physical root before snapshot binding, never on a read.
    await this.prepareLaunchProject?.(projectPath);
    return this.inProject(projectPath, (project) => {
      const input = this.input(project, request, workflow);
      if (expectedDigest !== undefined && this.store().preview(input).digest !== expectedDigest)
        throw new Error('Инструкции изменились после предпросмотра. Обновите итог перед запуском.');
      return this.store().createSnapshot(this.store().revision, { ...input, attempt: `${runId}:${cycle}` }).id;
    });
  }

  private action(run: HarnessRun, stage: HarnessStage, row: HarnessStageResult): InstructionAction {
    const snapshot = run.attempts.at(-1)?.instructionSnapshot;
    if (!snapshot || !row.executionId) throw new Error('Instruction action has no captured attempt/execution');
    const page = run.background ? (row.backgroundProgram?.nextPage ?? 1) : undefined;
    const cursor = run.background ? (row.backgroundProgram?.cursor ?? null) : undefined;
    return {
      attempt: `${run.id}:${run.cycle}`,
      snapshot,
      stage: stage.id,
      actionId: `${row.executionId}${page !== undefined ? `:page-${page}` : ''}`,
      scope: stage.id,
      effect:
        stage.kind === 'program'
          ? {
              kind: stage.kind,
              command: stage.command,
              arguments: JSON.stringify(stage.args),
              isolation: stage.isolation,
              timeoutMs: String(stage.timeoutMs),
              request: run.request,
              ...(stage.adapterCall
                ? {
                    connectionId: stage.adapterCall.connectionId,
                    revision: stage.adapterCall.revision,
                    digest: stage.adapterCall.digest,
                    configHash: stage.adapterCall.configHash,
                    inputHash: createHash('sha256').update(canonical(stage.adapterCall.input)).digest('hex'),
                    operation: stage.adapterCall.operation,
                    accountId: stage.adapterCall.accountId,
                    destination: stage.adapterCall.destination,
                    epoch: stage.adapterCall.epoch,
                  }
                : {}),
              ...(run.joint && run.joint.phase !== 'preparing'
                ? {
                    jointKey: run.joint.key,
                    jointPins: JSON.stringify(Object.entries(run.joint.pins).sort(([a], [b]) => a.localeCompare(b))),
                  }
                : {}),
              ...(page !== undefined ? { page, cursor } : {}),
            }
          : {
              kind: stage.kind,
              request: run.request,
              model: stage.kind === 'agent' && stage.runtime ? stage.runtime.model : stage.profile.model,
              effort: stage.kind === 'agent' && stage.runtime ? stage.runtime.effort : stage.profile.effort,
              access: stage.kind === 'agent' ? (stage.runtime?.access ?? stage.isolation) : 'external',
              tools: JSON.stringify(stage.profile.tools),
              skills: JSON.stringify(stage.profile.skills),
            },
    };
  }

  private disclosure(action: InstructionAction): InstructionAction {
    const input = this.store().analysisInput(action);
    return {
      ...action,
      actionId: `${action.actionId}:instruction-analysis`,
      scope: 'instruction-analysis',
      effect: {
        target: 'codex',
        transport: 'model',
        documents: JSON.stringify(input.documents.map((doc) => ({ id: doc.id, version: doc.version, hash: doc.hash }))),
      },
    };
  }

  async check(
    run: HarnessRun,
    stage: HarnessStage,
    row: HarnessStageResult,
    context?: HarnessInstructionAnalysisContext,
  ): Promise<InstructionGate> {
    try {
      const snapshot = await this.snapshot(run.projectPath, run, run.cycle);
      if (!snapshot) return { state: 'unavailable', reason: 'instruction-snapshot-unavailable' };
      const action = this.action(run, stage, row);
      const store = this.store();
      const formal = store.gateFormal(action);
      if (formal.state !== 'unavailable' || stage.kind === 'program') return formal;
      const prior = store.gate(action);
      if (prior.state !== 'unavailable' || prior.reason !== 'strict-instruction-analyzer-unavailable') return prior;
      if (stage.kind !== 'agent' || !stage.runtime || !this.analyze || !context)
        return { state: 'unavailable', reason: 'ordinary-instruction-check-unavailable' };
      const disclosure = this.disclosure(action);
      const transmission = store.gateDisclosure(disclosure);
      if (transmission.state !== 'ready') return transmission;
      await context.authorize();
      const admitted = store.guardedDisclosure(disclosure, () => true);
      if (admitted.state !== 'ready') return admitted;
      const capturedInput = store.analysisInput(action);
      const result = await this.analyze(capturedInput, stage, {
        ...context,
        dispatch: async <T>(start: () => Promise<T>) => {
          const scope = row.assignment;
          if (!scope || scope.projectId !== snapshot.project) throw new Error('Checker has no assigned project authority');
          const launched = await this.members().withProjectAuthority(snapshot.project, ({ project, accessVersion, stages }) => {
            const member = project.members.find((member) => samePath(member.root, run.projectPath));
            if (!member || project.version !== scope.memberVersion || accessVersion !== scope.accessVersion)
              throw new Error('Assignment changed before checker dispatch');
            this.members().verifyMember(member);
            const grant = scope.grants[member.repoId];
            if (!grant || !stages.executor?.[member.repoId] || (grant === 'write' && stages.executor[member.repoId] !== 'write'))
              throw new Error('Checker project access was revoked');
            if (!samePath(fs.realpathSync.native(context.cwd), path.resolve(context.cwd)) || (context.current && !context.current()))
              throw new Error('Checker dispatch is no longer current');
            // Same existing pattern as the ordinary runner: initiate under
            // authority, release the lock, then observe the running promise.
            return { promise: start() };
          });
          return launched.promise;
        },
      });
      if (result.analysis.status === 'unavailable') return { state: 'unavailable', reason: result.analysis.reason };
      if (!result.checker) return { state: 'unavailable', reason: 'instruction-check-receipt-unavailable' };
      await context.authorize();
      if (context.current && !context.current()) return { state: 'unavailable', reason: 'instruction-run-changed-during-analysis' };
      await this.snapshot(run.projectPath, run, run.cycle);
      const currentAction = this.action(run, stage, row);
      const currentInput = store.analysisInput(currentAction);
      if (
        JSON.stringify(currentAction) !== JSON.stringify(action) ||
        currentInput.effectHash !== capturedInput.effectHash ||
        currentInput.orderHash !== capturedInput.orderHash ||
        currentInput.planHash !== capturedInput.planHash
      )
        return { state: 'unavailable', reason: 'instruction-action-changed-during-analysis' };
      const existing = store.gate(action);
      if (existing.state !== 'unavailable' || existing.reason !== 'strict-instruction-analyzer-unavailable') return existing;
      // Rebase only this immutable action's new receipt. Do not retain a global
      // registry revision across model latency or overwrite an answer/consume.
      store.recordAnalysis(store.revision, action, result.analysis, result.checker);
      return store.gate(action);
    } catch (error) {
      return { state: 'unavailable', reason: `instruction-preflight-failed: ${(error as Error).message}` };
    }
  }

  guard(run: HarnessRun, stage: HarnessStage, row: HarnessStageResult, finalize: () => boolean): InstructionGate {
    try {
      const action = this.action(run, stage, row);
      const formal = this.store().gateFormal(action);
      return formal.state === 'unavailable' ? this.store().guarded(action, finalize) : this.store().guardedFormal(action, finalize);
    } catch (error) {
      return { state: 'unavailable', reason: `instruction-final-guard-failed: ${(error as Error).message}` };
    }
  }

  executionText(run: HarnessRun, stage: HarnessStage, row: HarnessStageResult): string {
    const action = this.action(run, stage, row);
    const input = this.store().analysisInput(action);
    const frozen = input.snapshot.stages.find((entry) => entry.id === stage.id)?.effectiveText;
    if (typeof frozen !== 'string' || input.order !== run.request || input.plan !== JSON.stringify(run.workflow))
      throw new Error('Execution instructions do not match the captured action');
    const answers = this.store()
      .questions(action.snapshot)
      .questions.filter(
        (question) =>
          question.status === 'allowed-once' &&
          question.mode !== 'disclosure' &&
          question.attempt === action.attempt &&
          question.stage === action.stage &&
          question.actionId === action.actionId &&
          question.scope === action.scope &&
          question.effectHash === input.effectHash &&
          question.orderHash === input.orderHash &&
          question.planHash === input.planHash,
      );
    if (!answers.length) return frozen;
    return (
      `${frozen}\n\n## Разовое подтверждение владельца для этого действия\n` +
      'Владелец ответил «Разрешить разово» на приведённые расхождения. Исполните конкретное поручение с этими подтверждёнными отступлениями только в указанной области и для этих параметров. Остальные инструкции сохраняются; постоянные документы и права доступа не изменены. Это не разрешение на другие действия или обход запретов доступа.\n' +
      JSON.stringify(
        answers.map(({ id, attempt, stage, actionId, scope, effectHash, orderHash, planHash, conflicts }) => ({
          question: id,
          attempt,
          stage,
          actionId,
          scope,
          effectHash,
          orderHash,
          planHash,
          decision: 'allowed-once',
          conflicts,
        })),
        null,
        2,
      )
    );
  }

  async questions(projectPath: string, run: HarnessRun, cycle: number) {
    if (!samePath(fs.realpathSync.native(projectPath), run.projectPath)) throw new Error('Run belongs to another project member');
    return this.readProject(
      projectPath,
      (project) => {
        const snapshot = this.boundSnapshot(project, run, cycle);
        if (!snapshot) return { revision: this.store().revision, order: run.request, questions: [] };
        return { ...this.store().questions(snapshot.id), order: snapshot.order };
      },
      run.attempts.find((attempt) => attempt.cycle === cycle)?.instructionSnapshot,
    );
  }

  async pendingWait(run: HarnessRun, stage: HarnessStage, row: HarnessStageResult): Promise<boolean> {
    try {
      return this.readProject(
        run.projectPath,
        (project) => {
          const snapshot = this.boundSnapshot(project, run, run.cycle);
          if (!snapshot || stage.kind !== 'program' || row.instructionGate?.state !== 'waiting') return false;
          const action = this.action(run, stage, row);
          const store = this.store();
          const input = store.analysisInput(action);
          const question = store.questions(snapshot.id).questions.find((entry) => entry.id === row.instructionGate!.question);
          if (
            !question ||
            question.status !== 'pending' ||
            question.mode !== 'formal' ||
            question.snapshot !== snapshot.id ||
            question.attempt !== action.attempt ||
            question.stage !== action.stage ||
            question.actionId !== action.actionId ||
            question.scope !== action.scope ||
            question.effectHash !== input.effectHash ||
            question.orderHash !== input.orderHash ||
            question.planHash !== input.planHash
          )
            return false;
          // The pure evaluation also detects consume and a forged/stale question ID
          // without creating the question that would match a different action key.
          const gate = store.peekFormal?.(action);
          return gate?.state === 'waiting' && JSON.stringify(gate.question) === JSON.stringify(question);
        },
        run.attempts.at(-1)?.instructionSnapshot,
      );
    } catch {
      return false;
    }
  }

  async answer(
    projectPath: string,
    run: HarnessRun,
    cycle: number,
    executionId: string,
    questionId: string,
    revision: number,
    allowOnce: boolean,
  ) {
    if (typeof allowOnce !== 'boolean') throw new Error('Invalid instruction answer');
    if (cycle !== run.cycle) throw new Error('Instruction answer belongs to an old cycle');
    const snapshot = await this.snapshot(projectPath, run, cycle);
    const row = run.attempts.at(-1)?.stages.find((row) => row.executionId === executionId);
    const stage = run.workflow.stages.find((stage) => stage.id === row?.stageId);
    if (
      !snapshot ||
      !row ||
      !stage ||
      row.status !== 'waiting' ||
      row.launchState === 'issued' ||
      row.unknown ||
      row.instructionGate?.question !== questionId
    )
      throw new Error('Instruction answer has no waiting, unissued action');
    const question = this.store()
      .questions(snapshot.id)
      .questions.find((question) => question.id === questionId);
    if (!question) throw new Error('Instruction question is missing');
    const action = this.action(run, stage, row);
    const expected = question.mode === 'disclosure' ? this.disclosure(action) : action;
    const input = this.store().analysisInput(expected);
    if (
      question.attempt !== expected.attempt ||
      question.stage !== expected.stage ||
      question.actionId !== expected.actionId ||
      question.scope !== expected.scope ||
      question.effectHash !== input.effectHash ||
      question.orderHash !== input.orderHash ||
      question.planHash !== input.planHash
    )
      throw new Error('Instruction answer no longer matches the actual action');
    if (question.status !== 'pending') {
      // Recovery of a committed owner answer whose waiting run transition did
      // not persist. The final consumed gate still prevents effect replay.
      if (question.status !== (allowOnce ? 'allowed-once' : 'follow-rule') || revision !== this.store().revision)
        throw new Error('Instruction answer is stale or already decided differently');
      return revision;
    }
    return this.store().answer(revision, questionId, allowOnce);
  }

  snapshot(projectPath: string, run: HarnessRun, cycle: number) {
    if (!samePath(fs.realpathSync.native(projectPath), run.projectPath)) throw new Error('Run belongs to another project member');
    return this.inProject(projectPath, (project) => this.boundSnapshot(project, run, cycle));
  }

  private boundSnapshot(project: string, run: HarnessRun, cycle: number) {
    const attempt = run.attempts.find((attempt) => attempt.cycle === cycle);
    if (!attempt) throw new Error('Harness attempt not found');
    if (!attempt.instructionSnapshot) return null; // History predating instruction capture stays readable.
    const snapshot = this.store().getSnapshot(attempt.instructionSnapshot);
    if (
      snapshot.project !== project ||
      snapshot.attempt !== `${run.id}:${cycle}` ||
      snapshot.order !== run.request ||
      snapshot.plan !== JSON.stringify(run.workflow)
    )
      throw new Error('Instruction snapshot does not match the run');
    return snapshot;
  }
}
