import path from 'node:path';
import type { Kernel } from '../kernel.js';
import type { RunFile, StartRunInput } from '../types.js';
import type { SiteBrief } from '../model/site-automation.js';
import type { SiteTaskClaim, SiteCreateTaskIdentity, SiteTaskRef, SiteTerminalObservation } from '../model/site-automation-tasks.js';
import type { ProjectMembersService } from './project-members.js';
import type { SiteTaskClaims } from '../sites/automation-task-claims.js';
import type { SiteCodeCandidate } from '../sites/automation-package-check.js';
import { checkSitePackage } from '../sites/automation-package-check.js';
import { compileSiteTask, siteTaskId, siteTaskObject, siteTaskRevision, SiteTaskError } from '../sites/automation-task-plan.js';
import { start } from '../engine.js';
import { parseSourcePackageRunStart, sameSourcePackageRun, sourcePackageProjectAuthority, JobSourceRunError } from './job-source-run.js';
import { readCommittedSourcePackage } from './source-package-commit.js';
import { hashJobValue } from './job-search-documents.js';

export type QualifiedSiteCode = Readonly<{ gitSha: string; evidenceHash: string; runRecordHash: string; code: SiteCodeCandidate }>;
export type SiteAutomationTaskLookup =
  | Readonly<{ state: 'unknown' | 'unavailable'; reason: string }>
  | Readonly<{ state: 'linked'; ref: SiteTaskRef; task: NonNullable<SiteBrief['task']>; candidate: QualifiedSiteCode | null }>;
const unknown = (): SiteAutomationTaskLookup => ({
  state: 'unknown',
  reason: 'Назначенная задача пока не подтверждена. Сверьте сохранённое назначение; новый запуск не выдан.',
});
const sameRoot = (a: string, b: string) =>
  process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
function ownRef(value: unknown): SiteTaskRef {
  const raw = siteTaskObject(value, ['automationId', 'briefRevision', 'requestKey']);
  return Object.freeze({
    automationId: siteTaskId(raw.automationId),
    briefRevision: siteTaskRevision(raw.briefRevision),
    requestKey: siteTaskId(raw.requestKey),
  });
}
const claimRef = (claim: SiteTaskClaim): SiteTaskRef =>
  Object.freeze({
    automationId: claim.input.automationId,
    briefRevision: claim.input.briefRevision,
    requestKey: claim.identity.requestKey,
  });
function assertPreparationCurrent(assertCurrent?: () => void): void {
  const result: unknown = assertCurrent?.();
  if (result !== undefined) {
    void Promise.resolve(result).catch(() => undefined);
    throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
  }
}
function linked(
  claim: SiteTaskClaim,
  state: NonNullable<SiteBrief['task']>['state'],
  candidate: QualifiedSiteCode | null = null,
): SiteAutomationTaskLookup {
  return Object.freeze({
    state: 'linked',
    ref: claimRef(claim),
    task: Object.freeze({ requestKey: claim.identity.requestKey, runId: claim.assignedRunId, state }),
    candidate,
  });
}

/** Real create-only claim → existing assigned engine/profile → test/Git proof → code candidate.
 * Production engine guard/composition remains with the Orchestrator owner. This service grants no adapter rights. */
