// Ядро прогона: общее состояние и инфраструктура, на которую опираются стадии и сервисы —
// события, run.json, лог, попытки стадий, поиск инструментов и запуск агентов.
// Доменной логики здесь нет: она в engine.ts, stages/ и services/.
import { personalEnv, personalProxy } from './retired-provider.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import fs from 'node:fs';
import { runClaude } from './agents/claude.js';
import { runCodex } from './agents/codex.js';
import { runOpencode } from './agents/opencode.js';
import { runAgy } from './agents/agy.js';
import { type AgentResult, addUsage, c, crlf, emptyUsage } from './agents/common.js';
import { detectTools } from './env.js';
import { run as runProc, setPidTracker } from './proc.js';
import { Prompts } from './prompts.js';
import { type BasePrep, type CoreOptions, type Listener, StopSignal, type Tools } from './runtime.js';
import { STAGE_TITLES, isGate } from './stage-info.js';
import { RunStore } from './store.js';
import { createMemoryRegistry, type MemoryRuntime } from './services/memory.js';
import { createInstructionService, type InstructionService } from './services/instructions.js';
import { createSessionBroker, type Job, type SessionBroker, type StrictPort } from './services/memorySession.js';
import { readChatTranscript } from './services/chat.js';
import { setTraceFile } from './trace.js';
import type { CoreEvent, FinishReason, PreviewState, ReviewItem, RunFile, StageAttempt, StageId } from './types.js';
import { AGENT_KINDS, enabledAgents, type AgentKind } from './types.js';
import { assertJobSourceRunAuthority } from './services/job-source-run.js';
import type { JobAgentTurns } from './services/job-agent-turns.js';
import { SiteTaskWork } from './services/site-task-work.js';

/** Операции движка, которые нужны стадиям и сервисам; связываются в Orchestrator, чтобы модули не зависели от движка. */
export interface EngineHooks {
  drive(run: RunFile): Promise<void>;
  halt(id: string): Promise<void>;
}

const TOOLS_TTL_MS = 15_000;

export class Kernel {
  readonly store: RunStore;
  readonly prompts: Prompts;
  readonly listeners = new Set<Listener>();
  /** Прогоны, по которым сейчас крутится цикл стадий. */
  readonly driving = new Set<string>();
  readonly stopping = new Set<string>();
  /** Подготовка и исходные проверки, идущие в фоне параллельно с уточнением. */
  readonly basePrep = new Map<string, BasePrep>();
  /** Вывод фоновой работы копится здесь и попадает в лог одним куском, а не вперемешку с агентом. */
  readonly logHold = new AsyncLocalStorage<string[]>();
  /** Запущенные приложения ручной проверки по прогонам и чатам. */
  readonly previews = new Map<string, PreviewState>();
  /** Решения на гейтах, которые ещё не завершили остановку процессов и сохранение. */
  readonly decidingGates = new Set<string>();
  /** Владелец запуска и сервера, начиная с подготовки рабочей копии. */
  readonly previewLaunches = new Map<string, Promise<PreviewState>>();
  /** Прогоны, по которым менеджер сейчас готовит ответ. */
  readonly managerBusy = new Set<string>();
  /** Invalidates service calls started before Stop or Delete, even if the run resumes. */
  private backgroundEpoch = new Map<string, number>();
  /** New requests wait until Stop finishes killing the previous generation. */
  readonly backgroundTeardown = new Map<string, number>();
  /** Чаты, в которых агент сейчас отвечает. */
  readonly chatBusy = new Set<string>();
  private detected: { key: string; at: number; result: ReturnType<typeof detectTools> } | null = null;
  /** Прогоны в цикле drive: у него своя копия run, и правки с диска он затёр бы следующим сохранением. */
  readonly live = new Map<string, RunFile>();
  /** Прогоны, для которых создаётся рабочая копия: цикла ещё нет, но «Стоп» и удаление должны его дождаться. */
  readonly preparing = new Set<string>();
  /** Удалённые прогоны: запоздалое сохранение из стадии не должно их воскресить. */
  readonly deleted = new Set<string>();
  /** Проекты, для которых сейчас идёт проверка окружения. */
  readonly envChecks = new Set<string>();
  /** Очередь прогонов сейчас разбирается. */
  pumping = false;
  engine!: EngineHooks;
  /** Private source-task admission, wired by the trusted host. Never accepted through StartRunInput. */
  sourcePackageAuthority?: (run: RunFile, phase?: 'initial-save') => void;
  readonly siteTaskWork = new SiteTaskWork();
  /** Private natural-finish callback. A profile status alone cannot invoke it. */
  onSiteCreateFinished?: (run: RunFile, assertSameDrive: () => void) => Promise<void>;
  /** Private actual-chat turn capability; never supplied through renderer CoreOptions. */
  jobAgentTurns?: JobAgentTurns;

