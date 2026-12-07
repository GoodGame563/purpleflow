import type { HarnessInstructionPort } from './services/harness-instructions.js';
import type { InstructionGate } from './services/instructions.js';
import type { HarnessAdapterPort, HarnessOwnedAdapterResult } from './services/harness-adapters.js';
import type { AdapterReply, Json } from './model/adapters.js';
import { canonical } from './adapters/schema.js';
import { projectJobQueue } from './jobs/matching.js';
import { HarnessJobSources, jobInvocationStage, normalizeAdapterJobPage } from './services/harness-job-sources.js';
import { JobSourceResponseError } from './services/job-search-sources.js';
import { parseJobSourceReadPins } from './services/job-source-descriptor.js';
import { jobSourcePageDigest, jobSourcePageToWire } from './job-search-sources/page.js';
import type { JobSourceReadPins, JobSourceReadEvidence } from './model/job-search-qualification.js';
import type { JobSourceOperationIdentity } from './model/job-search-source-workspace.js';
import type { ProgramAdapters } from './services/program-adapters.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { killGroup, run as runProc } from './proc.js';
import { writeAtomic } from './store.js';
import { redactDiagnostics } from './redact.js';
import { trace } from './trace.js';
import { updateHarnessObservation, recordHarnessToolObservation } from './services/harness-observability.js';
import type {
  HarnessEvidence,
  HarnessProducerSelection,
  HarnessJointCandidate,
  HarnessJointReceipt,
  HarnessGraph,
  HarnessProfile,
  HarnessRole,
  HarnessRun,
  HarnessStage,
  HarnessStageResult,
  HarnessWorkflow,
} from './model/harness.js';
import { compileGraph, frontier, returnPath } from './harness-graph.js';
import { jointPins, sameJointPins, type HarnessAssignments, type VerifiedProducer } from './services/harness-assignments.js';
import type { HarnessCodex } from './services/harness-codex.js';
import { pinKey } from './services/snapshots.js';
import type { HarnessBackgroundSupport, BackgroundOwnedCommand } from './background/graph-port.js';
import type { BackgroundClaim, BackgroundSnapshot } from './model/background.js';
import { MAX_WIRE_PAGE_BYTES, pageImportStream, parseWirePage } from './background/pages.js';
import { backgroundDigest, resolveBackgroundExecutable } from './background/authority.js';
import type { OwnedLaunch } from './windows-receipts.js';
import {
  cleanOwnedOutcome,
  failedOwnedOutcome,
  backgroundOutcomeFault,
  ownedCommandStopped,
  publicBackgroundRun,
  sameBackgroundClaim,
  sameStopRef,
  validateBackgroundRun,
} from './harness-background.js';

const roles: HarnessRole[] = ['planner', 'executor', 'checks', 'reviewer', 'visual', 'auditor'];
const now = () => new Date().toISOString();
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
type GraphProgram = Extract<HarnessStage, { kind: 'program' }>;
type GraphProgramTask = { stageId: string; executionId: string; cycle: number; grant: string; stage: GraphProgram };
type GraphSettlement = {
  durationMs: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  finishedAt: string;
};
function object(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
}
function text(value: unknown, name: string, max = 10000): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new Error(`Invalid ${name}`);
}
function strings(value: unknown, name: string): asserts value is string[] {
  if (!Array.isArray(value) || value.length > 200 || value.some((v) => typeof v !== 'string' || v.length > 10000 || v.includes('\0')))
    throw new Error(`Invalid ${name}`);
}
function profile(value: unknown): asserts value is HarnessProfile {
  object(value);
  text(value.model, 'model', 200);
  text(value.effort, 'effort', 50);
  if (typeof value.instructions !== 'string' || value.instructions.length > 100000 || value.instructions.includes('\0'))
    throw new Error('Invalid instructions');
  strings(value.skills, 'skills');
  strings(value.tools, 'tools');
}
function strength(p: HarnessProfile): number {
  const models: Record<string, number> = { 'gpt-6-luna': 1, 'gpt-6.1-sol': 2, 'gpt-6.2-astra': 3 };
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const model = Object.hasOwn(models, p.model) ? models[p.model] : undefined;
  const effort = efforts.indexOf(p.effort);
  return model && effort >= 0 ? model * 10 + effort : -1;
}

/** Unknown model pairs cannot claim a stronger reviewer. Program-only workflows need no agent profile. */
export function validateHarnessWorkflow(value: unknown): HarnessWorkflow {
  object(value);
  if (value.version !== 1 && value.version !== 2) throw new Error('Unsupported workflow version');
  text(value.name, 'workflow name', 200);
  if (!Array.isArray(value.stages) || value.stages.length < 1 || value.stages.length > 50) throw new Error('Expected 1–50 stages');
  const ids = new Set<string>();
  for (const s of value.stages) {
    object(s);
    text(s.id, 'stage ID', 80);
    if (!idPattern.test(s.id) || ids.has(s.id)) throw new Error('Invalid or duplicate stage ID');
    ids.add(s.id);
    if (s.instructionChoice !== undefined) {
      object(s.instructionChoice);
      if (Object.keys(s.instructionChoice).sort().join(',') !== 'disabled,enabled,extra') throw new Error('Invalid instruction choice');
      for (const list of [s.instructionChoice.enabled, s.instructionChoice.disabled]) {
        strings(list, 'instruction selection');
        if (list.some((id) => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) || new Set(list).size !== list.length)
          throw new Error('Invalid instruction selection');
      }
      if ((s.instructionChoice.enabled as string[]).some((id) => (s.instructionChoice as { disabled: string[] }).disabled.includes(id)))
        throw new Error('Enabled and disabled instruction documents overlap');
      if (
        typeof s.instructionChoice.extra !== 'string' ||
        s.instructionChoice.extra.length > 100000 ||
        s.instructionChoice.extra.includes('\0')
      )
        throw new Error('Invalid extra instruction');
    }
    text(s.title, 'stage title', 200);
    if (!roles.includes(s.role as HarnessRole)) throw new Error('Invalid stage role');
    if (!Number.isSafeInteger(s.timeoutMs) || (s.timeoutMs as number) < 1 || (s.timeoutMs as number) > 86400000)
      throw new Error('Invalid stage timeout');
    if (s.adapterCall !== undefined && s.kind !== 'program') throw new Error('Adapter calls require a program stage');
    if (s.kind === 'program') {
      text(s.command, 'command', 10000);
      strings(s.args, 'arguments');
      if (!['trusted-host', 'project-only'].includes(String(s.isolation))) throw new Error('Invalid program isolation');
      if (s.adapterCall !== undefined) {
        object(s.adapterCall);
        const call = s.adapterCall;
        if (s.command !== '@harness/adapter-operation' || (s.args as string[]).length || s.isolation !== 'trusted-host')
          throw new Error('Adapter operations require a trusted-host stage with the fixed non-executable command and no arguments');
        if (Object.keys(call).sort().join(',') !== 'accountId,configHash,connectionId,destination,digest,epoch,input,operation,revision')
          throw new Error('Invalid adapter operation binding');
        for (const key of ['connectionId', 'revision', 'operation', 'accountId', 'destination']) text(call[key], `adapter ${key}`, 512);
        for (const key of ['digest', 'configHash'])
          if (typeof call[key] !== 'string' || !/^[0-9a-f]{64}$/.test(call[key] as string)) throw new Error('Invalid adapter binding hash');
        if (
          !Number.isSafeInteger(call.epoch) ||
          (call.epoch as number) < 1 ||
          Buffer.byteLength(canonical(call.input as Json)) > 1024 * 1024
        )
          throw new Error('Invalid adapter epoch or input');
      } else if (s.command === '@harness/adapter-operation') throw new Error('Adapter command requires a pinned adapterCall');
      if (Object.hasOwn(s, 'pageImport')) {
        if (value.version !== 2 || s.pageImport === null || typeof s.pageImport !== 'object' || Array.isArray(s.pageImport))
          throw new Error('Page import is available only on v2 graph programs');
        const pageImport = s.pageImport as Record<string, unknown>;
        const keys = Object.keys(pageImport).sort();
        if (!['accountId,sourceId,streamId,version', 'accountId,job,sourceId,streamId,version'].includes(keys.join(',')))
          throw new Error('Invalid page import fields');
        if (
          pageImport.version !== 1 ||
          [pageImport.sourceId, pageImport.accountId, pageImport.streamId].some(
            (id) => typeof id !== 'string' || !id.trim() || id.length > 512 || id.includes('\0'),
          )
        ) {
          throw new Error('Invalid page import scope');
        }
        if (pageImport.job !== undefined) {
          object(pageImport.job);
          if (
            !s.adapterCall ||
            !['ruleVersion,rules', 'qualification,ruleVersion,rules'].includes(Object.keys(pageImport.job).sort().join(',')) ||
            !Array.isArray(pageImport.job.rules)
          )
            throw new Error('Job pages require a registered adapter and an explicit normalization policy');
          text(pageImport.job.ruleVersion, 'job rule version', 512);
          if (Object.hasOwn(pageImport.job, 'qualification')) parseJobSourceReadPins(pageImport.job.qualification);
          const call = s.adapterCall as Record<string, unknown>;
          if (
            call.accountId !== pageImport.accountId ||
            !call.input ||
            typeof call.input !== 'object' ||
            Array.isArray(call.input) ||
            Object.hasOwn(call.input, 'cursor')
          )
            throw new Error('Job page input must pin the account and omit the host-owned cursor');
          projectJobQueue({
            projectId: 'validation',
            events: [],
            ruleVersion: pageImport.job.ruleVersion,
            rules: pageImport.job.rules,
            manual: [],
          });
        } else if (s.adapterCall) throw new Error('Registered page reads require the job page contract');
      }
    } else if (s.kind === 'external' || s.kind === 'agent') {
      if (Object.hasOwn(s, 'pageImport')) throw new Error('Page import is available only on graph programs');
      profile(s.profile);
      if (s.kind === 'agent' && (s.adapter !== 'codex' || !['read-only', 'project-only'].includes(String(s.isolation))))
        throw new Error('Invalid agent adapter or isolation');
      if (Object.hasOwn(s, 'runtime')) {
        if (s.kind !== 'agent' || s.role !== 'executor' || value.version !== 1)
          throw new Error('Ordinary runtime requires a linear executor');
        object(s.runtime);
        const runtime = s.runtime;
        if (
          Object.keys(runtime)
            .filter((key) => key !== 'windowsSandbox')
            .sort()
            .join(',') !== 'access,effort,instructions,kind,model' ||
          (Object.hasOwn(runtime, 'windowsSandbox') && runtime.windowsSandbox !== 'elevated') ||
          runtime.kind !== 'purpleflow'
        )
          throw new Error('Invalid ordinary runtime');
        text(runtime.model, 'runtime model', 200);
        text(runtime.effort, 'runtime effort', 50);
        if (typeof runtime.instructions !== 'string' || runtime.instructions.length > 100000)
          throw new Error('Invalid runtime instructions');
        if (!['builtin-workspace-write', 'builtin-read-only'].includes(String(runtime.access))) throw new Error('Invalid builtin access');
      }
    } else throw new Error('Invalid stage kind');
  }
  const workflow = structuredClone(value) as unknown as HarnessWorkflow;
  if (workflow.stages.some((stage) => stage.kind === 'agent' && stage.runtime) && workflow.stages.length !== 1)
    throw new Error('Штатный Codex V1 требует отдельный одноэтапный сценарий исполнителя. Совместные проверки запускаются отдельно.');
  if (workflow.version === 2) {
    for (const stage of workflow.stages) {
      if (stage.role !== 'checks' || (stage.kind !== 'external' && !(stage.kind === 'program' && stage.isolation === 'trusted-host')))
        throw new Error('Graph stages must be checks using external reports or trusted-host programs');
    }
    compileGraph(workflow);
    return workflow;
  }
  const executors = workflow.stages.filter((s) => s.role === 'executor' && s.kind !== 'program');
  if (executors.length > 1)
    throw new Error('Multiple agent/external executors are unsupported in one cycle; retry starts a fresh candidate');
  let executor: HarnessProfile | undefined;
  for (const stage of workflow.stages) {
    if (stage.kind === 'agent' && stage.runtime) continue;
    if (stage.kind === 'program' || !['executor', 'reviewer'].includes(stage.role)) continue;
    if (strength(stage.profile) < 0) throw new Error('Executor/reviewer must use a known stronger model pair and supported effort');
    if (stage.role === 'executor') executor = stage.profile;
    else if (executors.length) {
      if (!executor) throw new Error('Every reviewer must follow its executor');
      const sameModel = executor.model === stage.profile.model;
      if (strength(stage.profile) <= strength(executor) || (sameModel && executor.model !== 'gpt-6.2-astra'))
        throw new Error('Reviewer must use a known stronger model; higher effort on the same model is allowed only for Astra');
    }
  }
  return workflow;
}

// Joint state is validated before this policy is used; ordinary status semantics stay separate.
function hasUnlimitedCycles(run: HarnessRun): boolean {
  return isOrdinaryWorkflow(run.workflow) || (run.workflow.version === 1 && Boolean(run.joint && run.selection));
}

function isOrdinaryWorkflow(workflow: HarnessWorkflow): boolean {
  return (
    workflow.version === 1 &&
    workflow.stages.length === 1 &&
    workflow.stages[0].kind === 'agent' &&
    workflow.stages[0].runtime?.kind === 'purpleflow'
  );
}

export function defaultHarnessWorkflow(): HarnessWorkflow {
  const titles: Record<HarnessRole, string> = {
    planner: 'Планирование',
    executor: 'Реализация',
    checks: 'Программные проверки',
    reviewer: 'Ревью',
    visual: 'Визуальная проверка',
    auditor: 'Независимый аудит',
  };
  return {
    version: 1,
    name: 'Разработка · шесть этапов',
    stages: roles.map((role) => ({
      id: role,
      title: titles[role],
      role,
      kind: 'external',
      timeoutMs: 3600000,
      profile: {
        model: role === 'executor' ? 'gpt-6.1-sol' : role === 'visual' ? 'gpt-6.1-terra' : 'gpt-6.2-astra',
        effort: role === 'auditor' ? 'xhigh' : 'high',
        instructions:
          role === 'checks'
            ? 'Выполни настоящие проверки проекта и приложи результаты.'
            : `Выполни этап «${titles[role]}» для запроса. Приложи отчёт и артефакты точной ревизии.`,
        skills: [],
        tools: [],
      },
    })),
  };
}

