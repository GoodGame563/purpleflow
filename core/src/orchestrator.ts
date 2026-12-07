import { HarnessInstructions, type HarnessDocumentInput } from './services/harness-instructions.js';
import { ProgramAdapters } from './services/program-adapters.js';
import { JobSearchService } from './services/job-search.js';
import { jobSearchCodex } from './services/job-search-codex.js';
import { JobSourceHost } from './services/job-source-host.js';
import { JobControlApplyHost } from './services/job-control-apply-host.js';
import { captureJobSourceReadAuthority } from './services/job-source-read-authority.js';
import { JobSourceTasks } from './services/job-source-tasks.js';
import { JobAgentTurns } from './services/job-agent-turns.js';
import { JobAgentHost } from './services/job-agent-host.js';
import { SiteAutomationWizard } from './sites/automation-wizard.js';
import { SiteTaskClaims } from './sites/automation-task-claims.js';
import { SiteAutomationTasks, type SiteAutomationTaskLookup } from './services/site-automation-tasks.js';
import { parseSourcePackageRunIdentity } from './services/job-source-run.js';
import type { SiteBrief, SiteBriefInput } from './model/site-automation.js';
import type { SiteTaskRef } from './model/site-automation-tasks.js';
import type { SiteAutomationTaskView } from './model/site-automation-owner.js';
import { hashJobValue } from './services/job-search-documents.js';
import { jobAgentEndpoint } from './designbridge.js';
import type { JobChatReadSelection, JobChatReadCatalog } from './model/job-agent-chat.js';
import type { JobCommand } from './model/job-search.js';
import type { JobVacancyReadPort } from './model/job-search-sources.js';
import type { AdapterBinding, AdapterCall, Json } from './model/adapters.js';
import { canonical } from './adapters/schema.js';
import type { ProgramAdapterRegistration } from './model/program-adapters.js';
import type { AdapterSecretOwnerCommand } from './model/adapter-secrets.js';
import type { HarnessArtifactProof, HarnessNotificationTarget, HarnessOwnerCommand } from './model/harness-owner.js';
import type { HarnessNotificationConfig } from './background/notification-delivery.js';
import type { ParticipationChannel, ParticipationRequestRef, NeedsParticipation, ParticipationBlocker } from './model/background.js';
import { HarnessNotificationCoordinator, HarnessNotificationAuthorityDenied } from './services/harness-notification-coordinator.js';
import { synchronizeHarnessParticipation } from './services/harness-participation-projection.js';
import { resolveHarnessArtifact } from './services/harness-artifacts.js';
import { indexHarnessExecutions } from './services/harness-execution-ref.js';
// Фасад ядра: публичный API (CoreApi) поверх движка, стадий и сервисов.
// Логики здесь нет — только сборка ядра и разводка команд по модулям.
import { chatBrowserAvailable, controlChatBrowser, type ChatBrowserAction } from './services/chatbrowser.js';
import fs from 'node:fs';
import path from 'node:path';
import { checkCommand, detectProjectCommands, findEnvFiles } from './detect.js';
import * as engine from './engine.js';
import { decide } from './gates.js';
import { detectTools, which } from './env.js';
import { Git } from './git.js';
import { run as runProc } from './proc.js';
import { ProjectMembersService, ProjectMemberUnavailableError } from './services/project-members.js';
import { SnapshotsService } from './services/snapshots.js';
import { Kernel } from './kernel.js';
import { HarnessService, validateHarnessWorkflow } from './harness.js';
import { CoreBackgroundRuntime } from './background/runtime.js';
import { SqliteBackgroundJournal } from './background/store.js';
import { createLocalOwnerPort } from './windows-receipts.js';
import type { BackgroundSchedule, BackgroundSchedulePreview } from './model/background.js';
import { harnessAssignments } from './services/harness-assignments.js';
import { harnessPurpleFlowCodex } from './services/harness-purpleflow-codex.js';
import { harnessInstructionAnalysis } from './services/harness-instruction-analysis.js';
import { compileGraph } from './harness-graph.js';
import type { HarnessEvidence, HarnessProducerSelection, HarnessWorkflow, HarnessRun } from './model/harness.js';
import type { CoreOptions, Listener } from './runtime.js';
import { getAttachment } from './services/attachments.js';
import * as chat from './services/chat.js';
import * as mcpstore from './services/mcpstore.js';
import * as skillstore from './services/skillstore.js';
import { listAgyModels, listOpencodeModels, testConnection } from './services/connection.js';
import { control } from './services/control.js';
import { cleanStorage, getStorage } from './services/disk.js';
import { askManager, getManagerChat, getManagerImage, resolveManagerAction } from './services/manager.js';
import * as pr from './services/pr.js';
import { getPreview, startPreview, stopPreview } from './services/preview.js';
import * as projects from './services/projects.js';
import { nestedRepos } from './services/repos.js';
import { getChangeDocs, getChangedFiles, getDiff } from './services/runs.js';
import { detectNode, installNode } from './services/node.js';
import { installTool } from './services/setup.js';
import { answer } from './stages/plan.js';
import { getVisualShot } from './stages/visual.js';
import { gitCommitDiff, gitGraph } from './services/gitview.js';
import type {
  AgentKind,
  ChangeDocs,
  CommandIssue,
  CoreApi,
  CoreCommand,
  ManagerMessage,
  ProjectConfigInput,
  NewProject,
  ProjectAccess,
  DetectedProject,
  ProjectKnowledge,
  ProjectLesson,
  StorageItem,
  ToolName,
} from './types.js';

/** .gitignore нового проекта: без зависимостей, сборки и секретов в первом коммите. */
const DEFAULT_GITIGNORE = `node_modules/
dist/
build/
out/
coverage/
.venv/
venv/
__pycache__/
target/
.env
.env.*
!.env.example
*.log
.DS_Store
Thumbs.db
.idea/
`;

class NotificationProjectUnavailable extends HarnessNotificationAuthorityDenied {
  constructor() {
    super();
    this.message = 'NOTIFICATION_PROJECT_UNAVAILABLE';
  }
}

export class Orchestrator implements CoreApi {
  readonly kernel: Kernel;
  readonly harness: HarnessService;
  private readonly backgroundRuntime?: CoreBackgroundRuntime;
  private programAdapters?: ProgramAdapters;
  private closingBackground = false;
  private jobSearch?: JobSearchService;
  private jobModel?: ReturnType<typeof jobSearchCodex>;
  private jobSourceBroker?: JobSourceHost;
  private jobApplicationsHost?: JobControlApplyHost;
  private jobTasks?: JobSourceTasks;
  private jobAgentBroker?: JobAgentHost;
  private sites?: { briefs: SiteAutomationWizard; claims: SiteTaskClaims; tasks: SiteAutomationTasks };
  private readonly jobRequests = new Set<Promise<unknown>>();
  private jobClosing?: Promise<void>;
  private readonly jobVacancies?: JobVacancyReadPort;
  private readonly notificationJournal?: SqliteBackgroundJournal;
  private notificationCoordinator?: HarnessNotificationCoordinator;
  private readonly notificationProjectionFaults = new Map<string, string>();
  private readonly notificationReadFaults = new Set<string>();
  private notificationClosing = false;