  readonly opts: CoreOptions;
  private memoryRuntime?: MemoryRuntime;
  private instructionService?: InstructionService;
  private memorySessionBroker?: SessionBroker;
  /** Production P4 is not connected in Task 3a–3c. Test ports stay in service unit tests. */
  private readonly strictPort: StrictPort | undefined = undefined;

  constructor(opts: CoreOptions) {
    this.opts = {
      ...opts,
      env: personalEnv(opts.env),
      getSettings: () => {
        const settings = opts.getSettings();
        return { ...settings, proxy: personalProxy(settings.proxy), media: undefined, mediaOffer: undefined };
      },
    };
    this.store = new RunStore(opts.dataDir);
    setTraceFile(path.join(opts.dataDir, 'core.log'));
    this.prompts = new Prompts(opts.promptsDir);
    const store = this.store;
    setPidTracker({
      add: (g, pid) => store.writePids(g, [...store.readPids(g).filter((p) => p !== pid), pid]),
      remove: (g, pid) =>
        store.writePids(
          g,
          store.readPids(g).filter((p) => p !== pid),
        ),
    });
  }

  /** Presence gate before any lazy writer factory on an instruction polling path. */
  hasExistingInstructionData(snapshotId?: string): boolean {
    try {
      const dir = path.join(this.opts.dataDir, 'instructions');
      const marker = JSON.parse(fs.readFileSync(path.join(dir, '.initialized'), 'utf8'));
      const state = JSON.parse(fs.readFileSync(path.join(dir, 'v1.json'), 'utf8'));
      return (
        marker?.schema === 1 &&
        marker.initialized === true &&
        state?.schema === 1 &&
        Number.isSafeInteger(state.rev) &&
        state.rev >= 0 &&
        Array.isArray(state.snapshots) &&
        (snapshotId === undefined || state.snapshots.some((entry: { id?: unknown }) => entry?.id === snapshotId))
      );
    } catch {
      return false;
    }
  }

  /** Lazily opens the one memory/instruction pair owned by this Kernel. */
  getMemoryServices(): { memory: MemoryRuntime; instructions: InstructionService } {
    if (this.memoryRuntime && this.instructionService) {
      return { memory: this.memoryRuntime, instructions: this.instructionService };
    }
    const memory = createMemoryRegistry({
      dataDir: this.opts.dataDir,
      readTranscript: (source, ids) => readChatTranscript(this, source, ids),
    });
    try {
      const instructions = createInstructionService({ dataDir: this.opts.dataDir });
      this.memoryRuntime = memory;
      this.instructionService = instructions;
      return { memory, instructions };
    } catch (error) {
      memory.close();
      throw error;
    }
  }

  /** A host may use this internal broker only after a trusted P4 port is supplied by a later integration. */
  getMemorySessionBroker(loadJob: (attempt: string) => Job): SessionBroker {
    if (this.memorySessionBroker) return this.memorySessionBroker;
    const { memory, instructions } = this.getMemoryServices();
    this.memorySessionBroker = createSessionBroker(memory, instructions, loadJob, this.strictPort);
    return this.memorySessionBroker;
  }

  /** Guard before legacy chat persistence, attachment writes, queueing, or process launch. */
  preflightStrictRoute(): never {
    if (!this.strictPort) throw new Error('STRICT_UNAVAILABLE: no trusted P4 session port is configured');
    throw new Error('STRICT_UNAVAILABLE: no saved P4 job binding is configured');
  }

  closeMemoryServices(): void {
    this.jobAgentTurns?.close();
    const instructions = this.instructionService;
    const memory = this.memoryRuntime;
    this.instructionService = undefined;
    this.memoryRuntime = undefined;
    this.memorySessionBroker = undefined;
    try {
      instructions?.close();
    } finally {
      memory?.close();
    }
  }

  on(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(e: CoreEvent) {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch {
        /* слушатель UI не должен ронять ядро */
      }
    }
  }

  backgroundToken(id: string): number {
    return this.backgroundEpoch.get(id) ?? 0;
  }

  backgroundCurrent(id: string, token: number): boolean {
    return !this.deleted.has(id) && !this.backgroundTeardown.has(id) && this.backgroundToken(id) === token && !!this.store.load(id);
  }

  cancelBackground(id: string) {
    this.backgroundEpoch.set(id, this.backgroundToken(id) + 1);
    if (this.managerBusy.delete(id) && !this.deleted.has(id))
      this.emit({ type: 'manager.updated', runId: id, messages: this.store.readChat(id), thinking: false });
  }

