import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { run as runProc } from './proc.js';
import { writeAtomic } from './store.js';
import { redactDiagnostics } from './redact.js';
import { trace } from './trace.js';
import type {
  HarnessEvidence,
  HarnessGraph,
  HarnessProfile,
  HarnessRole,
  HarnessRun,
  HarnessStageResult,
  HarnessWorkflow,
} from './model/harness.js';
import { compileGraph } from './harness-graph.js';

const roles: HarnessRole[] = ['planner', 'executor', 'checks', 'reviewer', 'visual', 'auditor'];
const now = () => new Date().toISOString();
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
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
    text(s.title, 'stage title', 200);
    if (!roles.includes(s.role as HarnessRole)) throw new Error('Invalid stage role');
    if (!Number.isSafeInteger(s.timeoutMs) || (s.timeoutMs as number) < 1 || (s.timeoutMs as number) > 86400000)
      throw new Error('Invalid stage timeout');
    if (s.kind === 'program') {
      text(s.command, 'command', 10000);
      strings(s.args, 'arguments');
      if (!['trusted-host', 'project-only'].includes(String(s.isolation))) throw new Error('Invalid program isolation');
    } else if (s.kind === 'external' || s.kind === 'agent') {
      profile(s.profile);
      if (s.kind === 'agent' && (s.adapter !== 'codex' || !['read-only', 'project-only'].includes(String(s.isolation))))
        throw new Error('Invalid agent adapter or isolation');
    } else throw new Error('Invalid stage kind');
  }
  const workflow = structuredClone(value) as unknown as HarnessWorkflow;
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
    g.stages.map((s) => [s.id, s.role, s.kind, s.kind === 'program' ? [s.command, s.args, s.isolation, s.timeoutMs] : null]),
    g.edges.map((e) => [e.from, e.to, e.on, e.maxReturns ?? null]),
  ]);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Durable Harness state. The project config is never used to overwrite an existing run's snapshot. */