/** Stable fingerprint for the executable authority granted to a saved check graph. */
export function graphGrant(g: HarnessGraph): string {
  return JSON.stringify([
    g.version,
    g.stages.map((s) => [
      s.id,
      s.role,
      s.kind,
      s.kind === 'program'
        ? s.adapterCall
          ? [
              s.command,
              s.args,
              s.isolation,
              s.timeoutMs,
              canonical(s.adapterCall as unknown as Json),
              ...(s.pageImport ? [canonical(s.pageImport as unknown as Json)] : []),
            ]
          : s.pageImport
            ? [
                s.command,
                s.args,
                s.isolation,
                s.timeoutMs,
                [s.pageImport.version, s.pageImport.sourceId, s.pageImport.accountId, s.pageImport.streamId],
              ]
            : [s.command, s.args, s.isolation, s.timeoutMs]
        : null,
    ]),
    g.edges.map((e) => [e.from, e.to, e.on, e.maxReturns ?? null]),
  ]);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // Only ESRCH proves that the owner is gone. Permission and platform errors are ambiguous.
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Durable Harness state. The project config is never used to overwrite an existing run's snapshot. */
export class HarnessService {
  private readonly observationEpoch = randomUUID();
  private readonly rowCreation = new Map<HarnessStageResult, string>();
  private readonly dir: string;
  private readonly active = new Map<string, Promise<void>>();
  private readonly stopRequests = new Set<string>();
  private readonly graphQueue = new Map<string, Promise<void>>();
  private readonly graphFaults = new Map<string, string>();
  private readonly graphSettlements = new Map<string, Map<string, GraphSettlement>>();
  private readonly graphNoSpawn = new Map<string, Set<string>>();
  private readonly pendingGraphLaunches = new Map<string, Set<string>>();
  private readonly graphStopRequests = new Set<string>();
  private readonly retainedLocks = new Map<string, number>();
  private readonly uncertainLocks = new Set<string>();
  private readonly backgroundStops = new Set<string>();
  private readonly backgroundTasks = new Map<string, Set<Promise<void>>>();
  private readonly jobSources?: HarnessJobSources;
  constructor(
    dataDir: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly assignments?: HarnessAssignments,
    private readonly codex?: HarnessCodex,
    private readonly background?: HarnessBackgroundSupport,
    private readonly instructions?: HarnessInstructionPort,
    private readonly adapters?: HarnessAdapterPort,
    private readonly observedSave?: (run: HarnessRun) => void,
  ) {
    this.dir = path.join(dataDir, 'harness', 'runs');
    fs.mkdirSync(this.dir, { recursive: true });
    if (background?.jobSources && adapters?.assertRead)
      this.jobSources = new HarnessJobSources({
        access: background.jobSources,
        owner: background.owner,
        load: (id) => this.load(id),
        assertClaim: (run) => background.assertClaim(run.background!.claim, this.backgroundSnapshot(run)),
        assertRead: (project, stage) => adapters.assertRead!(project, stage.adapterCall!),
        quiescent: adapters.quiescent,
      });
  }

  private file(id: string): string {
    if (!idPattern.test(id)) throw new Error('Invalid run ID');
    return path.join(this.dir, `${id}.json`);
  }

  private graphFenceFile(id: string): string {
    return `${this.file(id)}.dirty`;
  }

  private graphFenceFault(id: string): string | undefined {
    const file = this.graphFenceFile(id);
    if (!fs.existsSync(file)) return undefined;
    try {
      const fault = fs.readFileSync(file, 'utf8').trim();
      return redactDiagnostics(fault || 'Harness graph has an unresolved storage write', this.env).slice(0, 2000);
    } catch (error) {
      return redactDiagnostics(`Harness graph has an unreadable storage fence: ${(error as Error).message}`, this.env).slice(0, 2000);
    }
  }

  private writeGraphFence(run: HarnessRun): void {
    if (run.workflow.version !== 2) return;
    fs.writeFileSync(this.graphFenceFile(run.id), `${run.storageFault ?? 'Harness graph write in progress'}\n`, { flag: 'w' });
  }

  private clearGraphFence(id: string): void {
    try {
      fs.unlinkSync(this.graphFenceFile(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private lockHeader(graph: boolean): Buffer {
    return Buffer.from(graph ? `${process.pid}\nHARNESS_GRAPH_V2` : String(process.pid), 'utf8');
  }

  private writeLockHeader(fd: number, graph: boolean): void {
    const header = this.lockHeader(graph);
    const written = fs.writeSync(fd, header, 0, header.length, 0);
    if (written !== header.length) throw new Error('Could not write complete Harness lock header');
    fs.fsyncSync(fd);
  }

  private async project(projectPath: string): Promise<string> {
    text(projectPath, 'project path', 32000);
    if (!path.isAbsolute(projectPath)) throw new Error('Project path must be absolute');
    const resolved = fs.realpathSync(projectPath);
    if (!fs.statSync(resolved).isDirectory()) throw new Error('Project must be a directory');
    const result = await runProc('git', ['rev-parse', '--show-toplevel'], { cwd: resolved, env: this.env, timeoutMs: 5000 });
    if (result.code !== 0 || fs.realpathSync(result.stdout.trim()) !== resolved) throw new Error('Project must be the Git repository root');
    return resolved;
  }

  private config(projectPath: string): string {
    const dir = path.join(projectPath, '.harness');
    if (fs.existsSync(dir) && (fs.lstatSync(dir).isSymbolicLink() || !fs.statSync(dir).isDirectory()))
      throw new Error('.harness must be a real project directory');
    const file = path.join(dir, 'workflow.json');
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error('Workflow config cannot be a symbolic link');
    return file;
  }

  async getWorkflow(projectPath: string): Promise<HarnessWorkflow> {
    const file = this.config(await this.project(projectPath));
    return fs.existsSync(file) ? validateHarnessWorkflow(JSON.parse(fs.readFileSync(file, 'utf8'))) : defaultHarnessWorkflow();
  }

  async saveWorkflow(projectPath: string, workflow: HarnessWorkflow, beforeWrite?: () => void): Promise<HarnessWorkflow> {
    const validated = validateHarnessWorkflow(workflow);
    const file = this.config(await this.project(projectPath));
    beforeWrite?.();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // This pattern ignores itself too: local instructions/tools/config never enter commits accidentally.
    const ignore = path.join(path.dirname(file), '.gitignore');
    if (fs.existsSync(ignore) && fs.lstatSync(ignore).isSymbolicLink()) throw new Error('Invalid .harness/.gitignore');
    writeAtomic(ignore, '*\n');
    writeAtomic(file, JSON.stringify(validated, null, 2) + '\n');
    writeAtomic(this.trustFile(path.dirname(path.dirname(file))), JSON.stringify(validated));
    return validated;
  }

  private trustFile(projectPath: string): string {
    return path.join(this.dir, '..', 'trusted-workflows', `${createHash('sha256').update(projectPath).digest('hex')}.json`);
  }

  private checkProgramTrust(projectPath: string, workflow: HarnessWorkflow): void {
    const hostPrograms = workflow.stages.filter((s) => s.kind === 'program' && s.isolation === 'trusted-host');
    if (!hostPrograms.length) return;
    const file = this.trustFile(projectPath);
    const trusted = fs.existsSync(file) ? validateHarnessWorkflow(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
    if (workflow.version === 2) {
      if (!trusted || trusted.version !== 2 || graphGrant(trusted) !== graphGrant(workflow))
        throw new Error('Host graph is not trusted. Review and explicitly save its complete route and commands before running.');
      return;
    }
    const permissions =
      (trusted?.version === 1 ? trusted.stages : undefined)
        ?.filter((s) => s.kind === 'program')
        .map((s) =>
          s.kind === 'program' ? JSON.stringify([s.command, s.args, s.isolation, ...(s.adapterCall ? [s.adapterCall] : [])]) : '',
        ) ?? [];
    for (const stage of hostPrograms) {
      if (stage.kind !== 'program') continue;
      const permission = permissions.indexOf(
        JSON.stringify([stage.command, stage.args, stage.isolation, ...(stage.adapterCall ? [stage.adapterCall] : [])]),
      );
      if (permission < 0)
        throw new Error(
          'Host program is not trusted. Review and explicitly save its command, arguments, isolation and occurrence count before running.',
        );
      permissions.splice(permission, 1);
    }
  }

  private save(run: HarnessRun): void {
    run.updatedAt = now();
    try {
      updateHarnessObservation(run, run.updatedAt, this.observationEpoch, this.rowCreation);
    } catch {
      trace('harness observation', 'OBSERVATION_UNAVAILABLE');
    }
    for (const attempt of run.attempts) for (const row of attempt.stages) this.rowCreation.delete(row);
    try {
      this.writeGraphFence(run);
      this.writeRun(run);
      if (run.workflow.version === 2) {
        this.clearGraphFence(run.id);
      }
    } catch (error) {
      if (run.workflow.version === 2) {
        const fault = this.rememberGraphFault(run.id, error);
        try {
          const current = this.load(run.id) ?? structuredClone(run);
          this.applyGraphStorageFault(current, fault, this.pendingGraphLaunches.get(run.id) ?? new Set<string>());
          current.updatedAt = now();
          this.writeRun(current);
          this.clearGraphFence(current.id);
          this.afterSuccessfulSave(current);
        } catch (recoveryError) {
          trace('harness graph storage recovery', redactDiagnostics((recoveryError as Error).message, this.env));
        }
      }
      throw error;
    }
    this.afterSuccessfulSave(run);
  }

  private writeRun(run: HarnessRun): void {
    writeAtomic(this.file(run.id), JSON.stringify(run, null, 2) + '\n', { flush: Boolean(run.background) });
  }

  private rememberGraphFault(id: string, error: unknown): string {
    const existing = this.graphFaults.get(id);
    if (existing) return existing;
    const message = redactDiagnostics(error instanceof Error ? error.message : String(error), this.env).slice(0, 2000);
    const fault = message || 'Harness graph storage failed';
    this.graphFaults.set(id, fault);
    this.requestGraphStop(id);
    return fault;
  }

  private requestGraphStop(id: string): void {
    if (this.graphStopRequests.has(id)) return;
    this.graphStopRequests.add(id);
    void killGroup(`harness-${id}`).catch((error: unknown) => {
      trace('harness graph stop request', redactDiagnostics((error as Error).message, this.env));
    });
  }

  private applyGraphSettlement(run: HarnessRun, executionId: string, settlement: GraphSettlement): boolean {
    const result = run.attempts.flatMap((attempt) => attempt.stages).find((row) => row.executionId === executionId);
    if (!result || result.status === 'skipped') return false;
    const persistedReturn = result.returned === true && result.status === 'failed';
    const changed =
      result.status !== (persistedReturn ? 'failed' : 'blocked') ||
      result.unknown !== (persistedReturn ? undefined : true) ||
      result.durationMs !== settlement.durationMs ||
      result.exitCode !== settlement.exitCode ||
      result.stdout !== settlement.stdout ||
      result.stderr !== settlement.stderr ||
      result.finishedAt !== settlement.finishedAt ||
      result.ownerPid !== undefined;
    result.durationMs = settlement.durationMs;
    result.exitCode = settlement.exitCode;
    result.stdout = settlement.stdout;
    result.stderr = settlement.stderr;
    result.finishedAt = settlement.finishedAt;
    result.status = persistedReturn ? 'failed' : 'blocked';
    if (persistedReturn) delete result.unknown;
    else result.unknown = true;
    result.message = `Программа завершилась, но ошибка хранения остановила граф: ${run.storageFault ?? 'причина сохранена отдельно'}`;
    delete result.ownerPid;
    return changed;
  }

  private rememberGraphNoSpawn(id: string, executionId: string): void {
    let rows = this.graphNoSpawn.get(id);
    if (!rows) {
      rows = new Set();
      this.graphNoSpawn.set(id, rows);
    }
    rows.add(executionId);
  }

  private rememberGraphSettlement(id: string, executionId: string, settlement: GraphSettlement): void {
    let settlements = this.graphSettlements.get(id);
    if (!settlements) {
      settlements = new Map();
      this.graphSettlements.set(id, settlements);
    }
    settlements.set(executionId, settlement);
  }

  private applyGraphStorageFault(run: HarnessRun, fault: string, unstarted: Set<string> = new Set()): boolean {
    if (run.workflow.version !== 2) return false;
    let changed = false;
    const safeFault = redactDiagnostics(fault, this.env).slice(0, 2000) || 'Harness graph storage failed';
    const previousStop = run.stop;
    if (!run.storageFault) {
      run.storageFault = safeFault;
      changed = true;
    }
    changed = this.stopGraph(run, 'interrupted', run.storageFault) || changed;
    if (run.stop !== previousStop) changed = true;
    for (const result of this.stages(run)) {
      if (result.status !== 'running') continue;
      const noSpawn = this.graphNoSpawn.get(run.id)?.has(result.executionId!) === true;
      if (result.launchState !== 'reserved' && !noSpawn && !unstarted.has(result.executionId!)) continue;
      result.status = 'skipped';
      result.message = noSpawn
        ? 'Не запущено: выдача не сохранилась и spawn не вызывался'
        : 'Не запущено: ошибка хранения остановила выдачу';
      result.finishedAt = now();
      result.launchState = 'reserved';
      delete result.ownerPid;
      changed = true;
    }
    for (const [executionId, settlement] of this.graphSettlements.get(run.id) ?? [])
      changed = this.applyGraphSettlement(run, executionId, settlement) || changed;
    const live = this.stages(run).filter((result) => result.status === 'running');
    const nextStatus: HarnessRun['status'] = live.length ? 'running' : 'interrupted';
    if (run.status !== nextStatus) {
      run.status = nextStatus;
      changed = true;
    }
    if (live.length) {
      if (run.ownerPid !== live[0].ownerPid) {
        run.ownerPid = live[0].ownerPid;
        changed = true;
      }
    } else if (run.ownerPid !== undefined) {
      delete run.ownerPid;
      changed = true;
    }
    return changed;
  }

  private afterSuccessfulSave(run: HarnessRun): void {
    if (run.workflow.version === 2) {
      if (run.storageFault) this.graphFaults.delete(run.id);
      const settlements = this.graphSettlements.get(run.id);
      for (const [executionId, settlement] of settlements ?? []) {
        const result = run.attempts.flatMap((attempt) => attempt.stages).find((row) => row.executionId === executionId);
        if (result?.finishedAt === settlement.finishedAt && result.status !== 'running') settlements!.delete(executionId);
      }
      const noSpawn = this.graphNoSpawn.get(run.id);
      for (const executionId of noSpawn ?? []) {
        const result = run.attempts.flatMap((attempt) => attempt.stages).find((row) => row.executionId === executionId);
        if (result?.status !== 'running') noSpawn!.delete(executionId);
      }
      if (noSpawn?.size === 0) this.graphNoSpawn.delete(run.id);
      if (settlements?.size === 0) this.graphSettlements.delete(run.id);
      this.pendingGraphLaunches.delete(run.id);
      if (run.status !== 'running') this.graphStopRequests.delete(run.id);
    }
    try {
      this.observedSave?.(run);
    } catch {
      trace('harness participation projection', 'PARTICIPATION_PROJECTION_UNAVAILABLE');
    }
  }

  private validateGraphRun(run: HarnessRun): void {
    if (run.workflow.version !== 2) return;
    if (run.attempts.length !== run.cycle || run.attempts.some((attempt, index) => attempt.cycle !== index + 1))
      throw new Error('Invalid persisted graph cycle sequence');
    const { loops } = compileGraph(run.workflow);
    const expected = run.workflow.stages.map((stage) => stage.id);
    const known = new Set(expected);
    const executionIds = new Set<string>();
    const wholeRunReturnCounts = new Map<string, number>();
    for (const attempt of run.attempts) {
      if (!Array.isArray(attempt.stages) || attempt.stages.length < expected.length) throw new Error('Invalid persisted graph attempt');
      for (let index = 0; index < expected.length; index++) {
        if (attempt.stages[index].stageId !== expected[index]) throw new Error('Invalid persisted graph stage order');
      }
      const appended = attempt.stages.slice(expected.length);
      const returnedCounts = new Map<string, number>();
      for (const result of attempt.stages) {
        if (
          !known.has(result.stageId) ||
          typeof result.executionId !== 'string' ||
          !result.executionId ||
          executionIds.has(result.executionId)
        )
          throw new Error('Invalid persisted graph execution ID or stage ID');
        executionIds.add(result.executionId);
        if (!['pending', 'running', 'waiting', 'passed', 'failed', 'blocked', 'skipped'].includes(result.status))
          throw new Error('Invalid persisted graph stage status');
        if (result.ownerPid !== undefined && (!Number.isSafeInteger(result.ownerPid) || result.ownerPid <= 0))
          throw new Error('Invalid persisted graph owner PID');
        if (result.launchState !== undefined && result.launchState !== 'reserved' && result.launchState !== 'issued')
          throw new Error('Invalid persisted graph launch state');
        if (result.returned !== undefined && typeof result.returned !== 'boolean') throw new Error('Invalid persisted graph return marker');
        if (result.unknown !== undefined && typeof result.unknown !== 'boolean') throw new Error('Invalid persisted graph outcome marker');
        if (result.returned) {
          if (result.status !== 'failed' || !loops.has(result.stageId)) throw new Error('Invalid persisted graph return marker');
          returnedCounts.set(result.stageId, (returnedCounts.get(result.stageId) ?? 0) + 1);
          wholeRunReturnCounts.set(result.stageId, (wholeRunReturnCounts.get(result.stageId) ?? 0) + 1);
        }
        if (result.status === 'running' && (!Number.isSafeInteger(result.ownerPid) || !result.ownerPid))
          throw new Error('Running graph stage has no owner PID');
      }
      for (const [source, pathIds] of loops) {
        const returns = returnedCounts.get(source) ?? 0;
        const edge = run.workflow.edges.find((item) => item.from === source && Object.hasOwn(item, 'maxReturns'));
        if (!edge || !Object.hasOwn(edge, 'maxReturns') || typeof edge.maxReturns !== 'number' || returns > edge.maxReturns)
          throw new Error('Persisted graph return count exceeds its bound');
        if (appended.filter((result) => result.stageId === source).length !== returns)
          throw new Error('Persisted graph returns do not match appended retry segments');
        for (const stageId of pathIds) {
          if (appended.filter((result) => result.stageId === stageId).length !== returns)
            throw new Error('Persisted graph return segment is incomplete');
        }
      }
      if (appended.some((result) => !loops.has(result.stageId) && ![...loops.values()].some((pathIds) => pathIds.includes(result.stageId))))
        throw new Error('Persisted graph contains an unrelated appended stage');
    }
    for (const source of loops.keys()) {
      const edge = run.workflow.edges.find((item) => item.from === source && Object.hasOwn(item, 'maxReturns'));
      if (!edge || !Object.hasOwn(edge, 'maxReturns') || typeof edge.maxReturns !== 'number')
        throw new Error('Persisted graph return edge is missing its bound');
      if ((wholeRunReturnCounts.get(source) ?? 0) > edge.maxReturns)
        throw new Error('Persisted graph return count exceeds its whole-run bound');
    }
    if (run.stop !== undefined && !['failed', 'blocked', 'interrupted'].includes(run.stop))
      throw new Error('Invalid persisted graph stop reason');
  }

  private load(id: string): HarnessRun | null {
    const file = this.file(id);
    if (!fs.existsSync(file)) return null;
    const run = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessRun;
    if (run.id !== id || !Array.isArray(run.attempts) || !Number.isSafeInteger(run.cycle) || run.cycle < 1)
      throw new Error('Invalid persisted Harness run');
    validateHarnessWorkflow(run.workflow);
    if (run.workflow.version === 2 && run.storageFault !== undefined) text(run.storageFault, 'graph storage fault', 2000);
    if (
      run.workflow.version === 2 &&
      run.attempts.some(
        (attempt) =>
          !Array.isArray(attempt.stages) ||
          attempt.stages.some((stage) => !stage || typeof stage.executionId !== 'string' || !stage.executionId),
      )
    )
      throw new Error('Invalid persisted graph execution ID');
    this.validateJoint(run);
    if (run.cycle > 6 && !hasUnlimitedCycles(run)) throw new Error('Invalid persisted Harness run');
    this.validateGraphRun(run);
    validateBackgroundRun(run);
    return run;
  }

  /** Private host lookup only: immutable historical evidence, no claim adoption, read or publication. */
  readJobSourceEvidence(
    projectPath: string,
    pins: JobSourceReadPins,
    identity: JobSourceOperationIdentity,
    kind: 'vacancy' | 'recruiter-message' | 'mail',
    readOperation: ProgramAdapters['readStagePageEvidence'],
  ): JobSourceReadEvidence | null {
    if (!this.background || !this.jobSources) return null;
    const found: JobSourceReadEvidence[] = [];
    for (const file of fs
      .readdirSync(this.dir)
      .filter((file) => file.endsWith('.json'))
      .sort()) {
      const run = this.load(file.slice(0, -5));
      if (!run?.background || run.projectPath !== projectPath || run.storageFault || run.quarantineReason || this.graphFenceFault(run.id))
        continue;
      // Read the immutable scheduled snapshot; do not adopt/open today's claim or pass.
      this.backgroundSnapshot(run);
      for (const stage of run.workflow.stages) {
        if (
          stage.kind !== 'program' ||
          !stage.pageImport?.job?.qualification ||
          backgroundDigest(stage.pageImport.job.qualification) !== backgroundDigest(pins) ||
          stage.pageImport.sourceId !== identity.logicalSourceId ||
          stage.pageImport.accountId !== identity.account.accountId ||
          stage.pageImport.streamId !== identity.streamId ||
          !stage.adapterCall ||
          stage.adapterCall.connectionId !== identity.connectionId ||
          stage.adapterCall.revision !== identity.revision ||
          stage.adapterCall.operation !== identity.operationId ||
          stage.adapterCall.digest !== identity.packageDigest ||
          stage.adapterCall.configHash !== identity.configHash ||
          stage.adapterCall.accountId !== identity.account.accountId ||
          // Connections retain their literal destination spelling; catalog identity uses URL.href.
          new URL(stage.adapterCall.destination).href !== identity.destination ||
          stage.adapterCall.epoch !== identity.epoch
        )
          continue;
        for (const attempt of run.attempts) {
          for (const row of attempt.stages.filter((row) => row.stageId === stage.id)) {
            if (!row.executionId || row.unknown) continue;
            for (const command of row.backgroundProgram?.commands ?? []) {
              if (
                command.state !== 'committed' ||
                !command.receipt ||
                !command.jobPage?.items.length ||
                command.jobPage.items.some((item) => item.kind !== kind) ||
                !command.outcome ||
                !cleanOwnedOutcome(command.outcome) ||
                !ownedCommandStopped(command, this.background.owner)
              )
                continue;
              const actual = jobInvocationStage(stage, command.previousCursor, command.pageNo);
              const operation = readOperation(
                projectPath,
                actual.adapterCall!,
                { runId: run.id, stageId: stage.id, executionId: row.executionId, attempt: attempt.cycle },
                command.pageNo,
              );
              if (!operation || !sameStopRef(operation.ref, command.ref)) continue;
              const contentDigest = jobSourcePageDigest(command.jobPage);
              if (
                jobSourcePageDigest(normalizeAdapterJobPage(operation.output)) !== contentDigest ||
                backgroundDigest(jobSourcePageToWire(command.jobPage)) !== backgroundDigest(command.wire)
              )
                continue;
              const receipt = this.jobSources.readReceipt(run, stage, row, command);
              if (backgroundDigest(receipt) !== backgroundDigest(command.receipt)) continue;
              found.push({
                operationKey: operation.key,
                runId: run.id,
                stageId: stage.id,
                executionId: row.executionId,
                cycle: attempt.cycle,
                pageNo: command.pageNo,
                passId: receipt.passId,
                contentDigest,
                receiptDigest: receipt.receiptDigest,
                checkedAt: operation.checkedAt,
              });
            }
          }
        }
      }
    }
    return (
      found.sort((a, b) => a.checkedAt.localeCompare(b.checkedAt) || backgroundDigest(a).localeCompare(backgroundDigest(b))).at(-1) ?? null
    );
  }

  /** Host-only readback for participation recovery. No inspection, persistence or dispatch. */
  visitSavedRuns(visitor: (run: HarnessRun) => void, unavailable?: (id: string) => void): void {
    for (const file of fs.readdirSync(this.dir).filter((file) => file.endsWith('.json'))) {
      const id = file.slice(0, -5);
      let run: HarnessRun | null;
      try {
        run = this.load(id);
      } catch (error) {
        if (!unavailable) throw error;
        unavailable(id);
        continue;
      }
      if (run) visitor(run);
    }
  }

  /** Exact durable owner navigation snapshot; never triggers execution recovery. */
  savedRun(id: string): HarnessRun | null {
    return this.load(id);
  }

  private async locked<T>(id: string, fn: () => Promise<T>, graphExpected = false): Promise<T> {
    const lock = `${this.file(id)}.lock`;
    const recovery = `${lock}.recovery`;
    if (this.uncertainLocks.has(id)) throw new Error('Harness graph lock initialization is unresolved; manual verification required');
    const savedRun = this.load(id);
    const graphLock = graphExpected || savedRun?.workflow.version === 2;
    let fd = this.retainedLocks.get(id);
    const retained = fd !== undefined;
    if (retained) this.retainedLocks.delete(id);
    if (fd !== undefined) {
      try {
        if (fs.readFileSync(lock, 'utf8') !== this.lockHeader(graphLock).toString('utf8'))
          throw new Error('Harness graph lock header is unresolved; manual verification required');
      } catch (error) {
        this.retainedLocks.set(id, fd);
        throw error;
      }
    }
    let waited = 0;
    while (fd === undefined) {
      if (fs.existsSync(recovery)) throw new Error('Harness lock recovery is unresolved; manual verification required');
      try {
        fd = fs.openSync(lock, 'wx');
        try {
          this.writeLockHeader(fd, graphLock);
        } catch (headerError) {
          if (graphLock) {
            this.retainedLocks.set(id, fd);
            this.uncertainLocks.add(id);
          } else {
            fs.closeSync(fd);
            try {
              fs.unlinkSync(lock);
            } catch (unlinkError) {
              if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
            }
          }
          fd = undefined;
          throw headerError;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        let ownerText: string;
        try {
          ownerText = fs.readFileSync(lock, 'utf8');
        } catch (readError) {
          if ((readError as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw readError;
        }
        const [ownerLine, marker] = ownerText.split(/\r?\n/, 2);
        const owner = Number(ownerLine);
        const strictLegacy = /^\d+$/.test(ownerText) && savedRun?.workflow.version === 1;
        const knownV2 = savedRun?.workflow.version === 2 || marker === 'HARNESS_GRAPH_V2' || graphLock;
        if ((!Number.isSafeInteger(owner) || owner <= 0) && ownerText.length < 64) {
          waited += 25;
          if (waited < 5000) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            continue;
          }
        }
        if (Number.isSafeInteger(owner) && owner > 0 && alive(owner)) {
          waited += 25;
          if (waited >= 5000)
            throw new Error(
              knownV2
                ? 'Harness graph lock is busy; retry after the current transition or reconcile the read-only snapshot'
                : 'Harness run lock is busy; retry after the current transition',
              { cause: error },
            );
          await new Promise((resolve) => setTimeout(resolve, 25));
          continue;
        }
        const pendingBytes =
          graphLock && savedRun && Number.isSafeInteger(owner) && owner > 0 && ownerText === `${owner}\nHARNESS_GRAPH_V2`
            ? fs.readFileSync(this.file(id), 'utf8')
            : undefined;
        const pendingRecovery =
          pendingBytes !== undefined &&
          savedRun &&
          JSON.stringify(JSON.parse(pendingBytes)) === JSON.stringify(savedRun) &&
          (await this.pendingInstructionWait(savedRun));
        if (!strictLegacy && !pendingRecovery) {
          throw new Error(
            knownV2 || !Number.isSafeInteger(owner) || owner <= 0
              ? 'Harness graph lock is quarantined; manual verification required'
              : 'Harness lock owner is ambiguous; manual verification required',
            { cause: error },
          );
        }
        let recoveryFd: number;
        try {
          recoveryFd = fs.openSync(recovery, 'wx');
        } catch (recoveryError) {
          if ((recoveryError as NodeJS.ErrnoException).code === 'EEXIST')
            throw new Error('Harness lock recovery is unresolved; manual verification required', { cause: recoveryError });
          throw recoveryError;
        }
        try {
          fs.writeFileSync(recoveryFd, String(process.pid));
          if (
            pendingRecovery &&
            (!(await this.pendingInstructionWait(this.load(id)!)) ||
              fs.readFileSync(this.file(id), 'utf8') !== pendingBytes ||
              this.graphFenceFault(id))
          )
            throw new Error('Pending instruction wait changed during lock recovery; manual verification required', { cause: error });
          const current = fs.readFileSync(lock, 'utf8');
          if (current !== ownerText || alive(owner) || (pendingRecovery && fs.readFileSync(this.file(id), 'utf8') !== pendingBytes))
            throw new Error('Harness lock owner changed during recovery; manual verification required', { cause: error });
          fs.unlinkSync(lock);
        } finally {
          fs.closeSync(recoveryFd);
          fs.unlinkSync(recovery);
        }
      }
    }
    let result!: T;
    let operationError: unknown;
    let operationFailed = false;
    try {
      result = await fn();
    } catch (error) {
      operationError = error;
      operationFailed = true;
    }

    let durableStorageFault = false;
    let durableStateUnknown = false;
    try {
      durableStorageFault = Boolean(this.load(id)?.storageFault);
    } catch {
      durableStateUnknown = true;
    }
    const unresolvedLocalFault = graphLock && ((this.graphFaults.has(id) && !durableStorageFault) || durableStateUnknown);
    if (unresolvedLocalFault) {
      this.retainedLocks.set(id, fd);
      if (operationFailed) throw operationError;
      return result;
    }

    let cleanupError: unknown;
    try {
      fs.closeSync(fd);
    } catch (error) {
      cleanupError = error;
    }
    if (!cleanupError) {
      try {
        const currentHeader = fs.readFileSync(lock, 'utf8');
        if (currentHeader !== this.lockHeader(graphLock).toString('utf8'))
          cleanupError = new Error('Harness lock changed before release; manual verification required');
        else fs.unlinkSync(lock);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') cleanupError ??= error;
      }
    }
    if (cleanupError) {
      if (graphLock && fs.existsSync(lock)) {
        try {
          this.retainedLocks.set(id, fs.openSync(lock, 'r+'));
        } catch (retainError) {
          trace('harness graph lock retention', redactDiagnostics((retainError as Error).message, this.env));
        }
      }
    }
    if (operationFailed) {
      if (cleanupError) trace('harness lock cleanup', redactDiagnostics((cleanupError as Error).message, this.env));
      throw operationError;
    }
    if (cleanupError) throw cleanupError;
    return result;
  }

  private graphLocked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return this.locked(id, fn, true);
  }

  private async queuedGraph<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.graphQueue.get(id) ?? Promise.resolve();
    const pending = previous.then(operation, operation);
    const settled = pending.then(
      () => undefined,
      () => undefined,
    );
    this.graphQueue.set(id, settled);
    try {
      return await pending;
    } finally {
      if (this.graphQueue.get(id) === settled) this.graphQueue.delete(id);
    }
  }

  private stages(run: HarnessRun): HarnessStageResult[] {
    return run.attempts[run.attempts.length - 1].stages;
  }

  private async revision(projectPath: string): Promise<{ sha: string; clean: boolean }> {
    const head = await runProc('git', ['rev-parse', 'HEAD'], { cwd: projectPath, env: this.env, timeoutMs: 5000 });
    const status = await runProc('git', ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'], {
      cwd: projectPath,
      env: this.env,
      timeoutMs: 5000,
    });
    if (head.code !== 0 || status.code !== 0 || !/^[a-f0-9]{40,64}$/.test(head.stdout.trim()))
      throw new Error('Cannot read project revision');
    return { sha: head.stdout.trim(), clean: !status.stdout.trim() };
  }

  private fail(run: HarnessRun, result: HarnessStageResult, message: string, status: 'blocked' | 'failed' = 'blocked'): void {
    result.status = status;
    result.message = redactDiagnostics(message, this.env);
    result.finishedAt = now();
    run.status = status;
    delete run.ownerPid;
    this.save(run);
  }

  private async inspect(run: HarnessRun): Promise<HarnessRun> {
    if (run.workflow.version === 2) return this.inspectGraph(run);
    const result = this.stages(run).find((s) => s.status === 'running' || s.status === 'waiting');
    if (run.status === 'running' && (!run.ownerPid || !alive(run.ownerPid))) {
      const interrupted = result ?? this.stages(run).find((s) => s.status === 'pending');
      if (interrupted) {
        interrupted.status = 'blocked';
        if (run.joint || (interrupted.launchState === 'issued' && interrupted.adapterOperationKey)) {
          interrupted.unknown = true;
          interrupted.message ??= 'Interrupted execution or transition; result unknown. No automatic replay.';
        } else interrupted.message = 'Interrupted execution or transition; result unknown. No automatic replay.';
        interrupted.finishedAt = now();
      }
      run.status = 'interrupted';
      delete run.ownerPid;
      this.save(run);
    }
    if (run.joint && run.status === 'waiting') {
      try {
        await this.withProducers(run, async () => {
          if (run.joint?.phase === 'prepared' && this.stages(run)[0].instructionGate?.state === 'waiting') {
            const current = await this.jointCandidate(run);
            if (!this.sameCandidate(run.joint, current)) throw new Error('Joint producers changed while waiting for an instruction answer');
          } else await this.checkJoint(run);
        });
      } catch (error) {
        return { ...run, quarantineReason: `Joint candidate stale: ${(error as Error).message}` };
      }
    }
    if (!run.joint && run.candidateSha && run.status === 'waiting') {
      const rev = await this.revision(run.projectPath);
      if (rev.sha !== run.candidateSha || !rev.clean) {
        const invalid = result ?? this.stages(run).at(-1)!;
        this.fail(run, invalid, 'Candidate changed after evidence; retry requires fresh checks and receipts');
      }
    }
    return run;
  }

  private async inspectGraph(run: HarnessRun): Promise<HarnessRun> {
    let changed = false;
    const rows = this.stages(run);
    const fault = this.graphFaults.get(run.id) ?? run.storageFault ?? this.graphFenceFault(run.id);
    if (fault) changed = this.applyGraphStorageFault(run, fault, this.pendingGraphLaunches.get(run.id)) || changed;
    if (this.stopForLostGraphOwners(run)) changed = true;
    const running = rows.filter((result) => result.status === 'running');
    if (run.status === 'running' && !running.length && !run.stop) {
      this.stopGraph(run, 'interrupted', 'Прогон был запущен, но живых владельцев выполнения нет');
      changed = true;
    }
    if (run.status === 'waiting' || running.length) {
      try {
        const revision = await this.revision(run.projectPath);
        if (!revision.clean || revision.sha !== run.baseSha) {
          this.stopGraph(run, 'blocked', 'Project changed while the graph was waiting or running');
          changed = true;
        }
      } catch (error) {
        this.stopGraph(run, 'blocked', `Cannot verify graph SHA: ${(error as Error).message}`);
        changed = true;
      }
    }
    const live = rows.filter((result) => result.status === 'running');
    if (live.length) {
      run.status = 'running';
      if (!run.ownerPid || !alive(run.ownerPid)) run.ownerPid = live[0].ownerPid;
    } else {
      delete run.ownerPid;
      if (run.stop) run.status = run.stop;
      else if (rows.some((result) => result.status === 'waiting')) run.status = 'waiting';
      else if (run.status === 'running') {
        this.stopGraph(run, 'interrupted', 'Graph owner exited before persisting a terminal state');
        run.status = 'interrupted';
        changed = true;
      }
    }
    if (changed || (fault && (this.graphFaults.has(run.id) || this.graphFenceFault(run.id)))) {
      this.save(run);
    }
    return run;
  }

  private quarantineGraphSnapshot(run: HarnessRun, reason: string): HarnessRun {
    const active = run.attempts.flatMap((attempt) =>
      attempt.stages.map((row) => `${row.stageId}/${row.executionId ?? 'unknown'} (${row.status})`),
    );
    const snapshot = structuredClone(run);
    snapshot.quarantineReason = redactDiagnostics(
      `${reason}. Read-only snapshot; verify command effects and external reports before any continuation. Execution IDs and rows: ${active.join(', ') || 'none'}.`,
      this.env,
    ).slice(0, 4000);
    return snapshot;
  }

  private async pendingInstructionWait(run: HarnessRun): Promise<boolean> {
    try {
      if (
        !run ||
        run.workflow.version !== 2 ||
        run.cycle !== 1 ||
        run.attempts.length !== 1 ||
        run.status !== 'waiting' ||
        run.ownerPid !== undefined ||
        run.stop ||
        run.background ||
        run.joint ||
        run.selection ||
        run.candidateSha ||
        run.quarantineReason ||
        run.storageFault ||
        this.graphFenceFault(run.id) ||
        this.graphFaults.has(run.id) ||
        Boolean(this.pendingGraphLaunches.get(run.id)?.size) ||
        Boolean(this.graphSettlements.get(run.id)?.size) ||
        Boolean(this.graphNoSpawn.get(run.id)?.size) ||
        this.uncertainLocks.has(run.id) ||
        this.retainedLocks.has(run.id) ||
        !this.instructions?.pendingWait ||
        run.workflow.stages.some((stage) => stage.kind !== 'program' || stage.pageImport || 'adapterCall' in stage)
      )
        return false;
      const rows = this.stages(run);
      if (
        rows.length !== run.workflow.stages.length ||
        !run.attempts[0].instructionSnapshot ||
        !rows.some((row) => row.status === 'waiting')
      )
        return false;
      for (const row of rows) {
        if (
          !['pending', 'waiting'].includes(row.status) ||
          row.ownerPid !== undefined ||
          row.launchState !== undefined ||
          row.agentExecution ||
          'adapterOperationKey' in row ||
          row.backgroundProgram ||
          row.assignment ||
          row.jointCheck ||
          row.unknown !== undefined ||
          row.evidence ||
          row.finishedAt ||
          row.returned !== undefined ||
          row.stdout !== undefined ||
          row.stderr !== undefined ||
          row.exitCode !== undefined ||
          row.durationMs !== undefined ||
          row.events !== undefined ||
          row.tools.length ||
          row.artifacts.length ||
          (row.sha !== undefined && row.sha !== run.baseSha)
        )
          return false;
        if (row.status === 'waiting') {
          const stage = run.workflow.stages.find((stage) => stage.id === row.stageId)!;
          if (run.workflow.edges.some((edge) => edge.to === row.stageId) || !(await this.instructions.pendingWait(run, stage, row)))
            return false;
        } else if (row.instructionGate !== undefined || row.startedAt !== undefined) return false;
      }
      this.checkProgramTrust(run.projectPath, run.workflow);
      const revision = await this.revision(run.projectPath);
      return revision.clean && revision.sha === run.baseSha;
    } catch {
      return false;
    }
  }

  async get(id: string): Promise<HarnessRun | null> {
    const run = this.load(id);
    // Read active process snapshots without racing its writer. Waiting/finished inspection uses the same lock as mutations.
    if (!run) return run;
    if (run.background) {
      const fault = this.backgroundReadFault(run);
      // History remains readable after journal.finish. Reading must neither adopt
      // an old generation nor classify a safe page boundary as a lost process.
      return publicBackgroundRun(fault ? this.quarantineGraphSnapshot(run, fault) : run);
    }
    if (run.workflow.version === 2 && this.uncertainLocks.has(id))
      return this.quarantineGraphSnapshot(run, 'Harness graph lock initialization failed and requires manual verification');
    if (run.workflow.version === 2 && !this.retainedLocks.has(id)) {
      const lock = `${this.file(id)}.lock`;
      let waited = 0;
      while (fs.existsSync(lock) && waited < 5000) {
        let owner = 0;
        let unreadable = false;
        try {
          const ownerText = fs.readFileSync(lock, 'utf8');
          owner = Number(ownerText.split(/\r?\n/, 1)[0]);
        } catch {
          unreadable = true;
        }
        if (unreadable || (Number.isSafeInteger(owner) && owner > 0 && !alive(owner))) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
        waited += 25;
      }
      if (fs.existsSync(lock)) {
        let header = '';
        try {
          header = fs.readFileSync(lock, 'utf8');
        } catch {
          /* Ordinary quarantine diagnostics handle unreadable headers below. */
        }
        const pendingOwner = Number(header.split('\n')[0]);
        if (
          Number.isSafeInteger(pendingOwner) &&
          pendingOwner > 0 &&
          header === `${pendingOwner}\nHARNESS_GRAPH_V2` &&
          !alive(pendingOwner) &&
          (await this.pendingInstructionWait(run))
        ) {
          try {
            await this.locked(id, async () => {}, true);
            return this.get(id);
          } catch {
            /* Preserve the ordinary read-only quarantine below. */
          }
        }
        const reason = (() => {
          try {
            const ownerText = fs.readFileSync(lock, 'utf8');
            const [ownerLine, marker] = ownerText.split(/\r?\n/, 2);
            const owner = Number(ownerLine);
            if (marker && marker !== 'HARNESS_GRAPH_V2' && marker !== 'GRAPH_WRITE_PENDING')
              return `Harness graph lock has an unknown header (${marker}) and requires manual verification`;
            if (!Number.isSafeInteger(owner) || owner <= 0) return 'Harness graph lock header is incomplete or ambiguous';
            if (alive(owner)) return 'Harness graph lock remained busy after bounded waiting';
            return `Harness graph lock for owner ${owner} is stale and requires manual verification`;
          } catch (error) {
            return `Harness graph lock cannot be read (${(error as Error).message})`;
          }
        })();
        return this.quarantineGraphSnapshot(run, reason);
      }
      const localRecovery =
        this.graphFaults.has(id) || Boolean(this.graphSettlements.get(id)?.size) || Boolean(this.graphNoSpawn.get(id)?.size);
      const fenceFault = this.graphFenceFault(id);
      if (fenceFault && !localRecovery) return this.quarantineGraphSnapshot(run, fenceFault);
      // Stable zero-issued instruction waits are read-only. Polling should not
      // create a write lock that an ordinary host restart could strand.
      if (
        !fs.existsSync(`${lock}.recovery`) &&
        (await this.pendingInstructionWait(run)) &&
        !fs.existsSync(lock) &&
        !fs.existsSync(`${lock}.recovery`) &&
        !this.graphFenceFault(id) &&
        JSON.stringify(this.load(id)) === JSON.stringify(run)
      )
        return run;
    }
    const graphNeedsInspection =
      run.workflow.version === 2 &&
      (Boolean(run.storageFault) ||
        this.graphFaults.has(id) ||
        Boolean(this.graphSettlements.get(id)?.size) ||
        Boolean(this.graphFenceFault(id)));
    if (
      run.workflow.version === 2 &&
      run.status === 'running' &&
      !graphNeedsInspection &&
      this.stages(run).some((row) => row.status === 'running') &&
      this.stages(run)
        .filter((row) => row.status === 'running')
        .every((row) => row.ownerPid && alive(row.ownerPid))
    )
      return run;
    if (
      (!graphNeedsInspection && run.status === 'passed') ||
      (run.workflow.version === 1 && run.status === 'running' && run.ownerPid && alive(run.ownerPid))
    )
      return run;
    // Polling may overlap a receipt writer before it persists the next running stage.
    try {
      const pid = Number(fs.readFileSync(`${this.file(id)}.lock`, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0 && alive(pid) && !graphNeedsInspection) return run;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return this.locked(id, async () => this.inspect(this.load(id)!), run.workflow.version === 2);
  }

  async list(projectPath: string, options?: { scope: 'project-members' }): Promise<HarnessRun[]> {
    const project = await this.project(projectPath);
    let roots: readonly string[] = [project];
    if (options !== undefined) {
      object(options);
      if (Object.keys(options).join(',') !== 'scope' || options.scope !== 'project-members' || !this.assignments?.projectMemberRoots)
        throw new Error('Invalid or unavailable Harness history scope');
      roots = await this.assignments.projectMemberRoots(project);
    }
    const includes = (root: string | undefined) =>
      typeof root === 'string' &&
      roots.some((allowed) => (process.platform === 'win32' ? allowed.toLowerCase() === root.toLowerCase() : allowed === root));
    const runs: HarnessRun[] = [];
    for (const file of fs.readdirSync(this.dir).filter((f) => f.endsWith('.json'))) {
      if (!includes(this.load(file.slice(0, -5))?.projectPath)) continue;
      const run = await this.get(file.slice(0, -5));
      if (run && includes(run.projectPath)) {
        for (const row of run.attempts.at(-1)?.stages ?? []) {
          delete row.producerEligible;
          if (
            row.agentExecution?.backend === 'purpleflow-codex-v1' &&
            row.status === 'passed' &&
            !row.unknown &&
            !run.quarantineReason &&
            this.codex
          )
            row.producerEligible = await this.codex.verifyCompletion(run.id, row.executionId!, row.agentExecution, run.cycle);
        }
        runs.push(run);
      }
    }
    return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private attempt(workflow: HarnessWorkflow, cycle: number) {
    return {
      cycle,
      stages: workflow.stages.map((s): HarnessStageResult =>
        this.createdRow({
          stageId: s.id,
          ...(workflow.version === 2 ? { executionId: randomUUID() } : {}),
          status: 'pending',
          tools: [],
          artifacts: [],
        }),
      ),
    };
  }
  private createdRow(row: HarnessStageResult): HarnessStageResult {
    this.rowCreation.set(row, now());
    return row;
  }

  private async prepare(
    projectPath: string,
    request: string,
    workflow?: HarnessWorkflow,
    selection?: HarnessProducerSelection,
    background?: { claim: BackgroundClaim; snapshot: BackgroundSnapshot },
    expectedInstructionDigest?: string,
  ): Promise<HarnessRun> {
    text(request, 'request', 100000);
    const project = await this.project(projectPath);
    const config = validateHarnessWorkflow(workflow ?? (await this.getWorkflow(project)));
    const adapterStages = config.stages.some((stage) => stage.kind === 'program' && stage.adapterCall);
    if (selection && adapterStages) throw new Error('Adapter stages are not available for joint checks');
    if (adapterStages && config.version === 2 && (!background || !this.adapters?.executeOwned || !this.instructions))
      throw new Error('ADAPTER_BACKGROUND_UNAVAILABLE: registered graph reads require the existing background owner and instruction gate');
    if (process.platform !== 'win32' && config.stages.some((stage) => stage.kind === 'agent' && stage.runtime?.windowsSandbox))
      throw new Error('Windows sandbox backend requires Windows');
    if (!background && config.version === 2 && config.stages.some((stage) => stage.kind === 'program' && stage.pageImport)) {
      const error = new Error('OWNER_UNAVAILABLE: graph page imports require an installed local owner') as Error & { code: string };
      error.code = 'OWNER_UNAVAILABLE';
      throw error;
    }
    if (selection !== undefined) {
      this.validateSelection(selection);
      if (
        config.version !== 1 ||
        config.stages.length !== 2 ||
        config.stages[0].kind !== 'program' ||
        config.stages[0].role !== 'checks' ||
        config.stages[0].isolation !== 'trusted-host' ||
        config.stages[1].kind !== 'external'
      )
        throw new Error('Joint selection requires trusted checks followed by an external report');
    }
    this.checkProgramTrust(project, config);
    const rev = await this.revision(project);
    if (!rev.clean) throw new Error('Project must have a clean committed revision before starting');
    const run: HarnessRun = {
      id: background?.claim.runId ?? randomUUID(),
      projectPath: project,
      request,
      workflow: config,
      cycle: 1,
      status: 'running',
      attempts: [this.attempt(config, 1)],
      createdAt: now(),
      updatedAt: now(),
      baseSha: rev.sha,
      ownerPid: process.pid,
      ...(background ? { background: { claim: structuredClone(background.claim), snapshotDigest: background.snapshot.digest } } : {}),
      ...(selection !== undefined
        ? { selection: structuredClone(selection), joint: { phase: 'preparing' as const, cycle: 1, checkExecutionId: randomUUID() } }
        : {}),
    };
    await this.captureInstructions(run, expectedInstructionDigest);
    return run;
  }

  private async captureInstructions(run: HarnessRun, expectedDigest?: string): Promise<void> {
    if (!this.instructions) {
      if (run.workflow.stages.some((stage) => stage.instructionChoice)) throw new Error('Instruction service unavailable');
      return;
    }
    const attempt = run.attempts.at(-1)!;
    attempt.instructionSnapshot = await this.instructions.capture(
      run.projectPath,
      run.id,
      run.cycle,
      run.request,
      run.workflow,
      expectedDigest,
    );
  }

  private instructionDecision(run: HarnessRun, row: HarnessStageResult, gate: InstructionGate): boolean {
    if (gate.state === 'ready') return true;
    row.instructionGate =
      gate.state === 'waiting' ? { state: 'waiting', question: gate.question.id } : { state: gate.state, reason: gate.reason };
    row.status = gate.state === 'waiting' || (run.workflow.version === 2 && gate.state === 'unavailable') ? 'waiting' : 'blocked';
    row.message =
      gate.state === 'waiting'
        ? 'Поручение расходится с инструкцией. Зависимое действие ждёт ответа владельца.'
        : `Действие не разрешено проверкой инструкций: ${gate.reason}`;
    delete row.ownerPid;
    if (run.workflow.version === 1) {
      run.status = row.status === 'waiting' ? 'waiting' : 'blocked';
      delete run.ownerPid;
      this.save(run);
    }
    return false;
  }

  /** Desktop start: persist its ID before running in the living core host. */
  async begin(
    projectPath: string,
    request: string,
    workflow?: HarnessWorkflow,
    selection?: HarnessProducerSelection,
    expectedInstructionDigest?: string,
  ): Promise<HarnessRun> {
    const run = await this.prepare(projectPath, request, workflow, selection, undefined, expectedInstructionDigest);
    if (run.workflow.version === 2) return this.graphStep(run.id, async () => {}, run);
    this.save(run);
    this.launch(run);
    return structuredClone(run);
  }

  private backgroundSnapshot(run: HarnessRun, claim = run.background?.claim): BackgroundSnapshot {
    if (!this.background || !claim) throw new Error('OWNER_UNAVAILABLE: scheduled graph owner is unavailable');
    const snapshot = this.background.journal.bindings.snapshot(claim.scheduleId, claim.revision);
    validateBackgroundRun(run, claim, snapshot);
    return snapshot;
  }

  private backgroundReadFault(run: HarnessRun): string | undefined {
    const fault = run.storageFault ?? this.graphFaults.get(run.id) ?? this.graphFenceFault(run.id) ?? backgroundOutcomeFault(run);
    if (fault) return fault;
    if (this.uncertainLocks.has(run.id)) return 'Uncertain scheduled graph lock';
    try {
      const header = fs.readFileSync(`${this.file(run.id)}.lock`, 'utf8');
      const [pid, marker, extra] = header.split(/\r?\n/);
      if (
        !/^\d+$/.test(pid) ||
        !Number.isSafeInteger(Number(pid)) ||
        Number(pid) <= 0 ||
        marker !== 'HARNESS_GRAPH_V2' ||
        extra !== undefined
      )
        return 'Scheduled graph lock is ambiguous; manual verification required';
      if (!alive(Number(pid))) return 'Scheduled graph lock owner was lost; manual verification required';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'Scheduled graph lock cannot be read; manual verification required';
    }
    return undefined;
  }

  private backgroundPageFault(run: HarnessRun, claim: BackgroundClaim): string | undefined {
    try {
      for (const row of run.attempts.flatMap((attempt) => attempt.stages)) {
        const execution = row.backgroundProgram;
        if (!execution || execution.stream === null || execution.passId === null) continue;
        const stage = run.workflow.stages.find((stage) => stage.id === row.stageId);
        for (const command of execution.commands) {
          if (command.state !== 'committed') continue;
          const actual =
            stage?.kind === 'program' && stage.pageImport?.job
              ? this.jobSources?.readReceipt(run, stage, row, command, claim)
              : this.background!.journal.pages.readPageReceipt(
                  claim,
                  row.executionId!,
                  command.pageNo,
                  execution.stream,
                  execution.passId,
                  command.previousCursor,
                  command.wire!,
                );
          if (!actual || backgroundDigest(actual) !== backgroundDigest(command.receipt))
            return 'Background graph receipt conflicts with its exact SQLite proof';
        }
      }
    } catch {
      return 'Background graph receipt cannot be verified against SQLite';
    }
    return undefined;
  }

  /** Private host admission. Repeated claims never advance an existing graph. */
  async beginClaim(claim: BackgroundClaim, snapshot: BackgroundSnapshot): Promise<HarnessRun> {
    if (!this.background) throw new Error('OWNER_UNAVAILABLE: scheduled graph owner is unavailable');
    this.background.assertClaim(claim, snapshot);
    const initial = await this.prepare(snapshot.project, snapshot.request, snapshot.workflow, undefined, { claim, snapshot });
    validateBackgroundRun(initial, claim, snapshot);
    return this.graphStep(
      claim.runId,
      async (run) => {
        validateBackgroundRun(run, claim, snapshot);
        const outcomeFault = backgroundOutcomeFault(run);
        if (outcomeFault) throw new Error(outcomeFault);
        if (run !== initial) return false;
        if (this.background!.journal.bindings.claimState(claim) !== 'claimed')
          throw new Error('Missing scheduled run has an issued or unresolved claim; no replacement');
        this.background!.assertClaim(claim, snapshot);
      },
      initial,
      false,
    );
  }

  /** Read-only reconciliation; public get/list scrub the returned private proof. */
  async inspectClaim(claim: BackgroundClaim): Promise<{ run: HarnessRun | null; safeToFinish: boolean }> {
    if (!this.background) throw new Error('OWNER_UNAVAILABLE: scheduled graph owner is unavailable');
    this.background.journal.bindings.claimState(claim);
    const run = this.load(claim.runId);
    if (!run) return { run: null, safeToFinish: false };
    validateBackgroundRun(run, claim, this.backgroundSnapshot(run, claim));
    const fault = this.backgroundReadFault(run) ?? this.backgroundPageFault(run, claim);
    if (fault) return { run: this.quarantineGraphSnapshot(run, fault), safeToFinish: false };
    const rows = run.attempts.flatMap((attempt) => attempt.stages);
    const terminal = ['passed', 'failed', 'blocked', 'interrupted'].includes(run.status);
    const safeToFinish =
      terminal &&
      !run.quarantineReason &&
      !fs.existsSync(`${this.file(run.id)}.lock`) &&
      rows.every(
        (row) =>
          !row.unknown &&
          !['running', 'waiting', 'pending'].includes(row.status) &&
          (!row.backgroundProgram ||
            (['finished', 'abandoned'].includes(row.backgroundProgram.phase) &&
              row.backgroundProgram.commands.every((command) => ownedCommandStopped(command, this.background!.owner)))),
      );
    return { run, safeToFinish };
  }

  /** Stops fresh admission synchronously, including while a helper is awaiting READY. */
  async stopClaim(claim: BackgroundClaim): Promise<void> {
    const saved = this.load(claim.runId);
    if (!saved) throw new Error('Scheduled run not found');
    this.backgroundSnapshot(saved, claim);
    this.backgroundStops.add(claim.runId);
    await this.queuedGraph(claim.runId, () =>
      this.graphLocked(claim.runId, async () => {
        const run = this.load(claim.runId)!;
        validateBackgroundRun(run, claim);
        if (run.status === 'passed') return;
        // Persist the stop before releasing an unissued pass, so a crash cannot
        // resurrect its pending question as permission to execute that pass.
        this.stopGraph(run, 'interrupted', 'Scheduled run stopped by its owner');
        this.updateGraphAggregate(run);
        this.save(run);
        let abandoned = false;
        for (const row of this.stages(run))
          if (
            row.backgroundProgram?.phase === 'between' &&
            row.backgroundProgram.commands.length === 0 &&
            !row.unknown &&
            row.launchState !== 'issued'
          )
            abandoned = this.abandonBackgroundProgram(run, row, true) || abandoned;
        if (abandoned) this.save(run);
      }),
    );
    const stopping = this.load(claim.runId);
    if (stopping)
      for (const row of this.stages(stopping))
        if (row.adapterOperationKey && row.backgroundProgram && !['finished', 'abandoned'].includes(row.backgroundProgram.phase))
          await this.adapters?.stop(stopping.projectPath, row.adapterOperationKey);
    await killGroup(`harness-${claim.runId}`);
    while (this.backgroundTasks.get(claim.runId)?.size) await Promise.all([...this.backgroundTasks.get(claim.runId)!]);
    await this.queuedGraph(claim.runId, () =>
      this.graphLocked(claim.runId, async () => {
        const run = this.load(claim.runId)!;
        validateBackgroundRun(run, claim);
        if (run.status === 'passed') return;
        for (const result of this.stages(run)) {
          if (!result.backgroundProgram || ['finished', 'abandoned'].includes(result.backgroundProgram.phase)) continue;
          if (!this.abandonBackgroundProgram(run, result)) result.unknown = true;
          result.status = 'blocked';
          result.message ??= 'Scheduled run stopped; unresolved commands remain protected';
          delete result.ownerPid;
        }
        this.updateGraphAggregate(run);
        this.save(run);
      }),
    );
  }

  /** Reconcile exact durable proofs before ordinary lost-owner inspection. */
  async recoverClaim(
    claim: BackgroundClaim,
    snapshot: BackgroundSnapshot,
  ): Promise<'running' | 'waiting' | 'passed' | 'paused' | 'quarantined'> {
    if (!this.background) return 'quarantined';
    let recreate: BackgroundClaim | undefined;
    const launches: GraphProgramTask[] = [];
    try {
      const phase = await this.queuedGraph(claim.runId, () =>
        this.graphLocked(claim.runId, async () => {
          const marker = this.background!.journal.bindings.claimState(claim);
          const run = this.load(claim.runId);
          if (!run) {
            if (marker !== 'claimed') return 'quarantined' as const;
            recreate = this.adoptBackgroundClaim(claim);
            this.background!.assertClaim(recreate, snapshot);
            return 'running' as const;
          }
          validateBackgroundRun(run, undefined, snapshot);
          const savedClaim = run.background!.claim;
          if (
            !sameBackgroundClaim({ ...savedClaim, generation: claim.generation }, claim) ||
            backgroundOutcomeFault(run) ||
            run.storageFault ||
            this.graphFaults.has(run.id) ||
            this.graphFenceFault(run.id) ||
            this.uncertainLocks.has(run.id)
          )
            return 'quarantined' as const;
          const rows = this.stages(run);
          for (const row of run.attempts.flatMap((attempt) => attempt.stages)) {
            if (row.unknown) return 'quarantined' as const;
            const execution = row.backgroundProgram;
            if (!execution) continue;
            const stage = run.workflow.stages.find((stage) => stage.id === row.stageId);
            if (stage?.kind === 'program' && stage.pageImport?.job && !['finished', 'abandoned'].includes(execution.phase)) {
              // A crash after the existing SQLite release but before the graph save
              // can acknowledge only that exact page/prefix receipt. No new release
              // or adoption is permitted by this read-only recovery step.
              if (this.jobSources?.abandon(run, stage, row, !!run.stop, true)) this.save(run);
            }
            for (const command of execution.commands) {
              // A stopped process without its trustworthy result is still an
              // unknown effect. Neither absence nor PID reuse permits replay.
              if (command.state === 'reserved' || command.state === 'issued' || !ownedCommandStopped(command, this.background!.owner))
                return 'quarantined' as const;
            }
          }
          if (this.backgroundPageFault(run, claim)) return 'quarantined' as const;
          const adopted = this.adoptBackgroundClaim(claim);
          run.background!.claim = adopted;
          this.backgroundStops.delete(run.id);
          for (const row of rows) {
            const execution = row.backgroundProgram;
            const command = execution?.commands.at(-1);
            const stage = run.workflow.stages.find((item) => item.id === row.stageId);
            if (stage?.kind !== 'program') return 'quarantined' as const;
            if (execution && command?.state === 'proved' && cleanOwnedOutcome(command.outcome!)) {
              if (stage.pageImport) {
                if (!command.wire) return 'quarantined' as const;
                if (stage.pageImport.job) {
                  if (!this.jobSources) return 'quarantined' as const;
                  // Adoption is durable before the completed-result hook reads the exact tuple.
                  this.save(run);
                  command.receipt = this.jobSources.commit(run, stage, row, command);
                } else
                  command.receipt =
                    this.background!.journal.pages.readPageReceipt(
                      adopted,
                      row.executionId!,
                      command.pageNo,
                      execution.stream!,
                      execution.passId!,
                      command.previousCursor,
                      command.wire,
                    ) ??
                    this.background!.journal.pages.commitPage(
                      adopted,
                      row.executionId!,
                      command.pageNo,
                      execution.stream!,
                      execution.passId!,
                      command.previousCursor,
                      command.wire,
                    );
                command.state = 'committed';
                execution.cursor = command.wire.nextCursor ?? execution.cursor;
                execution.nextPage = command.pageNo + 1;
                execution.phase = command.wire.done ? 'finished' : 'between';
              } else execution.phase = 'finished';
            }
            if (execution?.phase === 'finished') {
              if (row.status === 'running') row.status = cleanOwnedOutcome(command!.outcome!) ? 'passed' : 'failed';
              row.finishedAt ??= now();
              delete row.ownerPid;
            } else if (execution?.phase === 'abandoned') {
              if (row.status === 'running') row.status = 'blocked';
              delete row.ownerPid;
            } else if (!run.stop && command?.state === 'proved' && command.outcome && failedOwnedOutcome(command.outcome)) {
              if (!this.abandonBackgroundProgram(run, row)) return 'quarantined' as const;
              row.status = 'failed';
              row.finishedAt ??= now();
              delete row.ownerPid;
            } else if (run.stop || (command?.outcome && !cleanOwnedOutcome(command.outcome))) {
              if (!this.abandonBackgroundProgram(run, row, !!run.stop)) return 'quarantined' as const;
              row.status = 'blocked';
              delete row.ownerPid;
              this.stopGraph(run, 'blocked', 'Recovered a known stopped background command');
            } else if (row.status === 'running') {
              this.background!.assertClaim(adopted, snapshot);
              row.ownerPid = process.pid;
              row.launchState = 'reserved';
              launches.push({
                stageId: row.stageId,
                executionId: row.executionId!,
                cycle: run.cycle,
                grant: graphGrant(run.workflow as HarnessGraph),
                stage,
              });
            }
          }
          if (!run.stop && (launches.length || rows.some((row) => row.status === 'pending')))
            this.background!.assertClaim(adopted, snapshot);
          launches.push(...(await this.advanceGraph(run)));
          this.save(run);
          return run.status === 'passed'
            ? ('passed' as const)
            : run.status === 'waiting'
              ? ('waiting' as const)
              : run.status === 'running'
                ? ('running' as const)
                : ('paused' as const);
        }),
      );
      if (recreate) {
        await this.beginClaim(recreate, snapshot);
        return 'running';
      }
      for (const task of launches) this.launchGraphProgram(claim.runId, task, true);
      return phase;
    } catch (error) {
      trace('scheduled graph recovery', redactDiagnostics((error as Error).message, this.env));
      return 'quarantined';
    }
  }

  private adoptBackgroundClaim(claim: BackgroundClaim): BackgroundClaim {
    try {
      return this.background!.journal.bindings.adoptAfterReview(claim);
    } catch (error) {
      if ((error as Error).message === 'Claim is already in the current generation') return claim;
      throw error;
    }
  }

  private launch(run: HarnessRun): void {
    const task = this.locked(run.id, () => this.drive(run))
      .then(
        () => {},
        (error: Error) => {
          try {
            const result = this.stages(run).find((stage) => stage.status !== 'passed') ?? this.stages(run).at(-1)!;
            this.fail(run, result, error.message);
          } catch (persistError) {
            trace('harness background', redactDiagnostics((persistError as Error).message, this.env));
          }
        },
      )
      .finally(() => {
        if (this.active.get(run.id) === task) this.active.delete(run.id);
      });
    this.active.set(run.id, task);
  }

  async stop(id: string): Promise<HarnessRun> {
    const snapshot = this.load(id);
    if (!snapshot) throw new Error('Harness run not found');
    if (
      snapshot.workflow.version !== 1 ||
      !snapshot.workflow.stages.some((s) => (s.kind === 'agent' && s.runtime) || (s.kind === 'program' && s.adapterCall))
    )
      throw new Error('Stop is available for ordinary Codex or adapter runs');
    if (snapshot.status !== 'running') return (await this.get(id))!;
    this.stopRequests.add(id);
    await this.codex?.stop(id);
    for (const row of this.stages(snapshot))
      if (row.status === 'running' && row.adapterOperationKey) await this.adapters?.stop(snapshot.projectPath, row.adapterOperationKey);
    await killGroup(`harness-${id}`);
    await this.active.get(id);
    return this.locked(id, async () => {
      const run = this.load(id)!;
      if (run.status === 'passed') return run;
      run.status = 'interrupted';
      run.stop = 'interrupted';
      delete run.ownerPid;
      for (const row of this.stages(run)) {
        // A later stop cannot invalidate a previously validated stage/receipt.
        if (row.status === 'passed') continue;
        if (row.launchState === 'issued' && !row.agentExecution) {
          row.status = 'blocked';
          row.unknown = true;
          row.message ??= 'Остановка запрошена; результат не подтверждён. Изменения могут остаться в выданной рабочей копии.';
        } else if (row.status === 'pending') row.status = 'skipped';
      }
      this.save(run);
      return run;
    });
  }

  /** Settled internal API for deterministic callers; desktop uses begin. */
  async start(projectPath: string, request: string, workflow?: HarnessWorkflow, selection?: HarnessProducerSelection): Promise<HarnessRun> {
    const run = await this.prepare(projectPath, request, workflow, selection);
    if (run.workflow.version === 2) {
      await this.graphStep(run.id, async () => {}, run);
      return this.settleGraph(run.id);
    }
    return this.locked(run.id, async () => {
      this.save(run);
      return this.drive(run);
    });
  }

  private async drive(run: HarnessRun): Promise<HarnessRun> {
    try {
      if (run.joint) return await this.advanceJoint(run);
      if (run.workflow.version === 2) throw new Error('Harness graph execution is not available yet');
      return await this.advance(run);
    } catch (error) {
      const result = this.stages(run).find((s) => s.status !== 'passed') ?? this.stages(run).at(-1)!;
      if (run.joint?.phase === 'issued') this.interruptJoint(run, result, (error as Error).message);
      else this.fail(run, result, `Harness execution error: ${(error as Error).message}`);
      return run;
    }
  }

  private async executeProgram(
    stage: Extract<HarnessWorkflow['stages'][number], { kind: 'program' }>,
    projectPath: string,
    runId: string,
    emit: (event: NonNullable<HarnessStageResult['events']>[number]) => void,
    childEnv: NodeJS.ProcessEnv = this.env,
    strictOutput = false,
    background?: { launch: OwnedLaunch; input?: string; page: boolean },
  ): Promise<Awaited<ReturnType<typeof runProc>>> {
    let emitError: Error | undefined;
    const pending = { stdout: '', stderr: '' };
    const discarded = { stdout: false, stderr: false };
    const event = (stream: 'stdout' | 'stderr', content: string) => {
      try {
        emit({ at: now(), stream, text: redactDiagnostics(content, this.env).slice(-16000) });
      } catch (error) {
        emitError ??= error as Error;
      }
    };
    const chunk = (stream: 'stdout' | 'stderr', content: string) => {
      if (discarded[stream]) {
        const newline = content.indexOf('\n');
        if (newline < 0) return;
        event(stream, '[overlong output line omitted]\n');
        discarded[stream] = false;
        content = content.slice(newline + 1);
      }
      pending[stream] += content;
      const end = pending[stream].lastIndexOf('\n');
      if (end >= 0) {
        event(stream, pending[stream].slice(0, end + 1));
        pending[stream] = pending[stream].slice(end + 1);
      }
      // Do not persist incomplete credentials split across chunks. Bound a pathological line in memory.
      if (pending[stream].length > 64000) {
        pending[stream] = '';
        discarded[stream] = true;
      }
    };
    const output = await runProc(background ? resolveBackgroundExecutable(stage.command, childEnv) : stage.command, stage.args, {
      cwd: projectPath,
      env: childEnv,
      ...(background
        ? { mode: 'adapter' as const, owned: background.launch, input: background.input, maxBytes: MAX_WIRE_PAGE_BYTES }
        : strictOutput
          ? { maxBytes: 4 * 1024 * 1024 }
          : {}),
      timeoutMs: stage.timeoutMs,
      group: `harness-${runId}`,
      onStdout: (content) => {
        if (!background?.page) chunk('stdout', content);
      },
      onStderr: (content) => {
        if (!background?.page) chunk('stderr', content);
      },
    });
    for (const stream of ['stdout', 'stderr'] as const) if (pending[stream]) event(stream, pending[stream]);
    if (emitError) throw emitError;
    if (background) return output;
    return {
      ...output,
      stdout: redactDiagnostics(output.stdout, this.env).slice(-64000),
      stderr: redactDiagnostics(output.stderr, this.env).slice(-64000),
    };
  }

  private stopGraph(run: HarnessRun, status: 'failed' | 'blocked' | 'interrupted', message: string): boolean {
    const priority = { failed: 1, blocked: 2, interrupted: 3 };
    let changed = false;
    if (!run.stop || priority[status] > priority[run.stop]) {
      run.stop = status;
      changed = true;
    }
    for (const result of this.stages(run)) {
      if (result.status === 'running' && result.launchState === 'reserved') {
        result.status = 'skipped';
        result.message = redactDiagnostics(`Не запущено: остановка прогона до выдачи: ${message}`, this.env);
        result.finishedAt = now();
        delete result.ownerPid;
        changed = true;
      } else if (result.status === 'pending' || result.status === 'waiting') {
        result.status = 'skipped';
        result.message = redactDiagnostics(`Пропуск из-за остановки прогона: ${message}`, this.env);
        result.finishedAt = now();
        changed = true;
      }
    }
    return changed;
  }

  private updateGraphAggregate(run: HarnessRun): void {
    const live = this.stages(run).filter((result) => result.status === 'running');
    if (live.length) {
      run.status = 'running';
      run.ownerPid = live[0].ownerPid;
    } else {
      delete run.ownerPid;
      run.status = run.stop ?? (this.stages(run).some((row) => row.status === 'waiting') ? 'waiting' : 'interrupted');
    }
  }

  private stopForLostGraphOwners(run: HarnessRun): boolean {
    if (run.workflow.version !== 2) return false;
    let lost = false;
    for (const result of this.stages(run)) {
      if (result.status !== 'running' || (result.ownerPid && alive(result.ownerPid))) continue;
      if (result.launchState === 'reserved') {
        result.status = 'skipped';
        result.message = 'Владелец потерян до выдачи команды; программа не запускалась.';
      } else {
        result.status = 'blocked';
        result.unknown = true;
        result.message = 'Владелец выполнения потерян; исход неизвестен. Автоматический повтор запрещён.';
      }
      result.finishedAt = now();
      delete result.ownerPid;
      lost = true;
    }
    if (lost) this.stopGraph(run, 'interrupted', 'At least one graph program owner was lost; outcomes require manual verification');
    return lost;
  }

  private async advanceGraph(run: HarnessRun): Promise<GraphProgramTask[]> {
    if (run.workflow.version !== 2) throw new Error('Graph transition requires workflow version 2');
    const outcomeFault = backgroundOutcomeFault(run);
    if (outcomeFault) throw new Error(outcomeFault);
    const graph = run.workflow;
    const currentRows = this.stages(run);
    const launches: GraphProgramTask[] = [];

    this.stopForLostGraphOwners(run);
    const fault = this.graphFaults.get(run.id) ?? run.storageFault;
    if (fault) this.applyGraphStorageFault(run, fault, this.pendingGraphLaunches.get(run.id));

    try {
      const rev = await this.revision(run.projectPath);
      if (!rev.clean || !run.baseSha || rev.sha !== run.baseSha)
        this.stopGraph(run, 'blocked', 'Project changed from the clean SHA for this graph cycle');
    } catch (error) {
      this.stopGraph(run, 'blocked', `Cannot verify project SHA: ${(error as Error).message}`);
    }

    if (!run.stop) {
      try {
        this.checkProgramTrust(run.projectPath, graph);
      } catch (error) {
        this.stopGraph(run, 'blocked', (error as Error).message);
      }
    }

    if (!run.stop) {
      for (const result of currentRows) {
        if (result.status === 'blocked') {
          this.stopGraph(run, 'blocked', result.message ?? `Stage ${result.stageId} is blocked`);
          break;
        }
        if (result.status !== 'failed' || result.returned) continue;
        const returnEdge = graph.edges.find((edge) => edge.from === result.stageId && Object.hasOwn(edge, 'maxReturns'));
        if (returnEdge && Object.hasOwn(returnEdge, 'maxReturns')) {
          const pathIds = returnPath(graph, run.attempts, result.stageId);
          if (!pathIds.length) {
            this.stopGraph(run, 'failed', `Return limit ${returnEdge.maxReturns} exhausted at ${result.stageId}`);
            result.message = `Предел возвратов ${returnEdge.maxReturns} исчерпан`;
            break;
          }
          result.returned = true;
          result.message = `${result.message ?? 'Этап завершился с ошибкой'} · возврат ${pathIds.join(' → ')}`;
          for (const stageId of pathIds)
            currentRows.push(
              this.createdRow({ stageId, executionId: randomUUID(), status: 'pending', sha: run.baseSha, tools: [], artifacts: [] }),
            );
        } else if (!graph.edges.some((edge) => edge.from === result.stageId && edge.on === 'fail')) {
          this.stopGraph(run, 'failed', result.message ?? `No fail route from ${result.stageId}`);
          break;
        }
      }
    }

    if (run.stop) {
      // The stop may have been set after a failure while a different program remains live.
      for (const result of currentRows) {
        if (result.status !== 'pending' && result.status !== 'waiting') continue;
        result.status = 'skipped';
        result.message ??= 'Пропуск после остановки графа';
        result.finishedAt = now();
      }
    } else {
      const next = frontier(graph, currentRows);
      for (const stageId of next.skipped) {
        const result = [...currentRows].reverse().find((row) => row.stageId === stageId && row.status === 'pending');
        if (result) {
          result.status = 'skipped';
          result.message = 'Условия входящих связей не выполнены';
          result.finishedAt = now();
        }
      }
      for (const stageId of next.ready) {
        const result = [...currentRows].reverse().find((row) => row.stageId === stageId && row.status === 'pending');
        const stage = graph.stages.find((item) => item.id === stageId);
        if (!result || !stage) throw new Error(`Graph frontier returned unknown stage ${stageId}`);
        result.startedAt = now();
        result.sha = run.baseSha;
        if (stage.kind === 'external') {
          result.status = 'waiting';
          result.message = 'Ожидается отчёт для этого выполнения и SHA';
        } else if (stage.kind === 'program' && stage.isolation === 'trusted-host') {
          if (this.instructions && !run.background) {
            const gate = await this.instructions.check(run, stage, result);
            if (!this.instructionDecision(run, result, gate)) continue;
          }
          result.status = 'running';
          result.ownerPid = process.pid;
          result.launchState = 'reserved';
          result.tools = [stage.command];
          result.events = [];
          launches.push({ stageId, executionId: result.executionId!, cycle: run.cycle, grant: graphGrant(graph), stage });
        } else {
          this.stopGraph(run, 'blocked', `Unsupported graph stage ${stageId}`);
          break;
        }
      }
    }

    const rows = this.stages(run);
    const live = rows.some((result) => result.status === 'running');
    const waiting = rows.some((result) => result.status === 'waiting');
    const pending = rows.some((result) => result.status === 'pending');
    if (live) {
      run.status = 'running';
      run.ownerPid = process.pid;
    } else {
      delete run.ownerPid;
      if (run.stop) run.status = run.stop;
      else if (waiting) run.status = 'waiting';
      else if (pending) {
        this.stopGraph(run, 'blocked', 'Graph has pending stages without an available transition');
        run.status = 'blocked';
      } else {
        const finalRevision = await this.revision(run.projectPath);
        if (!finalRevision.clean || finalRevision.sha !== run.baseSha) {
          this.stopGraph(run, 'blocked', 'Project changed before graph completion');
          run.status = 'blocked';
        } else {
          run.status = 'passed';
          run.candidateSha = run.baseSha;
        }
      }
    }
    return launches;
  }

  /** Apply a graph event atomically, reserving all newly available work before any launch. */
  private async graphStep(
    id: string,
    change: (run: HarnessRun) => Promise<boolean | void>,
    initial?: HarnessRun,
    inspect = true,
  ): Promise<HarnessRun> {
    const { run, launches } = await this.queuedGraph(id, () =>
      this.graphLocked(id, async () => {
        let run = this.load(id);
        let fresh = false;
        if (!run) {
          if (!initial) throw new Error('Harness run not found');
          run = initial;
          fresh = true;
        }
        if (run.workflow.version !== 2) throw new Error('Graph transition requires workflow version 2');
        this.validateGraphRun(run);
        const outcomeFault = backgroundOutcomeFault(run);
        if (outcomeFault) throw new Error(outcomeFault);
        if (!fresh && inspect) await this.inspectGraph(run);
        const applied = await change(run);
        if (applied === false) return { run: structuredClone(run), launches: [] };
        const launches = await this.advanceGraph(run);
        this.pendingGraphLaunches.set(id, new Set(launches.map((task) => task.executionId)));
        this.save(run);
        return { run: structuredClone(run), launches };
      }),
    );
    for (const task of launches) this.launchGraphProgram(id, task, Boolean(run.background));
    return run;
  }

  private launchGraphProgram(id: string, task: GraphProgramTask, background: boolean): void {
    const execution = this.executeGraphProgram(id, task);
    if (!background) {
      void execution;
      return;
    }
    let tasks = this.backgroundTasks.get(id);
    if (!tasks) {
      tasks = new Set();
      this.backgroundTasks.set(id, tasks);
    }
    tasks.add(execution);
    void execution
      .finally(() => {
        tasks!.delete(execution);
        if (!tasks!.size) this.backgroundTasks.delete(id);
      })
      .catch((error: unknown) => this.rememberGraphFault(id, error));
  }

  private async graphEvent(id: string, executionId: string, event: NonNullable<HarnessStageResult['events']>[number]): Promise<void> {
    await this.queuedGraph(id, () =>
      this.graphLocked(id, async () => {
        const run = this.load(id);
        if (!run || run.workflow.version !== 2) throw new Error('Graph run not found');
        const fenceFault = this.graphFenceFault(id);
        if (run.storageFault || this.graphFaults.has(id) || fenceFault) {
          this.applyGraphStorageFault(run, run.storageFault ?? this.graphFaults.get(id) ?? fenceFault!);
          this.save(run);
          return;
        }
        const result = run.attempts.flatMap((attempt) => attempt.stages).find((row) => row.executionId === executionId);
        if (!result || result.status !== 'running') return;
        result.events ??= [];
        if (event.toolObservation) recordHarnessToolObservation(result, event.toolObservation, event.at);
        result.events.push(event);
        if (result.events.length > 500) result.events.shift();
        this.save(run);
      }),
    );
  }

  private async persistGraphFault(id: string): Promise<void> {
    const fault = this.graphFaults.get(id);
    if (!fault) return;
    await this.graphLocked(id, async () => {
      const run = this.load(id);
      if (!run || run.workflow.version !== 2) return;
      this.applyGraphStorageFault(run, fault, this.pendingGraphLaunches.get(id));
      this.save(run);
    });
  }

  private async executeGraphProgram(id: string, task: GraphProgramTask): Promise<void> {
    let eventWrites = Promise.resolve();
    let eventError: Error | undefined;
    let outputPromise: Promise<Awaited<ReturnType<typeof runProc>>> | undefined;
    const emit = (event: NonNullable<HarnessStageResult['events']>[number]) => {
      eventWrites = eventWrites
        .then(() => this.graphEvent(id, task.executionId, event))
        .catch((error) => {
          eventError ??= error as Error;
          this.rememberGraphFault(id, `Cannot persist graph output: ${eventError.message}`);
        });
    };
    try {
      if (this.load(id)?.background) return await this.executeBackgroundGraphProgram(id, task);
      await this.queuedGraph(id, () =>
        this.graphLocked(id, async () => {
          const run = this.load(id);
          if (!run || run.workflow.version !== 2) throw new Error('Graph run not found');
          this.validateGraphRun(run);
          await this.inspectGraph(run);
          const result = run.attempts.at(-1)?.stages.find((row) => row.executionId === task.executionId);
          if (
            run.cycle !== task.cycle ||
            !result ||
            result.stageId !== task.stageId ||
            result.status !== 'running' ||
            result.launchState !== 'reserved' ||
            result.ownerPid !== process.pid
          ) {
            trace('harness graph gate stale', JSON.stringify({ task, cycle: run.cycle, result, ownerPid: process.pid }));
            return;
          }

          if (graphGrant(run.workflow) !== task.grant) {
            trace('harness graph gate grant changed', JSON.stringify({ current: graphGrant(run.workflow), expected: task.grant }));
            this.stopGraph(run, 'blocked', 'Graph route changed after command reservation');
            this.updateGraphAggregate(run);
            this.save(run);
            return;
          }

          const stopBeforeIssue = run.storageFault ?? this.graphFaults.get(id) ?? this.graphFenceFault(id);
          if (stopBeforeIssue || run.stop) {
            if (stopBeforeIssue) this.applyGraphStorageFault(run, stopBeforeIssue);
            else this.stopGraph(run, run.stop!, run.stop!);
            this.updateGraphAggregate(run);
            this.save(run);
            return;
          }

          let reason: string | undefined;
          let checkedRevision: { sha: string; clean: boolean } | undefined;
          const latestStage = run.workflow.stages.find((stage) => stage.id === task.stageId);
          if (
            latestStage?.kind !== 'program' ||
            latestStage.isolation !== 'trusted-host' ||
            JSON.stringify(latestStage) !== JSON.stringify(task.stage)
          )
            reason = `Reserved graph command ${task.stageId} no longer matches the saved route`;
          if (!reason) {
            checkedRevision = await this.revision(run.projectPath);
            if (!checkedRevision.clean || checkedRevision.sha !== run.baseSha)
              reason = 'Project changed after graph reservation and before program issue';
          }
          const current = this.load(id);
          const currentResult = current?.attempts.at(-1)?.stages.find((row) => row.executionId === task.executionId);
          if (
            !current ||
            current.workflow.version !== 2 ||
            current.cycle !== task.cycle ||
            graphGrant(current.workflow) !== task.grant ||
            !currentResult ||
            currentResult.stageId !== task.stageId ||
            currentResult.status !== 'running' ||
            currentResult.launchState !== 'reserved' ||
            currentResult.ownerPid !== process.pid
          )
            return;
          const currentFence = this.graphFenceFault(id);
          const currentFault = current.storageFault ?? this.graphFaults.get(id) ?? currentFence;
          if (currentFault) {
            this.applyGraphStorageFault(current, currentFault);
            this.updateGraphAggregate(current);
            this.save(current);
            return;
          }
          if (current.stop) {
            this.stopGraph(current, current.stop, current.stop);
            this.updateGraphAggregate(current);
            this.save(current);
            return;
          }
          if (checkedRevision && (!checkedRevision.clean || checkedRevision.sha !== current.baseSha)) {
            this.stopGraph(current, 'blocked', 'Project revision changed while the graph command was being issued');
            this.updateGraphAggregate(current);
            this.save(current);
            return;
          }
          if (!reason) {
            try {
              this.checkProgramTrust(current.projectPath, current.workflow);
            } catch (error) {
              reason = (error as Error).message;
            }
          }
          if (reason) {
            this.stopGraph(current, 'blocked', reason);
            this.updateGraphAggregate(current);
            this.save(current);
            return;
          }

          if (this.instructions) {
            const gate = this.instructions.guard(current, task.stage, currentResult, () => {
              this.checkProgramTrust(current.projectPath, current.workflow);
              return !current.stop && !this.graphStopRequests.has(id);
            });
            if (!this.instructionDecision(current, currentResult, gate)) {
              this.updateGraphAggregate(current);
              this.save(current);
              return;
            }
            currentResult.instructionGate = { state: 'consumed' };
          }
          currentResult.launchState = 'issued';
          this.rememberGraphNoSpawn(id, task.executionId);
          this.save(current);
          const noSpawn = this.graphNoSpawn.get(id);
          noSpawn?.delete(task.executionId);
          if (noSpawn?.size === 0) this.graphNoSpawn.delete(id);
          // runProc invokes spawn synchronously before executeProgram reaches its first await.
          // Keep this promise outside locked() so lock cleanup errors cannot lose child settlement.
          outputPromise = this.executeProgram(task.stage, current.projectPath, id, emit);
        }),
      );
    } catch (error) {
      eventError ??= error as Error;
      if (!outputPromise) {
        this.rememberGraphFault(id, error);
        try {
          await this.persistGraphFault(id);
        } catch (persistError) {
          trace('harness graph persistence', redactDiagnostics((persistError as Error).message, this.env));
        }
        return;
      }
      // The process has been spawned; keep observing it even if lock release reported an error.
      this.rememberGraphFault(id, error);
    }

    if (!outputPromise) return;
    let output: Awaited<ReturnType<typeof runProc>>;
    try {
      output = await outputPromise;
    } catch (error) {
      this.rememberGraphFault(id, error);
      eventError ??= error as Error;
      output = {
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        killed: false,
        durationMs: 0,
        spawnError: (error as Error).message,
      };
    }
    const settlement: GraphSettlement = {
      durationMs: output.durationMs,
      exitCode: output.code,
      stdout: output.stdout,
      stderr: output.stderr,
      finishedAt: now(),
    };
    this.rememberGraphSettlement(id, task.executionId, settlement);
    await eventWrites;
    let after: { sha: string; clean: boolean } | undefined;
    try {
      const run = this.load(id);
      if (run) after = await this.revision(run.projectPath);
    } catch (error) {
      eventError ??= error as Error;
    }
    try {
      await this.graphStep(id, async (run) => {
        if (run.cycle !== task.cycle) return false;
        const result = run.attempts.flatMap((attempt) => attempt.stages).find((row) => row.executionId === task.executionId);
        if (!result || result.status !== 'running' || result.launchState !== 'issued') return false;
        result.durationMs = settlement.durationMs;
        result.exitCode = settlement.exitCode;
        result.stdout = settlement.stdout;
        result.stderr = settlement.stderr;
        result.finishedAt = settlement.finishedAt;
        delete result.ownerPid;
        if (eventError || this.graphFaults.has(id) || run.storageFault) {
          result.status = 'blocked';
          result.unknown = true;
          result.message = `Неизвестный исход: ${eventError?.message ?? this.graphFaults.get(id) ?? run.storageFault}`;
          this.stopGraph(run, 'interrupted', result.message);
        } else if (output.code === null || output.signal || output.timedOut || output.killed || output.spawnError) {
          result.status = 'blocked';
          result.message =
            output.spawnError ??
            (output.timedOut
              ? 'Program timed out'
              : output.signal
                ? `Program signaled ${output.signal}`
                : 'Program outcome is not confirmed');
          this.stopGraph(run, 'blocked', result.message);
        } else if (!after?.clean || after.sha !== run.baseSha) {
          result.status = 'blocked';
          result.message = 'Project changed after graph program execution';
          this.stopGraph(run, 'blocked', result.message);
        } else if (output.code !== 0) {
          result.status = 'failed';
          result.message = `Program exited ${output.code}`;
        } else {
          result.status = 'passed';
        }
        return true;
      });
    } catch (error) {
      this.rememberGraphFault(id, error);
      try {
        await this.persistGraphFault(id);
      } catch (persistError) {
        trace('harness graph persistence', redactDiagnostics((persistError as Error).message, this.env));
      }
    }
  }

  private abandonBackgroundProgram(run: HarnessRun, result: HarnessStageResult, stopping = false): boolean {
    const execution = result.backgroundProgram;
    if (!execution || execution.phase === 'finished' || execution.phase === 'abandoned') return true;
    const stage = run.workflow.stages.find((stage) => stage.id === result.stageId);
    if (stage?.kind === 'program' && stage.pageImport?.job)
      return this.jobSources?.abandon(run, stage, result, stopping || !!run.stop) ?? false;
    const command = execution.commands.at(-1);
    if (!command) {
      if (result.launchState === 'issued' || result.unknown || execution.phase !== 'between' || execution.nextPage !== 1) return false;
      if (execution.stream !== null) {
        if (!execution.passId || !result.executionId || !run.background) return false;
        const verify = () => {
          // The caller holds the existing graph lock. Re-read its persisted
          // record synchronously inside the journal transaction, before release.
          const current = this.load(run.id);
          const row = current && this.stages(current).find((row) => row.executionId === result.executionId);
          return (
            !!current &&
            current.cycle === run.cycle &&
            !!current.background &&
            !!run.background &&
            current.background.snapshotDigest === run.background.snapshotDigest &&
            sameBackgroundClaim(
              {
                ...current.background.claim,
                generation: stopping ? run.background.claim.generation : current.background.claim.generation,
              },
              run.background.claim,
            ) &&
            (stopping
              ? !!current.stop && current.stop === run.stop && row?.status === result.status && row?.ownerPid === result.ownerPid
              : !current.stop && row?.status === 'waiting' && row.instructionGate?.state === 'waiting' && !row.ownerPid) &&
            !!row &&
            row.launchState !== 'issued' &&
            !row.unknown &&
            JSON.stringify(row.backgroundProgram) === JSON.stringify(execution)
          );
        };
        const pages = this.background!.journal.pages;
        if (!pages.acknowledgeUnissuedPass(run.background.claim, result.executionId, execution.stream, execution.passId, verify))
          pages.abandonUnissuedPass(run.background.claim, result.executionId, execution.stream, execution.passId, verify);
      }
      execution.phase = 'abandoned';
      return true;
    }
    if (!ownedCommandStopped(command, this.background!.owner)) return false;
    // Both the ref and its result belong to this exact private persisted command.
    // A receipt for an unrelated stopped process cannot release this pass.
    if (execution.stream !== null && execution.passId !== null) {
      this.background!.journal.pages.abandonPass(run.background!.claim, result.executionId!, execution.stream, execution.passId, {
        ref: command.ref,
        owner: this.background!.owner,
      });
    }
    execution.phase = 'abandoned';
    return true;
  }

  private async executeBackgroundGraphProgram(id: string, task: GraphProgramTask): Promise<void> {
    let outputPromise: Promise<Awaited<ReturnType<typeof runProc>>> | undefined;
    let adapterResult: HarnessOwnedAdapterResult | undefined;
    let startAdapter: (() => Promise<Awaited<ReturnType<typeof runProc>>>) | undefined;
    let commandRef: BackgroundOwnedCommand['ref'] | undefined;
    let eventWrites = Promise.resolve();
    let eventError: Error | undefined;
    const emit = (event: NonNullable<HarnessStageResult['events']>[number]) => {
      eventWrites = eventWrites
        .then(() => this.graphEvent(id, task.executionId, event))
        .catch((error: unknown) => {
          eventError ??= error as Error;
          this.rememberGraphFault(id, eventError);
        });
    };
    try {
      await this.queuedGraph(id, () =>
        this.graphLocked(id, async () => {
          const run = this.load(id);
          if (!run || !run.background || run.workflow.version !== 2) throw new Error('Scheduled graph not found');
          const snapshot = this.backgroundSnapshot(run);
          const row = this.stages(run).find((item) => item.executionId === task.executionId);
          if (
            !row ||
            row.status !== 'running' ||
            row.launchState !== 'reserved' ||
            run.cycle !== task.cycle ||
            row.ownerPid !== process.pid
          )
            return;
          if (run.stop || this.backgroundStops.has(id) || run.storageFault || this.graphFenceFault(id)) return;
          if (
            graphGrant(run.workflow) !== task.grant ||
            JSON.stringify(run.workflow.stages.find((stage) => stage.id === task.stageId)) !== JSON.stringify(task.stage)
          )
            throw new Error('Scheduled graph route changed before issue');
          this.checkProgramTrust(run.projectPath, run.workflow);
          this.background!.assertClaim(run.background.claim, snapshot);
          if (!row.backgroundProgram) {
            const stream = task.stage.pageImport ? pageImportStream(run.projectPath, task.stage.pageImport) : null;
            const preparedJob = task.stage.pageImport?.job ? this.jobSources?.prepare(run, task.stage, row) : undefined;
            if (task.stage.pageImport?.job && !preparedJob) throw new Error('JOB_SOURCE_BINDING_UNAVAILABLE');
            const pass = preparedJob
              ? { passId: preparedJob.passId, cursor: preparedJob.previous }
              : stream === null
                ? null
                : this.background!.journal.pages.openPass(run.background.claim, task.executionId, stream);
            row.backgroundProgram = {
              stream,
              passId: pass?.passId ?? null,
              cursor: pass?.cursor ?? null,
              nextPage: 1,
              phase: 'between',
              commands: [],
            };
          }
          const execution = row.backgroundProgram;
          const invocationStage = jobInvocationStage(task.stage, execution.cursor, execution.nextPage);
          if (execution.phase !== 'between' || execution.commands.at(-1)?.state === 'reserved')
            throw new Error('Background command reservation is unresolved');
          if (this.instructions) {
            const gate = await this.instructions.check(run, invocationStage, row);
            if (!this.instructionDecision(run, row, gate)) {
              this.updateGraphAggregate(run);
              this.save(run);
              return;
            }
          }
          const prepared = this.background!.owner.prepare();
          commandRef = prepared.target.ref;
          execution.commands.push({
            pageNo: execution.nextPage,
            previousCursor: execution.cursor,
            ref: structuredClone(commandRef),
            state: 'reserved',
          });
          this.save(run);
          const input = task.stage.pageImport ? JSON.stringify({ cursor: execution.cursor }) : undefined;
          let admitted!: () => void;
          const admission = new Promise<void>((resolve) => {
            admitted = resolve;
          });
          const beforeSpawn = (adapterKey?: string, method: 'preflight' | 'execute' | 'status' = 'execute') => {
            const current = this.load(id);
            if (!current?.background || current.workflow.version !== 2) throw new Error('Scheduled run disappeared before admission');
            const currentSnapshot = this.backgroundSnapshot(current);
            const currentRow = this.stages(current).find((item) => item.executionId === task.executionId);
            const currentExecution = currentRow?.backgroundProgram;
            const command = currentExecution?.commands.at(-1);
            if (
              current.stop ||
              this.backgroundStops.has(id) ||
              current.storageFault ||
              backgroundOutcomeFault(current) ||
              this.graphFaults.has(id) ||
              this.graphFenceFault(id) ||
              !currentRow ||
              currentRow.status !== 'running' ||
              currentRow.launchState !== 'reserved' ||
              currentRow.ownerPid !== process.pid ||
              current.cycle !== task.cycle ||
              graphGrant(current.workflow) !== task.grant ||
              !command ||
              command.state !== 'reserved' ||
              !sameStopRef(command.ref, prepared.target.ref) ||
              command.previousCursor !== execution.cursor ||
              currentExecution?.cursor !== execution.cursor ||
              command.pageNo !== execution.nextPage
            )
              throw new Error('Scheduled command is no longer admitted');
            this.checkProgramTrust(current.projectPath, current.workflow);
            this.background!.assertClaim(current.background.claim, currentSnapshot);
            if (adapterKey) {
              if (currentRow.adapterOperationKey && currentRow.adapterOperationKey !== adapterKey) {
                const prior = currentExecution!.commands.at(-2);
                if (
                  !task.stage.pageImport?.job ||
                  prior?.state !== 'committed' ||
                  currentRow.adapterOperation?.state !== 'succeeded' ||
                  currentRow.adapterOperation.key !== currentRow.adapterOperationKey
                )
                  throw new Error('Scheduled adapter operation changed');
              }
              currentRow.adapterOperationKey = adapterKey;
              if (method !== 'execute') {
                this.save(current);
                admitted();
                return;
              }
            }
            if (this.instructions) {
              const gate = this.instructions.guard(current, invocationStage, currentRow, () => {
                this.checkProgramTrust(current.projectPath, current.workflow);
                this.background!.assertClaim(current.background!.claim, currentSnapshot);
                return !current.stop && !this.backgroundStops.has(id);
              });
              if (gate.state !== 'ready') throw new Error(`Scheduled instruction admission failed: ${gate.state}`);
              currentRow.instructionGate = { state: 'consumed' };
            }
            this.background!.journal.bindings.markClaimIssued(current.background.claim);
            command.state = 'issued';
            currentExecution!.phase = 'issued';
            currentRow.launchState = 'issued';
            this.save(current);
            admitted();
          };
          // The helper awaits READY. Keep this existing graph lock until its
          // synchronous final admission callback and START, not for the program.
          if (task.stage.adapterCall) {
            if (!this.adapters?.executeOwned || !this.instructions) throw new Error('ADAPTER_BACKGROUND_UNAVAILABLE');
            const executeOwned = this.adapters.executeOwned.bind(this.adapters);
            // Preflight and secret resolution run outside the graph mutation lock. Each
            // native READY/START gets the same short queue/lock lease as a plain program.
            const withInvocation: Parameters<NonNullable<HarnessAdapterPort['executeOwned']>>[7] = async (_method, launch) => {
              let launched: Promise<AdapterReply> | undefined;
              await this.queuedGraph(id, () =>
                this.graphLocked(id, async () => {
                  const ready = new Promise<void>((resolve) => {
                    admitted = resolve;
                  });
                  launched = launch();
                  await Promise.race([
                    ready,
                    launched.then(
                      () => undefined,
                      () => undefined,
                    ),
                  ]);
                }),
              );
              return launched!;
            };
            startAdapter = () =>
              executeOwned(
                run.projectPath,
                invocationStage.adapterCall!,
                task.stage.timeoutMs,
                { runId: run.id, stageId: task.stageId, executionId: task.executionId, attempt: task.cycle },
                execution.nextPage,
                beforeSpawn,
                prepared,
                withInvocation,
              ).then((value) => {
                adapterResult = value;
                if (!value.outcome) throw new Error('Scheduled adapter has no native execution proof');
                return value.outcome;
              });
          } else {
            outputPromise = this.executeProgram(task.stage, run.projectPath, id, emit, this.env, false, {
              launch: { ...prepared, beforeSpawn: () => beforeSpawn() },
              input,
              page: Boolean(task.stage.pageImport),
            });
          }
          if (outputPromise)
            await Promise.race([
              admission,
              outputPromise.then(
                () => undefined,
                () => undefined,
              ),
            ]);
        }),
      );
      if (startAdapter) outputPromise = startAdapter();
    } catch (error) {
      eventError ??= error as Error;
      this.rememberGraphFault(id, error);
      if (!outputPromise) {
        try {
          await this.persistGraphFault(id);
        } catch {
          /* Existing fence retains the failure. */
        }
        return;
      }
    }
    if (!outputPromise || !commandRef) return;
    let output: Awaited<ReturnType<typeof runProc>>;
    try {
      output = await outputPromise;
    } catch (error) {
      output = {
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        killed: false,
        durationMs: 0,
        spawnError: (error as Error).message,
      };
    }
    await eventWrites;
    if (adapterResult?.unissued && !adapterResult.outcome) {
      try {
        await this.graphStep(id, async (run) => {
          const row = this.stages(run).find((row) => row.executionId === task.executionId);
          const execution = row?.backgroundProgram;
          const command = execution?.commands.at(-1);
          if (
            !row ||
            !execution ||
            (execution.stream !== null && !task.stage.pageImport?.job) ||
            !command ||
            command.state !== 'reserved' ||
            row.launchState !== 'reserved' ||
            !sameStopRef(command.ref, commandRef!) ||
            run.cycle !== task.cycle ||
            run.storageFault ||
            this.graphFenceFault(id) ||
            this.graphFaults.has(id)
          )
            throw new Error('Unissued adapter reservation cannot be finalized');
          // The existing adapter journal has no execute attempt at all. Retain its
          // failure in stage history; an unused native target is not a stop proof.
          row.adapterOperationKey = adapterResult!.operation.key;
          row.adapterOperation = structuredClone(adapterResult!.operation);
          if (task.stage.pageImport?.job) {
            this.save(run);
            if (!this.abandonBackgroundProgram(run, row)) throw new Error('Unissued job page requires reconciliation');
          } else {
            execution.commands.pop();
            execution.phase = 'abandoned';
          }
          row.status = 'blocked';
          row.message = `ADAPTER_NOT_ISSUED: ${adapterResult!.operation.code ?? adapterResult!.operation.state}`;
          row.finishedAt = now();
          row.unknown = false;
          delete row.ownerPid;
          this.stopGraph(run, 'blocked', row.message);
        });
      } catch (error) {
        this.rememberGraphFault(id, error);
        await this.persistGraphFault(id);
      }
      return;
    }
    let nextPage = false;
    try {
      await this.graphStep(id, async (run) => {
        const result = this.stages(run).find((row) => row.executionId === task.executionId);
        const execution = result?.backgroundProgram;
        const command = execution?.commands.at(-1);
        if (!result || !execution || !command || !sameStopRef(command.ref, commandRef!) || run.cycle !== task.cycle)
          throw new Error('Owned result does not match the persisted graph command');
        command.outcome = structuredClone(output);
        const stopped = command.state === 'issued' && ownedCommandStopped(command, this.background!.owner);
        if (stopped) command.state = 'proved';
        result.durationMs = (result.durationMs ?? 0) + output.durationMs;
        result.exitCode = output.code;
        if (!task.stage.pageImport) {
          result.stdout = redactDiagnostics(output.stdout, this.env).slice(-64000);
          result.stderr = redactDiagnostics(output.stderr, this.env).slice(-64000);
        }
        const stopping = () => !!run.stop || this.backgroundStops.has(id);
        const stopMessage = task.stage.pageImport
          ? 'Scheduled run stopped before page publication'
          : 'Scheduled run stopped before completion';
        let failure = eventError ? 'Background output could not be persisted' : stopping() ? stopMessage : undefined;
        if (task.stage.adapterCall) {
          if (!adapterResult || adapterResult.operation.state !== 'succeeded' || adapterResult.reply?.state !== 'succeeded')
            failure ??= 'ADAPTER_RESPONSE_INVALID: registered read has no validated successful response';
          else {
            result.adapterOperationKey = adapterResult.operation.key;
            result.adapterOperation = structuredClone(adapterResult.operation);
          }
        }
        const revision = await this.revision(run.projectPath);
        // Stop can close admission while revision yields under the existing graph
        // lock. Treat it as a stopped current page before any first publication.
        if (stopping() && !eventError) failure = stopMessage;
        if (!revision.clean || revision.sha !== run.baseSha) failure = 'Project changed after background command';
        if (!stopped) failure = 'Owned command stop is unverified; outcome unknown';
        else if (!cleanOwnedOutcome(output))
          failure ??= output.stopReason
            ? `Background command stopped: ${output.stopReason}`
            : 'Background command did not complete successfully';
        if (!failure && task.stage.pageImport) {
          try {
            if (task.stage.pageImport.job) {
              if (adapterResult?.reply?.state !== 'succeeded') throw new Error('JOB_SOURCE_OUTPUT_INVALID');
              if (!this.jobSources) throw new Error('JOB_SOURCE_BINDING_UNAVAILABLE');
              command.jobPage = this.jobSources.validateResponse(
                run,
                task.stage,
                result,
                normalizeAdapterJobPage(adapterResult.reply.output),
              );
              command.wire = jobSourcePageToWire(command.jobPage);
            } else command.wire = parseWirePage(output.stdout);
          } catch (error) {
            if (task.stage.pageImport.job && !(error instanceof JobSourceResponseError)) throw error;
            failure = 'PAGE_RESPONSE_INVALID: background page was rejected';
          }
        }
        const knownExitFailure =
          !stopping() && stopped && failedOwnedOutcome(output) && !eventError && revision.clean && revision.sha === run.baseSha;
        // Preserve the classification at the proof flush. A later recovery
        // must not reinterpret a drift/storage/stop failure as a retryable exit.
        if (failure && !knownExitFailure) this.stopGraph(run, stopped ? 'blocked' : 'interrupted', failure);
        // Persist the exact bounded result/ref/page before committing data.
        this.save(run);
        if (!failure && command.wire) {
          if (task.stage.pageImport?.job) {
            if (!this.jobSources) throw new Error('JOB_SOURCE_BINDING_UNAVAILABLE');
            command.receipt = this.jobSources.commit(run, task.stage, result, command);
          } else
            command.receipt = this.background!.journal.pages.commitPage(
              run.background!.claim,
              task.executionId,
              command.pageNo,
              execution.stream!,
              execution.passId!,
              command.previousCursor,
              command.wire,
            );
          command.state = 'committed';
          execution.cursor = command.wire.nextCursor ?? execution.cursor;
          execution.nextPage = command.pageNo + 1;
          execution.phase = command.wire.done ? 'finished' : 'between';
          result.message = `Page ${command.pageNo}: ${command.receipt.recordCount} records, ${command.receipt.insertedCount} inserted`;
          if (!command.wire.done && !run.stop && !this.backgroundStops.has(id)) {
            result.launchState = 'reserved';
            nextPage = true;
          } else if (command.wire.done) {
            result.status = 'passed';
            result.finishedAt = now();
            delete result.ownerPid;
          } else failure = 'Scheduled run stopped between pages';
        } else if (!failure) {
          execution.phase = 'finished';
          result.status = 'passed';
          result.finishedAt = now();
          delete result.ownerPid;
        }
        if (failure) {
          nextPage = false;
          const abandoned = stopped && this.abandonBackgroundProgram(run, result);
          result.status = knownExitFailure && abandoned ? 'failed' : 'blocked';
          result.unknown = !abandoned;
          result.message = failure;
          result.finishedAt = now();
          delete result.ownerPid;
          if (!knownExitFailure) this.stopGraph(run, abandoned ? 'blocked' : 'interrupted', failure);
        }
      });
      if (nextPage && !this.backgroundStops.has(id)) this.launchGraphProgram(id, task, true);
    } catch (error) {
      this.rememberGraphFault(id, error);
      try {
        await this.persistGraphFault(id);
      } catch {
        /* Never replay behind a storage fence. */
      }
    }
  }

  private async settleGraph(id: string): Promise<HarnessRun> {
    for (;;) {
      const run = await this.get(id);
      if (!run) throw new Error('Started Harness graph disappeared');
      if (run.status !== 'running') return run;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  private validateSelection(value: unknown): asserts value is HarnessProducerSelection {
    object(value);
    if (Object.keys(value).join(',') !== 'producers' || !Array.isArray(value.producers) || !value.producers.length)
      throw new Error('Expected nonempty producer references');
    const runs = new Set<string>(),
      executions = new Set<string>();
    for (const ref of value.producers) {
      object(ref);
      if (Object.keys(ref).sort().join(',') !== 'executionId,runId') throw new Error('Producer selection contains authority fields');
      text(ref.runId, 'producer run ID', 80);
      text(ref.executionId, 'producer execution ID', 80);
      if (!idPattern.test(ref.runId) || !idPattern.test(ref.executionId) || runs.has(ref.runId) || executions.has(ref.executionId))
        throw new Error('Duplicate or invalid producer');
      runs.add(ref.runId);
      executions.add(ref.executionId);
    }
  }

  private validateJoint(run: HarnessRun): void {
    const markers = ['selection', 'joint', 'jointCheck', 'checkExecutionId', 'sourcePins', 'primaryRepoId', 'producers'];
    const marked = (value: unknown) => !!value && typeof value === 'object' && markers.some((key) => Object.hasOwn(value, key));
    const nested = run.attempts.some(
      (attempt) => marked(attempt) || attempt.stages.some((stage) => marked(stage) || marked(stage.evidence)),
    );
    if (!marked(run) && !nested) return;
    this.validateSelection(run.selection);
    const joint = run.joint;
    if (
      !joint ||
      joint.cycle !== run.cycle ||
      typeof joint.checkExecutionId !== 'string' ||
      !idPattern.test(joint.checkExecutionId) ||
      run.workflow.version !== 1 ||
      run.workflow.stages.length !== 2 ||
      run.workflow.stages[0].kind !== 'program' ||
      run.workflow.stages[0].role !== 'checks' ||
      run.workflow.stages[0].isolation !== 'trusted-host' ||
      run.workflow.stages[1].kind !== 'external'
    )
      throw new Error('Invalid persisted joint generation');
    for (const attempt of run.attempts) {
      for (const row of attempt.stages) {
        if (Object.hasOwn(row, 'jointCheck')) {
          const receipt = row.jointCheck;
          if (
            !receipt ||
            typeof receipt.checkExecutionId !== 'string' ||
            !idPattern.test(receipt.checkExecutionId) ||
            receipt.cycle !== attempt.cycle ||
            receipt.exitCode !== 0 ||
            !receipt.finishedAt ||
            receipt.key !== pinKey(jointPins(receipt.pins)) ||
            row.executionId !== receipt.checkExecutionId ||
            row.status !== 'passed' ||
            row.exitCode !== 0
          )
            throw new Error('Invalid persisted joint stage receipt');
        }
        if (row.evidence && Object.hasOwn(row.evidence, 'joint')) {
          const evidence = row.evidence,
            binding = evidence.joint,
            receipt = attempt.stages[0]?.jointCheck;
          if (
            !binding ||
            !receipt ||
            binding.checkExecutionId !== receipt.checkExecutionId ||
            evidence.cycle !== attempt.cycle ||
            !sameJointPins(jointPins(binding.pins), receipt.pins) ||
            (binding.key !== undefined && binding.key !== pinKey(jointPins(binding.pins)))
          )
            throw new Error('Invalid persisted joint evidence');
        }
      }
    }
    const [jointCheck, jointReport] = this.stages(run);
    const instructionWait = Boolean(
      this.instructions &&
      joint.phase === 'prepared' &&
      run.status === 'waiting' &&
      jointCheck.status === 'waiting' &&
      jointCheck.instructionGate?.state === 'waiting' &&
      jointCheck.instructionGate.question &&
      jointCheck.executionId === joint.checkExecutionId &&
      !jointCheck.launchState &&
      !jointCheck.unknown &&
      jointReport.status === 'pending' &&
      run.candidateSha === undefined &&
      !Object.hasOwn(joint, 'receipt') &&
      this.stages(run).every((row) => !Object.hasOwn(row, 'jointCheck') && !Object.hasOwn(row, 'evidence')),
    );
    if (
      joint.phase !== 'passed' &&
      !instructionWait &&
      (run.status === 'passed' ||
        run.status === 'waiting' ||
        run.candidateSha !== undefined ||
        Object.hasOwn(joint, 'receipt') ||
        this.stages(run).some(
          (row) =>
            row.status === 'passed' || row.status === 'waiting' || Object.hasOwn(row, 'jointCheck') || Object.hasOwn(row, 'evidence'),
        ))
    )
      throw new Error('Joint terminal state requires the active successful check receipt');
    if (joint.phase === 'preparing') {
      const rows = this.stages(run);
      if (Object.keys(joint).sort().join(',') !== 'checkExecutionId,cycle,phase')
        throw new Error('Preparing joint generation contains candidate or receipt fields');
      if (
        rows.some(
          (row) =>
            row.status === 'passed' ||
            row.status === 'waiting' ||
            row.status === 'running' ||
            Object.hasOwn(row, 'jointCheck') ||
            Object.hasOwn(row, 'evidence') ||
            Object.hasOwn(row, 'executionId'),
        ) ||
        run.status === 'waiting' ||
        run.status === 'passed' ||
        run.candidateSha !== undefined
      )
        throw new Error('Preparing joint generation contains dispatched or terminal rows');
      return;
    }
    if (
      !['prepared', 'issued', 'passed'].includes(joint.phase) ||
      pinKey(jointPins(joint.pins)) !== joint.key ||
      !Object.hasOwn(joint.pins, joint.primaryRepoId) ||
      !Number.isSafeInteger(joint.memberVersion) ||
      !Number.isSafeInteger(joint.accessVersion)
    )
      throw new Error('Invalid joint candidate');
    jointPins(joint.sourcePins);
    if (Object.keys(joint.sourcePins).sort().join(',') !== Object.keys(joint.pins).sort().join(','))
      throw new Error('Incomplete joint source pins');
    if (
      !Array.isArray(joint.producers) ||
      joint.producers.length !== run.selection.producers.length ||
      joint.producers.some(
        (p, index) =>
          p.runId !== run.selection!.producers[index].runId ||
          p.executionId !== run.selection!.producers[index].executionId ||
          !Number.isSafeInteger(p.cycle) ||
          p.cycle < 1,
      )
    )
      throw new Error('Invalid joint producer generation');
    if (joint.phase === 'passed') {
      const report = this.stages(run)[1];
      if (
        (run.status === 'waiting' && report.status !== 'waiting') ||
        (run.status === 'passed' &&
          (report.status !== 'passed' || report.evidence?.verdict !== 'pass' || !Object.hasOwn(report.evidence, 'joint'))) ||
        (run.status === 'failed' &&
          (report.status !== 'failed' || report.evidence?.verdict !== 'fail' || !Object.hasOwn(report.evidence, 'joint'))) ||
        !['waiting', 'passed', 'failed'].includes(run.status)
      )
        throw new Error('Joint terminal state does not match report receipt');
      const receipt = joint.receipt,
        row = this.stages(run)[0];
      if (
        !receipt ||
        receipt.exitCode !== 0 ||
        receipt.cycle !== joint.cycle ||
        receipt.checkExecutionId !== joint.checkExecutionId ||
        receipt.key !== joint.key ||
        !sameJointPins(jointPins(receipt.pins), joint.pins) ||
        row.status !== 'passed' ||
        row.executionId !== joint.checkExecutionId ||
        row.exitCode !== 0 ||
        row.sha !== joint.pins[joint.primaryRepoId] ||
        run.candidateSha !== joint.pins[joint.primaryRepoId] ||
        !receipt.finishedAt ||
        !this.sameJointReceipt(row.jointCheck, receipt)
      )
        throw new Error('Invalid joint program receipt');
    }
  }

  private sameJointReceipt(a: HarnessJointReceipt | undefined, b: HarnessJointReceipt | undefined): boolean {
    return (
      !!a &&
      !!b &&
      a.checkExecutionId === b.checkExecutionId &&
      a.cycle === b.cycle &&
      a.key === b.key &&
      a.exitCode === b.exitCode &&
      a.finishedAt === b.finishedAt &&
      sameJointPins(jointPins(a.pins), jointPins(b.pins))
    );
  }

  private async withProducers<T>(run: HarnessRun, fn: () => Promise<T>): Promise<T> {
    this.validateSelection(run.selection);
    const ids = run.selection.producers.map((p) => p.runId).sort();
    if (ids.includes(run.id)) throw new Error('Joint check cannot produce itself');
    // Only ordinary executor runs may be producers, so this ordering cannot form a joint-run lock cycle.
    for (const id of ids) if (this.load(id)?.selection !== undefined) throw new Error('Joint checks are not producers');
    const acquire = (index: number): Promise<T> => (index === ids.length ? fn() : this.locked(ids[index], () => acquire(index + 1)));
    return acquire(0);
  }

  private async jointCandidate(run: HarnessRun): Promise<HarnessJointCandidate> {
    const joint = run.joint;
    if (!joint || !this.assignments?.resolveJoint || !this.codex) throw new Error('Verified joint producers unavailable');
    const producers: VerifiedProducer[] = [];
    for (const ref of run.selection!.producers) {
      const producer = this.load(ref.runId);
      const attempt = producer?.attempts.at(-1);
      const matching = attempt?.stages.filter((s) => s.executionId === ref.executionId) ?? [];
      if (matching.length !== 1) throw new Error('Producer lacks a verified unambiguous active execution identity');
      const row = matching[0];
      const stage = producer?.workflow.stages.find((s) => s.id === row?.stageId);
      const completion = row?.agentExecution;
      if (
        !producer ||
        producer.selection ||
        producer.workflow.version !== 1 ||
        attempt?.cycle !== producer.cycle ||
        stage?.kind !== 'agent' ||
        stage.role !== 'executor' ||
        stage.adapter !== 'codex' ||
        row?.status !== 'passed' ||
        row.unknown ||
        !row.assignment ||
        !completion ||
        !['core-issued-codex-v1', 'purpleflow-codex-v1'].includes(completion.backend) ||
        completion.runId !== producer.id ||
        completion.executionId !== ref.executionId ||
        completion.cycle !== producer.cycle ||
        completion.exitCode !== 0 ||
        (completion.backend === 'core-issued-codex-v1' && completion.stop !== 'verified') ||
        !(await this.codex.verifyCompletion(producer.id, ref.executionId, completion, producer.cycle))
      )
        throw new Error('Producer lacks a verified successful active agent execution');
      producers.push({ ...ref, cycle: producer.cycle, assignment: row.assignment });
    }
    return this.assignments.resolveJoint({
      projectPath: run.projectPath,
      runId: run.id,
      cycle: run.cycle,
      checkExecutionId: joint.checkExecutionId,
      producers,
    });
  }

  private sameCandidate(a: HarnessJointCandidate, b: HarnessJointCandidate): boolean {
    return (
      a.projectId === b.projectId &&
      a.memberVersion === b.memberVersion &&
      a.accessVersion === b.accessVersion &&
      a.checkExecutionId === b.checkExecutionId &&
      a.cycle === b.cycle &&
      a.primaryRepoId === b.primaryRepoId &&
      a.key === b.key &&
      sameJointPins(a.pins, b.pins) &&
      sameJointPins(a.sourcePins, b.sourcePins) &&
      JSON.stringify(a.producers) === JSON.stringify(b.producers)
    );
  }

  private async checkJoint(run: HarnessRun): Promise<HarnessJointCandidate> {
    if (!run.joint || run.joint.phase === 'preparing' || !this.assignments?.verifyJointCheck)
      throw new Error('Joint check has no sealed candidate');
    const candidate = await this.jointCandidate(run);
    if (!this.sameCandidate(run.joint, candidate)) throw new Error('Joint producers changed; a new check is required');
    await this.assignments.verifyJointCheck(candidate);
    return candidate;
  }

  private assertJointCurrent(run: HarnessRun): void {
    const current = this.load(run.id);
    if (
      !current ||
      current.cycle !== run.cycle ||
      current.status !== run.status ||
      current.ownerPid !== run.ownerPid ||
      JSON.stringify(current.workflow) !== JSON.stringify(run.workflow) ||
      JSON.stringify(current.joint) !== JSON.stringify(run.joint) ||
      current.joint?.checkExecutionId !== run.joint?.checkExecutionId ||
      JSON.stringify(current.selection) !== JSON.stringify(run.selection)
    )
      throw new Error('Joint active generation changed during validation');
  }

  private interruptJoint(run: HarnessRun, result: HarnessStageResult, message: string): void {
    result.status = 'blocked';
    result.unknown = true;
    result.message ??= redactDiagnostics(message, this.env);
    result.finishedAt ??= now();
    run.status = 'interrupted';
    delete run.ownerPid;
    this.save(run);
  }

  private async advanceJoint(run: HarnessRun): Promise<HarnessRun> {
    return this.withProducers(run, async () => {
      const [program, external] = run.workflow.stages;
      const [check, report] = this.stages(run);
      if (
        program.kind !== 'program' ||
        external.kind !== 'external' ||
        !this.assignments?.allocateJoint ||
        !this.assignments.withJointAuthority
      )
        throw new Error('Joint checks unavailable');
      if (check.status !== 'passed') {
        if (run.status !== 'running' && run.joint?.phase === 'preparing') {
          run.status = 'running';
          run.ownerPid = process.pid;
          this.save(run);
        }
        if (run.joint?.phase !== 'preparing') throw new Error('Joint execution is not replayable');
        const candidate = await this.jointCandidate(run);
        this.assertJointCurrent(run);
        run.joint = { ...candidate, phase: 'prepared' };
        check.executionId = candidate.checkExecutionId;
        this.save(run);
        this.checkProgramTrust(run.projectPath, run.workflow);
        if (this.instructions) {
          const gate = await this.instructions.check(run, program, check);
          if (!this.instructionDecision(run, check, gate)) return run;
        }
        const leases = await this.assignments.allocateJoint(run.id, candidate);
        await this.checkJoint(run);
        const primary = leases.find((lease) => lease.repoId === candidate.primaryRepoId);
        if (
          !primary ||
          leases.length !== Object.keys(candidate.pins).length ||
          new Set(leases.map((lease) => lease.repoId)).size !== leases.length ||
          leases.some((lease) => lease.executionId !== candidate.checkExecutionId || lease.base !== candidate.pins[lease.repoId])
        )
          throw new Error('Incomplete joint read leases');
        this.checkProgramTrust(run.projectPath, run.workflow);
        this.assertJointCurrent(run);
        const emit = (entry: NonNullable<HarnessStageResult['events']>[number]) => {
          check.events!.push(entry);
          if (check.events!.length > 500) check.events!.shift();
          this.save(run);
        };
        const launched = await this.assignments.withJointAuthority(candidate, () => {
          this.assertJointCurrent(run);
          this.checkProgramTrust(run.projectPath, run.workflow);
          if (this.instructions) {
            const gate = this.instructions.guard(run, program, check, () => {
              this.assertJointCurrent(run);
              this.checkProgramTrust(run.projectPath, run.workflow);
              return true;
            });
            if (!this.instructionDecision(run, check, gate)) return null;
            check.instructionGate = { state: 'consumed' };
          }
          check.status = 'running';
          check.startedAt = now();
          check.sha = candidate.pins[candidate.primaryRepoId];
          check.tools = [program.command];
          check.events = [];
          run.joint = { ...candidate, phase: 'issued' };
          this.save(run); // Durable issue precedes the only actual program dispatch.
          return {
            promise: this.executeProgram(
              program,
              primary.path,
              run.id,
              emit,
              {
                ...this.env,
                HARNESS_CHECK_MEMBERS: JSON.stringify({
                  version: 1,
                  executionId: candidate.checkExecutionId,
                  key: candidate.key,
                  members: [...leases]
                    .sort((a, b) => a.repoId.localeCompare(b.repoId))
                    .map((lease) => ({ repoId: lease.repoId, oid: candidate.pins[lease.repoId], path: lease.path })),
                }),
              },
              true,
            ),
          };
        });
        if (!launched) return run;
        const output = await launched.promise;
        check.durationMs = output.durationMs;
        check.exitCode = output.code;
        check.stdout = output.stdout;
        check.stderr = output.stderr;
        if (
          output.code !== 0 ||
          output.timedOut ||
          output.killed ||
          output.spawnError ||
          output.limitExceeded ||
          output.encodingError ||
          output.callbackError
        ) {
          if (
            output.code !== null &&
            !output.timedOut &&
            !output.killed &&
            !output.spawnError &&
            !output.limitExceeded &&
            !output.encodingError &&
            !output.callbackError
          )
            run.joint = { ...candidate, phase: 'prepared' };
          const diagnostic =
            output.spawnError ??
            (output.limitExceeded
              ? `Joint program ${output.limitExceeded} limit; result unknown`
              : output.encodingError
                ? 'Joint program output encoding failed; result unknown'
                : output.callbackError
                  ? 'Joint program output callback failed; result unknown'
                  : output.timedOut
                    ? 'Joint program timed out; result unknown'
                    : output.killed
                      ? 'Joint program stopped; result unknown'
                      : `Joint program exited ${output.code}`);
          if (run.joint?.phase === 'issued') this.interruptJoint(run, check, diagnostic);
          else this.fail(run, check, diagnostic, 'failed');
          return run;
        }
        await this.checkJoint(run);
        await this.assignments.withJointAuthority(candidate, () => {
          this.assertJointCurrent(run);
          const receipt = {
            checkExecutionId: candidate.checkExecutionId,
            cycle: candidate.cycle,
            key: candidate.key,
            pins: candidate.pins,
            exitCode: 0 as const,
            finishedAt: now(),
          };
          check.status = 'passed';
          check.finishedAt = receipt.finishedAt;
          check.jointCheck = receipt;
          run.joint = { ...candidate, phase: 'passed', receipt };
          run.candidateSha = candidate.pins[candidate.primaryRepoId];
          report.executionId = randomUUID();
          report.status = 'waiting';
          report.startedAt = now();
          report.sha = run.candidateSha;
          run.status = 'waiting';
          delete run.ownerPid;
          this.save(run);
        });
      }
      return run;
    });
  }

  private async acceptJointEvidence(id: string, stageId: string, evidence: HarnessEvidence): Promise<HarnessRun> {
    const run = this.load(id);
    if (!run) throw new Error('Harness run not found');
    return this.withProducers(run, async () => {
      const joint = run.joint,
        result = this.stages(run)[1],
        stage = run.workflow.stages[1];
      if (
        !joint ||
        joint.phase !== 'passed' ||
        !joint.receipt ||
        run.status !== 'waiting' ||
        stage.kind !== 'external' ||
        stage.id !== stageId ||
        result.status !== 'waiting' ||
        evidence.cycle !== run.cycle ||
        evidence.model !== stage.profile.model ||
        evidence.effort !== stage.profile.effort ||
        (evidence.executionId !== undefined && evidence.executionId !== result.executionId)
      )
        throw new Error('Stale or unexpected joint evidence');
      object(evidence.joint);
      const received = jointPins(evidence.joint.pins);
      if (
        Object.keys(evidence.joint).some((key) => !['checkExecutionId', 'pins', 'key'].includes(key)) ||
        evidence.joint.checkExecutionId !== joint.checkExecutionId ||
        (evidence.joint.key !== undefined && evidence.joint.key !== pinKey(received)) ||
        !sameJointPins(received, joint.pins) ||
        evidence.sha !== joint.pins[joint.primaryRepoId]
      )
        throw new Error('Report does not bind the exact checked joint candidate');
      const candidate = await this.checkJoint(run);
      if (!this.assignments?.withJointAuthority) throw new Error('Joint authority unavailable');
      return this.assignments.withJointAuthority(candidate, () => {
        this.assertJointCurrent(run);
        const current = this.load(id)!;
        if (
          this.stages(current)[1].status !== 'waiting' ||
          current.joint?.phase !== 'passed' ||
          !this.sameJointReceipt(current.joint.receipt, joint.receipt)
        )
          throw new Error('Joint receipt changed during validation');
        result.evidence = structuredClone(evidence);
        result.artifacts = [...evidence.artifacts];
        result.tools = [];
        result.sha = evidence.sha;
        result.finishedAt = now();
        result.message = `Declared external evidence: ${evidence.summary}`;
        result.status = evidence.verdict === 'pass' ? 'passed' : 'failed';
        run.status = evidence.verdict === 'pass' ? 'passed' : 'failed';
        delete run.ownerPid;
        this.save(run);
        return run;
      });
    });
  }

  private async advance(run: HarnessRun): Promise<HarnessRun> {
    run.status = 'running';
    run.ownerPid = process.pid;
    for (let index = 0; index < run.workflow.stages.length; index++) {
      if (this.stopRequests.has(run.id)) {
        run.status = 'interrupted';
        delete run.ownerPid;
        this.save(run);
        return run;
      }
      const stage = run.workflow.stages[index];
      const result = this.stages(run)[index];
      if (result.status === 'passed') continue;
      result.startedAt = now();
      const before = await this.revision(run.projectPath);
      if (!before.clean || (run.candidateSha && before.sha !== run.candidateSha)) {
        this.fail(run, result, 'Project changed; a new cycle is required');
        return run;
      }
      result.sha = before.sha;
      if (stage.kind === 'external') {
        result.status = 'waiting';
        result.message = 'Ожидается внешний отчёт. Ядро не запускало этого агента и не подтверждает его изоляцию.';
        run.status = 'waiting';
        delete run.ownerPid;
        this.save(run);
        return run;
      }
      if (stage.kind === 'agent') {
        if (stage.role === 'executor' && stage.adapter === 'codex' && this.assignments) {
          result.executionId ??= randomUUID();
          this.save(run);
          const target = {
            projectPath: run.projectPath,
            runId: run.id,
            executionId: result.executionId,
            isolation: stage.runtime
              ? stage.runtime.access === 'builtin-read-only'
                ? ('read-only' as const)
                : ('project-only' as const)
              : stage.isolation,
            expectedStageSha: result.sha,
          };
          try {
            if (stage.runtime?.windowsSandbox && process.platform !== 'win32') throw new Error('Windows sandbox backend requires Windows');
            if (!result.assignment) {
              result.assignment = await this.assignments.capture(target);
              this.save(run);
            }
            const leases = await this.assignments.allocate(target, result.assignment);
            if (stage.runtime && this.codex) {
              if (this.stopRequests.has(run.id)) throw new Error('Остановка запрошена до запуска Codex');
              if (this.instructions) {
                const gate = await this.instructions.check(run, stage, result, {
                  cwd: leases[0].path,
                  current: () => {
                    if (this.stopRequests.has(run.id)) return false;
                    const active = this.load(run.id);
                    const row = active?.attempts.at(-1)?.stages.find((row) => row.executionId === result.executionId);
                    return Boolean(
                      active &&
                      active.status === 'running' &&
                      !active.stop &&
                      active.cycle === run.cycle &&
                      active.ownerPid === process.pid &&
                      active.request === run.request &&
                      active.attempts.at(-1)?.instructionSnapshot === run.attempts.at(-1)?.instructionSnapshot &&
                      JSON.stringify(active.workflow) === JSON.stringify(run.workflow) &&
                      row &&
                      ['pending', 'running'].includes(row.status) &&
                      row.launchState !== 'issued' &&
                      JSON.stringify(row.assignment) === JSON.stringify(result.assignment),
                    );
                  },
                  authorize: async () => {
                    const current = await this.assignments!.capture(target);
                    if (JSON.stringify(current) !== JSON.stringify(result.assignment))
                      throw new Error('Assignment changed before instruction analysis');
                    if (this.stopRequests.has(run.id)) throw new Error('Execution stopped before instruction analysis');
                  },
                });
                if (!this.instructionDecision(run, result, gate)) return run;
                const guarded = this.instructions.guard(run, stage, result, () => !this.stopRequests.has(run.id));
                if (!this.instructionDecision(run, result, guarded)) return run;
                result.instructionGate = { state: 'consumed' };
              }
              result.status = 'running';
              result.events = [];
              result.launchState = 'issued';
              this.save(run);
              const frozenInstructions = await this.instructions?.snapshot(run.projectPath, run, run.cycle);
              const stageInstructions = frozenInstructions?.stages.find((entry) => entry.id === stage.id);
              if (this.instructions && typeof stageInstructions?.effectiveText !== 'string')
                throw new Error('Frozen stage instructions unavailable');
              const record = await this.codex.execute({
                runId: run.id,
                executionId: result.executionId,
                cycle: run.cycle,
                projectPath: run.projectPath,
                stage,
                ...(stageInstructions ? { instructionText: this.instructions!.executionText(run, stage, result) } : {}),
                request: run.request,
                scope: result.assignment,
                leases,
                onEvent: (event) => {
                  if (event.toolObservation) recordHarnessToolObservation(result, event.toolObservation, event.at);
                  result.events!.push(event);
                  if (result.events!.length > 500) result.events!.shift();
                  this.save(run);
                },
              });
              if (!(await this.codex.verifyCompletion(run.id, result.executionId, record, run.cycle)))
                throw new Error('Штатный результат Codex не подтверждён');
              result.agentExecution = record;
              if (record.backend === 'purpleflow-codex-v1') {
                result.sha = record.oid;
                run.candidateSha = record.oid;
              }
              result.status = 'passed';
              result.finishedAt = now();
              result.exitCode = record.exitCode;
              if (record.backend === 'purpleflow-codex-v1') result.stdout = record.response;
              result.message =
                record.backend === 'purpleflow-codex-v1'
                  ? `Штатный Codex PurpleFlow; ${record.branch ?? 'detached'} · ${record.oid}; коммит: ${record.commitActor}; чтение вне проекта не ограничено подтверждённой политикой.`
                  : 'Verified Codex completion';
              this.save(run);
              continue;
            }
          } catch (error) {
            if (stage.runtime && result.launchState === 'issued') {
              result.unknown = true;
              this.fail(
                run,
                result,
                `Штатное исполнение Codex не подтверждено; изменения сохранены в его рабочей копии: ${(error as Error).message}`,
              );
            } else this.fail(run, result, `Назначение рабочей копии не выполнено: ${(error as Error).message}`);
            return run;
          }
          this.fail(run, result, 'Рабочая копия назначена; изолированный исполнитель Codex недоступен');
          return run;
        }
        this.fail(
          run,
          result,
          'Адаптер Codex не подтверждает строгие списки skills/tools и изоляцию проекта на этом компьютере. Используйте внешний отчёт или поддерживаемый исполнитель.',
        );
        return run;
      }
      if (stage.isolation !== 'trusted-host') {
        this.fail(
          run,
          result,
          'Изоляция программы project-only недоступна. trusted-host выполняет произвольные команды с правами пользователя без песочницы.',
        );
        return run;
      }
      if (stage.adapterCall) {
        if (!(await this.advanceAdapter(run, stage, result, before.sha))) return run;
        continue;
      }
      if (this.instructions) {
        result.executionId ??= randomUUID();
        this.save(run);
        const gate = await this.instructions.check(run, stage, result);
        if (!this.instructionDecision(run, result, gate)) return run;
        const guarded = this.instructions.guard(run, stage, result, () => {
          this.checkProgramTrust(run.projectPath, run.workflow);
          return !this.stopRequests.has(run.id);
        });
        if (!this.instructionDecision(run, result, guarded)) return run;
        result.instructionGate = { state: 'consumed' };
        result.launchState = 'issued';
      }
      result.status = 'running';
      result.tools = [stage.command];
      result.events = [];
      this.save(run);
      const emit = (entry: NonNullable<HarnessStageResult['events']>[number]) => {
        result.events!.push(entry);
        if (result.events!.length > 500) result.events!.shift();
        this.save(run);
      };
      try {
        this.checkProgramTrust(run.projectPath, run.workflow);
        const output = await this.executeProgram(stage, run.projectPath, run.id, emit);
        result.durationMs = output.durationMs;
        result.exitCode = output.code;
        result.stdout = output.stdout;
        result.stderr = output.stderr;
        const after = await this.revision(run.projectPath);
        if (output.code !== 0 || output.timedOut || output.killed || output.spawnError) {
          this.fail(run, result, output.spawnError ?? (output.timedOut ? 'Program timed out' : `Program exited ${output.code}`), 'failed');
          return run;
        }
        if (!after.clean || after.sha !== before.sha) {
          this.fail(run, result, 'Program changed the candidate revision or working copy');
          return run;
        }
        result.status = 'passed';
        result.finishedAt = now();
        run.candidateSha = before.sha;
        this.save(run);
      } catch (e) {
        this.fail(run, result, `Program execution failed: ${(e as Error).message}`);
        return run;
      }
    }
    run.status = 'passed';
    delete run.ownerPid;
    this.save(run);
    return run;
  }

  private async advanceAdapter(
    run: HarnessRun,
    stage: Extract<HarnessStage, { kind: 'program' }>,
    result: HarnessStageResult,
    sha: string,
  ): Promise<boolean> {
    if (!stage.adapterCall || !this.adapters || !this.instructions) {
      this.fail(run, result, 'ADAPTER_STAGE_UNAVAILABLE: trusted adapter and instruction ports are required');
      return false;
    }
    result.executionId ??= randomUUID();
    this.save(run);
    const gate = await this.instructions.check(run, stage, result);
    if (!this.instructionDecision(run, result, gate)) return false;
    result.status = 'running';
    result.launchState = 'reserved';
    result.tools = [`adapter:${stage.adapterCall.connectionId}/${stage.adapterCall.operation}`];
    this.save(run);
    const started = Date.now();
    try {
      this.checkProgramTrust(run.projectPath, run.workflow);
      const operation = await this.adapters.execute(
        run.projectPath,
        stage.adapterCall,
        stage.timeoutMs,
        {
          runId: run.id,
          stageId: stage.id,
          executionId: result.executionId,
          attempt: run.cycle,
        },
        (key, method) => {
          const current = this.load(run.id);
          const currentRow = current?.attempts.at(-1)?.stages.find((row) => row.executionId === result.executionId);
          if (
            !current ||
            current.status !== 'running' ||
            current.stop ||
            current.cycle !== run.cycle ||
            current.ownerPid !== process.pid ||
            current.request !== run.request ||
            JSON.stringify(current.workflow) !== JSON.stringify(run.workflow) ||
            current.attempts.at(-1)?.instructionSnapshot !== run.attempts.at(-1)?.instructionSnapshot ||
            currentRow?.status !== 'running' ||
            this.stopRequests.has(run.id) ||
            (result.adapterOperationKey && result.adapterOperationKey !== key)
          )
            throw new Error('ADAPTER_STAGE_AUTHORITY_CHANGED');
          this.checkProgramTrust(run.projectPath, run.workflow);
          result.adapterOperationKey = key;
          if (method === 'execute') {
            if (result.launchState === 'issued' || currentRow.launchState === 'issued') throw new Error('ADAPTER_STAGE_ALREADY_ISSUED');
            const admitted = this.instructions!.guard(run, stage, result, () => !this.stopRequests.has(run.id));
            if (!this.instructionDecision(run, result, admitted)) throw new Error('ADAPTER_INSTRUCTION_HOLD');
            result.instructionGate = { state: 'consumed' };
            result.launchState = 'issued';
          }
          // The operation key is durable before even preflight starts; the issued
          // instruction admission is durable before the one actual execute spawn.
          this.save(run);
        },
      );
      result.adapterOperation = operation;
      result.adapterOperationKey = operation.key;
      result.durationMs = Date.now() - started;
      if (result.instructionGate?.state === 'waiting' || result.instructionGate?.state === 'unavailable') {
        this.save(run);
        return false;
      }
      if (operation.state !== 'succeeded') {
        result.unknown = ['unknown', 'pending', 'dispatching'].includes(operation.state) || undefined;
        this.fail(
          run,
          result,
          `Адаптер: ${operation.code ?? operation.state}. Подробности и следующий шаг — в истории операций.`,
          operation.state === 'failed' ? 'failed' : 'blocked',
        );
        return false;
      }
      const after = await this.revision(run.projectPath);
      if (!after.clean || after.sha !== sha) {
        this.fail(run, result, 'Adapter changed the candidate revision or working copy');
        return false;
      }
      result.status = 'passed';
      result.exitCode = 0;
      result.stdout = JSON.stringify(operation.output, null, 2);
      result.finishedAt = now();
      result.message = 'Получен результат адаптера; схема проверена ядром. Это программный вызов без модели.';
      run.candidateSha = sha;
      this.save(run);
      return true;
    } catch (error) {
      this.fail(run, result, `Adapter stage: ${(error as Error).message}`);
      return false;
    }
  }

  async answerInstruction(
    projectPath: string,
    id: string,
    cycle: number,
    executionId: string,
    questionId: string,
    revision: number,
    allowOnce: boolean,
  ): Promise<HarnessRun> {
    if (!this.instructions) throw new Error('Instruction service unavailable');
    const snapshot = this.load(id);
    if (!snapshot) throw new Error('Harness run not found');
    const change = async (run: HarnessRun) => {
      if (run.cycle !== cycle || run.stop || run.quarantineReason || run.storageFault)
        throw new Error('Instruction answer belongs to an unavailable run');
      if (run.background) this.background!.assertClaim(run.background.claim, this.backgroundSnapshot(run));
      const row = this.stages(run).find((row) => row.executionId === executionId);
      if (!row || row.status !== 'waiting' || row.launchState === 'issued' || row.unknown)
        throw new Error('Instruction answer has no waiting unissued execution');
      await this.instructions!.answer(projectPath, run, cycle, executionId, questionId, revision, allowOnce);
      if (!allowOnce && run.background && !this.abandonBackgroundProgram(run, row))
        throw new Error('Scheduled instruction refusal requires reconciliation of its import pass');
      row.status = allowOnce ? 'pending' : 'blocked';
      row.instructionGate = allowOnce ? undefined : { state: 'denied', question: questionId, reason: 'owner-followed-rule' };
      row.message = allowOnce
        ? 'Разовый ответ сохранён; доступ и фактическое действие проверяются заново.'
        : 'Владелец выбрал соблюсти правило. Спорное действие не выполнялось.';
      delete row.ownerPid;
      delete row.launchState;
      if (allowOnce && run.joint?.phase === 'prepared') {
        // No joint command was issued while waiting. Recompute the same sealed
        // candidate under the existing producer/authority checks before issue.
        run.joint = { phase: 'preparing', cycle: run.cycle, checkExecutionId: run.joint.checkExecutionId };
        delete row.executionId;
      }
    };
    if (snapshot.workflow.version === 2) {
      const resumed = await this.graphStep(id, change);
      return resumed.background ? publicBackgroundRun(resumed) : resumed;
    }
    const run = await this.locked(id, async () => {
      const current = this.load(id)!;
      await this.inspect(current);
      await change(current);
      current.status = allowOnce ? 'running' : 'blocked';
      if (allowOnce) current.ownerPid = process.pid;
      else delete current.ownerPid;
      this.save(current);
      return current;
    });
    if (allowOnce) this.launch(run);
    return structuredClone(run);
  }

  async evidence(id: string, stageId: string, evidence: HarnessEvidence): Promise<HarnessRun> {
    text(stageId, 'stage ID', 80);
    object(evidence);
    text(evidence.actor, 'actor', 500);
    if (evidence.actor !== evidence.actor.trim()) throw new Error('Actor ID cannot have surrounding whitespace');
    text(evidence.model, 'model', 200);
    text(evidence.effort, 'effort', 50);
    text(evidence.summary, 'summary', 100000);
    strings(evidence.artifacts, 'artifacts');
    if (evidence.executionId !== undefined) text(evidence.executionId, 'execution ID', 200);
    if (!Number.isSafeInteger(evidence.cycle) || !/^[a-f0-9]{40,64}$/.test(evidence.sha) || !['pass', 'fail'].includes(evidence.verdict))
      throw new Error('Invalid evidence cycle, SHA or verdict');
    if (evidence.verdict === 'pass' && (!evidence.artifacts.length || evidence.artifacts.some((artifact) => !artifact.trim())))
      throw new Error('Passing external evidence requires at least one nonempty artifact');
    const snapshot = this.load(id);
    if (!snapshot) throw new Error('Harness run not found');
    if (snapshot.background) throw new Error('Scheduled runs require their current claim; direct evidence is unavailable');
    if (snapshot.joint) return this.locked(id, async () => this.acceptJointEvidence(id, stageId, evidence));
    if (evidence.joint !== undefined) throw new Error('Single-revision run cannot accept joint evidence');
    if (snapshot.workflow.version === 2) {
      return this.graphStep(id, async (run) => {
        if (!evidence.executionId || run.stop || run.cycle !== evidence.cycle) throw new Error('Stale or unexpected graph receipt');
        const result = this.stages(run).find(
          (row) => row.stageId === stageId && row.executionId === evidence.executionId && row.status === 'waiting',
        );
        const stage = run.workflow.stages.find((item) => item.id === stageId);
        if (!result || stage?.kind !== 'external') throw new Error('Stale or unexpected graph receipt');
        if (evidence.model !== stage.profile.model || evidence.effort !== stage.profile.effort)
          throw new Error('Evidence model/effort does not match the requested profile');
        const revision = await this.revision(run.projectPath);
        if (!revision.clean || revision.sha !== evidence.sha || evidence.sha !== run.baseSha)
          throw new Error('Evidence SHA must match the clean graph cycle HEAD');
        result.evidence = structuredClone(evidence);
        result.sha = evidence.sha;
        result.artifacts = [...evidence.artifacts];
        result.tools = [];
        result.finishedAt = now();
        result.message = `Declared external evidence: ${evidence.summary}`;
        result.status = evidence.verdict === 'pass' ? 'passed' : 'failed';
      });
    }
    return this.locked(id, async () => {
      const run = this.load(id);
      if (!run) throw new Error('Harness run not found');
      // Executor is allowed to commit its candidate while the workflow waits; other roles cannot change it.
      const result = this.stages(run).find((s) => s.status === 'waiting');
      const stage = run.workflow.stages.find((s) => s.id === stageId);
      if (run.status !== 'waiting' || !result || result.stageId !== stageId || stage?.kind !== 'external')
        throw new Error('Stage is not awaiting evidence');
      if (evidence.cycle !== run.cycle) throw new Error('Stale evidence cycle');
      if (evidence.model !== stage.profile.model || evidence.effort !== stage.profile.effort)
        throw new Error('Evidence model/effort does not match the requested profile');
      const rev = await this.revision(run.projectPath);
      if (!rev.clean || evidence.sha !== rev.sha) throw new Error('Evidence SHA must match the clean current HEAD');
      if (
        (run.candidateSha && evidence.sha !== run.candidateSha) ||
        (!run.candidateSha && stage.role !== 'executor' && evidence.sha !== run.baseSha)
      )
        throw new Error('Evidence SHA differs from the expected candidate');
      const receipts = this.stages(run).filter((s) => s.evidence);
      const forbidden = receipts.filter((s) => {
        const role = run.workflow.stages.find((x) => x.id === s.stageId)!.role;
        return (
          role !== stage.role &&
          (stage.role === 'auditor' ||
            role === 'auditor' ||
            (['executor', 'reviewer'].includes(stage.role) && ['executor', 'reviewer'].includes(role)))
        );
      });
      if (forbidden.some((s) => s.evidence!.actor === evidence.actor)) throw new Error('Reviewer/auditor actor must be independent');
      result.evidence = structuredClone(evidence);
      result.sha = evidence.sha;
      result.artifacts = [...evidence.artifacts];
      // A permission list is not telemetry. The external receipt does not attest individual tool calls.
      result.tools = [];
      result.finishedAt = now();
      result.message = `Declared external evidence: ${evidence.summary}`;
      if (evidence.verdict === 'fail') {
        this.fail(run, result, result.message, 'failed');
        return run;
      }
      result.status = 'passed';
      if (stage.role !== 'planner') run.candidateSha = evidence.sha;
      // Persist the accepted receipt and ownership of its continuation together. A crash here
      // recovers as interrupted, never as an impossible waiting state or an automatic replay.
      run.status = 'running';
      run.ownerPid = process.pid;
      this.save(run);
      return this.drive(run);
    });
  }

  async retry(id: string): Promise<HarnessRun> {
    const snapshot = this.load(id);
    if (!snapshot) throw new Error('Harness run not found');
    if (snapshot.background) throw new Error('Scheduled runs require their current claim; direct retry is unavailable');
    if (snapshot.workflow.version === 2) {
      return this.graphStep(id, async (run) => {
        if (run.storageFault || this.graphFenceFault(id) || this.graphFaults.has(id))
          throw new Error('Graph storage fault must be reconciled before retry');
        await this.inspect(run);
        if (run.status === 'interrupted' || run.stop === 'interrupted')
          throw new Error('Interrupted graph runs require manual effect verification and cannot retry');
        if (run.attempts.some((attempt) => attempt.stages.some((result) => result.unknown)))
          throw new Error('Graph has an unknown program outcome and cannot retry');
        if (run.attempts.some((attempt) => attempt.stages.some((result) => result.status === 'running' || result.status === 'waiting')))
          throw new Error('Graph has live programs or pending reports and cannot retry');
        if (run.status !== 'failed' && run.status !== 'blocked') throw new Error('Only known failed or blocked graph runs can retry');
        if (run.cycle >= 6) throw new Error('Six cycles exhausted; user decision required');
        this.checkProgramTrust(run.projectPath, run.workflow);
        const revision = await this.revision(run.projectPath);
        if (!revision.clean) throw new Error('Project must have a clean committed revision before retry');
        run.cycle++;
        run.baseSha = revision.sha;
        delete run.candidateSha;
        delete run.stop;
        run.status = 'running';
        run.attempts.push(this.attempt(run.workflow, run.cycle));
        await this.captureInstructions(run);
      });
    }
    const renewed = await this.locked(id, async () => {
      const run = this.load(id);
      if (!run) throw new Error('Harness run not found');
      await this.inspect(run);
      if (run.joint?.phase === 'issued' || (run.joint && run.status === 'interrupted'))
        throw new Error('Unknown joint program outcome; no replay');
      if (run.attempts.some((attempt) => attempt.stages.some((row) => row.adapterOperationKey && row.unknown)))
        throw new Error('Unknown adapter outcome requires reconciliation before a new cycle');
      if (!['failed', 'blocked', 'interrupted'].includes(run.status)) throw new Error('Only failed, blocked or interrupted runs can retry');
      const ordinary = !run.joint && isOrdinaryWorkflow(run.workflow);
      if (!hasUnlimitedCycles(run) && run.cycle >= 6) throw new Error('Six cycles exhausted; user decision required');
      if (!Number.isSafeInteger(run.cycle + 1)) throw new Error('Cycle identity exceeds safe integer range');
      this.checkProgramTrust(run.projectPath, run.workflow);
      const rev = await this.revision(run.projectPath);
      if (!rev.clean) throw new Error('Project must have a clean committed revision before retry');
      run.cycle++;
      run.baseSha = rev.sha;
      this.stopRequests.delete(id);
      delete run.stop;
      delete run.candidateSha;
      run.attempts.push(this.attempt(run.workflow, run.cycle));
      await this.captureInstructions(run);
      if (run.joint) run.joint = { phase: 'preparing', cycle: run.cycle, checkExecutionId: randomUUID() };
      if (ordinary) {
        run.status = 'running';
        run.ownerPid = process.pid;
      }
      this.save(run);
      if (ordinary) return run;
      return this.drive(run);
    });
    if (!renewed.joint && renewed.status === 'running' && isOrdinaryWorkflow(renewed.workflow)) {
      this.launch(renewed);
      return structuredClone(renewed);
    }
    return renewed;
  }
}
