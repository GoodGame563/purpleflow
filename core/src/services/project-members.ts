import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { NewProject, ProjectMember, ProjectMembers, ProjectAccess, ProjectAccessLevel } from '../model/project.js';
import { writeAtomic } from '../store.js';

type StoredProject = ProjectMembers & { accessVersion?: number; access: Record<string, Record<string, ProjectAccessLevel>> };
type RegistryFile = { version: 1; projects: StoredProject[] };
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** A successfully identified local directory loss/replacement; registry and storage errors are not this denial. */
export class ProjectMemberUnavailableError extends Error {
  constructor() {
    super('PROJECT_MEMBER_UNAVAILABLE');
  }
}

function canonical(p: string): string {
  return fs.realpathSync.native(path.resolve(p));
}
function physicalRoot(rootInput: string): string {
  if (!path.isAbsolute(rootInput)) throw new Error('Укажите абсолютный путь к репозиторию');
  const root = canonical(rootInput);
  if (!samePath(path.resolve(rootInput), root)) throw new Error('Путь к репозиторию проходит через ссылку; укажите физический корень');
  if (!fs.statSync(root).isDirectory()) throw new Error('Корень репозитория должен быть папкой');
  return root;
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
function memberPhysicalIdentity(root: string, commonDir: string): string {
  const rootStat = fs.statSync(root),
    commonStat = fs.statSync(commonDir);
  if (!rootStat.isDirectory() || !commonStat.isDirectory()) throw new Error('Project member directories are unavailable');
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        root,
        commonDir,
        rootDev: String(rootStat.dev),
        rootIno: String(rootStat.ino),
        commonDev: String(commonStat.dev),
        commonIno: String(commonStat.ino),
      }),
    )
    .digest('hex');
}
function runGit(bin: string, cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync(bin, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}
function safeGit(bin: string, cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return runGit(bin, cwd, ['-c', `core.hooksPath=${path.join(cwd, '.harness', 'hooks-disabled')}`, ...args], env);
}
function isolatedGitEnv(source: NodeJS.ProcessEnv, config: string): NodeJS.ProcessEnv {
  const env = { ...source };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  env.GIT_CONFIG_GLOBAL = config;
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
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

  /** Serializes trusted execution authorization with ACL and membership writes. */
  async withProjectAuthority<T>(
    projectId: string,
    fn: (state: { project: ProjectMembers; accessVersion: number; stages: ProjectAccess['stages'] }) => Promise<T> | T,
  ): Promise<T> {
    return this.locked(async () => {
      const p = load(this.file).projects.find((x) => x.projectId === projectId);
      if (!p) throw new Error('Проект не найден');
      return fn({
        project: { projectId: p.projectId, version: p.version, members: structuredClone(p.members) },
        accessVersion: p.accessVersion ?? 1,
        stages: structuredClone(p.access ?? {}),
      });
    });
  }

  private identify(rootInput: string): { root: string; commonDir: string; identity: string } {
    if (!path.isAbsolute(rootInput)) throw new Error('Укажите абсолютный путь к репозиторию');
    const root = physicalRoot(rootInput);
    const top = runGit(this.gitBin, root, ['rev-parse', '--show-toplevel'], this.env);
    if (!samePath(canonical(top), root)) throw new Error('Подключите корень репозитория, а не вложенную папку');
    const rawCommon = runGit(this.gitBin, root, ['rev-parse', '--git-common-dir'], this.env);
    const commonDir = canonical(path.resolve(root, rawCommon));
    return { root, commonDir, identity: memberPhysicalIdentity(root, commonDir) };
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
    const actualIdent = runGit(this.gitBin, parent, ['var', 'GIT_AUTHOR_IDENT'], this.env);
    const ident = actualIdent.match(/^(.*) <([^<>\r\n]+)> \d+ [+-]\d{4}$/);
    if (!ident) throw new Error('Git вернул некорректную идентичность автора');
    try {
      fs.mkdirSync(root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Папка уже существует: ${root}`, { cause: e });
      throw e;
    }
    const rootStat = fs.statSync(root);
    const identity = { path: fs.realpathSync.native(root), dev: String(rootStat.dev), ino: String(rootStat.ino) };
    let phase = 'создание файлов проекта';
    const ownedTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-init-'));
    const ownerMarker = path.join(ownedTemp, 'owner.marker');
    const ownerToken = crypto.randomUUID(),
      tempPhysical = fs.realpathSync.native(ownedTemp);
    const verifyRoot = () => {
      const st = fs.statSync(root);
      if (
        !st.isDirectory() ||
        fs.realpathSync.native(root) !== identity.path ||
        String(st.dev) !== identity.dev ||
        String(st.ino) !== identity.ino
      )
        throw new Error('Физическая папка проекта изменилась во время создания');
    };
    try {
      fs.writeFileSync(ownerMarker, ownerToken, { flag: 'wx' });
      const template = path.join(ownedTemp, 'template'),
        hooks = path.join(ownedTemp, 'hooks'),
        config = path.join(ownedTemp, 'empty.gitconfig');
      fs.mkdirSync(template);
      fs.mkdirSync(hooks);
      fs.writeFileSync(config, '', { flag: 'wx' });
      const initEnv = isolatedGitEnv(this.env, config);
      initEnv.GIT_AUTHOR_NAME = ident[1];
      initEnv.GIT_AUTHOR_EMAIL = ident[2];
      initEnv.GIT_COMMITTER_NAME = ident[1];
      initEnv.GIT_COMMITTER_EMAIL = ident[2];
      verifyRoot();
      fs.mkdirSync(path.join(root, '.harness'));
      verifyRoot();
      fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\ndist/\n.env\n.env.*\n!.env.example\n', { flag: 'wx' });
      verifyRoot();
      fs.writeFileSync(
        path.join(root, '.harness', 'project.json'),
        `${JSON.stringify({ version: 1, direction: input.direction }, null, 2)}\n`,
        { flag: 'wx' },
      );
      phase = 'git init';
      safeGit(this.gitBin, root, ['init', '-q', '-b', 'main', `--template=${template}`], initEnv);
      verifyRoot();
      phase = 'initial commit';
      safeGit(this.gitBin, root, ['-c', `core.hooksPath=${hooks}`, 'add', '--', '.gitignore', '.harness/project.json'], initEnv);
      const staged = safeGit(this.gitBin, root, ['-c', `core.hooksPath=${hooks}`, 'diff', '--cached', '--name-only', '-z'], initEnv)
        .split('\0')
        .filter(Boolean)
        .sort();
      if (JSON.stringify(staged) !== JSON.stringify(['.gitignore', '.harness/project.json']))
        throw new Error('В индекс попали неожиданные файлы; коммит отменён');
      safeGit(
        this.gitBin,
        root,
        ['-c', `core.hooksPath=${hooks}`, 'commit', '-q', '--no-verify', '-m', 'Initialize Harness project'],
        initEnv,
      );
      verifyRoot();
      const member = await this.createMember(root);
      const record: StoredProject = { projectId: crypto.randomUUID(), version: 1, accessVersion: 1, members: [member], access: {} };
      await this.locked(() => {
        const r = load(this.file);
        r.projects.push(record);
        this.save(r);
      });
      return { projectId: record.projectId, version: record.version, members: structuredClone(record.members) };
    } catch (e) {
      throw new Error(`Проект создан в ${root}, этап «${phase}» не завершён: ${(e as Error).message}`, { cause: e });
    } finally {
      try {
        if (
          fs.existsSync(ownerMarker) &&
          fs.readFileSync(ownerMarker, 'utf8') === ownerToken &&
          fs.realpathSync.native(ownedTemp) === tempPhysical &&
          path.dirname(tempPhysical) === fs.realpathSync.native(os.tmpdir())
        )
          fs.rmSync(tempPhysical, { recursive: true, force: true });
      } catch {
        /* leave an unverifiable temporary directory untouched */
      }
    }
  }

  async attachProject(root: string): Promise<ProjectMembers> {
    const safeRoot = physicalRoot(root);
    return this.locked(() => {
      const r = load(this.file);
      if (r.projects.some((p) => p.members.some((m) => samePath(m.root, safeRoot) || within(m.root, safeRoot) || within(safeRoot, m.root))))
        throw new Error('Этот Git-корень уже зарегистрирован или вложен в существующего участника');
      const physical = this.identify(safeRoot);
      if (r.projects.some((p) => p.members.some((m) => m.commonDir === physical.commonDir)))
        throw new Error('Worktree того же Git не является отдельным участником');
      const head = runGit(this.gitBin, physical.root, ['rev-parse', '--verify', 'HEAD^{commit}'], this.env).toLowerCase();
      if (!OID.test(head)) throw new Error('Git вернул неполную или неподдерживаемую ревизию HEAD');
      const member: ProjectMember = { repoId: crypto.randomUUID(), ...physical };
      const project: StoredProject = { projectId: crypto.randomUUID(), version: 1, accessVersion: 1, members: [member], access: {} };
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

  /** Cheap directory identity only. A caller must separately verify Git association before publishing data or effects. */
  verifyMemberPhysical(member: ProjectMember): void {
    try {
      const root = canonical(member.root),
        commonDir = canonical(member.commonDir);
      if (
        root !== member.root ||
        commonDir !== member.commonDir ||
        !fs.statSync(root).isDirectory() ||
        !fs.statSync(commonDir).isDirectory() ||
        memberPhysicalIdentity(root, commonDir) !== member.identity
      )
        throw new ProjectMemberUnavailableError();
    } catch (error) {
      if (error instanceof ProjectMemberUnavailableError) throw error;
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException)?.code ?? ''))
        throw new ProjectMemberUnavailableError();
      throw error;
    }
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
    return { projectId, memberVersion: p.version, accessVersion: p.accessVersion ?? 1, stages };
  }

  async saveProjectAccess(
    projectId: string,
    memberVersion: number,
    accessVersion: number,
    stages: ProjectAccess['stages'],
  ): Promise<ProjectAccess> {
    return this.locked(() => {
      const r = load(this.file),
        p = r.projects.find((x) => x.projectId === projectId);
      if (!p) throw new Error('Проект не найден');
      if (p.version !== memberVersion) throw new Error('Список участников изменился; обновите права');
      if ((p.accessVersion ?? 1) !== accessVersion) throw new Error('Права проекта уже изменились; обновите список');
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
      p.accessVersion = accessVersion + 1;
      this.save(r);
      return { projectId, memberVersion: p.version, accessVersion: p.accessVersion, stages: structuredClone(clean) };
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
      const safeRoots = roots.map(physicalRoot);
      for (const x of safeRoots) {
        if (safeRoots.some((y) => x !== y && (within(x, y) || within(y, x))))
          throw new Error('Вложенные репозитории нельзя зарегистрировать как независимых участников');
        if (r.projects.some((p) => p.projectId !== projectId && p.members.some((m) => within(m.root, x) || within(x, m.root))))
          throw new Error('Репозиторий вложен в участника другого проекта');
      }
      const physicalRoots = safeRoots.map((root) => this.identify(root));
      for (const x of physicalRoots) {
        if (next.some((m) => m.commonDir === x.commonDir))
          throw new Error('Один Git-репозиторий нельзя добавить повторно через другую worktree');
        if (
          r.projects.some(
            (p) =>
              p.projectId !== projectId &&
              p.members.some((m) => m.commonDir === x.commonDir || within(m.root, x.root) || within(x.root, m.root)),
          )
        )
          throw new Error('Репозиторий уже зарегистрирован или вложен в участника другого проекта');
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
      const updated: StoredProject = {
        projectId,
        version: version + 1,
        accessVersion: (old.accessVersion ?? 1) + 1,
        members: next,
        access,
      };
      r.projects[r.projects.indexOf(old)] = updated;
      this.save(r);
      return { projectId: updated.projectId, version: updated.version, members: structuredClone(updated.members) };
    });
  }
}
