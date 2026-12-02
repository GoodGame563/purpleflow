import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NewProject, ProjectMember, ProjectMembers, ProjectAccess, ProjectAccessLevel } from '../model/project.js';
import { writeAtomic } from '../store.js';

type StoredProject = ProjectMembers & { access: Record<string, Record<string, ProjectAccessLevel>> };
type RegistryFile = { version: 1; projects: StoredProject[] };
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function canonical(p: string): string {
  return fs.realpathSync.native(path.resolve(p));
}
function samePath(a: string, b: string): boolean {
  const x = path.resolve(a),
    y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}
function within(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}
function runGit(bin: string, cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync(bin, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}
function safeGit(bin: string, cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return runGit(bin, cwd, ['-c', `core.hooksPath=${path.join(cwd, '.harness', 'hooks-disabled')}`, ...args], env);
}
function load(file: string): RegistryFile {
  if (!fs.existsSync(file)) return { version: 1, projects: [] };
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('Реестр проектов повреждён; операции остановлены без изменения данных');
  }
  const x = data as Partial<RegistryFile>;
  if (x.version !== 1 || !Array.isArray(x.projects)) throw new Error('Неподдерживаемый формат реестра проектов');
  const projectIds = new Set<string>(),
    commonDirs = new Set<string>();
  for (const p of x.projects) {
    if (
      !p ||
      !/^[0-9a-f-]{36}$/i.test(p.projectId) ||
      projectIds.has(p.projectId) ||
      !Number.isSafeInteger(p.version) ||
      p.version < 1 ||
      !Array.isArray(p.members) ||
      !p.members.length
    )
      throw new Error('Реестр проектов повреждён; операции остановлены без изменения данных');
    projectIds.add(p.projectId);
    const repoIds = new Set<string>();
    for (const m of p.members) {
      if (
        !m ||
        !/^[0-9a-f-]{36}$/i.test(m.repoId) ||
        repoIds.has(m.repoId) ||
        !path.isAbsolute(m.root) ||
        !path.isAbsolute(m.commonDir) ||
        !/^[0-9a-f]{64}$/i.test(m.identity)
      )
        throw new Error('Идентичность участника в реестре повреждена; операции остановлены');
      repoIds.add(m.repoId);
      const key = process.platform === 'win32' ? m.commonDir.toLowerCase() : m.commonDir;
      if (commonDirs.has(key)) throw new Error('Общий Git-каталог зарегистрирован более одного раза; операции остановлены');
      commonDirs.add(key);
    }
    for (const [stage, rights] of Object.entries(p.access ?? {})) {
      if (!/^[a-z][a-z0-9_-]{0,40}$/i.test(stage) || !rights || typeof rights !== 'object')
        throw new Error('Политика прав повреждена; операции остановлены');
      for (const [id, level] of Object.entries(rights))
        if (!repoIds.has(id) || !['read', 'write'].includes(level))
          throw new Error('Политика ссылается на неизвестного участника; операции остановлены');
    }
  }
  return x as RegistryFile;
}

