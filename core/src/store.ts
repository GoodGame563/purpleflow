import fs from 'node:fs';
import path from 'node:path';
import { migrateRun } from './migrate.js';
import { trace } from './trace.js';
import type { ManagerMessage, ProjectConfig, RunFile, RunSummary } from './types.js';
import { runProcessGroups } from './run-processes.js';
import { JobSourceRunError, parseSourcePackageRunIdentity } from './services/job-source-run.js';

interface IndexEntry {
  id: string;
  runJsonPath: string;
  createdAt: string;
  /** Source tasks may never fall back to an agent-editable worktree copy. */
  sourcePackage?: true;
}

export function writeAtomic(file: string, data: string, options: { flush?: boolean } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  if (options.flush) {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } else {
    fs.writeFileSync(tmp, data);
  }
  fs.renameSync(tmp, file);
}

/**
 * Источник правды — openspec/changes/<id>/run.json внутри worktree.
 * В каталоге данных приложения храним только индекс путей (для истории) и логи агентов.
 */
export class RunStore {
  private indexFile: string;
  private logsDir: string;

  constructor(private dataDir: string) {
    this.indexFile = path.join(dataDir, 'runs.json');
    this.logsDir = path.join(dataDir, 'logs');
    fs.mkdirSync(this.logsDir, { recursive: true });
  }

  worktreesDir(): string {
    return path.join(this.dataDir, 'worktrees');
  }

  private readIndex(): IndexEntry[] {
    if (!fs.existsSync(this.indexFile)) return [];
    try {
      return JSON.parse(fs.readFileSync(this.indexFile, 'utf8')) as IndexEntry[];
    } catch (e) {
      // Следующая запись перезапишет индекс — битый откладываем рядом, чтобы прогоны можно было вернуть руками.
      const aside = `${this.indexFile}.broken-${Date.now()}`;
      try {
        fs.copyFileSync(this.indexFile, aside);
      } catch {
        /* копия не удалась — хотя бы запись в журнале */
      }
      trace('store: runs.json', `${(e as Error).message}; копия — ${aside}`);
      return [];
    }
  }

  private writeIndex(list: IndexEntry[]) {
    writeAtomic(this.indexFile, JSON.stringify(list, null, 2));
  }

  static runJsonPath(run: RunFile): string {
    return run.archivedPath ?? path.join(run.worktreePath, 'openspec', 'changes', run.changeId, 'run.json');
  }

  /** Копия run.json в данных приложения: в режиме «ветка» основной файл пропадает, когда пользователь переключает ветку. */
  private backupPath(id: string): string {
    return path.join(this.dataDir, 'runs', `${id}.json`);
  }

  /**
   * В режиме «ветка» run.json в проекте живёт только до коммита прогона (и вовсе не пишется в быстрой правке):
   * иначе рабочая копия пользователя остаётся грязной. Дальше — только копия в данных приложения.
   */
  static inProject(run: RunFile): boolean {
    if (run.worktreeRemoved || run.workspacePending) return false;
    return !(run.workspace === 'branch' && (run.mode === 'quick' || run.commit));
  }