export class HarnessService {
  private readonly dir: string;
  private readonly active = new Map<string, Promise<void>>();
  constructor(
    dataDir: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.dir = path.join(dataDir, 'harness', 'runs');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private file(id: string): string {
    if (!idPattern.test(id)) throw new Error('Invalid run ID');
    return path.join(this.dir, `${id}.json`);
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

  async saveWorkflow(projectPath: string, workflow: HarnessWorkflow): Promise<HarnessWorkflow> {
    const validated = validateHarnessWorkflow(workflow);
    const file = this.config(await this.project(projectPath));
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
        .map((s) => (s.kind === 'program' ? JSON.stringify([s.command, s.args, s.isolation]) : '')) ?? [];
    for (const stage of hostPrograms) {
      if (stage.kind !== 'program') continue;
      const permission = permissions.indexOf(JSON.stringify([stage.command, stage.args, stage.isolation]));
      if (permission < 0)
        throw new Error(
          'Host program is not trusted. Review and explicitly save its command, arguments, isolation and occurrence count before running.',
        );
      permissions.splice(permission, 1);
    }
  }

  private save(run: HarnessRun): void {
    run.updatedAt = now();
    writeAtomic(this.file(run.id), JSON.stringify(run, null, 2) + '\n');
  }

  private load(id: string): HarnessRun | null {
    const file = this.file(id);
    if (!fs.existsSync(file)) return null;
    const run = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessRun;
    if (run.id !== id || !Array.isArray(run.attempts) || !Number.isSafeInteger(run.cycle) || run.cycle < 1 || run.cycle > 6)
      throw new Error('Invalid persisted Harness run');
    validateHarnessWorkflow(run.workflow);
    if (
      run.workflow.version === 2 &&
      run.attempts.some(
        (attempt) =>
          !Array.isArray(attempt.stages) ||
          attempt.stages.some((stage) => !stage || typeof stage.executionId !== 'string' || !stage.executionId),
      )
    )
      throw new Error('Invalid persisted graph execution ID');
    return run;
  }

  private async locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const lock = `${this.file(id)}.lock`;
    let fd: number;
    try {
      fd = fs.openSync(lock, 'wx');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(lock, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0 || alive(pid)) throw new Error('Harness run is busy', { cause: e });
      fs.unlinkSync(lock);
      fd = fs.openSync(lock, 'wx');
    }
    try {
      fs.writeFileSync(fd, String(process.pid));
      return await fn();
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    }
  }

  private stages(run: HarnessRun): HarnessStageResult[] {
    return run.attempts[run.attempts.length - 1].stages;
  }

  private async revision(projectPath: string): Promise<{ sha: string; clean: boolean }> {
    const head = await runProc('git', ['rev-parse', 'HEAD'], { cwd: projectPath, env: this.env, timeoutMs: 5000 });
    const status = await runProc('git', ['status', '--porcelain', '--untracked-files=all'], {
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
    const result = this.stages(run).find((s) => s.status === 'running' || s.status === 'waiting');
    if (run.status === 'running' && (!run.ownerPid || !alive(run.ownerPid))) {
      const interrupted = result ?? this.stages(run).find((s) => s.status === 'pending');
      if (interrupted) {
        interrupted.status = 'blocked';
        interrupted.message = 'Interrupted execution or transition; result unknown. No automatic replay.';
        interrupted.finishedAt = now();
      }
      run.status = 'interrupted';
      delete run.ownerPid;
      this.save(run);
    }
    if (run.candidateSha && run.status === 'waiting') {
      const rev = await this.revision(run.projectPath);
      if (rev.sha !== run.candidateSha || !rev.clean) {
        const invalid = result ?? this.stages(run).at(-1)!;
        this.fail(run, invalid, 'Candidate changed after evidence; retry requires fresh checks and receipts');
      }
    }
    return run;
  }

  async get(id: string): Promise<HarnessRun | null> {
    const run = this.load(id);
    // Read active process snapshots without racing its writer. Waiting/finished inspection uses the same lock as mutations.
    if (!run || run.status === 'passed' || (run.status === 'running' && run.ownerPid && alive(run.ownerPid))) return run;
    // Polling may overlap a receipt writer before it persists the next running stage.
    try {
      const pid = Number(fs.readFileSync(`${this.file(id)}.lock`, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0 && alive(pid)) return run;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return this.locked(id, async () => this.inspect(this.load(id)!));
  }

  async list(projectPath: string): Promise<HarnessRun[]> {
    const project = await this.project(projectPath);
    const runs: HarnessRun[] = [];
    for (const file of fs.readdirSync(this.dir).filter((f) => f.endsWith('.json'))) {
      if (this.load(file.slice(0, -5))?.projectPath !== project) continue;
      const run = await this.get(file.slice(0, -5));
      if (run?.projectPath === project) runs.push(run);
    }
    return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private attempt(workflow: HarnessWorkflow, cycle: number) {
    return {
      cycle,
      stages: workflow.stages.map((s): HarnessStageResult => ({ stageId: s.id, status: 'pending', tools: [], artifacts: [] })),
    };
  }

  private async prepare(projectPath: string, request: string, workflow?: HarnessWorkflow): Promise<HarnessRun> {
    text(request, 'request', 100000);
    const project = await this.project(projectPath);
    const config = validateHarnessWorkflow(workflow ?? (await this.getWorkflow(project)));
    if (config.version === 2) throw new Error('Harness graph execution is not available yet');
    this.checkProgramTrust(project, config);
    const rev = await this.revision(project);
    if (!rev.clean) throw new Error('Project must have a clean committed revision before starting');
    return {
      id: randomUUID(),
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
    };
  }

  /** Desktop start: persist its ID before running in the living core host. */
  async begin(projectPath: string, request: string, workflow?: HarnessWorkflow): Promise<HarnessRun> {
    const run = await this.prepare(projectPath, request, workflow);
    this.save(run);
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
      .finally(() => this.active.delete(run.id));
    this.active.set(run.id, task);
    return structuredClone(run);
  }

  /** Settled internal API for deterministic callers; desktop uses begin. */
  async start(projectPath: string, request: string, workflow?: HarnessWorkflow): Promise<HarnessRun> {
    const run = await this.prepare(projectPath, request, workflow);
    return this.locked(run.id, async () => {
      this.save(run);
      return this.drive(run);
    });
  }

  private async drive(run: HarnessRun): Promise<HarnessRun> {
    try {
      if (run.workflow.version === 2) throw new Error('Harness graph execution is not available yet');
      return await this.advance(run);
    } catch (error) {
      const result = this.stages(run).find((s) => s.status !== 'passed') ?? this.stages(run).at(-1)!;
      this.fail(run, result, `Harness execution error: ${(error as Error).message}`);
      return run;
    }
  }

  private async executeProgram(
    stage: Extract<HarnessWorkflow['stages'][number], { kind: 'program' }>,
    projectPath: string,
    runId: string,
    emit: (event: NonNullable<HarnessStageResult['events']>[number]) => void,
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
    const output = await runProc(stage.command, stage.args, {
      cwd: projectPath,
      env: this.env,
      timeoutMs: stage.timeoutMs,
      group: `harness-${runId}`,
      onStdout: (content) => chunk('stdout', content),
      onStderr: (content) => chunk('stderr', content),
    });
    for (const stream of ['stdout', 'stderr'] as const) if (pending[stream]) event(stream, pending[stream]);
    if (emitError) throw emitError;
    return {
      ...output,
      stdout: redactDiagnostics(output.stdout, this.env).slice(-64000),
      stderr: redactDiagnostics(output.stderr, this.env).slice(-64000),
    };
  }

  private async advance(run: HarnessRun): Promise<HarnessRun> {
    run.status = 'running';
    run.ownerPid = process.pid;
    for (let index = 0; index < run.workflow.stages.length; index++) {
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

  async evidence(id: string, stageId: string, evidence: HarnessEvidence): Promise<HarnessRun> {
    text(stageId, 'stage ID', 80);
    object(evidence);
    text(evidence.actor, 'actor', 500);
    if (evidence.actor !== evidence.actor.trim()) throw new Error('Actor ID cannot have surrounding whitespace');
    text(evidence.model, 'model', 200);
    text(evidence.effort, 'effort', 50);
    text(evidence.summary, 'summary', 100000);
    strings(evidence.artifacts, 'artifacts');
    if (!Number.isSafeInteger(evidence.cycle) || !/^[a-f0-9]{40,64}$/.test(evidence.sha) || !['pass', 'fail'].includes(evidence.verdict))
      throw new Error('Invalid evidence cycle, SHA or verdict');
    if (evidence.verdict === 'pass' && (!evidence.artifacts.length || evidence.artifacts.some((artifact) => !artifact.trim())))
      throw new Error('Passing external evidence requires at least one nonempty artifact');
    return this.locked(id, async () => {
      const run = this.load(id);
      if (!run) throw new Error('Harness run not found');
      if (run.workflow.version === 2) throw new Error('Harness graph evidence is not available yet');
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
    return this.locked(id, async () => {
      const run = this.load(id);
      if (!run) throw new Error('Harness run not found');
      if (run.workflow.version === 2) throw new Error('Harness graph retry is not available yet');
      await this.inspect(run);
      if (!['failed', 'blocked', 'interrupted'].includes(run.status)) throw new Error('Only failed, blocked or interrupted runs can retry');
      if (run.cycle >= 6) throw new Error('Six cycles exhausted; user decision required');
      const rev = await this.revision(run.projectPath);
      if (!rev.clean) throw new Error('Project must have a clean committed revision before retry');
      run.cycle++;
      run.baseSha = rev.sha;
      delete run.candidateSha;
      run.attempts.push(this.attempt(run.workflow, run.cycle));
      this.save(run);
      return this.drive(run);
    });
  }
}