/** Registry is owned by the user profile. Git files are never used as a source of permissions. */
export class ProjectMembersService {
  private readonly file: string;
  private readonly lockDir: string;
  constructor(
    private readonly dataDir: string,
    private readonly gitBin: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {
    this.file = path.join(dataDir, 'project-members.json');
    this.lockDir = `${this.file}.lock`;
  }

  private async locked<T>(fn: () => T | Promise<T>): Promise<T> {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const until = Date.now() + 10_000;
    while (true) {
      try {
        fs.mkdirSync(this.lockDir);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        if (Date.now() > until) throw new Error('Не удалось получить блокировку реестра проектов', { cause: e });
        await new Promise((resolve) => setTimeout(resolve, 35));
      }
    }
    try {
      return await fn();
    } finally {
      try {
        fs.rmdirSync(this.lockDir);
      } catch {
        /* leave a stale lock visible rather than deleting an unknown replacement */
      }
    }
  }

  private save(registry: RegistryFile) {
    writeAtomic(this.file, `${JSON.stringify(registry, null, 2)}\n`);
  }

  private identify(rootInput: string): { root: string; commonDir: string; identity: string } {
    if (!path.isAbsolute(rootInput)) throw new Error('Укажите абсолютный путь к репозиторию');
    const root = canonical(rootInput);
    if (!samePath(path.resolve(rootInput), root)) throw new Error('Путь к репозиторию проходит через ссылку; укажите физический корень');
    const st = fs.statSync(root);
    if (!st.isDirectory()) throw new Error('Корень репозитория должен быть папкой');
    const top = runGit(this.gitBin, root, ['rev-parse', '--show-toplevel'], this.env);
    if (!samePath(canonical(top), root)) throw new Error('Подключите корень репозитория, а не вложенную папку');
    const rawCommon = runGit(this.gitBin, root, ['rev-parse', '--git-common-dir'], this.env);
    const commonDir = canonical(path.resolve(root, rawCommon));
    const commonStat = fs.statSync(commonDir);
    const identity = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          root,
          commonDir,
          rootDev: String(st.dev),
          rootIno: String(st.ino),
          commonDev: String(commonStat.dev),
          commonIno: String(commonStat.ino),
        }),
      )
      .digest('hex');
    return { root, commonDir, identity };
  }

  private async createMember(root: string): Promise<ProjectMember> {
    const x = this.identify(root);
    const head = runGit(this.gitBin, x.root, ['rev-parse', '--verify', 'HEAD^{commit}'], this.env).toLowerCase();
    if (!OID.test(head)) throw new Error('Git вернул неполную или неподдерживаемую ревизию HEAD');
    return { repoId: crypto.randomUUID(), root: x.root, commonDir: x.commonDir, identity: x.identity };
  }

  async createProject(input: NewProject): Promise<ProjectMembers> {
    const parent = canonical(input.parent);
    if (!fs.statSync(parent).isDirectory()) throw new Error('Родительская папка не существует');
    if (!samePath(parent, path.resolve(input.parent))) throw new Error('Родительская папка проходит через ссылку; укажите физический путь');
    const name = input.name.trim();
    if (!name || name === '.' || name === '..' || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name) || WINDOWS_RESERVED.test(name))
      throw new Error('Имя проекта не подходит для имени папки Windows');
    if (!['code', 'jobs', 'investments'].includes(input.direction)) throw new Error('Неизвестное направление проекта');
    try {
      runGit(this.gitBin, parent, ['var', 'GIT_AUTHOR_IDENT'], this.env);
    } catch {
      throw new Error('Git не настроен: задайте user.name и user.email перед созданием проекта');
    }
    // A Git ancestor would make the child a nested repository.
    try {
      runGit(this.gitBin, parent, ['rev-parse', '--show-toplevel'], this.env);
      throw new Error('Родитель уже находится внутри Git-репозитория');
    } catch (e) {
      if ((e as Error).message === 'Родитель уже находится внутри Git-репозитория') throw e;
    }
    const root = path.join(parent, name);
    try {
      fs.mkdirSync(root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Папка уже существует: ${root}`, { cause: e });
      throw e;
    }
    let phase = 'создание файлов проекта';
    try {
      fs.mkdirSync(path.join(root, '.harness'));
      fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\ndist/\n.env\n.env.*\n!.env.example\n', { flag: 'wx' });
      fs.writeFileSync(
        path.join(root, '.harness', 'project.json'),
        `${JSON.stringify({ version: 1, direction: input.direction }, null, 2)}\n`,
        { flag: 'wx' },
      );
      phase = 'git init';
      safeGit(this.gitBin, root, ['init', '-q', '-b', 'main'], this.env);
      phase = 'initial commit';
      safeGit(this.gitBin, root, ['add', '--', '.gitignore', '.harness/project.json'], this.env);
      const staged = safeGit(this.gitBin, root, ['diff', '--cached', '--name-only', '-z'], this.env).split('\0').filter(Boolean).sort();
      if (JSON.stringify(staged) !== JSON.stringify(['.gitignore', '.harness/project.json']))
        throw new Error('В индекс попали неожиданные файлы; коммит отменён');
      safeGit(this.gitBin, root, ['commit', '-q', '--no-verify', '-m', 'Initialize Harness project'], this.env);
      const member = await this.createMember(root);
      const record: StoredProject = { projectId: crypto.randomUUID(), version: 1, members: [member], access: {} };
      await this.locked(() => {
        const r = load(this.file);
        r.projects.push(record);
        this.save(r);
      });
      return { projectId: record.projectId, version: record.version, members: structuredClone(record.members) };
    } catch (e) {
      throw new Error(`Проект создан в ${root}, этап «${phase}» не завершён: ${(e as Error).message}`, { cause: e });
    }
  }

  async attachProject(root: string): Promise<ProjectMembers> {
    const physical = this.identify(root); // Validate physical identity before reading HEAD.
    return this.locked(() => {
      const r = load(this.file);
      const existing = r.projects.find((p) =>
        p.members.some(
          (m) =>
            samePath(m.root, physical.root) ||
            m.commonDir === physical.commonDir ||
            within(m.root, physical.root) ||
            within(physical.root, m.root),
        ),
      );
      if (existing) throw new Error('Этот Git-репозиторий уже зарегистрирован; worktree того же Git не является отдельным участником');
      const head = runGit(this.gitBin, physical.root, ['rev-parse', '--verify', 'HEAD^{commit}'], this.env).toLowerCase();
      if (!OID.test(head)) throw new Error('Git вернул неполную или неподдерживаемую ревизию HEAD');
      const member: ProjectMember = { repoId: crypto.randomUUID(), ...physical };
      const project: StoredProject = { projectId: crypto.randomUUID(), version: 1, members: [member], access: {} };
      r.projects.push(project);
      this.save(r);
      return { projectId: project.projectId, version: project.version, members: structuredClone(project.members) };
    });
  }

  getMembers(projectId: string): ProjectMembers {
    const p = load(this.file).projects.find((x) => x.projectId === projectId);
    if (!p) throw new Error('Проект не найден');
    return { projectId: p.projectId, version: p.version, members: structuredClone(p.members) };
  }

  verifyMember(member: ProjectMember): void {
    const now = this.identify(member.root);
    if (now.root !== member.root || now.commonDir !== member.commonDir || now.identity !== member.identity)
      throw new Error(`Участник ${member.repoId} перемещён или заменён; требуется явная перепривязка`);
  }

  listProjectMembers(): ProjectMembers[] {
    return load(this.file).projects.map((p) => ({ projectId: p.projectId, version: p.version, members: structuredClone(p.members) }));
  }

  getProjectAccess(projectId: string): ProjectAccess {
    const p = load(this.file).projects.find((x) => x.projectId === projectId);
    if (!p) throw new Error('Проект не найден');
    const ids = new Set(p.members.map((m) => m.repoId));
    const stages = Object.fromEntries(
      Object.entries(p.access ?? {}).map(([stage, rights]) => [
        stage,
        Object.fromEntries(Object.entries(rights).filter(([id]) => ids.has(id))),
      ]),
    );
    return { projectId, memberVersion: p.version, stages };
  }

  async saveProjectAccess(projectId: string, memberVersion: number, stages: ProjectAccess['stages']): Promise<ProjectAccess> {
    return this.locked(() => {
      const r = load(this.file),
        p = r.projects.find((x) => x.projectId === projectId);
      if (!p) throw new Error('Проект не найден');
      if (p.version !== memberVersion) throw new Error('Список участников изменился; обновите права');
      if (!stages || typeof stages !== 'object' || Array.isArray(stages)) throw new Error('Некорректная политика доступа');
      const known = new Set(p.members.map((m) => m.repoId));
      const clean: ProjectAccess['stages'] = {};
      for (const [stage, rights] of Object.entries(stages)) {
        if (!/^[a-z][a-z0-9_-]{0,40}$/i.test(stage) || !rights || typeof rights !== 'object' || Array.isArray(rights))
          throw new Error('Некорректный этап политики доступа');
        clean[stage] = {};
        for (const [id, level] of Object.entries(rights)) {
          if (!known.has(id)) throw new Error(`Политика содержит незарегистрированного участника ${id}`);
          if (!['none', 'read', 'write'].includes(level)) throw new Error(`Некорректное право для ${id}`);
          if (level !== 'none') clean[stage][id] = level;
        }
      }
      p.access = clean;
      this.save(r);
      return { projectId, memberVersion: p.version, stages: structuredClone(clean) };
    });
  }

  async changeMembers(projectId: string, version: number, roots: string[]): Promise<ProjectMembers> {
    return this.locked(() => {
      const r = load(this.file),
        old = r.projects.find((x) => x.projectId === projectId);
      if (!old) throw new Error('Проект не найден');
      if (old.version !== version) throw new Error('Версия реестра устарела; обновите список участников');
      if (!roots.length) throw new Error('Проект должен содержать хотя бы одного участника');
      const next: ProjectMember[] = [];
      const physicalRoots = roots.map((root) => this.identify(root));
      for (const x of physicalRoots) {
        if (next.some((m) => m.commonDir === x.commonDir))
          throw new Error('Один Git-репозиторий нельзя добавить повторно через другую worktree');
        if (r.projects.some((p) => p.projectId !== projectId && p.members.some((m) => m.commonDir === x.commonDir)))
          throw new Error('Репозиторий уже принадлежит другому проекту');
        const prev = old.members.find((m) => m.identity === x.identity && m.commonDir === x.commonDir);
        next.push(prev ?? { repoId: crypto.randomUUID(), root: x.root, commonDir: x.commonDir, identity: x.identity });
      }
      for (let i = 0; i < next.length; i++)
        for (let j = i + 1; j < next.length; j++)
          if (within(next[i].root, next[j].root) || within(next[j].root, next[i].root))
            throw new Error('Вложенные репозитории нельзя зарегистрировать как независимых участников');
      // Only after every requested path and repository identity has passed validation do we read repository HEADs.
      for (const member of next) {
        const head = runGit(this.gitBin, member.root, ['rev-parse', '--verify', 'HEAD^{commit}'], this.env).toLowerCase();
        if (!OID.test(head)) throw new Error(`У участника ${member.root} нет полной ревизии HEAD`);
      }
      const keep = new Set(next.map((m) => m.repoId));
      const access = Object.fromEntries(
        Object.entries(old.access ?? {}).map(([stage, rights]) => [
          stage,
          Object.fromEntries(Object.entries(rights).filter(([id]) => keep.has(id))),
        ]),
      );
      const updated: StoredProject = { projectId, version: version + 1, members: next, access };
      r.projects[r.projects.indexOf(old)] = updated;
      this.save(r);
      return { projectId: updated.projectId, version: updated.version, members: structuredClone(updated.members) };
    });
  }
}