export class SiteAutomationTasks {
  constructor(
    private readonly ports: {
      kernel: Kernel;
      members(): ProjectMembersService;
      claims(): SiteTaskClaims;
      startAssigned?: (input: StartRunInput, assigned: { id: string; identity: SiteCreateTaskIdentity }) => Promise<string>;
    },
  ) {}
  private scope(projectId: string) {
    return sourcePackageProjectAuthority(this.ports.members(), projectId);
  }
  /** Private natural-drive completion; never a getter, renderer receipt or status-only release. */
  async completeFinished(run: RunFile, assertSameDrive: () => void): Promise<void> {
    const assigned = parseSourcePackageRunStart({ id: run.id, identity: run.sourcePackage });
    if (assigned.identity.version !== 2 || assigned.identity.purpose !== 'create') throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
    const project = assigned.identity.projectId,
      ref = {
        automationId: assigned.identity.automationId,
        briefRevision: assigned.identity.briefRevision,
        requestKey: assigned.identity.requestKey,
      };
    const assertCurrent = () => {
      assertPreparationCurrent(assertSameDrive);
      this.assertCurrent(run);
    };
    // RunStore persists JSON: transient undefined bookkeeping fields are omitted on disk.
    const savedRunHash = () => hashJobValue(JSON.parse(JSON.stringify(run)));
    assertCurrent();
    await this.ports.claims().refreshTerminal(project, ref, {
      inspectTerminal: async (claim) => {
        assertCurrent();
        if (hashJobValue(claim.identity) !== hashJobValue(assigned.identity)) return { state: 'unknown' };
        const checked = await this.lookup(project, ref);
        assertCurrent();
        const profile = this.ports.kernel.store.readProfileRun(run.id);
        if (
          checked.state !== 'linked' ||
          checked.task.runId !== run.id ||
          !checked.candidate ||
          profile.state !== 'found' ||
          hashJobValue(profile.run) !== checked.candidate.runRecordHash ||
          savedRunHash() !== checked.candidate.runRecordHash
        )
          return { state: 'unknown' };
        const code = checked.candidate;
        return {
          state: 'terminal',
          assignedRunId: run.id,
          identity: claim.identity,
          inputHash: claim.inputHash,
          runRecordHash: code.runRecordHash,
          outcome: {
            kind: 'verified-package',
            gitSha: code.gitSha,
            directory: code.code.directory,
            bundleHash: code.code.bundleHash,
            evidenceHash: code.evidenceHash,
          },
        } satisfies SiteTerminalObservation;
      },
      assertTerminalCurrent: (_claim, observation) => {
        assertCurrent();
        const profile = this.ports.kernel.store.readProfileRun(run.id);
        if (
          profile.state !== 'found' ||
          hashJobValue(profile.run) !== observation.runRecordHash ||
          savedRunHash() !== observation.runRecordHash
        )
          throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
      },
    });
  }
  assertCurrent(run: RunFile, phase?: 'initial-save'): void {
    const assigned = parseSourcePackageRunStart({ id: run.id, identity: run.sourcePackage });
    if (assigned.identity.version !== 2) throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
    const scope = this.scope(assigned.identity.projectId);
    if (scope.authorityHash !== assigned.identity.authorityHash || !sameSourcePackageRun(run, assigned, scope.root))
      throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
    this.ports.claims().assertAssigned(assigned.identity.projectId, assigned.id, assigned.identity, scope.authorityHash);
    const stored = this.ports.kernel.store.readProfileRun(assigned.id);
    if (
      stored.state === 'corrupt' ||
      (stored.state === 'missing' &&
        (phase !== 'initial-save' ||
          this.ports.kernel.store.hasKnownRun(assigned.id) ||
          this.ports.kernel.live.has(assigned.id) ||
          this.ports.kernel.preparing.has(assigned.id))) ||
      (stored.state === 'found' && !sameSourcePackageRun(stored.run, assigned, scope.root))
    )
      throw new JobSourceRunError('SOURCE_TASK_UNKNOWN');
  }
  async prepare(
    projectId: string,
    automationId: string,
    expectedBriefRevision: number,
    assertCurrent?: () => void,
  ): Promise<SiteAutomationTaskLookup> {
    try {
      assertPreparationCurrent(assertCurrent);
      const project = siteTaskId(projectId),
        automation = siteTaskId(automationId),
        revision = siteTaskRevision(expectedBriefRevision);
      const scope = this.scope(project),
        reserved = this.ports.claims().reserve(project, automation, revision, scope.authorityHash, assertCurrent),
        claim = reserved.claim;
      const identity = claim.identity;
      if (identity.purpose !== 'create') throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
      if (reserved.dispatch) {
        const plan = compileSiteTask(claim.input);
        const input: StartRunInput = {
          projectPath: scope.root,
          mode: 'task',
          workspace: 'worktree',
          envFiles: [],
          visual: false,
          autopilot: false,
          task: plan.prompt,
          testCommand: plan.testCommand,
        };
        try {
          assertPreparationCurrent(assertCurrent);
          if (this.scope(project).authorityHash !== scope.authorityHash) throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
          const assigned = { id: claim.assignedRunId, identity };
          if (this.ports.startAssigned) await this.ports.startAssigned(input, assigned);
          else await start(this.ports.kernel, input, assigned);
        } catch {
          /* Lost start/save reply never releases the durable ID or issues another task. */
        }
      }
      const value = await this.lookup(project, claimRef(claim));
      assertPreparationCurrent(assertCurrent);
      return value;
    } catch (error) {
      return {
        state: 'unavailable',
        reason:
          error instanceof SiteTaskError && error.code === 'NON_PORTABLE_OPERATION'
            ? 'Измените идентификатор операции: с ним нельзя создать переносимый файл программы.'
            : 'Подготовка задачи сейчас недоступна. Проверьте проект и выбранный рабочий процесс; сохранённое назначение не заменяется.',
      };
    }
  }
  async lookup(projectId: string, value: SiteTaskRef): Promise<SiteAutomationTaskLookup> {
    try {
      const project = siteTaskId(projectId),
        ref = ownRef(value),
        scope = this.scope(project),
        claim = this.ports.claims().read(project, ref);
      if (!claim || claim.identity.purpose !== 'create') return unknown();
      const stored = this.ports.kernel.store.readProfileRun(claim.assignedRunId);
      if (stored.state !== 'found') return linked(claim, 'unknown');
      const assigned = parseSourcePackageRunStart({ id: stored.run.id, identity: stored.run.sourcePackage });
      if (
        assigned.identity.version !== 2 ||
        hashJobValue(assigned.identity) !== hashJobValue(claim.identity) ||
        stored.run.id !== claim.assignedRunId ||
        !sameSourcePackageRun(stored.run, assigned, scope.root)
      )
        return unknown();
      const run = structuredClone(stored.run),
        fingerprint = hashJobValue(run);
      const assertReadCurrent = () => {
        const projects = this.ports.members(),
          members = projects.getMembers(project),
          access = projects.getProjectAccess(project);
        for (const member of members.members) projects.verifyMemberPhysical(member);
        const current = this.ports.claims().read(project, ref);
        if (
          members.members.length !== 1 ||
          !sameRoot(members.members[0].root, scope.root) ||
          hashJobValue({ members, access }) !== claim.identity.authorityHash ||
          hashJobValue({ members, access }) !== scope.authorityHash ||
          !current ||
          hashJobValue(current) !== hashJobValue(claim)
        )
          throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
      };
      let state: NonNullable<SiteBrief['task']>['state'] = 'unknown',
        candidate: QualifiedSiteCode | null = null;
      if (['queued', 'running', 'waiting'].includes(run.status)) state = 'running';
      else if (['stopped', 'cancelled'].includes(run.status)) state = 'failed';
      else if (run.status === 'finished') {
        const proof = await readCommittedSourcePackage(this.ports.kernel, run, assertReadCurrent);
        if (proof) {
          const code = checkSitePackage(claim.input, proof.files);
          if (code.directory !== proof.directory || code.inputHash !== claim.inputHash) throw new JobSourceRunError('SOURCE_TASK_UNKNOWN');
          candidate = Object.freeze({ gitSha: proof.gitSha, evidenceHash: proof.evidenceHash, runRecordHash: fingerprint, code });
          state = 'ready';
        }
      }
      if (this.scope(project).authorityHash !== scope.authorityHash) return unknown();
      const fresh = this.ports.claims().read(project, ref),
        currentRun = this.ports.kernel.store.readProfileRun(claim.assignedRunId);
      if (
        !fresh ||
        hashJobValue(fresh) !== hashJobValue(claim) ||
        currentRun.state !== 'found' ||
        hashJobValue(currentRun.run) !== fingerprint
      )
        return unknown();
      return linked(claim, state, candidate);
    } catch {
      return unknown();
    }
  }
}
