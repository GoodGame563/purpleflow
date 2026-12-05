import fs from 'node:fs';
import path from 'node:path';
import type { HarnessRun, HarnessWorkflow } from '../model/harness.js';
import type { ProjectMembersService } from './project-members.js';
import type { InstructionDocumentInput, InstructionProjection, InstructionService, InstructionSnapshot } from './instructions.js';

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
}
const samePath = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Owner API and private launch binding share the verified physical project identity. */
export class HarnessInstructions implements HarnessInstructionPort {
  constructor(
    private readonly members: () => ProjectMembersService,
    private readonly store: () => InstructionService,
    private readonly prepareLaunchProject?: (projectPath: string) => Promise<void>,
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

  snapshot(projectPath: string, run: HarnessRun, cycle: number) {
    if (!samePath(fs.realpathSync.native(projectPath), run.projectPath)) throw new Error('Run belongs to another project member');
    return this.inProject(projectPath, (project) => {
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
    });
  }
}