  save(run: RunFile): void {
    const index = this.readIndex(),
      entry = index.find((item) => item.id === run.id);
    const previous = this.readProfileRun(run.id);
    const protectedSource = entry?.sourcePackage || (previous.state === 'found' && previous.run.sourcePackage);
    if (run.sourcePackage || protectedSource) {
      try {
        const identity = parseSourcePackageRunIdentity(run.sourcePackage);
        if (run.mode !== 'task' || run.workspace !== 'worktree' || !path.isAbsolute(run.projectPath) || !path.isAbsolute(run.worktreePath))
          throw new Error('invalid');
        if (previous.state === 'corrupt' || (protectedSource && previous.state !== 'found') || (entry && previous.state === 'missing'))
          throw new Error('unknown');
        if (previous.state === 'found') {
          const old = previous.run;
          const normalized = (value: string) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
          if (
            !old.sourcePackage ||
            JSON.stringify(parseSourcePackageRunIdentity(old.sourcePackage)) !== JSON.stringify(identity) ||
            old.mode !== run.mode ||
            old.workspace !== run.workspace ||
            normalized(old.projectPath) !== normalized(run.projectPath) ||
            normalized(old.worktreePath) !== normalized(run.worktreePath)
          )
            throw new Error('changed');
        }
      } catch {
        throw new JobSourceRunError('SOURCE_TASK_UNKNOWN');
      }
    }
    const file = RunStore.inProject(run) ? RunStore.runJsonPath(run) : this.backupPath(run.id);
    if (file !== this.backupPath(run.id)) {
      // A legacy worker path is never a route into the host's authoritative run namespace.
      const destination = this.physicalDestination(file),
        reserved = path.dirname(this.physicalDestination(path.join(this.dataDir, 'runs', 'reserved')));
      const relative = path.relative(reserved, destination);
      if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)))
        throw new JobSourceRunError('SOURCE_TASK_UNKNOWN');
    }
    run.updatedAt = new Date().toISOString();
    const json = JSON.stringify(run, null, 2) + '\n';
    fs.mkdirSync(path.join(this.dataDir, 'runs'), { recursive: true });
    if (run.sourcePackage) this.physicalDirectory(path.join(this.dataDir, 'runs'));
    writeAtomic(this.backupPath(run.id), json, { flush: Boolean(run.sourcePackage) });
    if (file !== this.backupPath(run.id)) writeAtomic(file, json);
    if (entry) {
      entry.runJsonPath = file;
      if (run.sourcePackage) entry.sourcePackage = true;
    } else
      index.unshift({
        id: run.id,
        runJsonPath: file,
        createdAt: run.createdAt,
        ...(run.sourcePackage ? { sourcePackage: true as const } : {}),
      });
    this.writeIndex(index);
  }

  load(id: string): RunFile | null {
    const entry = this.readIndex().find((e) => e.id === id);
    if (!entry) {
      const read = this.readProfileRun(id);
      return read.state === 'found' && read.run.sourcePackage ? read.run : null;
    }
    return this.readOf(entry);
  }
  /** Existing index evidence prevents assigning an already known ID again when its profile copy is lost. */
  hasKnownRun(id: string): boolean {
    return this.readIndex().some((entry) => entry.id === id);
  }

  /**
   * Сперва копия в данных приложения: save пишет её всегда, а файл в рабочей копии может править агент,
   * и из него нельзя брать команды и пути. Он — для старых прогонов, у которых копии ещё нет.
   */
  private readOf(e: { id: string; runJsonPath: string; sourcePackage?: true }): RunFile | null {
    if (e.sourcePackage) {
      const read = this.readProfileRun(e.id);
      return read.state === 'found' && read.run.sourcePackage ? read.run : null;
    }
    const run = this.readFile(this.backupPath(e.id)) ?? this.readFile(e.runJsonPath);
    return run?.id === e.id ? run : null;
  }

  private physicalDirectory(dir: string): fs.Stats {
    const stat = fs.lstatSync(dir);
    const normalize = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
    if (!stat.isDirectory() || stat.isSymbolicLink() || normalize(fs.realpathSync.native(dir)) !== normalize(path.resolve(dir)))
      throw new Error('SOURCE_TASK_UNKNOWN');
    return stat;
  }
  private physicalDestination(file: string): string {
    let parent = path.dirname(path.resolve(file));
    const tail: string[] = [];
    while (!fs.existsSync(parent)) {
      const next = path.dirname(parent);
      if (next === parent) throw new JobSourceRunError('SOURCE_TASK_UNKNOWN');
      tail.unshift(path.basename(parent));
      parent = next;
    }
    return path.join(fs.realpathSync.native(parent), ...tail, path.basename(file));
  }

  /** Host-only exact discovery, independent of index and worktree contents. No repair, migration write or fallback. */
  readProfileRun(id: string): { state: 'missing' } | { state: 'corrupt' } | { state: 'found'; run: RunFile } {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id)) return { state: 'corrupt' };
    const dir = path.join(this.dataDir, 'runs'),
      file = this.backupPath(id);
    let fd: number | undefined;
    try {
      this.physicalDirectory(this.dataDir);
      let folder: fs.Stats;
      try {
        folder = this.physicalDirectory(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
        throw error;
      }
      let listed: fs.Stats;
      try {
        listed = fs.lstatSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const current = this.physicalDirectory(dir);
        return current.dev === folder.dev && current.ino === folder.ino ? { state: 'missing' } : { state: 'corrupt' };
      }
      const physical = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
      if (
        !folder.isDirectory() ||
        folder.isSymbolicLink() ||
        physical(fs.realpathSync.native(dir)) !== physical(path.resolve(dir)) ||
        !listed.isFile() ||
        listed.isSymbolicLink() ||
        listed.nlink !== 1
      )
        return { state: 'corrupt' };
      fd = fs.openSync(file, 'r');
      const before = fs.fstatSync(fd);
      if (before.dev !== listed.dev || before.ino !== listed.ino || before.size > 32 * 1024 * 1024) return { state: 'corrupt' };
      const bytes = fs.readFileSync(fd);
      const after = fs.fstatSync(fd),
        current = fs.lstatSync(file),
        folderAfter = fs.lstatSync(dir);
      if (
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs ||
        after.dev !== current.dev ||
        after.ino !== current.ino ||
        folder.dev !== folderAfter.dev ||
        folder.ino !== folderAfter.ino ||
        folderAfter.isSymbolicLink() ||
        physical(fs.realpathSync.native(dir)) !== physical(path.resolve(dir)) ||
        current.isSymbolicLink() ||
        current.nlink !== 1 ||
        bytes.length > 32 * 1024 * 1024
      )
        return { state: 'corrupt' };
      const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (
        !raw ||
        typeof raw !== 'object' ||
        raw.id !== id ||
        raw.version !== 2 ||
        typeof raw.projectPath !== 'string' ||
        !path.isAbsolute(raw.projectPath) ||
        !Array.isArray(raw.attempts) ||
        !['quick', 'bug', 'task', 'epic', 'refactor', 'review'].includes(raw.mode) ||
        !['worktree', 'branch'].includes(raw.workspace)
      )
        return { state: 'corrupt' };
      if (raw.sourcePackage !== undefined) {
        parseSourcePackageRunIdentity(raw.sourcePackage);
        if (raw.mode !== 'task' || raw.workspace !== 'worktree') return { state: 'corrupt' };
      }
      return { state: 'found', run: raw as RunFile };
    } catch {
      return { state: 'corrupt' };
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /** Все сохранённые прогоны, даже если индекс битый или потерян. */
  allBackups(): RunFile[] {
    const dir = path.join(this.dataDir, 'runs');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
    return files.map((f) => this.readFile(path.join(dir, f))).filter((r): r is RunFile => Boolean(r));
  }

  private readFile(file: string): RunFile | null {
    if (!fs.existsSync(file)) return null;
    try {
      return migrateRun(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (e) {
      trace(`store: ${file}`, e);
      return null;
    }
  }

  list(): RunSummary[] {
    return this.readIndex().map((e) => {
      const r = this.readOf(e);
      if (!r) {
        return {
          id: e.id,
          title: 'run.json не найден',
          changeId: '',
          projectPath: '',
          branch: '',
          status: 'stopped',
          next: 'plan',
          createdAt: e.createdAt,
          updatedAt: e.createdAt,
          runJsonPath: e.runJsonPath,
          implAttemptsUsed: 0,
          totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          missing: true,
        } satisfies RunSummary;
      }
      return {
        id: r.id,
        title: r.title,
        changeId: r.changeId,
        projectPath: r.projectPath,
        branch: r.branch,
        status: r.status,
        next: r.next,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        runJsonPath: e.runJsonPath,
        implAttemptsUsed: r.implAttemptsUsed,
        totals: r.totals,
        mode: r.mode,
      };
    });
  }

  remove(id: string): void {
    this.writeIndex(this.readIndex().filter((e) => e.id !== id));
  }

  /** Всё, что прогон хранит в данных приложения: индекс, копия run.json, лог, PID-файлы. */
  forget(id: string): void {
    this.remove(id);
    for (const f of [this.backupPath(id), this.logFile(id), this.chatFile(id), ...runProcessGroups(id).map((group) => this.pidFile(group))])
      fs.rmSync(f, { force: true });
  }

  private pidFile(group: string): string {
    // «:» в имени файла на NTFS означал бы альтернативный поток, а не файл.
    return path.join(this.dataDir, 'pids', `${group.replaceAll(':', '%3A')}.json`);
  }

  readPids(group: string): number[] {
    try {
      return JSON.parse(fs.readFileSync(this.pidFile(group), 'utf8')) as number[];
    } catch {
      return [];
    }
  }

  /** Когда файл PID записан в последний раз (мс); undefined — файла нет. */
  pidsTime(group: string): number | undefined {
    return fs.statSync(this.pidFile(group), { throwIfNoEntry: false })?.mtimeMs;
  }

  writePids(group: string, pids: number[]): void {
    if (pids.length) writeAtomic(this.pidFile(group), JSON.stringify(pids));
    else fs.rmSync(this.pidFile(group), { force: true });
  }

  private projectsFile(): string {
    return path.join(this.dataDir, 'projects.json');
  }

  /** Настройки проектов по абсолютному пути корня репозитория. */
  readProjects(): Record<string, ProjectConfig> {
    try {
      return JSON.parse(fs.readFileSync(this.projectsFile(), 'utf8')) as Record<string, ProjectConfig>;
    } catch {
      return {};
    }
  }

  writeProject(repo: string, cfg: ProjectConfig): void {
    const all = this.readProjects();
    all[repo] = cfg;
    writeAtomic(this.projectsFile(), JSON.stringify(all, null, 2));
  }

  removeProject(repo: string): void {
    const all = this.readProjects();
    delete all[repo];
    writeAtomic(this.projectsFile(), JSON.stringify(all, null, 2));
  }

  /** Чат менеджера прогона — отдельно от run.json: тот целиком уходит в окно при каждом изменении. */
  chatFile(id: string): string {
    return path.join(this.dataDir, 'manager', `${id}.json`);
  }

  readChat(id: string): ManagerMessage[] {
    try {
      return JSON.parse(fs.readFileSync(this.chatFile(id), 'utf8')) as ManagerMessage[];
    } catch {
      return [];
    }
  }

  writeChat(id: string, messages: ManagerMessage[]): void {
    writeAtomic(this.chatFile(id), JSON.stringify(messages, null, 2));
  }

  logFile(id: string): string {
    return path.join(this.logsDir, `${id}.log`);
  }

  appendLog(id: string, text: string): void {
    fs.appendFileSync(this.logFile(id), text);
  }

  readLog(id: string, maxBytes = 2 * 1024 * 1024): string {
    try {
      const file = this.logFile(id);
      const size = fs.statSync(file).size;
      if (size <= maxBytes) return fs.readFileSync(file, 'utf8');
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, maxBytes, size - maxBytes);
      fs.closeSync(fd);
      return buf.toString('utf8');
    } catch {
      return '';
    }
  }
}