  beginBackgroundTeardown(id: string) {
    this.backgroundTeardown.set(id, (this.backgroundTeardown.get(id) ?? 0) + 1);
  }

  endBackgroundTeardown(id: string) {
    const remaining = (this.backgroundTeardown.get(id) ?? 1) - 1;
    if (remaining > 0) this.backgroundTeardown.set(id, remaining);
    else this.backgroundTeardown.delete(id);
  }

  save(run: RunFile) {
    if (this.deleted.has(run.id)) return;
    this.store.save(run);
    this.emit({ type: 'run.updated', run: structuredClone(run) });
  }

  mustLoad(id: string): RunFile {
    const r = this.store.load(id);
    if (!r) throw new Error('Прогон не найден');
    return r;
  }

  log(run: RunFile, text: string, convert = true) {
    if (this.deleted.has(run.id)) return;
    const t = convert ? crlf(text) : text;
    const hold = this.logHold.getStore();
    if (hold) {
      hold.push(t);
      return;
    }
    this.store.appendLog(run.id, t);
    this.emit({ type: 'agent.output', runId: run.id, stage: run.next, text: t });
  }

  /** Предупреждение: прогон идёт дальше, но человеку стоит знать — в логе и в окне прогона. */
  warn(run: RunFile, text: string) {
    this.log(run, c.amber(`! ${text}`) + '\n');
    run.warnings = [...(run.warnings ?? []), { at: new Date().toISOString(), text }].slice(-10);
    this.save(run);
  }

  begin(run: RunFile, stage: StageId, model?: string, quiet = false): StageAttempt {
    const n = run.attempts.filter((a) => a.stage === stage).length + 1;
    const a: StageAttempt = { stage, attempt: n, startedAt: new Date().toISOString(), status: 'running', model: model || undefined };
    run.attempts.push(a);
    this.save(run);
    if (!isGate(stage) && !quiet) this.log(run, '\n' + c.violet(c.bold(`━━ ${STAGE_TITLES[stage]} · попытка ${n}`)) + '\n');
    this.emit({ type: 'stage.started', runId: run.id, stage, attempt: n });
    return a;
  }

  end(run: RunFile, a: StageAttempt, status: StageAttempt['status'], summary?: string, error?: string) {
    a.status = status;
    a.endedAt = new Date().toISOString();
    if (summary) a.summary = summary;
    if (error) a.error = error;
    this.save(run);
  }

  /** Общая обработка результата агента: токены, остановка, ошибка. */
  afterAgent(run: RunFile, a: StageAttempt, res: AgentResult) {
    a.tokens = addUsage(a.tokens ?? emptyUsage(), res.usage);
    run.totals = addUsage(run.totals, res.usage);
    this.save(run);
    if (res.stopped || this.stopping.has(run.id)) throw new StopSignal();
    if (!res.ok) throw new Error(res.error ?? 'Агент завершился с ошибкой');
  }

  checkStop(run: RunFile) {
    if (this.stopping.has(run.id)) throw new StopSignal();
  }

  markStopped(run: RunFile, message: string, reason: FinishReason = 'user_stop') {
    this.siteTaskWork.invalidate(run.id);
    for (const a of run.attempts)
      if (a.status === 'running' && !isGate(a.stage)) Object.assign(a, { status: 'stopped', endedAt: new Date().toISOString() });
    run.status = 'stopped';
    run.message = message;
    this.save(run);
    this.log(run, c.amber(`■ ${message}`) + '\n');
    this.emit({ type: 'run.finished', runId: run.id, status: 'stopped', message, reason });
  }

  fail(run: RunFile, error: string) {
    this.siteTaskWork.invalidate(run.id);
    const stage = run.next;
    for (const a of run.attempts)
      if (a.status === 'running') Object.assign(a, { status: 'failed', endedAt: new Date().toISOString(), error });
    run.status = 'stopped';
    run.message = error;
    this.save(run);
    this.log(run, c.coral(`✗ ${error}`) + '\n');
    this.emit({ type: 'stage.failed', runId: run.id, stage, error });
    this.emit({ type: 'run.finished', runId: run.id, status: 'stopped', message: error, reason: 'stage_failed' });
  }