  constructor(opts: CoreOptions) {
    // Acquire the existing exclusive profile writer before Kernel changes trackers/trace.
    const journal = opts.background ? new SqliteBackgroundJournal(opts.dataDir) : undefined;
    this.notificationJournal = journal;
    try {
      const owner = opts.background
        ? createLocalOwnerPort(opts.dataDir, opts.background.profileId, opts.background.ownerBinary)
        : undefined;
      const k = new Kernel(opts);
      k.engine = { drive: (run) => engine.drive(k, run), halt: (id) => engine.halt(k, id) };
      this.kernel = k;
      k.sourcePackageAuthority = (run, phase) => {
        const identity = parseSourcePackageRunIdentity(run.sourcePackage);
        if (identity.version === 1) this.jobSourceTasks().assertCurrent(run, phase);
        else this.siteServices().tasks.assertCurrent(run, phase);
      };
      k.onSiteCreateFinished = (run, assertSameDrive) => this.siteServices().tasks.completeFinished(run, assertSameDrive);
      if (journal)
        k.jobAgentTurns = new JobAgentTurns({ endpoint: jobAgentEndpoint, capture: (request) => this.jobAgentHost().capture(request) });
      const jobSources = journal?.jobSourceAccess();
      this.jobVacancies = jobSources?.reader;
      let background: CoreBackgroundRuntime | undefined;
      this.harness = new HarnessService(
        opts.dataDir,
        k.opts.env,
        harnessAssignments({
          members: () => this.projectMembersService(),
          snapshots: () => this.snapshotsService(),
          git: () => new Git(k.opts.getSettings().toolPaths.git || which('git', k.opts.env) || 'git', k.opts.env),
        }),
        harnessPurpleFlowCodex(k, {
          members: () => this.projectMembersService(),
          snapshots: () => this.snapshotsService(),
          git: () => new Git(k.opts.getSettings().toolPaths.git || which('git', k.opts.env) || 'git', k.opts.env),
        }),
        journal && owner
          ? {
              journal,
              owner,
              jobSources,
              assertClaim: (claim, snapshot) => {
                if (!background) throw new Error('Background runtime initialization is incomplete');
                background.assertClaim(claim, snapshot);
              },
            }
          : undefined,
        this.harnessInstructions(),
        {
          execute: (...args) => this.adaptersService().executeStage(...args),
          executeOwned: (...args) => this.adaptersService().executeOwnedStage(...args),
          assertRead: (...args) => this.adaptersService().assertBackgroundRead(...args),
          quiescent: (...args) => this.adaptersService().quiescentStage(...args),
          stop: (...args) => this.adaptersService().stopStage(...args),
        },
        (run) => this.projectParticipation(run),
      );
      if (journal && owner)
        background = new CoreBackgroundRuntime({
          dataDir: opts.dataDir,
          env: k.opts.env,
          harness: this.harness,
          graph: this.harness,
          journal,
          owner,
          binary: opts.background!.ownerBinary,
          onChange: opts.background!.onChange,
          registeredProgram: (project, binding, scope) => this.adaptersService().backgroundProgram(project, binding, scope),
        });
      this.backgroundRuntime = background;
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      try {
        journal?.close();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      if (cleanupErrors.length)
        throw new AggregateError([error, ...cleanupErrors], 'Core background initialization failed and cleanup reported an error', {
          cause: error,
        });
      throw error;
    }
  }

  private backgroundService(): CoreBackgroundRuntime {
    if (!this.backgroundRuntime) throw new Error('OWNER_UNAVAILABLE: background runtime was not bound by the desktop host');
    return this.backgroundRuntime;
  }
  async previewBackgroundSchedule(project: string, request: string) {
    return this.backgroundService().previewBackgroundSchedule(project, request);
  }
  async saveBackgroundSchedule(
    project: string,
    schedule: BackgroundSchedule,
    expectedRevision: number | null,
    preview: BackgroundSchedulePreview,
    hostChoice: 'deny' | 'allowExact',
  ) {
    return this.backgroundService().saveBackgroundSchedule(project, schedule, expectedRevision, preview, hostChoice);
  }
  async listBackgroundSchedules(project: string) {
    return this.backgroundService().listBackgroundSchedules(project);
  }
  async runBackgroundSchedule(project: string, id: string, revision: number) {
    return this.backgroundService().runBackgroundSchedule(project, id, revision);
  }
  async resumeBackgroundSchedule(project: string, id: string, revision: number) {
    return this.backgroundService().resumeBackgroundSchedule(project, id, revision);
  }
  async revokeBackgroundSchedule(project: string, id: string, revision: number) {
    return this.backgroundService().revokeBackgroundSchedule(project, id, revision);
  }
  async stopBackgroundScheduleRun(project: string, id: string, runId: string) {
    return this.backgroundService().stopBackgroundScheduleRun(project, id, runId);
  }
  /** Trusted host lifecycle only: none of these methods enters the renderer allowlist. */
  async recoverBackground(): Promise<void> {
    await this.backgroundRuntime?.recover();
    this.recoverParticipation();
  }
  async tickBackground(now = Date.now()): Promise<void> {
    await this.backgroundRuntime?.tick(now);
    if (this.notificationProjectionFaults.size || this.notificationReadFaults.size) this.retryParticipation();
    if (this.notificationJournal && !this.notificationClosing) await this.notifications().tick();
  }
  nextBackgroundDue(): number | null {
    const due = [
      this.backgroundRuntime?.nextDue(),
      this.notificationCoordinator?.nextDue(),
      this.notificationProjectionFaults.size || this.notificationReadFaults.size ? Date.now() + 1000 : null,
    ].filter((value): value is number => typeof value === 'number');
    return due.length ? Math.min(...due) : null;
  }
  async closeBackground(): Promise<void> {
    this.closingBackground = true;
    this.notificationClosing = true;
    this.programAdapters?.stopAccepting();
    const modelClosing = this.jobModel?.close();
    void modelClosing?.catch(() => {});
    // Keep cancellation and status available until all existing scheduled claims stop.
    await this.notificationCoordinator?.close();
    await this.backgroundRuntime?.close();
    await this.programAdapters?.close();
    this.jobClosing ??= (async () => {
      await modelClosing;
      await Promise.allSettled([...this.jobRequests]);
      this.jobSearch?.close();
      this.jobSearch = undefined;
      this.sites?.claims.close();
      this.sites?.briefs.close();
      this.sites = undefined;
    })();
    await this.jobClosing;
  }

  private assertJobProject(projectId: string) {
    const members = this.projectMembersService();
    const project = members.getMembers(projectId);
    if (!project.members.length) throw new Error('JOB_SEARCH_PROJECT_UNAVAILABLE');
    for (const member of project.members) members.verifyMember(member);
  }

  private siteServices() {
    if (this.closingBackground) throw new Error('SITE_AUTOMATION_UNAVAILABLE');
    if (this.sites) return this.sites;
    const assertProject = (projectId: string) => {
      if (this.closingBackground) throw new Error('SITE_AUTOMATION_UNAVAILABLE');
      const members = this.projectMembersService(),
        project = members.getMembers(projectId),
        access = members.getProjectAccess(projectId);
      if (!project.members.length || access.memberVersion !== project.version) throw new Error('SITE_AUTOMATION_UNAVAILABLE');
      for (const member of project.members) members.verifyMemberPhysical(member);
    };
    const briefs = new SiteAutomationWizard(this.kernel.opts.dataDir, { assertProject, holdOpenAssignments: true });
    let claims: SiteTaskClaims | undefined;
    try {
      claims = new SiteTaskClaims(this.kernel.opts.dataDir, { assertProject });
      const ownedClaims = claims;
      const tasks = new SiteAutomationTasks({
        kernel: this.kernel,
        members: () => this.projectMembersService(),
        claims: () => ownedClaims,
      });
      return (this.sites = { briefs, claims, tasks });
    } catch (error) {
      claims?.close();
      briefs.close();
      throw error;
    }
  }
  private siteLease(projectId: string) {
    return captureJobSourceReadAuthority(this.projectMembersService(), projectId, () => {
      if (this.closingBackground) throw new Error('SITE_AUTOMATION_UNAVAILABLE');
    });
  }
  private siteTaskView(value: SiteAutomationTaskLookup): SiteAutomationTaskView {
    if (value.state !== 'linked') return { state: value.state, reason: value.reason };
    return {
      state: 'linked',
      ref: { automationId: value.ref.automationId, briefRevision: value.ref.briefRevision, requestKey: value.ref.requestKey },
      task: { requestKey: value.task.requestKey, runId: value.task.runId, state: value.task.state },
      candidate: value.candidate
        ? {
            gitSha: value.candidate.gitSha,
            evidenceHash: value.candidate.evidenceHash,
            directory: value.candidate.code.directory,
            bundleHash: value.candidate.code.bundleHash,
          }
        : null,
    };
  }
  private siteBriefView(projectId: string, brief: SiteBrief): SiteBrief {
    const matches = this.siteServices()
      .claims.history(projectId, brief.id)
      .filter((entry) => entry.claim.identity.purpose === 'create' && entry.claim.input.briefRevision === brief.revision);
    if (matches.length > 1) throw new Error('SITE_AUTOMATION_UNAVAILABLE');
    const claim = matches[0]?.claim;
    if (!claim) return { ...brief, task: null, package: null };
    let state: NonNullable<SiteBrief['task']>['state'] = 'unknown';
    const stored = this.kernel.store.readProfileRun(claim.assignedRunId);
    if (
      stored.state === 'found' &&
      stored.run.id === claim.assignedRunId &&
      hashJobValue(stored.run.sourcePackage ?? null) === hashJobValue(claim.identity)
    ) {
      if (['queued', 'running', 'waiting'].includes(stored.run.status)) state = 'running';
      else if (['stopped', 'cancelled'].includes(stored.run.status)) state = 'failed';
    }
    // Checked code is inspected only by explicit lookup, never invented as an installed package.
    return { ...brief, task: { requestKey: claim.identity.requestKey, runId: claim.assignedRunId, state }, package: null };
  }
  listSiteAutomations(projectId: string): Promise<SiteBrief[]> {
    return this.jobRequest(async () => {
      const lease = this.siteLease(projectId);
      const rows = await this.siteServices().briefs.listSiteAutomations(projectId);
      const result = rows.map((brief) => this.siteBriefView(projectId, brief));
      lease.assertCurrent();
      return result;
    });
  }
  saveSiteAutomation(projectId: string, input: SiteBriefInput, expectedRevision: number): Promise<SiteBrief> {
    return this.jobRequest(async () => {
      const lease = this.siteLease(projectId);
      const saved = await this.siteServices().briefs.saveSiteAutomation(projectId, input, expectedRevision, () => lease.assertCurrent());
      const result = this.siteBriefView(projectId, saved);
      lease.assertCurrent();
      return result;
    });
  }
  prepareSiteAutomation(projectId: string, automationId: string, expectedBriefRevision: number): Promise<SiteAutomationTaskView> {
    return this.jobRequest(async () => {
      try {
        const lease = this.siteLease(projectId);
        const result = await this.siteServices().tasks.prepare(projectId, automationId, expectedBriefRevision, () => lease.assertCurrent());
        lease.assertCurrent();
        return this.siteTaskView(result);
      } catch {
        return { state: 'unavailable', reason: 'Подготовка задачи недоступна в текущем проекте. Сохранённое назначение не заменяется.' };
      }
    });
  }
  lookupSiteAutomationTask(projectId: string, ref: SiteTaskRef): Promise<SiteAutomationTaskView> {
    return this.jobRequest(async () => {
      try {
        const lease = this.siteLease(projectId);
        const result = await this.siteServices().tasks.lookup(projectId, ref);
        lease.assertCurrent();
        return this.siteTaskView(result);
      } catch {
        return { state: 'unavailable', reason: 'Сохранённая задача недоступна в текущем проекте. Новая задача не создаётся.' };
      }
    });
  }

  private jobSearchService(): JobSearchService {
    if (this.closingBackground) throw new Error('JOB_SEARCH_CLOSING');
    this.jobModel ??= jobSearchCodex(this.kernel, {
      authorize: (projectId) => this.assertJobProject(projectId),
      dispatch: (projectId, start) =>
        this.projectMembersService().withProjectAuthority(projectId, ({ project }) => {
          if (this.closingBackground) throw new Error('JOB_SEARCH_CLOSING');
          if (!project.members.length) throw new Error('JOB_SEARCH_PROJECT_UNAVAILABLE');
          for (const member of project.members) this.projectMembersService().verifyMember(member);
          return start();
        }),
    });
    this.jobSearch ??= new JobSearchService(this.kernel.opts.dataDir, {
      assertProject: (projectId) => this.assertJobProject(projectId),
      sourceReadAuthority: (projectId) =>
        captureJobSourceReadAuthority(this.projectMembersService(), projectId, () => {
          if (this.closingBackground) throw new Error('JOB_SEARCH_CLOSING');
        }),
      sourceRead: {
        prepareSourceRead: async (projectId, { source, optionId, input }) =>
          this.jobSourceHost().prepareRead(projectId, source, optionId, input),
      },
      model: this.jobModel.port,
      applications: this.jobControlApplyHost().applications,
      sources: {
        listSourceOptions: (...args) => this.jobSourceHost().listSourceOptions(...args),
        getQualifiedJobOperation: (...args) => this.jobSourceHost().getQualifiedJobOperation(...args),
        qualifyJobOperation: (...args) => this.jobSourceHost().qualifyJobOperation(...args),
        captureQualificationAuthority: (projectId) =>
          captureJobSourceReadAuthority(this.projectMembersService(), projectId, () => {
            if (this.closingBackground) throw new Error('JOB_SEARCH_CLOSING');
          }),
        prepareSourcePackage: (...args) => this.jobSourceTasks().prepareSourcePackage(...args),
        lookupSourcePackageTask: (...args) => this.jobSourceTasks().lookupSourcePackageTask(...args),
      },
      ...(this.jobVacancies
        ? {
            listVacancies: async (projectId: string) => {
              const project = this.projectMembersService().getMembers(projectId);
              const pages = await Promise.all(project.members.map((member) => this.jobVacancies!.listVacancies(member.root)));
              const values = pages.flat();
              const identities = new Set<string>();
              for (const value of values) {
                const key = JSON.stringify([value.reference.sourceId, value.reference.accountId, value.reference.id]);
                if (identities.has(key)) throw new Error('JOB_SOURCE_REFERENCE_AMBIGUOUS');
                identities.add(key);
              }
              return values;
            },
            getVacancy: (projectId, reference) => this.readJobVacancy(projectId, reference),
          }
        : {}),
    });
    return this.jobSearch;
  }
  private jobSourceHost(): JobSourceHost {
    this.jobSourceBroker ??= new JobSourceHost({
      members: () => this.projectMembersService(),
      adapters: () => this.adaptersService(),
      authority: (projectId, request) => this.jobSearchService().readJobSourceAuthority(projectId, request),
      evidence: (...args) =>
        this.harness.readJobSourceEvidence(...args, this.adaptersService().readStagePageEvidence.bind(this.adaptersService())),
      applyProof: (...args) => this.jobControlApplyHost().lookup(...args),
      qualifyApply: (...args) => this.jobControlApplyHost().qualify(...args),
    });
    return this.jobSourceBroker;
  }
  private async readJobVacancy(projectId: string, reference: Parameters<JobVacancyReadPort['getVacancy']>[1]) {
    if (!this.jobVacancies) throw new Error('JOB_SOURCE_REFERENCE_UNAVAILABLE_OR_AMBIGUOUS');
    const project = this.projectMembersService().getMembers(projectId);
    const results = await Promise.allSettled(project.members.map((member) => this.jobVacancies!.getVacancy(member.root, reference)));
    const found: Awaited<ReturnType<JobVacancyReadPort['getVacancy']>>[] = [];
    for (const result of results) {
      if (result.status === 'fulfilled') found.push(result.value);
      else if (
        !(result.reason instanceof Error) ||
        result.reason.message !== 'Exact admitted vacancy version is unavailable in this project'
      )
        throw result.reason;
    }
    if (found.length !== 1) throw new Error('JOB_SOURCE_REFERENCE_UNAVAILABLE_OR_AMBIGUOUS');
    return found[0];
  }
  private jobControlApplyHost(): JobControlApplyHost {
    this.jobApplicationsHost ??= new JobControlApplyHost({
      members: () => this.projectMembersService(),
      adapters: () => this.adaptersService(),
      sources: () => this.jobSourceHost(),
      records: (projectId) => this.jobSearchService().listCurrentJobSources(projectId),
      authority: (projectId, request) => this.jobSearchService().readJobSourceAuthority(projectId, request),
      prepared: (projectId, request) => this.jobSearchService().readPreparedJobApplication(projectId, request),
      vacancy: (projectId, reference) => this.readJobVacancy(projectId, reference),
    });
    return this.jobApplicationsHost;
  }
  private jobSourceTasks(): JobSourceTasks {
    this.jobTasks ??= new JobSourceTasks({
      kernel: this.kernel,
      members: () => this.projectMembersService(),
      workspace: () => this.jobSearchService(),
    });
    return this.jobTasks;
  }
  private jobAgentHost(): JobAgentHost {
    this.jobAgentBroker ??= new JobAgentHost({
      members: () => this.projectMembersService(),
      workspace: () => this.jobSearchService(),
      sources: () => this.jobSourceHost(),
      adapters: () => this.adaptersService(),
      journal: () => {
        if (!this.notificationJournal) throw new Error('JOB_AGENT_SCOPE_UNAVAILABLE');
        return this.notificationJournal;
      },
      assertOpen: () => {
        if (this.closingBackground) throw new Error('JOB_AGENT_SCOPE_UNAVAILABLE');
      },
    });
    return this.jobAgentBroker;
  }
  /** Main/utility-only bearer route. Deliberately absent from CoreApi and renderer coreMethodNames. */
  jobAgentRead(token: string, raw?: string) {
    const turns = this.kernel.jobAgentTurns;
    if (!turns || this.closingBackground)
      return raw === undefined ? false : Promise.resolve({ ok: false as const, code: 'forbidden' as const });
    return raw === undefined ? turns.current(token) : turns.read(token, raw);
  }
  async getChatJobReadCatalog(id: string): Promise<JobChatReadCatalog> {
    const current = chat.getChat(this.kernel, id);
    if (!current || current.chat.agent !== 'codex' || !current.chat.projectPath || !this.kernel.jobAgentTurns)
      return { state: 'unavailable', reason: 'Выберите чат Codex в зарегистрированном проекте с квалифицированными источниками.' };
    const root = current.chat.projectPath;
    const prepared = await this.jobAgentHost().prepareCatalog(root);
    const latest = chat.getChat(this.kernel, id);
    if (!latest || latest.chat.agent !== 'codex' || latest.chat.projectPath !== root)
      return { state: 'unavailable', reason: 'Область чата изменилась. Обновите источники.' };
    try {
      prepared.assertCurrent(true);
      return prepared.catalog;
    } catch {
      return { state: 'unavailable', reason: 'Область чата или источников изменилась. Обновите источники.' };
    }
  }
  private jobRequest<T>(action: () => Promise<T>): Promise<T> {
    if (this.closingBackground) return Promise.reject(new Error('JOB_SEARCH_CLOSING'));
    const work = Promise.resolve().then(() => {
      if (this.closingBackground) throw new Error('JOB_SEARCH_CLOSING');
      return action();
    });
    this.jobRequests.add(work);
    void work.finally(() => this.jobRequests.delete(work)).catch(() => {});
    return work;
  }
  getJobSearchWorkspace(projectId: string) {
    return this.jobRequest(async () => {
      const view = await this.jobSearchService().getJobSearchWorkspace(projectId);
      const available = await this.kernel.hasTool('codex');
      this.assertJobProject(projectId);
      return {
        ...view,
        model: {
          state: available ? ('available' as const) : ('unavailable' as const),
          reason: available
            ? 'Анализ через Codex: только выбранные материалы в запросе. Обычный read-only; строгий запрет чтения других папок и инструментов не гарантируется. Предложения требуют проверки.'
            : 'Codex выключен или недоступен. Настройте CLI в параметрах; редакторы работают без анализа.',
        },
      };
    });
  }
  applyJobSearchCommand(projectId: string, command: JobCommand) {
    return this.jobRequest(() => this.jobSearchService().applyJobSearchCommand(projectId, command));
  }

  private notificationProject(projectPath: string): string {
    try {
      if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath)) throw new HarnessNotificationAuthorityDenied();
      const same = (left: string, right: string) =>
        process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
      // Resolve the registered spelling here; notificationAuthority separately checks current physical identity.
      const actual = path.resolve(projectPath);
      const roots = this.projectMembersService()
        .listProjectMembers()
        .flatMap((project) => project.members.map((member) => member.root))
        .filter((root) => same(path.resolve(root), actual));
      if (!roots.length) throw new HarnessNotificationAuthorityDenied();
      if (roots.length !== 1) throw new Error('NOTIFICATION_PROJECT_UNAVAILABLE');
      return roots[0];
    } catch (error) {
      if (error instanceof HarnessNotificationAuthorityDenied) throw error;
      // eslint-disable-next-line preserve-caught-error -- Public owner navigation must not retain private filesystem diagnostics.
      throw new Error('NOTIFICATION_PROJECT_UNAVAILABLE');
    }
  }

  private notificationAuthority(projectPath: string, forProjection = false, verifyGit = true) {
    if (this.notificationClosing) throw new HarnessNotificationAuthorityDenied();
    projectPath = this.notificationProject(projectPath);
    const members = this.projectMembersService();
    const current = () => {
      try {
        if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath)) throw new HarnessNotificationAuthorityDenied();
        const matches = members.listProjectMembers().filter((project) => project.members.some((member) => member.root === projectPath));
        if (!matches.length) throw new HarnessNotificationAuthorityDenied();
        if (matches.length !== 1) throw new Error('NOTIFICATION_PROJECT_UNAVAILABLE');
        const project = matches[0];
        for (const member of project.members) members.verifyMemberPhysical(member);
        if (!forProjection && [...this.notificationProjectionFaults.values()].includes(projectPath))
          throw new Error('PARTICIPATION_PROJECTION_UNAVAILABLE');
        return { project, access: members.getProjectAccess(project.projectId) };
      } catch (error) {
        if (error instanceof ProjectMemberUnavailableError) throw new NotificationProjectUnavailable();
        if (error instanceof HarnessNotificationAuthorityDenied) throw error;
        // eslint-disable-next-line preserve-caught-error -- Keep private filesystem/registry diagnostics inside the owner boundary.
        throw new Error('NOTIFICATION_PROJECT_UNAVAILABLE');
      }
    };
    const first = current(),
      fingerprint = JSON.stringify(first);
    const lease = {
      project: first.project,
      assertCurrent: () => {
        if (JSON.stringify(current()) !== fingerprint) throw new HarnessNotificationAuthorityDenied();
      },
      assertPhysical: () => {
        lease.assertCurrent();
        try {
          for (const member of first.project.members) members.verifyMember(member);
        } catch {
          throw new Error('NOTIFICATION_PROJECT_UNAVAILABLE');
        }
        lease.assertCurrent();
      },
    };
    if (verifyGit) lease.assertPhysical();
    return lease;
  }

  private projectParticipation(run: HarnessRun): void {
    const journal = this.notificationJournal;
    if (!journal || this.notificationClosing) return;
    try {
      const lease = this.notificationAuthority(run.projectPath, true, false);
      lease.assertCurrent();
      synchronizeHarnessParticipation(run, journal.participation, journal.notifications, Date.now());
      this.notificationProjectionFaults.delete(run.id);
    } catch {
      this.notificationProjectionFaults.set(run.id, run.projectPath);
    }
    this.kernel.opts.background?.onChange?.();
  }

  private recoverParticipation(): void {
    if (!this.notificationJournal || this.notificationClosing) return;
    const roots = new Set(
      this.projectMembersService()
        .listProjectMembers()
        .flatMap((project) => project.members.map((member) => member.root)),
    );
    this.harness.visitSavedRuns(
      (run) => {
        this.notificationReadFaults.delete(run.id);
        if (roots.has(run.projectPath)) this.projectParticipation(run);
      },
      (id) => this.notificationReadFaults.add(id),
    );
    for (const [id, project] of this.notificationProjectionFaults) if (!roots.has(project)) this.notificationProjectionFaults.delete(id);
    this.notifications();
  }

  private retryParticipation(): void {
    const journal = this.notificationJournal;
    if (!journal || this.notificationClosing) return;
    const roots = this.projectMembersService()
      .listProjectMembers()
      .flatMap((project) => project.members.map((member) => member.root));
    const retained = roots
      .flatMap((root) => journal.participation.list(root, Date.now()))
      .filter((request) => ['open', 'applying', 'uncertain'].includes(request.state));
    for (const id of new Set([...this.notificationReadFaults, ...this.notificationProjectionFaults.keys()])) {
      let run: HarnessRun | null;
      try {
        run = this.harness.savedRun(id);
      } catch {
        this.notificationReadFaults.add(id);
        continue;
      }
      const questions = retained.filter((request) => request.source.kind === 'graph' && request.blocker.link?.runId === id);
      if (!run) {
        if (!questions.length) {
          this.notificationReadFaults.delete(id);
          this.notificationProjectionFaults.delete(id);
        }
        continue;
      }
      if (questions.some((request) => request.ref.project !== run.projectPath)) {
        this.notificationReadFaults.add(id);
        continue;
      }
      this.notificationReadFaults.delete(id);
      if (roots.includes(run.projectPath)) this.projectParticipation(run);
      else this.notificationProjectionFaults.delete(id);
    }
  }

  private readableNotification(request: NeedsParticipation): boolean {
    return !request.blocker.link || !this.notificationReadFaults.has(request.blocker.link.runId);
  }

  private notifications() {
    if (this.notificationClosing || !this.notificationJournal) throw new Error('NOTIFICATION_HOST_UNAVAILABLE');
    const journal = this.notificationJournal;
    return (this.notificationCoordinator ??= new HarnessNotificationCoordinator({
      requests: {
        list: (project, now) => journal.participation.list(project, now).filter((request) => this.readableNotification(request)),
      },
      store: journal.notifications,
      currentRequest: (project, ref, now) => {
        const request = journal.notificationRequest(project, ref, now);
        return request && this.readableNotification(request) ? request : null;
      },
      currentDelivery: (project, ref, channel) => journal.notifications.delivery(project, ref, channel),
      authority: (project) => this.notificationAuthority(project, false, false),
      projects: () =>
        this.projectMembersService()
          .listProjectMembers()
          .flatMap((project) => project.members.map((member) => member.root))
          .filter((project) => ![...this.notificationProjectionFaults.values()].includes(project)),
      transport: (project, ref) => ({
        available: async (channel, connectionId) =>
          channel === 'windows'
            ? ((await this.kernel.opts.windowsNotifications?.available()) ?? false)
            : Boolean(connectionId && this.adaptersService().notificationReady(project, connectionId)),
        send: async (envelope) => {
          const input = { requestId: envelope.requestId, requestVersion: envelope.requestVersion, text: envelope.text };
          if (envelope.channel === 'windows') {
            // Metadata/due checks are cheap; the actual desktop publication reauthorizes the Git member here.
            try {
              const request = journal.notificationRequest(project, ref, Date.now());
              if (!request || request.state !== 'open' || !this.readableNotification(request)) return 'failed';
              this.notificationTarget(request);
            } catch {
              return 'failed';
            }
            return (await this.kernel.opts.windowsNotifications?.send(input)) ?? 'failed';
          }
          if (!envelope.connectionId) return 'failed';
          const row = journal.notifications.delivery(project, ref, 'telegram');
          if (
            !row ||
            row.state !== 'sending' ||
            ref.id !== envelope.requestId ||
            ref.version !== envelope.requestVersion ||
            row.requestVersion !== envelope.requestVersion
          )
            throw new Error('NOTIFICATION_LEASE_CHANGED');
          const authority = this.notificationAuthority(project);
          const admit = () => {
            if (this.notificationClosing) throw new Error('NOTIFICATION_LEASE_CHANGED');
            authority.assertCurrent();
            const config = journal.notifications.settings(project);
            const current = journal.notifications.delivery(project, ref, 'telegram');
            const request = journal.notificationRequest(project, ref, Date.now());
            if (
              !request ||
              request.state !== 'open' ||
              !current ||
              current.state !== 'sending' ||
              current.attempt !== row.attempt ||
              current.requestVersion !== row.requestVersion ||
              current.configRevision !== row.configRevision ||
              config.revision !== row.configRevision ||
              !config.telegramEnabled ||
              config.telegramConnectionId !== envelope.connectionId
            )
              throw new Error('NOTIFICATION_LEASE_CHANGED');
            this.notificationTarget(request, false);
          };
          return this.adaptersService().sendNotification(
            project,
            envelope.connectionId,
            input,
            `notification:${envelope.requestId}:${envelope.requestVersion}:${row.attempt}`,
            admit,
          );
        },
      }),
    }));
  }

  async getHarnessNotifications(project: string) {
    project = this.notificationProject(project);
    if ([...this.notificationProjectionFaults.values()].includes(project)) throw new Error('PARTICIPATION_PROJECTION_UNAVAILABLE');
    const authority = this.notificationAuthority(project, false, false),
      view = this.notifications().view(project);
    authority.assertPhysical();
    const visible = new Set(view.requests.map((request) => request.ref.id));
    return {
      ...view,
      deliveries: view.deliveries.filter((delivery) => visible.has(delivery.requestId)),
      projectionError: this.notificationReadFaults.size ? ('PARTICIPATION_PROJECTION_UNAVAILABLE' as const) : null,
    };
  }
  async configureHarnessNotifications(project: string, revision: number, config: Omit<HarnessNotificationConfig, 'revision'>) {
    project = this.notificationProject(project);
    const authority = this.notificationAuthority(project);
    const result = this.notifications().configure(project, revision, config);
    authority.assertCurrent();
    this.kernel.opts.background?.onChange?.();
    return result;
  }
  async retryHarnessNotification(project: string, ref: ParticipationRequestRef, channel: ParticipationChannel) {
    project = this.notificationProject(project);
    const authority = this.notificationAuthority(project);
    await this.notifications().retry(project, ref, channel);
    authority.assertPhysical();
    this.kernel.opts.background?.onChange?.();
  }

  private notificationTarget(request: NeedsParticipation, verifyGit = true): HarnessNotificationTarget {
    const lease = this.notificationAuthority(request.ref.project, false, verifyGit),
      link = request.blocker.link;
    if (request.source.kind !== 'graph' || !link) {
      lease.assertCurrent();
      return { projectPath: request.ref.project, request: { ...request.ref } };
    }
    if (this.notificationReadFaults.has(link.runId)) throw new Error('NOTIFICATION_TARGET_UNAVAILABLE');
    let run: HarnessRun | null;
    try {
      run = this.harness.savedRun(link.runId);
    } catch {
      this.notificationReadFaults.add(link.runId);
      throw new Error('NOTIFICATION_TARGET_UNAVAILABLE');
    }
    if (!run || run.projectPath !== request.ref.project) {
      this.notificationReadFaults.add(link.runId);
      throw new Error('NOTIFICATION_TARGET_UNAVAILABLE');
    }
    const references = indexHarnessExecutions(run);
    const linked = run.attempts
      .filter((attempt) => attempt.cycle === link.cycle)
      .flatMap((attempt) =>
        attempt.stages.filter(
          (row, index) =>
            row.stageId === link.stageId &&
            references.get(attempt.cycle, index) === link.executionId &&
            references.ordinal(attempt.cycle, index) === link.attempt,
        ),
      );
    if (linked.length !== 1 || request.source.id !== `${run.id}:${link.executionId}`) throw new Error('NOTIFICATION_TARGET_CHANGED');
    let expected: ParticipationBlocker | null = null;
    synchronizeHarnessParticipation(
      run,
      { observe: () => null },
      {
        projectionSequence: (source, blocker) => {
          if (source.id === request.source.id) expected = blocker;
          return null;
        },
      },
      Date.now(),
    );
    if (request.state === 'open' && (!expected || canonical(expected as unknown as Json) !== canonical(request.blocker as unknown as Json)))
      throw new Error('NOTIFICATION_TARGET_CHANGED');
    lease.assertCurrent();
    return { projectPath: request.ref.project, runId: link.runId, cycle: link.cycle, executionId: link.executionId };
  }
  async openHarnessNotification(project: string, ref: ParticipationRequestRef) {
    project = this.notificationProject(project);
    if (project !== ref?.project) throw new Error('NOTIFICATION_TARGET_UNAVAILABLE');
    return this.notificationTarget(this.notifications().open(project, ref));
  }

  /** Private main-only owner navigation. No path is accepted from a renderer. */
  harnessOwner(command: HarnessOwnerCommand): HarnessArtifactProof | HarnessNotificationTarget {
    try {
      if (!command || typeof command !== 'object' || Array.isArray(command)) throw new Error();
      if (command.action === 'notification') {
        if (Object.keys(command).sort().join(',') !== 'action,requestId,requestVersion') throw new Error();
        if (!this.notificationJournal || this.notificationClosing) throw new Error();
        const found = this.projectMembersService()
          .listProjectMembers()
          .flatMap((project) =>
            project.members.flatMap((member) =>
              this.notificationJournal!.participation.list(member.root, Date.now()).filter(
                (request) => request.ref.id === command.requestId && request.ref.version === command.requestVersion,
              ),
            ),
          );
        if (found.length !== 1) throw new Error();
        return this.notificationTarget(found[0]);
      }
      if (command.action !== 'artifact' || Object.keys(command).sort().join(',') !== 'action,artifactIndex,cycle,executionId,runId')
        throw new Error();
      const run = this.harness.savedRun(command.runId);
      if (!run) throw new Error();
      const lease = this.notificationAuthority(run.projectPath);
      const roots = [run.projectPath, ...this.snapshotsService().artifactRoots(lease.project.projectId, run.id, command.executionId)];
      const target = resolveHarnessArtifact(run, command.cycle, command.executionId, command.artifactIndex, roots);
      const stat = fs.lstatSync(target, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new Error();
      lease.assertCurrent();
      return { path: target, dev: String(stat.dev), ino: String(stat.ino) };
    } catch {
      throw new Error(command?.action === 'artifact' ? 'HARNESS_ARTIFACT_UNAVAILABLE' : 'NOTIFICATION_TARGET_UNAVAILABLE');
    }
  }

  private adaptersService() {
    if (this.programAdapters) return this.programAdapters;
    const { opts } = this.kernel;
    if (!opts.background) throw new Error('ADAPTER_HOST_UNAVAILABLE: trusted desktop host is required');
    this.programAdapters = new ProgramAdapters({
      dataDir: opts.dataDir,
      authorizedHost: true,
      owner: createLocalOwnerPort(opts.dataDir, opts.background.profileId, opts.background.ownerBinary),
      members: () => this.projectMembersService(),
      gitHead: (root) => new Git(opts.getSettings().toolPaths.git || which('git', opts.env) || 'git', opts.env).head(root),
      secrets: opts.adapterSecrets,
      assertJobRead: (...args) => this.jobSourceHost().assertRead(...args),
      jobTargets: this.jobControlApplyHost().targets,
    });
    if (this.closingBackground) this.programAdapters.stopAccepting();
    return this.programAdapters;
  }
  async inspectProgramAdapter(projectPath: string, directory: string, runtimePath: string | null) {
    return this.adaptersService().inspect(projectPath, directory, runtimePath);
  }
  async registerProgramAdapter(projectPath: string, input: ProgramAdapterRegistration) {
    return this.adaptersService().register(projectPath, input);
  }
  async listProgramAdapters(projectPath: string) {
    return this.adaptersService().list(projectPath);
  }
  async revokeProgramAdapter(projectPath: string, connectionId: string, epoch: number) {
    return this.adaptersService().revoke(projectPath, connectionId, epoch);
  }
  async preflightProgramAdapter(projectPath: string, binding: AdapterBinding) {
    return this.adaptersService().preflight(projectPath, binding);
  }
  async submitProgramAdapter(projectPath: string, call: AdapterCall) {
    return this.adaptersService().submit(projectPath, call);
  }
  async listProgramAdapterOperations(projectPath: string) {
    return this.adaptersService().history(projectPath);
  }
  async actProgramAdapter(projectPath: string, key: string, seq: number, action: 'approve' | 'deny' | 'reconcile' | 'retry' | 'stop') {
    return this.adaptersService().action(projectPath, key, seq, action);
  }
  /** Trusted main/utility channel only. Never enters CoreApi or CORE_METHODS. */
  async adapterSecretOwner(command: AdapterSecretOwnerCommand) {
    const service = this.adaptersService();
    if (command.action === 'list') return service.secretBindings(command.projectPath, command.connectionId);
    if (command.action === 'prepare') return service.prepareSecret(command.input);
    if (command.action === 'publish') return service.publishSecret(command.input, command.scope);
    if (command.action === 'revoke') return service.revokeSecret(command.input);
    throw new Error('ADAPTER_SECRET_SCOPE');
  }

  private harnessInstructions() {
    return new HarnessInstructions(
      () => this.projectMembersService(),
      () => this.kernel.getMemoryServices().instructions,
      (projectPath) => this.prepareHarnessProject(projectPath),
      harnessInstructionAnalysis(this.kernel),
      (snapshotId) => this.kernel.hasExistingInstructionData(snapshotId),
    );
  }
  async getHarnessInstructionDocuments(projectPath: string) {
    return this.harnessInstructions().documents(projectPath);
  }
  async saveHarnessInstructionDocument(projectPath: string, revision: number, input: HarnessDocumentInput) {
    return this.harnessInstructions().saveDocument(projectPath, revision, input);
  }
  async previewHarnessInstructions(projectPath: string, request: string, workflow: HarnessWorkflow) {
    return this.harnessInstructions().preview(projectPath, request, validateHarnessWorkflow(workflow));
  }
  async getHarnessRunInstructions(projectPath: string, id: string, cycle: number) {
    const run = await this.harness.get(id);
    if (!run) throw new Error('Harness run not found');
    return this.harnessInstructions().snapshot(projectPath, run, cycle);
  }
  async getHarnessInstructionQuestions(projectPath: string, id: string, cycle: number) {
    const run = await this.harness.get(id);
    if (!run) throw new Error('Harness run not found');
    return this.harnessInstructions().questions(projectPath, run, cycle);
  }
  async answerHarnessInstructionQuestion(
    projectPath: string,
    id: string,
    cycle: number,
    executionId: string,
    questionId: string,
    revision: number,
    allowOnce: boolean,
  ) {
    const run = await this.harness.answerInstruction(projectPath, id, cycle, executionId, questionId, revision, allowOnce);
    if (run.background) this.backgroundRuntime?.observeInstructionAnswer(run.background.claim);
    return run;
  }
  /** Existing owner entry points may open a legacy Git root before it has registry identity.
   * Register exactly that physical root with no stage grants; reads never invent an ID. */
  private async prepareHarnessProject(projectPath: string): Promise<void> {
    if (!path.isAbsolute(projectPath)) throw new Error('Registered physical project required');
    const root = fs.realpathSync.native(projectPath);
    const same = (left: string, right: string) =>
      process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
    if (!same(path.resolve(projectPath), root)) throw new Error('Physical project path required');
    const members = this.projectMembersService();
    const matches = members.listProjectMembers().filter((project) => project.members.some((member) => same(member.root, root)));
    if (matches.length > 1) throw new Error('Registered project is ambiguous');
    if (!matches.length) {
      await members.attachProject(root);
      return;
    }
    await members.withProjectAuthority(matches[0].projectId, ({ project }) => {
      const selected = project.members.filter((member) => same(member.root, root));
      if (selected.length !== 1) throw new Error('Project member changed');
      members.verifyMember(selected[0]);
    });
  }
  async getHarnessWorkflow(projectPath: string) {
    const workflow = await this.harness.getWorkflow(projectPath);
    if (await this.harnessProjectHasHead(projectPath)) await this.prepareHarnessProject(projectPath);
    return workflow;
  }
  private async harnessProjectHasHead(projectPath: string): Promise<boolean> {
    const { env, getSettings } = this.kernel.opts;
    const result = await runProc(
      getSettings().toolPaths?.git || which('git', env) || 'git',
      ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
      { cwd: projectPath, env, timeoutMs: 5000 },
    );
    if (result.code === 1 && !result.stdout.trim() && !result.stderr.trim()) return false;
    if (result.code !== 0 || !/^[a-f0-9]{40,64}$/.test(result.stdout.trim())) throw new Error('Cannot verify project HEAD');
    return true;
  }
  async previewHarnessWorkflow(workflow: HarnessWorkflow): Promise<string[]> {
    const validated = validateHarnessWorkflow(workflow);
    return validated.version === 2 ? compileGraph(validated).order : validated.stages.map((stage) => stage.id);
  }
  async saveHarnessWorkflow(projectPath: string, workflow: HarnessWorkflow) {
    const validated = validateHarnessWorkflow(workflow);
    const pinned = validated.stages.filter(
      (stage) => stage.kind === 'program' && stage.adapterCall && stage.pageImport?.job?.qualification,
    );
    const leases = pinned.map((stage) => {
      if (stage.kind !== 'program') throw new Error('JOB_SOURCE_AUTHORITY_UNAVAILABLE');
      const projectId = stage.pageImport!.job!.qualification!.projectId;
      return captureJobSourceReadAuthority(this.projectMembersService(), projectId, () => {
        if (this.closingBackground) throw new Error('JOB_SEARCH_CLOSING');
      });
    });
    const assertPinned = () => {
      for (const lease of leases) lease.assertCurrent();
      for (const stage of pinned) {
        if (stage.kind !== 'program') throw new Error('JOB_SOURCE_AUTHORITY_UNAVAILABLE');
        this.adaptersService().backgroundProgram(projectPath, stage.adapterCall!, stage.pageImport!);
      }
    };
    assertPinned();
    // Saving a template is permitted before the first commit. A launch still
    // requires HEAD, trust, and exact registered membership in prepare().
    if (await this.harnessProjectHasHead(projectPath)) await this.prepareHarnessProject(projectPath);
    assertPinned();
    return this.harness.saveWorkflow(projectPath, validated, assertPinned);
  }
  async startHarnessRun(
    projectPath: string,
    request: string,
    workflow?: HarnessWorkflow,
    selection?: HarnessProducerSelection,
    expectedInstructionDigest?: string,
  ) {
    await this.prepareHarnessProject(projectPath);
    return this.harness.begin(projectPath, request, workflow, selection, expectedInstructionDigest);
  }
  listHarnessRuns(projectPath: string, options?: { scope: 'project-members' }) {
    return this.harness.list(projectPath, options);
  }
  getHarnessRun(id: string) {
    return this.harness.get(id);
  }
  stopHarnessRun(id: string) {
    return this.harness.stop(id);
  }
  recordHarnessEvidence(id: string, stageId: string, evidence: HarnessEvidence) {
    return this.harness.evidence(id, stageId, evidence);
  }
  retryHarnessRun(id: string) {
    return this.harness.retry(id);
  }

  on(fn: Listener): () => void {
    return this.kernel.on(fn);
  }

  /** После перезапуска приложения: оборванные прогоны встают в очередь и продолжаются сами. */
  async recover(): Promise<void> {
    await engine.recover(this.kernel);
    if (this.kernel.opts.background && fs.existsSync(path.join(this.kernel.opts.dataDir, 'adapters', 'operations')))
      await this.adaptersService().recover();
  }

  /** Настройки поменялись (например, лимит одновременных прогонов) — может, кого-то пора запустить из очереди. */
  settingsChanged() {
    void engine.pump(this.kernel);
  }

  // ——— Команды прогона ———

  async dispatch(cmd: CoreCommand): Promise<{ runId: string }> {
    const k = this.kernel;
    if (cmd.type === 'run.start') return { runId: await engine.start(k, cmd.input) };
    switch (cmd.type) {
      case 'run.resume':
        await engine.resume(k, cmd.runId);
        break;
      case 'run.restore':
        await engine.restore(k, cmd.runId);
        break;
      case 'gate.approve':
        await decide(k, cmd.runId, 'approve', cmd.comment);
        break;
      case 'gate.reject':
        await decide(k, cmd.runId, 'reject', cmd.comment, cmd.lineComments);
        break;
      case 'gate.cancel':
        await decide(k, cmd.runId, 'cancel');
        break;
      case 'gate.accept':
        await decide(k, cmd.runId, 'accept');
        break;
      case 'gate.fix':
        await decide(k, cmd.runId, 'fix', cmd.comment, cmd.lineComments);
        break;
      case 'gate.answer':
        await answer(k, cmd.runId, cmd.answers);
        break;
      case 'run.stop':
        await engine.stop(k, cmd.runId);
        break;
      case 'run.control':
        await control(k, cmd.runId, cmd.action);
        break;
      case 'run.skipChecks':
        await engine.skipChecks(k, cmd.runId);
        break;
      case 'run.rerunVisual':
        await engine.rerunVisual(k, cmd.runId);
        break;
      case 'run.merge':
        await pr.merge(k, cmd.runId, cmd.target);
        break;
      case 'run.pr':
        await pr.openPr(k, cmd.runId, cmd.base);
        break;
      case 'run.prMerge':
        await pr.mergePrOf(k, cmd.runId);
        break;
      case 'run.prFollowup':
        await pr.prFollowup(k, cmd.runId, cmd.items, cmd.note);
        break;
      case 'run.updateBranch':
        await pr.updateBranch(k, cmd.runId);
        break;
      case 'run.delete':
        await engine.deleteRun(k, cmd.runId, cmd.deleteBranch);
        break;
    }
    return { runId: cmd.runId };
  }

  // ——— Прогоны ———

  async listRuns() {
    return this.kernel.store.list();
  }
  async getRun(id: string) {
    return this.kernel.store.load(id);
  }
  async getLog(id: string) {
    return this.kernel.store.readLog(id);
  }
  async isDriving(id: string) {
    return this.kernel.driving.has(id);
  }
  getDiff(id: string) {
    return getDiff(this.kernel, id);
  }
  getChangedFiles(id: string) {
    return getChangedFiles(this.kernel, id);
  }
  getChangeDocs(id: string): Promise<ChangeDocs> {
    return getChangeDocs(this.kernel, id);
  }
  async getAttachment(id: string, index: number) {
    return getAttachment(this.kernel, id, index);
  }
  async getVisualShot(id: string, file: string) {
    return getVisualShot(this.kernel, id, file);
  }
  nextPartDraft(id: string) {
    return projects.nextPartDraft(this.kernel, id);
  }

  // ——— Ручная проверка ———

  startPreview(id: string) {
    return startPreview(this.kernel, id);
  }
  stopPreview(id: string) {
    return stopPreview(this.kernel, id);
  }
  async getPreview(id: string) {
    return getPreview(this.kernel, id);
  }

  // ——— Ветки и Pull Request ———

  listBranches(id: string) {
    return pr.listBranches(this.kernel, id);
  }
  mergeCheck(id: string, target?: string) {
    return pr.mergeCheck(this.kernel, id, target);
  }
  prReady(id: string) {
    return pr.prReady(this.kernel, id);
  }
  getPrStatus(id: string) {
    return pr.getPrStatus(this.kernel, id);
  }
  getPrDetails(id: string) {
    return pr.getPrDetails(this.kernel, id);
  }

  // ——— Менеджер прогона ———

  async getManagerChat(id: string): Promise<{ messages: ManagerMessage[]; thinking: boolean }> {
    return { messages: getManagerChat(this.kernel, id), thinking: this.kernel.managerBusy.has(id) };
  }
  askManager(id: string, text: string, images?: { name: string; data: Uint8Array }[]) {
    return askManager(this.kernel, id, text, images);
  }
  async getManagerImage(id: string, file: string) {
    return getManagerImage(this.kernel, id, file);
  }
  resolveManagerAction(id: string, messageId: string, apply: boolean) {
    return resolveManagerAction(this.kernel, id, messageId, apply);
  }

  // ——— Инструменты и подключение ———

  detectTools() {
    return detectTools(this.kernel.opts.env, this.kernel.opts.getSettings().toolPaths);
  }
  installTool(name: ToolName) {
    const { env, getSettings } = this.kernel.opts;
    return installTool(name, env, getSettings().toolPaths[name]);
  }
  detectNode() {
    return detectNode(this.kernel.opts.env);
  }
  installNode() {
    return installNode(this.kernel.opts.env);
  }
  testConnection() {
    return testConnection(this.kernel);
  }

  // ——— Проекты ———

  async detectProject(dir: string): Promise<DetectedProject> {
    const { env, getSettings } = this.kernel.opts;
    const gitBin = getSettings().toolPaths.git || which('git', env) || 'git';
    const git = new Git(gitBin, env);
    const inside = await git.isRepo(dir).catch(() => false);
    // Подпапка чужого репозитория — не проект: прогон ушёл бы в корень того репозитория.
    const repoRoot = inside ? ((await git.enclosingRoot(dir).catch(() => null)) ?? undefined) : undefined;
    // Репозиторий без единого коммита: прогону не от чего ответвиться — как и обычной папке, ему нужен первый коммит.
    const empty = inside && !repoRoot && !(await git.head(dir).catch(() => ''));
    const base = {
      ...detectProjectCommands(dir),
      envFiles: findEnvFiles(dir),
      isRepo: inside && !repoRoot && !empty,
      repoRoot,
      empty: empty || undefined,
      name: path.basename(dir),
    };
    if (inside) return base;
    const projectOf = projects.projectOfRoot(this.kernel, dir) ?? undefined;
    const nested = nestedRepos(dir);
    return { ...base, nested: nested.length ? nested : undefined, projectOf };
  }
  /** Проект с нуля: git init, .gitignore и первый коммит — дальше папка готова к прогонам. */
  async initRepo(dir: string): Promise<DetectedProject> {
    const { env, getSettings } = this.kernel.opts;
    const git = new Git(getSettings().toolPaths.git || which('git', env) || 'git', env);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`Папка не найдена: ${dir}`);
    if (nestedRepos(dir).length) throw new Error('В папке есть другие репозитории — соберите проект из них, а не делайте общий');
    await git.initRepo(dir, DEFAULT_GITIGNORE);
    return this.detectProject(dir);
  }
  private projectMembersService() {
    const { env, getSettings, dataDir } = this.kernel.opts;
    return new ProjectMembersService(dataDir, getSettings().toolPaths?.git || which('git', env) || 'git', env);
  }
  async createProject(input: NewProject) {
    return this.projectMembersService().createProject(input);
  }
  async attachProject(root: string) {
    return this.projectMembersService().attachProject(root);
  }
  async changeMembers(projectId: string, version: number, roots: string[]) {
    return this.projectMembersService().changeMembers(projectId, version, roots);
  }
  async getMembers(projectId: string) {
    return this.projectMembersService().getMembers(projectId);
  }
  async listProjectMembers() {
    return this.projectMembersService().listProjectMembers();
  }
  async getProjectAccess(projectId: string) {
    return this.projectMembersService().getProjectAccess(projectId);
  }
  async saveProjectAccess(projectId: string, memberVersion: number, accessVersion: number, stages: ProjectAccess['stages']) {
    return this.projectMembersService().saveProjectAccess(projectId, memberVersion, accessVersion, stages);
  }
  private snapshotsService() {
    const { env, getSettings, dataDir } = this.kernel.opts;
    const gitPath = getSettings().toolPaths.git || which('git', env) || 'git';
    return new SnapshotsService(dataDir, new Git(gitPath, env), new ProjectMembersService(dataDir, gitPath, env));
  }
  async checkCommands(dir: string, cmds: Record<string, string>): Promise<Record<string, CommandIssue[]>> {
    return Object.fromEntries(Object.entries(cmds).map(([key, cmd]) => [key, cmd.trim() ? checkCommand(dir, cmd) : []]));
  }
  detectCommandsAI(dir: string) {
    return projects.detectCommandsAI(this.kernel, dir);
  }
  suggestMode(task: string) {
    return projects.suggestMode(this.kernel, task);
  }
  async listProjects() {
    return projects.listProjects(this.kernel);
  }
  projectOverview(dir: string) {
    return projects.projectOverview(this.kernel, dir);
  }
  async projectStats(dir: string) {
    return projects.projectStats(this.kernel, dir);
  }
  projectBranches(dir: string, fetch?: boolean) {
    return projects.projectBranches(this.kernel, dir, fetch);
  }
  async forgetProject(dir: string) {
    projects.forgetProject(this.kernel, dir);
  }
  async getProjectConfig(dir: string) {
    return projects.getProjectConfig(this.kernel, dir);
  }
  async saveProjectConfig(dir: string, cfg: ProjectConfigInput) {
    return projects.saveProjectConfig(this.kernel, dir, cfg);
  }
  async detectForge(dir: string) {
    return projects.detectProjectForge(this.kernel, dir);
  }
  async getKnowledge(dir: string) {
    return projects.getKnowledge(this.kernel, dir);
  }
  async saveKnowledge(dir: string, k: ProjectKnowledge) {
    return projects.saveKnowledge(this.kernel, dir, k);
  }
  async saveKnowledgeProfile(dir: string, profile: string, expectedProfile?: string) {
    return projects.saveKnowledgeProfile(this.kernel, dir, profile, expectedProfile);
  }
  async removeKnowledgeLesson(dir: string, lesson: ProjectLesson) {
    return projects.removeKnowledgeLesson(this.kernel, dir, lesson);
  }
  refreshProfile(dir: string) {
    return projects.refreshProfile(this.kernel, dir);
  }
  cleanWorkingCopy(dir: string, how: 'stash' | 'discard') {
    return projects.cleanWorkingCopy(this.kernel, dir, how);
  }
  checkEnvironment(dir: string) {
    return projects.checkEnvironment(this.kernel, dir);
  }

  // ——— Место на диске ———

  getStorage() {
    return getStorage(this.kernel);
  }
  cleanStorage(id: StorageItem['id']) {
    return cleanStorage(this.kernel, id);
  }

  // ——— Чаты ———

  async listChats() {
    return chat.listChats(this.kernel);
  }
  async getChat(id: string) {
    return chat.getChat(this.kernel, id);
  }
  createChat(o: Parameters<typeof chat.createChat>[1]) {
    return chat.createChat(this.kernel, o);
  }
  async updateChat(id: string, patch: Parameters<typeof chat.updateChat>[2]) {
    return chat.updateChat(this.kernel, id, patch);
  }
  deleteChat(id: string) {
    return chat.deleteChat(this.kernel, id);
  }
  async controlChatBrowser(id: string, action: ChatBrowserAction) {
    return controlChatBrowser(this.kernel, id, action);
  }
  async chatBrowserAvailable() {
    return chatBrowserAvailable(this.kernel);
  }
  async chatWorkDir(id: string) {
    return chat.chatWorkDir(this.kernel, id);
  }
  listDesignFiles(projectPath: string) {
    return chat.listDesignFiles(this.kernel, projectPath);
  }
  async readDesignFile(file: string) {
    return chat.readDesignFile(file);
  }
  async newDesignFile(file: string) {
    return chat.newDesignFile(file);
  }
  listChatFiles(projectPath: string) {
    return chat.listChatFiles(this.kernel, projectPath);
  }
  getGitGraph(projectPath: string, limit?: number) {
    return gitGraph(this.kernel, projectPath, limit);
  }
  getGitCommitDiff(projectPath: string, hash: string) {
    return gitCommitDiff(this.kernel, projectPath, hash);
  }
  async readChatFile(projectPath: string, rel: string) {
    return chat.readChatFile(projectPath, rel);
  }
  /** Сжатие идёт в фоне, как ход: результат приходит событиями chat.updated. */
  async compactChat(id: string): Promise<void> {
    const run = chat.compactChat(this.kernel, id);
    // Отказ (не claude, агент занят) — сразу вызывающему; дальше всё в сообщении ответа.
    await Promise.race([run, new Promise((r) => setTimeout(r, 50))]);
    run.catch(() => {});
  }
  async chatDefaultModel(agent: AgentKind) {
    return chat.chatDefaultModel(this.kernel, agent);
  }
  async listOpencodeModels(dir?: string) {
    return listOpencodeModels(this.kernel, dir);
  }
  async listAgyModels() {
    return listAgyModels(this.kernel);
  }
  async listMcp(projectPath?: string) {
    return mcpstore.listMcp(this.kernel, projectPath);
  }
  async searchMcp(query: string) {
    return mcpstore.searchMcp(query);
  }
  async installMcp(o: Parameters<typeof mcpstore.installMcp>[1]) {
    return mcpstore.installMcp(this.kernel, o);
  }
  async removeMcp(o: Parameters<typeof mcpstore.removeMcp>[1]) {
    return mcpstore.removeMcp(this.kernel, o);
  }
  async copyMcp(o: Parameters<typeof mcpstore.copyMcp>[1]) {
    return mcpstore.copyMcp(this.kernel, o);
  }
  async updateMcp(o: Parameters<typeof mcpstore.updateMcp>[1]) {
    return mcpstore.updateMcp(this.kernel, o);
  }
  async checkMcp(projectPath?: string) {
    return mcpstore.checkMcp(this.kernel, projectPath);
  }
  async searchSkills(query: string) {
    return skillstore.searchSkills(query);
  }
  async installSkill(o: Parameters<typeof skillstore.installSkill>[1]) {
    return skillstore.installSkill(this.kernel, o);
  }
  async copySkill(o: Parameters<typeof skillstore.copySkill>[1]) {
    return skillstore.copySkill(this.kernel, o);
  }
  async removeSkill(o: { projectPath?: string; name: string; source: 'project' | 'user' }) {
    return skillstore.removeSkill(this.kernel, o);
  }
  async listChatSkills(projectPath?: string) {
    return chat.listChatSkills(this.kernel, projectPath);
  }
  /** Ход идёт в фоне: ответ приходит событиями chat.updated. */
  async sendChat(id: string, text: string, files?: { name: string; data: Uint8Array }[], jobRead?: JobChatReadSelection): Promise<void> {
    const turn = chat.sendChat(this.kernel, id, text, files, jobRead);
    // Ошибки до начала хода (пустое сообщение) — сразу вызывающему; дальше всё в сообщении ответа.
    await Promise.race([turn, new Promise((r) => setTimeout(r, 50))]);
    turn.catch(() => {});
  }
  async allowChatMcp(id: string, tool: { server: string; tool: string; always?: boolean }): Promise<void> {
    const turn = chat.allowChatMcp(this.kernel, id, tool);
    await Promise.race([turn, new Promise((r) => setTimeout(r, 50))]);
    turn.catch(() => {});
  }
  async grantChatFullAccess(id: string): Promise<void> {
    const turn = chat.grantChatFullAccess(this.kernel, id);
    await Promise.race([turn, new Promise((r) => setTimeout(r, 50))]);
    turn.catch(() => {});
  }
  async answerChatPermission(id: string, requestId: string, answer: 'once' | 'always' | 'deny') {
    chat.answerChatPermission(this.kernel, id, requestId, answer);
  }
  stopChat(id: string) {
    return chat.stopChat(this.kernel, id);
  }
  async unqueueChat(id: string, messageId: string) {
    return chat.unqueueChat(this.kernel, id, messageId);
  }
  chatToTask(id: string) {
    return chat.chatToTask(this.kernel, id);
  }
  getChatDiff(id: string) {
    return chat.chatDiff(this.kernel, id);
  }
  getChatChangedFiles(id: string) {
    return chat.chatChangedFiles(this.kernel, id);
  }
}