  /**
   * Ревью вернуло те же замечания после попытки их исправить — следующая попытка, скорее всего, пройдёт тот же круг.
   * Останавливаемся на решении человека, даже если попытки ещё есть.
   */
  stopOnLoop(run: RunFile, items: ReviewItem[]) {
    run.stuck = { items };
    run.next = 'limit';
    run.message = `Исполнитель и ревьюер ходят по кругу: ${items.length === 1 ? 'замечание не исправлено' : `${items.length} замечания не исправлены`} и после попытки. Уточните замечание (увидят исполнитель и ревьюер), примите результат как есть или остановите прогон.`;
    this.log(
      run,
      c.amber('! ревьюер вернул те же замечания — новая попытка, скорее всего, пройдёт тот же круг. Останавливаюсь на решении человека') +
        '\n',
    );
    this.save(run);
  }

  nextImplementOrLimit(run: RunFile, limitMessage: string) {
    if (run.implAttemptsUsed < run.implAttemptsLimit) {
      run.next = 'implement';
      this.save(run);
      return;
    }
    run.next = 'limit';
    run.message = `${limitMessage} Дать ещё одну попытку или остановить прогон?`;
    this.save(run);
  }

  /**
   * Поиск инструментов с коротким кэшем: это четыре запуска --version, а нужен он перед каждым шагом.
   * fresh — не верить кэшу: инструмент могли только что поставить.
   */
  private detect(fresh = false) {
    const manual = this.opts.getSettings().toolPaths;
    const key = JSON.stringify(manual ?? {});
    if (!fresh && this.detected?.key === key && Date.now() - this.detected.at < TOOLS_TTL_MS) return this.detected.result;
    const result = detectTools(this.opts.env, manual);
    this.detected = { key, at: Date.now(), result };
    result.catch(() => (this.detected = null));
    return result;
  }

  async tools(need: (keyof Tools)[]): Promise<Tools> {
    const isMissing = (f: Awaited<ReturnType<typeof detectTools>>) => need.filter((n) => !f[n].path || f[n].error);
    let found = await this.detect();
    if (isMissing(found).length) found = await this.detect(true);
    const missing = isMissing(found);
    if (missing.length) {
      throw new Error(`Не найдены: ${missing.join(', ')}. Укажите пути в настройках.`);
    }
    return {
      git: found.git.path!,
      claude: found.claude.path!,
      codex: found.codex.path!,
      opencode: found.opencode.path!,
      agy: found.agy.path!,
      openspec: found.openspec.path!,
    };
  }

  /** Инструмент найден; claude и codex — ещё и включены в настройках. */
  async hasTool(name: keyof Tools): Promise<boolean> {
    if ((AGENT_KINDS as string[]).includes(name) && !enabledAgents(this.opts.getSettings()).includes(name as AgentKind)) return false;
    const t = (await this.detect())[name];
    return Boolean(t.path && !t.error);
  }

  /** Запуск агентов — через них, чтобы тесты конвейера могли подменить claude и codex. */
  claude(o: Parameters<typeof runClaude>[0]) {
    return this.siteTaskWork.observeAgent(o.group, (this.opts.runners?.claude ?? runClaude)(o));
  }

  codex(o: Parameters<typeof runCodex>[0]) {
    return this.siteTaskWork.observeAgent(o.group, (this.opts.runners?.codex ?? runCodex)(o));
  }

  opencode(o: Parameters<typeof runOpencode>[0]) {
    return this.siteTaskWork.observeAgent(o.group, (this.opts.runners?.opencode ?? runOpencode)(o));
  }

  agy(o: Parameters<typeof runAgy>[0]) {
    return this.siteTaskWork.observeAgent(o.group, (this.opts.runners?.agy ?? runAgy)(o));
  }

  shell(run: RunFile, command: string, timeoutMin: number) {
    return this.exec(run, command, [], timeoutMin, {}, true);
  }

  /**
   * Команда проверки в группе прогона: вывод — в лог, «Стоп» её прерывает. env дополняет окружение агентов.
   * cwd — по умолчанию общая папка прогона (проект из нескольких репозиториев) или его рабочая копия.
   */
  exec(run: RunFile, bin: string, args: string[], timeoutMin: number, env: NodeJS.ProcessEnv = {}, shell = false, cwd?: string) {
    this.checkStop(run);
    assertJobSourceRunAuthority(run, this.sourcePackageAuthority);
    return this.siteTaskWork.observeProcess(
      run.id,
      runProc(bin, args, {
        cwd: cwd ?? run.root?.dir ?? run.worktreePath,
        env: { ...this.opts.env, CI: '1', FORCE_COLOR: '1', ...env },
        shell,
        timeoutMs: Math.max(1, timeoutMin) * 60_000,
        group: run.id,
        onStdout: (t) => this.log(run, crlf(t), false),
        onStderr: (t) => this.log(run, crlf(t), false),
      }),
    );
  }
}
